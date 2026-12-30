import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { type FileSuggestion, parentFolder, suggestFiles } from "../../bases/noteFiles";
import { noteIndexClient, useNoteIndex } from "../../bases/noteIndexClient";
import type { NoteIndexState } from "../../bases/noteIndexState";
import { isDirectory, physicalLocation, useContentProviderRegistry } from "../../pages/FileBrowser/contentProviders";
import { logger } from "../../services/logger";
import type { NoteSuggestions } from "../Editor/noteCompletions";

interface NoteSuggestionsOptions {
  connectionId: string;
  path: string;
  /** The user edits the document, or a command needs the tags. */
  active: boolean;
}

/** Tags and files for the editor and the dialogs. The first use in a page session starts one update of the vault. */
export function useNoteSuggestions({ connectionId, path, active }: NoteSuggestionsOptions): {
  index: NoteIndexState;
  suggestions: NoteSuggestions;
  refresh: () => void;
} {
  const { t } = useTranslation();
  const providers = useContentProviderRegistry();
  // The data stays available while the document is open.
  const [used, setUsed] = useState(active);
  if (active && !used) setUsed(true);
  const index = useNoteIndex(used ? { connectionId, path } : null);
  const latest = useRef(index);
  latest.current = index;

  const suggestions = useMemo<NoteSuggestions>(() => {
    const folder = parentFolder(path);
    let siblings: Promise<readonly string[]> | null = null;
    const listFolder = async (): Promise<readonly string[]> => {
      try {
        const location = physicalLocation(connectionId, folder);
        const { items } = await providers.get(location).list(location);
        return items.filter((item) => !isDirectory(item)).map((item) => item.handle.path);
      } catch (error) {
        siblings = null;
        logger.warn("The folder could not be read for file suggestions.", { error, connectionId }, "note-index");
        return [];
      }
    };
    return {
      getTags: () => latest.current.tags,
      describeCount: (count) => t("viewer.tags.noteCount", { count }),
      suggestFiles: async (text): Promise<readonly FileSuggestion[]> => {
        const inVault = await noteIndexClient.query("suggest-files", { connectionId, path, text });
        if (inVault) return inVault;
        siblings ??= listFolder();
        return suggestFiles(await siblings, folder, text, folder);
      },
    };
  }, [connectionId, path, providers, t]);

  return { index, suggestions, refresh: () => noteIndexClient.refresh({ connectionId, path }) };
}
