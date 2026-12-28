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

export function getReconnectConfig(options?: ReconnectOptions): Required<
  Pick<ReconnectOptions, 'initialDelayMs' | 'maxDelayMs'>
> & {
  maxRetries?: number;
} {
  const initialDelayMs = timerDelay(options?.initialDelayMs, DEFAULT_RECONNECT_INITIAL_DELAY_MS);
  const maxDelayMs = Math.max(initialDelayMs, timerDelay(options?.maxDelayMs, DEFAULT_RECONNECT_MAX_DELAY_MS));
  const maxRetries = options?.maxRetries;

  return { initialDelayMs, maxDelayMs, ...(maxRetries !== undefined && { maxRetries }) };
}

/**
 * @requires currentDelayMs >= 0 && currentDelayMs <= maxDelayMs
 * @ensures result >= currentDelayMs && result <= maxDelayMs
 * @ensures result <= currentDelayMs * 2
 * @ensures result === maxDelayMs || result === currentDelayMs * 2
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
