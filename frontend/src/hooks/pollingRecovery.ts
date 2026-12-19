const RESUME_GAP_MS = 5_000;

export const POLLING_RECOVERY_MS = 20_000;

export interface PollingRecoveryBudget {
  until: number | null;
  remainingMs: number;
}

export function isToolbarInForeground(): boolean {
  return document.visibilityState !== "hidden" && document.hasFocus();
}

export function startPollingRecoveryBudget(elapsed: number, foreground: boolean): PollingRecoveryBudget {
  return { until: foreground ? elapsed + POLLING_RECOVERY_MS : null, remainingMs: POLLING_RECOVERY_MS };
}

/** Pause or resume the budget without charging time spent asleep. */
export function movePollingRecoveryBudget(
  budget: PollingRecoveryBudget,
  elapsed: number,
  foreground: boolean,
  beforeGap?: number
): PollingRecoveryBudget | null {
  if (budget.until === null) {
    return foreground ? { ...budget, until: elapsed + budget.remainingMs } : budget;
  }
  if (foreground && beforeGap === undefined) return budget;
  const remainingMs = Math.min(budget.remainingMs, budget.until - (beforeGap ?? elapsed));
  return remainingMs > 0 ? { until: foreground ? elapsed + remainingMs : null, remainingMs } : null;
}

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
