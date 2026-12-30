import { Button, List, ListItemButton, ListItemText } from "@mui/material";
import { createContext, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { fileName } from "../../bases/noteFiles";
import { noteIndexClient } from "../../bases/noteIndexClient";
import type { LinkedFile, ViewerNavigation } from "../../hooks/useRoutedViewerEditing";
import {
  type ContentProviderRegistry,
  physicalItemHandle,
  readContent,
  useContentProviderRegistry,
  type VirtualItemHandle,
  virtualItemHandle,
} from "../../pages/FileBrowser/contentProviders";
import { getPreferredViewerId } from "../../pages/FileBrowser/viewerPreferences";
import { logger } from "../../services/logger";
import { FileType } from "../../types";
import { classifyFileFailure } from "../../utils/apiErrors";
import { getCompatibleViewerIds, getFileTypeByExtension, type ViewerId } from "../../utils/FileTypeRegistry";
import { ResponsiveDialogShell } from "../Dialog/ResponsiveDialogShell";
import { settingsUtilityButtonSx } from "../Settings/settingsButtonStyles";
import { createLimiter, type DocumentTarget } from "./documentLinks";
import { readMarkdownDocument } from "./markdownDocument";
import { viewerFullscreenContainer } from "./viewerSurfaces";

const PARALLEL_IMAGES = 4;
const LOG_COMPONENT = "document-links";

export interface DocumentLinks {
  documentPath: string;
  /** False in archives, because Sambee cannot open other files from there. */
  canOpen: boolean;
  open: (target: DocumentTarget) => void;
  /** Shows a heading of this document. */
  openHeading: (heading: string) => void;
  /** Reads an image of the connection. It fails if the image does not exist. */
  loadImage: (target: DocumentTarget, signal: AbortSignal) => Promise<Blob>;
}

export const DocumentLinksContext = createContext<DocumentLinks | null>(null);

export function useDocumentLinksContext(): DocumentLinks {
  const links = useContext(DocumentLinksContext);
  if (!links) throw new Error("Links in a document need a DocumentLinksContext");
  return links;
}

interface FoundFile {
  path: string;
  type: FileType;
}

const isMissing = (error: unknown, path: string): boolean => classifyFileFailure(error, path).kind === "missing";

/** Checks all paths at the same time, and returns the first file or folder in the list that exists. */
async function findExisting(
  connectionId: string,
  candidates: readonly string[],
  providers: ContentProviderRegistry,
  signal: AbortSignal
): Promise<FoundFile | null> {
  const results = await Promise.allSettled(
    candidates.map(async (path) => {
      const item = physicalItemHandle(connectionId, path);
      return providers.get(item.location).getInfo?.(item, { signal });
    })
  );
  for (const [index, path] of candidates.entries()) {
    const result = results[index];
    if (result?.status === "fulfilled" && result.value) return { path, type: result.value.type };
    if (result?.status === "rejected" && !isMissing(result.reason, path)) throw result.reason;
  }
  return null;
}

async function findViewer(path: string): Promise<ViewerId | undefined> {
  const name = fileName(path);
  const mimeType = getFileTypeByExtension(name)?.mimeTypes[0] ?? "";
  return (await getPreferredViewerId(name, mimeType, { refresh: false })) ?? getCompatibleViewerIds(name, mimeType)[0];
}

/** Loads the text before the viewer changes. Thus, the current document stays visible until the new one is complete. */
async function loadMarkdown(
  connectionId: string,
  path: string,
  providers: ContentProviderRegistry,
  signal: AbortSignal
): Promise<LinkedFile["loaded"]> {
  const item = physicalItemHandle(connectionId, path);
  const [document, info] = await Promise.all([
    readMarkdownDocument(connectionId, path, { signal }, providers),
    providers.get(item.location).getInfo?.(item, { signal }),
  ]);
  return { document, size: info?.size, modifiedAt: info?.modified_at };
}

interface DocumentLinksOptions {
  connectionId: string;
  path: string;
  virtualSource?: VirtualItemHandle;
  navigation?: ViewerNavigation;
  scrollToHeading: (heading: string) => boolean;
}

/** Opens linked documents in Sambee, and explains what is wrong if this is not possible. */
export function useDocumentLinks({ connectionId, path, virtualSource, navigation, scrollToHeading }: DocumentLinksOptions): {
  links: DocumentLinks;
  /** The last problem. A new object for each occurrence. */
  problem: { message: string; occurrence: number } | null;
  pendingLabel: string | null;
  dialog: ReactNode;
} {
  const { t } = useTranslation();
  const providers = useContentProviderRegistry();
  const [problem, setProblem] = useState<{ message: string; occurrence: number } | null>(null);
  const [pendingLabel, setPendingLabel] = useState<string | null>(null);
  const [choice, setChoice] = useState<{ target: DocumentTarget; paths: readonly string[] } | null>(null);
  const [choiceOpen, setChoiceOpen] = useState(false);
  const request = useRef<AbortController | null>(null);
  const latest = useRef({ navigation, scrollToHeading });
  latest.current = { navigation, scrollToHeading };
  useEffect(() => () => request.current?.abort(), []);

  const report = useCallback((message: string) => setProblem((previous) => ({ message, occurrence: (previous?.occurrence ?? 0) + 1 })), []);

  const openHeading = useCallback(
    (heading: string) => {
      if (!latest.current.scrollToHeading(heading)) report(t("viewer.links.noHeading", { name: heading }));
    },
    [report, t]
  );

  const openFound = useCallback(
    async ({ path: found, type }: FoundFile, target: DocumentTarget, signal: AbortSignal) => {
      const { navigation } = latest.current;
      if (type === FileType.DIRECTORY) {
        navigation?.onOpenFolder?.(connectionId, found);
        return;
      }
      if (found === path) {
        if (target.heading) openHeading(target.heading);
        return;
      }
      const viewerId = await findViewer(found);
      if (signal.aborted) return;
      if (!viewerId) return report(t("viewer.links.noViewer", { name: fileName(found) }));
      const loaded = viewerId === "markdown" ? await loadMarkdown(connectionId, found, providers, signal) : undefined;
      if (signal.aborted) return;
      navigation?.onOpenFile?.({ connectionId, path: found, viewerId, heading: target.heading, loaded });
    },
    [connectionId, openHeading, path, providers, report, t]
  );

  /** Opens a file that probably exists. Returns false if it does not exist. */
  const openExpected = useCallback(
    async (expected: string, target: DocumentTarget, signal: AbortSignal): Promise<boolean> => {
      try {
        // A Markdown file is loaded before it opens. This also proves that it exists.
        const isMarkdown = (await findViewer(expected)) === "markdown";
        const found =
          isMarkdown || expected === path
            ? { path: expected, type: FileType.FILE }
            : await findExisting(connectionId, [expected], providers, signal);
        if (found && !signal.aborted) await openFound(found, target, signal);
        return found !== null;
      } catch (error) {
        const { kind } = classifyFileFailure(error, expected);
        // A folder can have a name that ends like a file. The normal search finds its type.
        if (kind === "missing" || kind === "not_file") return false;
        throw error;
      }
    },
    [connectionId, openFound, path, providers]
  );

  const open = useCallback(
    (target: DocumentTarget) => {
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      const { signal } = controller;
      const run = async () => {
        const known =
          target.name === null && target.candidates.length === 1
            ? target.candidates
            : await noteIndexClient.query("find-known", { connectionId, path, target: target.name, candidates: target.candidates });
        if (signal.aborted) return;
        if (known && known.length > 1) {
          setChoice({ target, paths: known });
          setChoiceOpen(true);
          return;
        }
        if (known?.[0] && ((await openExpected(known[0], target, signal)) || signal.aborted)) return;
        const existing = await findExisting(connectionId, target.candidates, providers, signal);
        if (signal.aborted) return;
        if (existing) return openFound(existing, target, signal);
        if (!target.name) return report(t("viewer.links.missing", { name: target.label }));
        const linked = await noteIndexClient.query("find-linked", { connectionId, path, target: target.name, missing: known?.[0] });
        if (signal.aborted) return;
        if (linked?.status === "found") {
          const [only, ...others] = linked.paths;
          if (only && others.length === 0) return openFound({ path: only, type: FileType.FILE }, target, signal);
          setChoice({ target, paths: linked.paths });
          setChoiceOpen(true);
        } else if (linked?.status === "none") {
          report(t(linked.vault ? "viewer.links.notInVault" : "viewer.links.noVault", { name: target.label }));
        } else if (linked?.problem === "platform-unsupported") {
          report(t("viewer.links.platformUnsupported", { name: target.label }));
        } else if (linked?.problem === "companion-update") {
          report(t("viewer.links.companionUpdate", { name: target.label }));
        } else report(t("viewer.links.searchFailed", { name: target.label }));
      };
      setPendingLabel(target.label);
      run()
        .catch((error: unknown) => {
          if (signal.aborted) return;
          logger.warn("A linked file could not be opened.", { error, connectionId }, LOG_COMPONENT);
          report(classifyFileFailure(error, target.label).message);
        })
        .finally(() => {
          if (request.current === controller) setPendingLabel(null);
        });
    },
    [connectionId, openExpected, openFound, path, providers, report, t]
  );

  const loadImage = useMemo(() => {
    const limit = createLimiter(PARALLEL_IMAGES);
    const read = async (imagePath: string, signal: AbortSignal) => {
      const item = virtualSource ? virtualItemHandle(virtualSource.location, imagePath) : physicalItemHandle(connectionId, imagePath);
      return readContent(item, { kind: "image", viewportWidth: window.innerWidth }, { signal }, providers);
    };
    return (target: DocumentTarget, signal: AbortSignal) =>
      limit(async () => {
        signal.throwIfAborted();
        // An image with a relative path has only one meaning. A name can be anywhere in the vault.
        const name = virtualSource ? null : target.name;
        const known = name
          ? (await noteIndexClient.query("find-known", { connectionId, path, target: name, candidates: target.candidates }))?.[0]
          : undefined;
        for (const candidate of new Set(known ? [known, ...target.candidates] : target.candidates)) {
          // A note with the name of the image is not the image.
          if (!getFileTypeByExtension(candidate)?.mimeTypes[0]?.startsWith("image/")) continue;
          try {
            return await read(candidate, signal);
          } catch (error) {
            if (signal.aborted || virtualSource || classifyFileFailure(error, candidate).kind !== "missing") throw error;
          }
        }
        const linked = name ? await noteIndexClient.query("find-linked", { connectionId, path, target: name, missing: known }) : null;
        const found = linked?.status === "found" ? linked.paths[0] : undefined;
        if (!found) throw new Error("The image does not exist");
        return read(found, signal);
      });
  }, [connectionId, path, providers, virtualSource]);

  const links = useMemo<DocumentLinks>(
    () => ({ documentPath: path, canOpen: virtualSource === undefined, open, openHeading, loadImage }),
    [loadImage, open, openHeading, path, virtualSource]
  );

  const choose = (chosen: string) => {
    if (!choice) return;
    setChoiceOpen(false);
    const controller = new AbortController();
    request.current = controller;
    setPendingLabel(choice.target.label);
    openFound({ path: chosen, type: FileType.FILE }, choice.target, controller.signal)
      .catch((error: unknown) => {
        if (!controller.signal.aborted) report(classifyFileFailure(error, chosen).message);
      })
      .finally(() => {
        if (request.current === controller) setPendingLabel(null);
      });
  };

  return {
    links,
    problem,
    pendingLabel,
    dialog: (
      <ResponsiveDialogShell
        open={choiceOpen}
        onClose={() => setChoiceOpen(false)}
        container={viewerFullscreenContainer}
        title={t("viewer.links.chooseTitle")}
        description={t("viewer.links.chooseDescription", { name: choice?.target.label ?? "" })}
        maxWidth="sm"
        actions={
          <Button onClick={() => setChoiceOpen(false)} variant="outlined" sx={settingsUtilityButtonSx}>
            {t("common.actions.cancel")}
          </Button>
        }
      >
        <List disablePadding>
          {choice?.paths.map((candidate, index) => (
            <ListItemButton key={candidate} autoFocus={index === 0} onClick={() => choose(candidate)}>
              <ListItemText primary={candidate} sx={{ overflowWrap: "anywhere" }} />
            </ListItemButton>
          ))}
        </List>
      </ResponsiveDialogShell>
    ),
  };
}
