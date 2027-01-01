import { beginViewerTextEdit, type ContentEditSession, type ContentProviderRegistry } from "../pages/FileBrowser/contentProviders";
import { logger } from "../services/logger";
import type { NoteLocation } from "./noteIndexProtocol";

const LOG_COMPONENT = "bases";

/** There is no edit lock, so nothing was written. `locked`: the file is open for editing in another place. */
export class EditLockError extends Error {
  constructor(readonly problem: "locked" | "access-denied" | "connection") {
    super(`No edit lock: ${problem}`);
    this.name = "EditLockError";
  }
}

/** Holds the edit lock of a file only while `write` runs. Throws {@link EditLockError} if there is no lock. */
export async function withEditLock<Result>(
  { connectionId, path }: NoteLocation,
  registry: ContentProviderRegistry,
  write: (session: ContentEditSession) => Promise<Result>
): Promise<Result> {
  const start = await beginViewerTextEdit(connectionId, path, registry);
  switch (start.kind) {
    case "locked":
      throw new EditLockError("locked");
    case "read-only":
    case "permission-denied":
    case "unsupported":
      throw new EditLockError("access-denied");
    case "unavailable":
      throw new EditLockError("connection");
  }
  try {
    return await write(start.session);
  } finally {
    await start.session.release().catch((error: unknown) => {
      // The server releases an unused lock after a short time.
      logger.warn("The edit lock of a file was not released.", { error }, LOG_COMPONENT);
    });
  }
}
