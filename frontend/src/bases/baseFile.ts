import { saveUnlessChanged, type VersionedText } from "../components/Viewer/saveUnlessChanged";
import { type ContentProviderRegistry, readExactViewerText } from "../pages/FileBrowser/contentProviders";
import type { FileRevision } from "../services/fileRevision";
import { logger } from "../services/logger";
import { classifyFileFailure } from "../utils/apiErrors";
import { EditLockError, withEditLock } from "./editLock";
import type { NoteLocation } from "./noteIndexProtocol";

const LOG_COMPONENT = "bases";

/** The content of a `.base` file, and the version of the file that it belongs to. */
export interface BaseFileText extends VersionedText {
  /** False: the text contains replacement characters, so Sambee can show it but must not write it. */
  isUtf8: boolean;
}

/** Why a base was not saved. The file still has its old content. */
export type BaseSaveProblem =
  /** The base is open for editing in another place. */
  | { kind: "locked" | "access-denied" | "connection" | "not-utf8" }
  /** `message` is the reason for the user. */
  | { kind: "failed"; message: string };

export type BaseSaveResult =
  | { status: "saved"; revision: FileRevision | null }
  /** Another program changed the file. Nothing was written. */
  | { status: "changed"; current: BaseFileText }
  | { status: "failed"; problem: BaseSaveProblem };

/** Saves a text if the file still has the content `known`. An error is part of the result. */
export type SaveBase = (text: string, known: VersionedText) => Promise<BaseSaveResult>;

class NotUtf8Error extends Error {}

export async function readBaseFile(
  { connectionId, path }: NoteLocation,
  registry: ContentProviderRegistry,
  signal?: AbortSignal
): Promise<BaseFileText> {
  const { text, displayText, revision } = await readExactViewerText(connectionId, path, { signal }, registry);
  return { text: displayText, revision, isUtf8: text !== null };
}

function toProblem(error: unknown, path: string): BaseSaveProblem {
  if (error instanceof EditLockError) return { kind: error.problem };
  if (error instanceof NotUtf8Error) return { kind: "not-utf8" };
  const { kind, message } = classifyFileFailure(error, path);
  switch (kind) {
    case "access_denied":
      return { kind: "access-denied" };
    case "unknown":
      return { kind: "connection" };
    default:
      return { kind: "failed", message };
  }
}

export function createBaseWriter(location: NoteLocation, registry: ContentProviderRegistry): SaveBase {
  const read = async (): Promise<BaseFileText> => {
    const file = await readBaseFile(location, registry);
    if (!file.isUtf8) throw new NotUtf8Error("Another program changed the encoding of the base.");
    return file;
  };
  return async (text, known) => {
    try {
      const outcome = await withEditLock(location, registry, (session) =>
        saveUnlessChanged({ session, path: location.path, text, known, read })
      );
      return outcome.status === "saved" ? outcome : { status: "changed", current: { ...outcome.current, isUtf8: true } };
    } catch (error) {
      logger.warn("A base was not saved.", { error }, LOG_COMPONENT);
      return { status: "failed", problem: toProblem(error, location.path) };
    }
  };
}
