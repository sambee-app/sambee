const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 30_000;

export const HEALTH_REQUEST_TIMEOUT_MS = 8_000;
export const HEALTH_TICK_MS = 1_000;

export function healthRetryDelay(failures: number): number {
  return Math.min(RETRY_MIN_MS * 2 ** Math.min(failures - 1, 4), RETRY_MAX_MS);
}

export type PollResult = "ok" | "retry" | "collecting";
type PollOutcome = PollResult | { primary: PollResult; secondary: PollResult | null } | null;

/** A polling source owns its own deadline, backoff, and one pending refresh. */
export function createHealthPoll(run: (signal: AbortSignal) => Promise<PollOutcome>, interval: () => number, onSettled?: () => void) {
  let due = 0;
  let primaryFailures = 0;
  let primaryRetryDue = 0;
  let secondaryFailures = 0;
  let queued: "all" | "secondary" | null = null;
  let active: AbortController | null = null;
  let deadline = 0;

  const retryAt = (result: PollResult, count: number, at: number) =>
    result === "ok" ? 0 : at + (result === "collecting" ? Math.min(healthRetryDelay(count), interval()) : healthRetryDelay(count));

  const poll = {
    tick(now: number, canPoll: () => boolean) {
      if (active || now < due || !canPoll()) return;
      const request = new AbortController();
      active = request;
      deadline = window.setTimeout(
        () => request.abort(new DOMException("Health request timed out", "TimeoutError")),
        HEALTH_REQUEST_TIMEOUT_MS
      );
      void run(request.signal).then((result) => {
        if (active !== request) return;
        window.clearTimeout(deadline);
        active = null;
        const at = performance.now();
        let secondaryRetryDue = 0;
        if (result !== null) {
          const primary = typeof result === "string" ? result : result.primary;
          const secondary = typeof result === "string" ? null : result.secondary;
          primaryFailures = primary === "ok" ? 0 : primaryFailures + 1;
          primaryRetryDue = retryAt(primary, primaryFailures, at);
          if (secondary !== null) {
            secondaryFailures = secondary === "ok" ? 0 : secondaryFailures + 1;
            secondaryRetryDue = retryAt(secondary, secondaryFailures, at);
          }
        }
        if (queued === "all") due = 0;
        else if (queued === "secondary") due = primaryRetryDue;
        else due = primaryRetryDue || secondaryRetryDue || now + interval();
        queued = null;
        if (due === 0) poll.tick(at, canPoll);
        onSettled?.();
      });
    },
    refresh() {
      if (active) queued = "all";
      else due = 0;
    },
    refreshSecondary() {
      // A scope change discards SMB backoff, not a retry for the whole backend.
      secondaryFailures = 0;
      if (active) queued ??= "secondary";
      else due = primaryRetryDue;
    },
    cancel(nextDue = 0) {
      window.clearTimeout(deadline);
      active?.abort();
      active = null;
      due = nextDue;
      queued = null;
      primaryFailures = 0;
      primaryRetryDue = 0;
      secondaryFailures = 0;
    },
    get running() {
      return active !== null;
    },
  };
  return poll;
}

// Bound the entire call, including work such as Companion request signing that precedes HTTP.
export async function healthRequest<T>(signal: AbortSignal, request: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort: (() => void) | undefined;
  try {
    const canceled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    return await Promise.race([request(), canceled]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}
