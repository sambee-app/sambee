import type { ContentEditSession } from "../../pages/FileBrowser/contentProviders";
import { FileChangedError, type FileRevision } from "../../services/fileRevision";

/** A program can change the time of a file again and again without a change of the text. */
const MAX_SAVE_ATTEMPTS = 3;

export interface VersionedText {
  text: string;
  revision: FileRevision | null;
}

interface SaveRequest {
  session: ContentEditSession;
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

/** Saves the text, but does not overwrite the changes of another program. */
export async function saveUnlessChanged({ session, text, mimeType, known, read }: SaveRequest): Promise<SaveOutcome> {
  let expectedRevision = known.revision;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const saved = await session.writeText(text, { mimeType, reacquireExpiredLock: false, expectedRevision });
      return { status: "saved", revision: saved.revision };
    } catch (error) {
      if (!(error instanceof FileChangedError)) throw error;
      const file = await read();
      const current = { text: file.text, revision: file.revision ?? error.revision };
      if (current.text === text) return { status: "saved", revision: current.revision };
      if (current.text !== known.text || attempt >= MAX_SAVE_ATTEMPTS) return { status: "changed", current };
      // Only the time is different, for example after a sync tool touched the file.
      expectedRevision = current.revision;
    }
  }
}
