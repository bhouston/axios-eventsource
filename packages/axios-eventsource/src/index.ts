import axios, { type AxiosInstance, type AxiosResponse, type RawAxiosRequestHeaders } from 'axios';
import { parseSseStream } from './parseSseStream.js';
import { getNextDelay, getReconnectConfig, sleepWithAbort } from './reconnect.js';
import type {
  AxiosEventSourceFactory,
  AxiosEventSourceLike,
  AxiosEventSourceOptions,
  AxiosEventSourceReadyState,
  SchemaAddEventListenerOptions,
  SseErrorEventPayload,
  SseEvent,
  SseEventListener,
  SseMessageEvent,
} from './types.js';

/** ReadyState constant: connection not yet open. */
export const CONNECTING = 0 as const;
/** ReadyState constant: connection is open. */
export const OPEN = 1 as const;
/** ReadyState constant: connection is closed. */
export const CLOSED = 2 as const;

const READY_STATE_CONNECTING = CONNECTING;
const READY_STATE_OPEN = OPEN;
const READY_STATE_CLOSED = CLOSED;

/**
 * Error event with an .error property for the underlying failure.
 * Dispatched when the connection fails or encounters an error.
 */
export class SseErrorEvent extends Event {
  readonly error: unknown;
  constructor(error: unknown) {
    super('error');
    this.error = error;
  }
}

function isAxiosInstance(value: unknown): value is AxiosInstance {
  const candidate = value as AxiosInstance;
  return (
    (typeof value === 'function' || (typeof value === 'object' && value !== null)) &&
    typeof candidate.request === 'function' &&
    typeof candidate.get === 'function'
  );
}

function toBase64(value: string): string {
  if (typeof btoa === 'function') {
    // btoa expects bytes. Encode the same UTF-8 sequence as Buffer.from below.
    let bytes = '';
    for (const byte of new TextEncoder().encode(value)) {
      bytes += String.fromCharCode(byte);
    }
    return btoa(bytes);
  }
  return Buffer.from(value, 'utf8').toString('base64');
}

async function resolveAuthHeaders(options?: AxiosEventSourceOptions): Promise<RawAxiosRequestHeaders> {
  const auth = options?.auth;
  if (!auth || auth.type === 'none') {
    return {};
  }

  if (auth.type === 'basic') {
    const token = toBase64(`${auth.username}:${auth.password}`);
    return { Authorization: `Basic ${token}` };
  }

  const token = typeof auth.token === 'function' ? await auth.token() : auth.token;
  return token ? { Authorization: `Bearer ${token}` } : {};
}

function getOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/** Try to get the final URL from the response (e.g. after redirects). */
function getResponseUrl(response: AxiosResponse): string | undefined {
  const r = response as unknown as {
    url?: string;
    request?: { url?: string; responseURL?: string };
  };
  if (typeof r.url === 'string') return r.url;
  if (typeof r.request?.responseURL === 'string') return r.request.responseURL;
  if (typeof r.request?.url === 'string') return r.request.url;
  return undefined;
}

/**
 * @ensures !result || ct.length >= 'text/event-stream'.length
 * @ensures ct !== 'text/event-stream' || result
 * @ensures !ct.startsWith('text/event-stream;') || result
 * @ensures ct !== 'application/json' || !result
 */
function isEventStreamContentType(ct: string): boolean {
  const base = ct.split(';')[0]?.trim().toLowerCase() ?? '';
  return base === 'text/event-stream';
}

function isEventStreamResponse(response: AxiosResponse): boolean {
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- custom adapters and interceptors may omit headers
  const ct = response.headers?.['content-type'];
  if (typeof ct !== 'string') return false;
  return isEventStreamContentType(ct);
}

/**
 * @ensures maxRetries !== undefined || !result
 * @ensures maxRetries === undefined || result === (failures >= maxRetries)
 */
function retryLimitReached(failures: number, maxRetries: number | undefined): boolean {
  return maxRetries !== undefined && failures >= maxRetries;
}

function isSchemaAddEventListenerOptions(
  options: boolean | AddEventListenerOptions | undefined,
): options is SchemaAddEventListenerOptions<unknown> & AddEventListenerOptions {
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- JavaScript callers can pass null
  return typeof options === 'object' && options !== null && 'schema' in options;
}

/**
 * SSE client that extends EventTarget and matches the EventSource API surface.
 * Uses Axios for the request so interceptors, auth, and config are reused.
 */
export class AxiosEventSource extends EventTarget {
  private readonly _client: AxiosInstance;
  private readonly _options: AxiosEventSourceOptions;
  readonly withCredentials: boolean;
  private _readyState: AxiosEventSourceReadyState = READY_STATE_CONNECTING;
  private _url: string;
  private _initialUrl: string;
  private _origin: string;
  private _abortController = new AbortController();
  private _onopen: ((event: SseEvent) => void) | null = null;
  private _onmessage: ((event: SseMessageEvent) => void) | null = null;
  private _onerror: ((event: SseErrorEventPayload) => void) | null = null;
  private _typedListenerWrappers = new Map<string, WeakMap<object, EventListener>>();

  constructor(client: AxiosInstance, url: string, options: AxiosEventSourceOptions = {}) {
    super();
    this._client = client;
    this._options = options;
    this._initialUrl = url;
    this._url = url;
    this._origin = getOrigin(url);
    this.withCredentials = options.withCredentials ?? false;
    this._onopen = options.onopen ?? null;
    this._onerror = options.onerror ?? null;
  }

  get readyState(): AxiosEventSourceReadyState {
    return this._readyState;
  }

  get url(): string {
    return this._url;
  }

  get onopen(): ((event: SseEvent) => void) | null {
    return this._onopen;
  }

  set onopen(value: ((event: SseEvent) => void) | null) {
    this._onopen = value;
  }

  get onmessage(): ((event: SseMessageEvent) => void) | null {
    return this._onmessage;
  }

  set onmessage(value: ((event: SseMessageEvent) => void) | null) {
    this._onmessage = value;
  }

  get onerror(): ((event: SseErrorEventPayload) => void) | null {
    return this._onerror;
  }

  set onerror(value: ((event: SseErrorEventPayload) => void) | null) {
    this._onerror = value;
  }

  // A method call, so TypeScript does not narrow `aborted` across awaits: close() can run at any time.
  private _isClosed(): boolean {
    return this._abortController.signal.aborted;
  }

  close(): void {
    if (!this._abortController.signal.aborted) {
      this._abortController.abort();
    }
    this._readyState = READY_STATE_CLOSED;
  }

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (listener === null) {
      return;
    }

    if (isSchemaAddEventListenerOptions(options)) {
      const listenerKey = listener;
      const wrappersByType = this._typedListenerWrappers.get(type) ?? new WeakMap<object, EventListener>();
      this._typedListenerWrappers.set(type, wrappersByType);

      const existingWrapper = wrappersByType.get(listenerKey);
      if (existingWrapper !== undefined) {
        super.addEventListener(type, existingWrapper, options);
        return;
      }

      const wrappedListener: EventListener = (event: Event) => {
        const rawEvent = event as unknown as SseMessageEvent;
        const typedListener = listener as unknown as SseEventListener<SseMessageEvent<unknown>>;
        try {
          const rawData = JSON.parse(rawEvent.data);
          const parsedData = options.schema.parse(rawData);
          // MessageEvent metadata lives on its prototype, so object spread drops it.
          const parsedEvent: SseMessageEvent<unknown> = {
            type: rawEvent.type,
            data: parsedData,
            origin: rawEvent.origin,
            lastEventId: rawEvent.lastEventId,
            source: rawEvent.source,
            ports: rawEvent.ports,
          };
          if (typeof typedListener === 'function') {
            typedListener(parsedEvent);
            return;
          }
          typedListener.handleEvent(parsedEvent);
        } catch (error) {
          options.onParseError?.(error, rawEvent);
          if (!options.onParseError) {
            throw error;
          }
        }
      };

      wrappersByType.set(listenerKey, wrappedListener);
      super.addEventListener(type, wrappedListener, options);
      return;
    }

    super.addEventListener(type, listener, options);
  }

  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    if (listener === null) {
      return;
    }

    const wrappersByType = this._typedListenerWrappers.get(type);
    const wrapper = wrappersByType?.get(listener);
    if (wrapper !== undefined) {
      super.removeEventListener(type, wrapper, options);
      wrappersByType?.delete(listener);
      return;
    }

    super.removeEventListener(type, listener, options);
  }

  /** Called by the factory to start the connection loop. */
  _start(): void {
    const options = this._options;
    const reconnect = getReconnectConfig(options.reconnect);
    const rejectNonEventStream = options.rejectNonEventStream !== false;
    const encoding = options.encoding ?? 'utf-8';

    const {
      auth: _ignoredAuth,
      method: _ignoredMethod,
      reconnect: _ignoredReconnect,
      onopen: _ignoredOnopen,
      onerror: _ignoredOnerror,
      encoding: _ignoredEncoding,
      rejectNonEventStream: _ignoredReject,
      ...requestOptions
    } = options;

    const method = options.method ?? 'GET';
    const url = this._initialUrl;

    // If external signal is already aborted, close immediately.
    if (options.signal?.aborted) {
      this.close();
      return;
    }
    options.signal?.addEventListener('abort', () => this.close(), { once: true });

    const connect = async (): Promise<void> => {
      let lastEventId = '';
      let baseReconnectDelay = reconnect.initialDelayMs;
      let reconnectDelay = baseReconnectDelay;
      let retryCount = 0;

      while (!this._isClosed()) {
        try {
          const authHeaders = await resolveAuthHeaders(options);
          const response = await this._client.request({
            method,
            url,
            ...requestOptions,
            headers: {
              Accept: 'text/event-stream',
              'Cache-Control': 'no-cache',
              ...options.headers,
              ...authHeaders,
              ...(lastEventId !== '' ? { 'Last-Event-ID': lastEventId } : {}),
            },
            responseType: 'stream',
            adapter: 'fetch',
            decompress: false,
            signal: this._abortController.signal,
          });

          if (response.status !== 200) {
            throw new Error(`Unexpected status code: ${response.status}`);
          }

          if (rejectNonEventStream && !isEventStreamResponse(response)) {
            throw new Error(
              // oxlint-disable-next-line typescript/no-unnecessary-condition -- custom adapters and interceptors may omit headers
              `Expected Content-Type text/event-stream, got ${String(response.headers?.['content-type'] ?? 'unknown')}`,
            );
          }

          const responseUrl = getResponseUrl(response);
          if (responseUrl !== undefined) {
            this._url = responseUrl;
            this._origin = getOrigin(responseUrl);
          }

          this._readyState = READY_STATE_OPEN;
          reconnectDelay = baseReconnectDelay;
          retryCount = 0;

          const openEvent = new Event('open');
          this.dispatchEvent(openEvent);
          this._onopen?.(openEvent);

          for await (const parsed of parseSseStream(
            response.data as ReadableStream<Uint8Array>,
            {
              onLastEventId: (id) => {
                lastEventId = id;
              },
              onRetry: (ms) => {
                baseReconnectDelay = Math.min(ms, reconnect.maxDelayMs);
                reconnectDelay = baseReconnectDelay;
              },
            },
            encoding,
            lastEventId,
          )) {
            if (this._isClosed()) {
              return;
            }

            const messageEvent = new MessageEvent(parsed.type, {
              data: parsed.data,
              origin: this._origin,
              lastEventId: parsed.lastEventId,
            });

            if (parsed.type === 'message') {
              this._onmessage?.(messageEvent as unknown as SseMessageEvent);
            }
            this.dispatchEvent(messageEvent);
          }
        } catch (error) {
          if (this._isClosed()) {
            return;
          }

          retryCount += 1;
          const errorEvent = new SseErrorEvent(error);
          this.dispatchEvent(errorEvent);
          this._onerror?.(errorEvent as SseErrorEventPayload);
        }

        if (this._isClosed()) {
          return;
        }

        if (retryLimitReached(retryCount, reconnect.maxRetries)) {
          this.close();
          return;
        }

        this._readyState = READY_STATE_CONNECTING;
        await sleepWithAbort(reconnectDelay, this._abortController.signal);
        reconnectDelay = getNextDelay(reconnectDelay, reconnect.maxDelayMs);
      }
    };

    void connect();
  }
}

export const axiosEventSource: AxiosEventSourceFactory = (
  clientOrUrl: AxiosInstance | string,
  urlOrOptions?: string | AxiosEventSourceOptions,
  maybeOptions?: AxiosEventSourceOptions,
): AxiosEventSourceLike => {
  const client = isAxiosInstance(clientOrUrl) ? clientOrUrl : axios.create();
  const url = isAxiosInstance(clientOrUrl) ? (urlOrOptions as string) : clientOrUrl;
  const options = isAxiosInstance(clientOrUrl) ? maybeOptions : (urlOrOptions as AxiosEventSourceOptions | undefined);

  const instance = new AxiosEventSource(client, url, options);
  instance._start();
  return instance;
};

export type {
  AddEventListenerOptions,
  AuthStrategy,
  AxiosEventSourceLike,
  AxiosEventSourceOptions,
  ReconnectOptions,
  SchemaAddEventListenerOptions,
  SseErrorEventPayload,
  SseEvent,
  SseEventListener,
  SseMessageEvent,
} from './types.js';
