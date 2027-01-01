import {
  beginViewerTextEdit,
  type ContentEditSession,
  type ContentProviderRegistry,
  readExactViewerText,
} from "../pages/FileBrowser/contentProviders";
import { FileChangedError } from "../services/fileRevision";
import { logger } from "../services/logger";
import { classifyFileFailure } from "../utils/apiErrors";
import { type RawValue, sameRawValue } from "./baseEdits";
import { type PropertySource, readPropertySource, restoreProperty, setProperty } from "./notes/editProperties";
import { findProperty, readProperties } from "./notes/properties";
import type { CellSaveProblem } from "./protocol";
import { applyTextChange } from "./yamlText";

const LOG_COMPONENT = "bases";
const MARKDOWN_MIME_TYPE = "text/markdown;charset=utf-8";
const BYTE_ORDER_MARK = "\uFEFF";
/** Another program can change the note before each attempt. */
const MAX_WRITE_ATTEMPTS = 3;

export interface PropertyWrite {
  path: string;
  name: string;
  /** `undefined` removes the property. */
  value: RawValue;
  /** The value that the note must still have. */
  expected: RawValue;
  /** Also replaces a value that another program wrote. */
  replace: boolean;
  /** Undo gives the property its original text again. */
  restore: PropertySource | null;
}

export type PropertyWriteProblem = Exclude<CellSaveProblem, { kind: "changed" }> | { kind: "changed"; value: RawValue };

export type PropertyWriteResult =
  /** `replaced` and `original` describe the property before this write. */
  { status: "saved"; replaced: RawValue; original: PropertySource | null } | { status: "failed"; problem: PropertyWriteProblem };

export type WriteProperty = (write: PropertyWrite) => Promise<PropertyWriteResult>;

const failed = (problem: PropertyWriteProblem): PropertyWriteResult => ({ status: "failed", problem });

function toProblem(error: unknown, path: string): PropertyWriteProblem {
  switch (classifyFileFailure(error, path).kind) {
    case "missing":
    case "not_file":
      return { kind: "missing" };
    case "access_denied":
      return { kind: "access-denied" };
    default:
      return { kind: "connection" };
  }
}

/** Writes one property of one note, and changes only its lines. The edit lock is held only during the write. */
export function createPropertyWriter(connectionId: string, registry: ContentProviderRegistry): WriteProperty {
  const writeWithLock = async (
    session: ContentEditSession,
    { path, name, value, expected, replace, restore }: PropertyWrite
  ): Promise<PropertyWriteResult> => {
    for (let attempt = 1; ; attempt += 1) {
      const { text, revision } = await readExactViewerText(connectionId, path, {}, registry);
      if (text === null) return failed({ kind: "layout" });
      const mark = text.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : "";
      const source = text.slice(mark.length);
      const properties = readProperties(source);
      if (properties.status === "invalid") return failed({ kind: "layout" });
      const current = findProperty(properties, name);
      const original = readPropertySource(source, name);
      if (sameRawValue(current, value)) return { status: "saved", replaced: current, original };
      if (!replace && !sameRawValue(current, expected)) return failed({ kind: "changed", value: current });
      if (attempt > MAX_WRITE_ATTEMPTS) return failed({ kind: "conflict" });
      const restored = restore && restoreProperty(source, name, restore, value);
      const edit = restored?.status === "changed" ? restored : setProperty(source, name, value);
      if (edit.status !== "changed") return failed({ kind: "layout" });
      try {
        await session.writeText(mark + applyTextChange(source, edit.change), {
          mimeType: MARKDOWN_MIME_TYPE,
          reacquireExpiredLock: false,
          expectedRevision: revision,
        });
        return { status: "saved", replaced: current, original };
      } catch (error) {
        if (!(error instanceof FileChangedError)) throw error;
      }
    }
  };

  return async (write) => {
    const { path } = write;
    try {
      const start = await beginViewerTextEdit(connectionId, path, registry);
      switch (start.kind) {
        case "locked":
          return failed({ kind: "locked" });
        case "read-only":
        case "permission-denied":
        case "unsupported":
          return failed({ kind: "access-denied" });
        case "unavailable":
          return failed({ kind: "connection" });
      }
      try {
        return await writeWithLock(start.session, write);
      } finally {
        await start.session.release().catch((error: unknown) => {
          // The server releases an unused lock after a short time.
          logger.warn("The edit lock of a note was not released.", { error }, LOG_COMPONENT);
        });
      }
    } catch (error) {
      logger.warn("A cell was not saved.", { error }, LOG_COMPONENT);
      return failed(toProblem(error, path));
    }
  };
}
