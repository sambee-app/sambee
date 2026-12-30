import { type RefObject, useEffect, useRef, useState } from "react";
import { parentFolder } from "../../bases/noteFiles";
import { physicalItemHandle, useContentProviderRegistry } from "../../pages/FileBrowser/contentProviders";
import { subscribeDirectoryChanges } from "../../services/directoryChangeEvents";
import { type FileRevision, getFileRevision } from "../../services/fileRevision";
import { logger } from "../../services/logger";
import type { VersionedText } from "./saveUnlessChanged";

/** Programs often write a file in several steps. Each step reports a change. */
const CHECK_DELAY_MS = 300;

interface OutsideFileChangesOptions {
  connectionId: string;
  path: string;
  /** False while there is no text, and for files that cannot change. */
  enabled: boolean;
  /** Another operation uses the text now. The check waits. */
  busy: boolean;
  dirty: boolean;
  /** The exact state of the editor at this moment. `dirty` can be older. */
  isDirty: () => boolean;
  /** The text of the file as the viewer knows it, and its version. */
  text: string;
  revision: RefObject<FileRevision | null>;
  read: (signal: AbortSignal) => Promise<VersionedText>;
  /** Receives the new text of the file. */
  onChange: (text: string) => void;
}

/**
 * Finds changes of the open file by other programs. It checks after a change in the folder, and when the user returns to
 * the window, because some servers do not report changes. Returns true if there is a change that it did not show, to
 * protect unsaved edits.
 */
export function useOutsideFileChanges(options: OutsideFileChangesOptions): boolean {
  const { connectionId, path, enabled, busy, dirty } = options;
  const providers = useContentProviderRegistry();
  const [changedOutside, setChangedOutside] = useState(false);
  const latest = useRef(options);
  latest.current = options;
  const waiting = useRef(false);
  const schedule = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const { signal } = controller;
    const item = physicalItemHandle(connectionId, path);
    const folder = parentFolder(path);
    let timer: number | undefined;
    let running = false;

    const check = async (): Promise<void> => {
      const known = latest.current.revision.current;
      const info = await providers.get(item.location).getInfo?.(item, { signal });
      const revision = info ? getFileRevision(info) : null;
      if (revision !== null && revision === known) {
        setChangedOutside(false);
        return;
      }
      const file = await latest.current.read(signal);
      if (signal.aborted) return;
      const current = latest.current;
      if (current.busy || current.revision.current !== known) {
        waiting.current = true;
        return;
      }
      if (file.text !== current.text && current.isDirty()) {
        setChangedOutside(true);
        return;
      }
      current.revision.current = file.revision ?? revision;
      setChangedOutside(false);
      if (file.text !== current.text) current.onChange(file.text);
    };

    const run = async () => {
      if (running || latest.current.busy) {
        waiting.current = true;
        return;
      }
      running = true;
      try {
        await check();
      } catch (error) {
        // The document stays open. The next change or the next return to the window starts a new check.
        if (!signal.aborted) logger.debug("The open file could not be checked for changes.", { error, connectionId }, "viewer");
      } finally {
        running = false;
        if (waiting.current && !latest.current.busy && !signal.aborted) scheduleCheck();
      }
    };
    const scheduleCheck = () => {
      waiting.current = false;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void run(), CHECK_DELAY_MS);
    };
    const checkIfVisible = () => {
      if (document.visibilityState === "visible") scheduleCheck();
    };

    schedule.current = scheduleCheck;
    const unsubscribe = subscribeDirectoryChanges((change) => {
      if (change.connectionId === connectionId && change.path === folder) scheduleCheck();
    });
    window.addEventListener("focus", checkIfVisible);
    document.addEventListener("visibilitychange", checkIfVisible);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      schedule.current = null;
      unsubscribe();
      window.removeEventListener("focus", checkIfVisible);
      document.removeEventListener("visibilitychange", checkIfVisible);
    };
  }, [connectionId, enabled, path, providers]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Unsaved edits that are gone make a hidden change visible.
  useEffect(() => {
    if (!busy && (waiting.current || changedOutside)) schedule.current?.();
  }, [busy, dirty]);

  return changedOutside && dirty;
}
