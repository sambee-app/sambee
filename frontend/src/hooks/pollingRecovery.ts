const RESUME_GAP_MS = 5_000;

export const POLLING_RECOVERY_MS = 20_000;

export function readPollingClock() {
  return { elapsed: performance.now(), wall: Date.now() };
}

export function hasPollingGap(
  previous: ReturnType<typeof readPollingClock>,
  current: ReturnType<typeof readPollingClock>,
  expectedIntervalMs = 0
): boolean {
  return Math.max(current.elapsed - previous.elapsed, current.wall - previous.wall) >= expectedIntervalMs + RESUME_GAP_MS;
}
