import type { CompanionNativeEditSession, CompanionNativeEditStatus } from "../types/companionNativeEdit";

const CAPABILITY_REASON_KEYS = {
  unsupported_platform: "fileBrowser.chrome.alerts.nativeSmbEditingUnsupported",
  companion_server_update_required: "fileBrowser.companionStatus.capabilityReasons.companion_server_update_required",
  server_contract_unsupported: "fileBrowser.companionStatus.capabilityReasons.server_contract_unsupported",
  server_contract_invalid: "fileBrowser.companionStatus.capabilityReasons.server_contract_invalid",
  server_contract_unavailable: "fileBrowser.companionStatus.capabilityReasons.server_contract_unavailable",
  server_contract_redirected: "fileBrowser.companionStatus.capabilityReasons.server_contract_redirected",
  companion_update_required: "fileBrowser.companionStatus.capabilityReasons.companion_update_required",
  new_publications_disabled: "fileBrowser.companionStatus.capabilityReasons.new_publications_disabled",
  receipt_lookup_unavailable: "fileBrowser.companionStatus.capabilityReasons.receipt_lookup_unavailable",
  runtime_unavailable: "fileBrowser.companionStatus.capabilityReasons.runtime_unavailable",
} as const;

export function getNativeSmbCapabilityReasonKey(code: string) {
  return Object.hasOwn(CAPABILITY_REASON_KEYS, code) ? CAPABILITY_REASON_KEYS[code as keyof typeof CAPABILITY_REASON_KEYS] : undefined;
}

export function getActiveCompanionEditsById(activity: CompanionNativeEditStatus | null): Map<string, CompanionNativeEditSession> {
  const byId = new Map((activity?.sessions ?? []).map((session) => [session.sessionId, session]));
  for (const session of activity?.storage?.retainedCopies ?? []) {
    if (!byId.has(session.sessionId)) byId.set(session.sessionId, session);
  }
  return byId;
}
