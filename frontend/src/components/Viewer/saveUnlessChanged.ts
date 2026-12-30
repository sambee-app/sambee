import type { ContentEditSession } from "../../pages/FileBrowser/contentProviders";
import { FileChangedError, type FileRevision } from "../../services/fileRevision";
import { classifyFileFailure } from "../../utils/apiErrors";

/** A program can change the time of a file again and again without a change of the text. */
const MAX_SAVE_ATTEMPTS = 3;

export interface VersionedText {
  text: string;
  revision: FileRevision | null;
}

interface SaveRequest {
  session: ContentEditSession;
  path: string;
  text: string;
  mimeType?: string;
  /** The text of the file as the editor knows it, and its version. */
  known: VersionedText;
  read: () => Promise<VersionedText>;
}

export type SaveOutcome =
  | { status: "saved"; revision: FileRevision | null }
  /** Another program changed the text of the file. Nothing was written. */
  | { status: "changed"; current: VersionedText };

/** The result if no write is necessary or possible, or `null` if the file still has the text that the editor knows. */
function compare(text: string, known: VersionedText, current: VersionedText): SaveOutcome | null {
  if (current.text === text) return { status: "saved", revision: current.revision };
  return current.text === known.text ? null : { status: "changed", current };
}

/** A save creates a deleted file again, so a missing file is not an error. */
async function readIfPresent(path: string, read: SaveRequest["read"]): Promise<VersionedText | null> {
  try {
    return await read();
  } catch (error) {
    if (classifyFileFailure(error, path).kind === "missing") return null;
    throw error;
  }
}

/** Saves the text, but does not overwrite the changes of another program. */
export async function saveUnlessChanged({ session, path, text, mimeType, known, read }: SaveRequest): Promise<SaveOutcome> {
  let expectedRevision = known.revision;
  if (expectedRevision === null) {
    // The backend could not report the version after the last save. Without a version, it cannot find a change.
    const current = await readIfPresent(path, read);
    const outcome = current && compare(text, known, current);
    if (outcome) return outcome;
    expectedRevision = current?.revision ?? null;
  }
  for (let attempt = 1; ; attempt += 1) {
    try {
      const saved = await session.writeText(text, { mimeType, reacquireExpiredLock: false, expectedRevision });
      return { status: "saved", revision: saved.revision };
    } catch (error) {
      if (!(error instanceof FileChangedError)) throw error;
      const file = await read();
      const current = { text: file.text, revision: file.revision ?? error.revision };
      const outcome = compare(text, known, current);
      if (outcome) return outcome;
      if (attempt >= MAX_SAVE_ATTEMPTS) return { status: "changed", current };
      // Only the time is different, for example after a sync tool touched the file.
      expectedRevision = current.revision;
    }
  }
}
