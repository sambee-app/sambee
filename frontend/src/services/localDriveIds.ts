/** Prefix used for synthetic connection IDs representing local drives. */
export const LOCAL_DRIVE_PREFIX = "local-drive:";

/** Determine whether a connection ID refers to a local drive. Workers use this too, so this file has no imports. */
export function isLocalDrive(connectionId: string): boolean {
  return connectionId.startsWith(LOCAL_DRIVE_PREFIX);
}
