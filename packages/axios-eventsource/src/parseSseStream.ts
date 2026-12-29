import { createParser, type EventSourceMessage } from 'eventsource-parser';

export type ParsedSseEvent = {
  type: string;
  data: string;
  lastEventId: string;
};

export type ParseSseStreamCallbacks = {
  onRetry?: (delayMs: number) => void;
  onLastEventId?: (id: string) => void;
};

/**
 * @ensures result.data === event.data
 * @ensures result.type === (event.event === undefined ? 'message' : event.event)
 * @ensures result.lastEventId === (event.id === undefined ? previousId : event.id)
 */
function toParsedEvent(event: EventSourceMessage, previousId: string): ParsedSseEvent {
  return {
    type: event.event ?? 'message',
    data: event.data,
    lastEventId: event.id ?? previousId,
  };
}

export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
  callbacks?: ParseSseStreamCallbacks,
  encoding?: string,
  initialLastEventId = '',
): AsyncGenerator<ParsedSseEvent> {
  const decoder = new TextDecoder(encoding ?? 'utf-8');
  const queue: ParsedSseEvent[] = [];
  let accumulatedLastEventId = initialLastEventId;
  const parser = createParser({
    onEvent(event: EventSourceMessage) {
      queue.push(toParsedEvent(event, accumulatedLastEventId));
    },
    onRetry(interval) {
      callbacks?.onRetry?.(interval);
    },
    onError() {
      // Ignore malformed chunks and continue parsing.
    },
  });

  // Parser v3 only reports blocks with data. Commit the ID on a blank line
  // even for silent blocks, but never commit an unfinished block at EOF.
  let pendingId: string | undefined;
  function feedLine(line: string) {
    if (line === 'id' || line.startsWith('id:')) {
      const id = line.slice(line.startsWith('id: ') ? 4 : 3);
      if (!id.includes('\0')) pendingId = id;
      return;
    }
    if (line === '' && pendingId !== undefined) {
      accumulatedLastEventId = pendingId;
      callbacks?.onLastEventId?.(pendingId);
      pendingId = undefined;
    }
    parser.feed(line + '\n');
  }

  // A CR ends a line immediately. Skip its optional LF even across reads.
  const fragments: string[] = [];
  let afterCR = false;
  function feed(text: string) {
    if (!text) return;
    let start = afterCR && text.startsWith('\n') ? 1 : 0;
    afterCR = text.endsWith('\r');
    const endings = /\r\n|[\r\n]/g;
    endings.lastIndex = start;
    let match;
    while ((match = endings.exec(text)) !== null) {
      const tail = text.slice(start, match.index);
      feedLine(fragments.length ? fragments.join('') + tail : tail);
      fragments.length = 0;
      start = endings.lastIndex;
    }
    if (start < text.length) fragments.push(text.slice(start));
  }

  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      feed(decoder.decode(value, { stream: true }));
      while (queue.length > 0) {
        const nextEvent = queue.shift();
        if (nextEvent) {
          yield nextEvent;
        }
      }
    }

    feed(decoder.decode());
    while (queue.length > 0) {
      const nextEvent = queue.shift();
      if (nextEvent) {
        yield nextEvent;
      }
    }
  } finally {
    reader.releaseLock();
  }
}
