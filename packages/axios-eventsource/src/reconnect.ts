import type { ReconnectOptions } from './types.js';

export const DEFAULT_RECONNECT_INITIAL_DELAY_MS = 1_000;
export const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000;

// Larger delays can overflow setTimeout and schedule an immediate retry.
const MAX_TIMER_MS = 2_147_483_647;

/**
 * @requires fallback >= 0 && fallback <= MAX_TIMER_MS
 * @ensures result >= 0 && result <= MAX_TIMER_MS
 * @ensures (ms !== undefined && !Number.isNaN(ms)) || result === fallback
 * @ensures ms === undefined || !(ms >= 0 && ms <= MAX_TIMER_MS) || result === ms
 * @ensures ms === undefined || !(ms > MAX_TIMER_MS) || result === MAX_TIMER_MS
 * @ensures ms === undefined || !(ms < 0) || result === 0
 */
function timerDelay(ms: number | undefined, fallback: number): number {
  if (ms === undefined || Number.isNaN(ms)) return fallback;
  return Math.min(MAX_TIMER_MS, Math.max(0, ms));
}

type ReconnectDelays = { readonly initialDelayMs: number; readonly maxDelayMs: number };

/**
 * @ensures result.initialDelayMs >= 0 && result.initialDelayMs <= result.maxDelayMs
 * @ensures result.maxDelayMs <= MAX_TIMER_MS
 * @ensures initial !== undefined || result.initialDelayMs === Math.min(DEFAULT_RECONNECT_INITIAL_DELAY_MS, result.maxDelayMs)
 * @ensures initial !== undefined || maximum === undefined || !(maximum >= 0 && maximum <= MAX_TIMER_MS) || result.maxDelayMs === maximum
 * @ensures initial === undefined || !(initial >= 0 && initial <= MAX_TIMER_MS) || result.initialDelayMs === initial
 * @ensures maximum === undefined || !(maximum >= 0 && maximum <= MAX_TIMER_MS) || result.maxDelayMs === Math.max(result.initialDelayMs, maximum)
 * @ensures (maximum !== undefined && !Number.isNaN(maximum)) || result.maxDelayMs === Math.max(result.initialDelayMs, DEFAULT_RECONNECT_MAX_DELAY_MS)
 */
function reconnectDelays(initial: number | undefined, maximum: number | undefined): ReconnectDelays {
  const requestedMax = timerDelay(maximum, DEFAULT_RECONNECT_MAX_DELAY_MS);
  const initialDelayMs = timerDelay(initial, Math.min(DEFAULT_RECONNECT_INITIAL_DELAY_MS, requestedMax));
  const maxDelayMs = Math.max(initialDelayMs, requestedMax);
  return { initialDelayMs, maxDelayMs };
}

/**
 * @ensures result.initialDelayMs >= 0 && result.initialDelayMs <= result.maxDelayMs
 * @ensures result.maxDelayMs <= MAX_TIMER_MS
 * @ensures options === undefined || options.maxRetries === undefined || Object.is(result.maxRetries, options.maxRetries)
 * @ensures (result.maxRetries === undefined) === (options === undefined || options.maxRetries === undefined)
 * @ensures options !== undefined || (result.initialDelayMs === DEFAULT_RECONNECT_INITIAL_DELAY_MS && result.maxDelayMs === DEFAULT_RECONNECT_MAX_DELAY_MS)
 */
export function getReconnectConfig(options?: ReconnectOptions): {
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly maxRetries?: number;
} {
  const { initialDelayMs, maxDelayMs } = reconnectDelays(options?.initialDelayMs, options?.maxDelayMs);
  const maxRetries = options?.maxRetries;
  if (maxRetries === undefined) return { initialDelayMs, maxDelayMs };
  return { initialDelayMs, maxDelayMs, maxRetries };
}

/**
 * @requires currentDelayMs >= 0 && currentDelayMs <= maxDelayMs
 * @ensures result >= currentDelayMs && result <= maxDelayMs
 * @ensures result <= currentDelayMs * 2
 * @ensures result === maxDelayMs || result === currentDelayMs * 2
 * @ensures result === (currentDelayMs * 2 >= maxDelayMs ? maxDelayMs : currentDelayMs * 2)
 */
export function getNextDelay(currentDelayMs: number, maxDelayMs: number): number {
  return Math.min(currentDelayMs * 2, maxDelayMs);
}

export async function sleepWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) {
    return;
  }

  await new Promise<void>((resolve) => {
    function finish() {
      clearTimeout(timeout);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    const timeout = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}
