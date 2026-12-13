import type { CompanionNativeEditSession, CompanionNativeEditStatus } from "../types/companionNativeEdit";

export function getActiveCompanionEditsById(activity: CompanionNativeEditStatus | null): Map<string, CompanionNativeEditSession> {
  const byId = new Map((activity?.sessions ?? []).map((session) => [session.sessionId, session]));
  for (const session of activity?.storage?.retainedCopies ?? []) {
    if (!byId.has(session.sessionId)) byId.set(session.sessionId, session);
  }
  return byId;
}
