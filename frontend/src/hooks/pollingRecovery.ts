const RESUME_GAP_MS = 5_000;

export const POLLING_RECOVERY_MS = 20_000;
const UNFOCUSED_RECOVERY_MS = 30_000;

export type PollingRecoveryPresence = "foreground" | "unfocused" | "hidden";

export interface PollingRecoveryBudget {
  presence: PollingRecoveryPresence;
  until: number | null;
  remainingMs: number;
  unfocusedRemainingMs: number;
}

export function getPollingRecoveryPresence(focused = document.hasFocus()): PollingRecoveryPresence {
  return document.visibilityState === "hidden" ? "hidden" : focused ? "foreground" : "unfocused";
}

function recoveryDeadline(presence: PollingRecoveryPresence, elapsed: number, remainingMs: number, unfocusedRemainingMs: number) {
  if (presence === "hidden") return null;
  return elapsed + (presence === "foreground" ? remainingMs : unfocusedRemainingMs);
}

export function startPollingRecoveryBudget(elapsed: number, presence: PollingRecoveryPresence): PollingRecoveryBudget {
  return {
    presence,
    until: recoveryDeadline(presence, elapsed, POLLING_RECOVERY_MS, UNFOCUSED_RECOVERY_MS),
    remainingMs: POLLING_RECOVERY_MS,
    unfocusedRemainingMs: UNFOCUSED_RECOVERY_MS,
  };
}

/** Hidden time costs neither budget. Only the foreground budget discounts sleep gaps. */
export function movePollingRecoveryBudget(
  budget: PollingRecoveryBudget,
  elapsed: number,
  presence: PollingRecoveryPresence,
  beforeGap?: number
): PollingRecoveryBudget | null {
  if (presence === budget.presence && (presence !== "foreground" || beforeGap === undefined)) {
    return budget.until === null || elapsed < budget.until ? budget : null;
  }
  let { remainingMs, unfocusedRemainingMs } = budget;
  if (budget.until !== null) {
    if (budget.presence === "foreground") remainingMs = Math.min(remainingMs, budget.until - (beforeGap ?? elapsed));
    else unfocusedRemainingMs = budget.until - elapsed;
  }
  if (remainingMs <= 0 || unfocusedRemainingMs <= 0) return null;
  return { presence, until: recoveryDeadline(presence, elapsed, remainingMs, unfocusedRemainingMs), remainingMs, unfocusedRemainingMs };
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
