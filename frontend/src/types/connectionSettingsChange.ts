import { isLocalDrive } from "../services/backendRouter";

/** Describes which connection scope changed in settings. */
export type ConnectionSettingsChange = { kind: "smb"; connectionId: string } | { kind: "local-drives"; action: "paired" | "unpaired" };

/** Scope matcher used to evict cached listings and track pending catalog refreshes. */
export type ConnectionScope = { kind: "smb"; connectionId: string } | { kind: "local-drives" };

export function matchesConnectionScope(connectionId: string, scope: ConnectionScope): boolean {
  if (!connectionId) return false;
  return scope.kind === "local-drives" ? isLocalDrive(connectionId) : connectionId === scope.connectionId;
}

export function matchesDirectoryCacheKey(cacheKey: string, scope: ConnectionScope): boolean {
  return scope.kind === "local-drives" ? isLocalDrive(cacheKey) : cacheKey.startsWith(`${scope.connectionId}:`);
}
