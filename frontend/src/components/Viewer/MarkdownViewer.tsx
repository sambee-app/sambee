import { Keyboard, PlaylistAdd, Refresh } from "@mui/icons-material";
import { Alert, Box, Button, CircularProgress, Dialog, GlobalStyles, useMediaQuery, useTheme } from "@mui/material";
import type { Root as MarkdownRoot } from "mdast";
import {
  createRef,
  type ErrorInfo,
  type ForwardRefExoticComponent,
  memo,
  type RefAttributes,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { noteIndexClient } from "../../bases/noteIndexClient";
import { toRelativePath } from "../../bases/notes/noteParser";
import { remarkWikiLinks, WIKI_HEADING_ATTRIBUTE, WIKI_TARGET_ATTRIBUTE } from "../../bases/notes/wikiLinks";
import {
  BROWSER_SHORTCUTS,
  CODEMIRROR_EDITOR_SHORTCUTS,
  COMMON_SHORTCUTS,
  MARKDOWN_EDITOR_SHORTCUTS,
  VIEWER_SHORTCUTS,
} from "../../config/keyboardShortcuts";
import { checkIsTransientError, getTransientErrorMessage, useApiRetry } from "../../hooks/useApiRetry";
import { useKeyboardShortcuts, withShortcut } from "../../hooks/useKeyboardShortcuts";
import { useRoutedViewerEditing } from "../../hooks/useRoutedViewerEditing";
import { useViewerDocumentTitle } from "../../hooks/useViewerDocumentTitle";
import { useViewerSharing } from "../../hooks/useViewerSharing";
import {
  beginViewerTextEdit,
  type ContentEditSession,
  readViewerContent,
  readVirtualContent,
  useContentProviderRegistry,
} from "../../pages/FileBrowser/contentProviders";
import { useTextEditorWordWrapPreference } from "../../pages/FileBrowser/preferences";
import { clearDraft, type DraftSnapshot, loadDraft, registerDraftSnapshot, saveDraft } from "../../services/draftRecovery";
import { publishMissingPhysicalFile } from "../../services/fileRecoveryEvents";
import type { FileRevision } from "../../services/fileRevision";
import { error as logError, info as logInfo } from "../../services/logger";
import { ExpiredEditLockError } from "../../services/storageContracts";
import { useSambeeTheme } from "../../theme";
import { getSearchHighlightColors } from "../../theme/commonStyles";
import { getSyntaxVariables } from "../../theme/syntaxStyles";
import {
  CODEMIRROR_EDITOR_CONTENT_PADDING,
  CODEMIRROR_EDITOR_HORIZONTAL_INSET_CSS_VARIABLE,
  getMarkdownContentStyles,
  getMarkdownTableSurfaceColors,
  getViewerColors,
  MARKDOWN_VIEWER_PRINT_STYLES,
} from "../../theme/viewerStyles";
import { isApiError } from "../../types";
import { classifyFileFailure, getApiErrorMessage } from "../../utils/apiErrors";
import { openExternalUrl } from "../../utils/externalLinks";
import type { ViewerComponentProps } from "../../utils/FileTypeRegistry";
import { blurActiveToolbarControl } from "../../utils/keyboardUtils";
import { rehypeMarkdownHeadingLinks } from "../../utils/markdownHeadingLinks";
import { remarkPreparedMarkdownTree } from "../../utils/markdownPreparedTree";
import {
  recordMarkdownPreparation,
  rehypeMeasureMarkdownPreparation,
  remarkCollectMarkdownCodeBlocks,
  remarkMeasureMarkdownPreparation,
} from "../../utils/markdownSyntax";
import { publishMarkdownSyntax } from "../../utils/markdownSyntaxPublication";
import { prepareMarkdownSyntax } from "../../utils/markdownSyntaxWorker";
import { createShareFile, supportsNativeShare } from "../../utils/nativeShare";
import { remarkMarkdownSyntax } from "../../utils/remarkMarkdownSyntax";
import type { CodeBlockRequest } from "../../utils/syntaxHighlighting";
import { createViewportDomTextSearch } from "../../utils/viewportDomTextSearch";
import { ResponsiveDialogShell } from "../Dialog/ResponsiveDialogShell";
import { KeyboardShortcutsHelp } from "../KeyboardShortcutsHelp";
import { settingsUtilityButtonSx } from "../Settings/settingsButtonStyles";
import { CodeMirrorFindReplacePopover } from "./CodeMirrorFindReplacePopover";
import { DocumentImage } from "./DocumentImage";
import { DocumentLink } from "./DocumentLink";
import { findHeading } from "./documentLinks";
import { scheduleRetriableFocusRestore } from "./focusRestoration";
import { loadMarkdownRichEditor } from "./loadMarkdownRichEditor";
import MarkdownEditorErrorBoundary from "./MarkdownEditorErrorBoundary";
import type { MarkdownRichEditorHandle, MarkdownRichEditorProps, MarkdownRichEditorSearchState } from "./MarkdownRichEditor";
import { emitMarkdownDebugTrace } from "./markdownDebugTrace";
import { type MarkdownDocument, prepareMarkdownDocument, readMarkdownDocument, readMarkdownSource } from "./markdownDocument";
import {
  MARKDOWN_EDITOR_AUTOFOCUS_RETRY_DELAYS_MS,
  MARKDOWN_VIEWER_CONTENT_AUTOFOCUS_DELAY_MS,
  MARKDOWN_VIEWER_ENTER_EDIT_FOCUS_DELAYS_MS,
  MARKDOWN_VIEWER_RESTORE_FOCUS_DELAYS_MS,
  MARKDOWN_VIEWER_UNSAVED_DIALOG_AUTOFOCUS_DELAYS_MS,
  MARKDOWN_VIEWER_UNSAVED_DIALOG_RESTORE_FOCUS_DELAY_MS,
} from "./markdownEditorConstants";
import { areMarkdownSearchStatesEqual } from "./markdownSearchState";
import { normalizeMarkdownTableCellLineBreaks, remarkRenderMarkdownTableCellLineBreaks } from "./markdownTableCellLineBreaks";
import { NotePropertiesList } from "./NotePropertiesList";
import { PROGRESSIVE_MARKDOWN_MIN_UNITS, ProgressiveMarkdown } from "./ProgressiveMarkdown";
import { RecoveredDraftDialog } from "./RecoveredDraftDialog";
import { saveUnlessChanged } from "./saveUnlessChanged";
import { useCodeMirrorFindReplaceCommands } from "./useCodeMirrorFindReplaceCommands";
import { DocumentLinksContext, useDocumentLinks } from "./useDocumentLinks";
import { useMarkdownEditSession } from "./useMarkdownEditSession";
import { useNoteCommands } from "./useNoteCommands";
import { useNoteSuggestions } from "./useNoteSuggestions";
import { useOutsideFileChanges } from "./useOutsideFileChanges";
import { useViewerDeleteAction } from "./useViewerDeleteAction";
import { ViewerCommandPalette } from "./ViewerCommandPalette";
import { VIEWER_SEARCH_INPUT_ATTRIBUTE, ViewerControls, ViewerFilenameBadge, type ViewerToolbarAction } from "./ViewerControls";
import {
  useViewerLockNotice,
  useViewerOperationError,
  VIEWER_EDIT_HEARTBEAT_FAILURE_THRESHOLD,
  VIEWER_EDIT_HEARTBEAT_MS,
  VIEWER_LOCK_NOTICE_DURATION_MS,
  type ViewerNotice,
  ViewerNotifications,
  ViewerProgress,
  type ViewerReadOnlyReason,
} from "./ViewerNotifications";
import { downloadViewerBlob } from "./viewerContent";
import { viewerFullscreenContainer } from "./viewerSurfaces";
import {
  createEditToolbarAction,
  createPrintToolbarAction,
  createSaveToolbarAction,
  createViewerShareActions,
} from "./viewerToolbarActions";

const MARKDOWN_SEARCH_ROOT_SELECTOR = '[data-markdown-search-root="true"]';
const MARKDOWN_HASH_PREFIX = "#";
const MARKDOWN_SUPPORTED_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);
const MARKDOWN_VIEWER_EDIT_FOCUS_RETRY_DELAYS_MS = [
  ...MARKDOWN_VIEWER_ENTER_EDIT_FOCUS_DELAYS_MS,
  ...MARKDOWN_EDITOR_AUTOFOCUS_RETRY_DELAYS_MS,
];

type MarkdownRichEditorComponent = ForwardRefExoticComponent<MarkdownRichEditorProps & RefAttributes<MarkdownRichEditorHandle>>;

interface MarkdownPreviewGeneration {
  id: number;
  source: string;
  tree?: MarkdownRoot;
  requests: RefObject<readonly CodeBlockRequest[] | null>;
}

const MarkdownPreview = memo(function MarkdownPreview({
  generation,
  onExternalLink,
  onPending,
  onReady,
  onFailure,
}: {
  generation: MarkdownPreviewGeneration;
  onExternalLink: () => void;
  onPending: (generation: MarkdownPreviewGeneration) => void;
  onReady: (generation: MarkdownPreviewGeneration) => void;
  onFailure: (generation: MarkdownPreviewGeneration, error: unknown) => void;
}) {
  const content = generation.source;
  const preparation = useMemo(() => ({ source: content, hastReady: 0, requests: [] as CodeBlockRequest[] }), [content]);
  useLayoutEffect(() => {
    generation.requests.current = preparation.requests;
    if (preparation.source === content && preparation.hastReady)
      recordMarkdownPreparation("hast-ready-to-layout-effect", preparation.hastReady);
  }, [content, generation, preparation]);
  return (
    <ProgressiveMarkdown
      onPending={() => onPending(generation)}
      onReady={() => onReady(generation)}
      onFailure={(error) => onFailure(generation, error)}
      remarkPlugins={[
        remarkMarkdownSyntax,
        remarkMeasureMarkdownPreparation,
        [remarkPreparedMarkdownTree, generation.tree],
        [
          remarkCollectMarkdownCodeBlocks,
          (requests: CodeBlockRequest[]) => {
            preparation.requests = requests;
          },
        ],
        remarkRenderMarkdownTableCellLineBreaks,
        remarkWikiLinks,
      ]}
      rehypePlugins={[
        rehypeMarkdownHeadingLinks,
        [
          rehypeMeasureMarkdownPreparation,
          () => {
            preparation.hastReady = performance.now();
          },
        ],
      ]}
      components={{
        img: ({ node: _node, src, ...props }) => (
          <DocumentImage
            {...props}
            src={typeof src === "string" ? src : undefined}
            wikiName={getWikiAttribute(props, WIKI_TARGET_ATTRIBUTE)}
          />
        ),
        a: ({ href, node: _node, ...props }) => {
          const wikiName = getWikiAttribute(props, WIKI_TARGET_ATTRIBUTE);
          if (wikiName !== undefined) {
            return (
              <DocumentLink link={{ target: wikiName, heading: getWikiAttribute(props, WIKI_HEADING_ATTRIBUTE) ?? null }}>
                {props.children}
              </DocumentLink>
            );
          }
          if (typeof href !== "string") return <a {...props} />;
          if (toRelativePath(href)) return <DocumentLink link={href}>{props.children}</DocumentLink>;
          const resolvedHref = resolveMarkdownLinkHref(href);
          if (!resolvedHref) return <span>{props.children}</span>;
          const opensNewTab = !resolvedHref.startsWith(MARKDOWN_HASH_PREFIX);
          return (
            <a
              {...props}
              href={resolvedHref}
              rel={opensNewTab ? "noopener noreferrer" : undefined}
              target={opensNewTab ? "_blank" : undefined}
              onClick={
                opensNewTab
                  ? (event) => {
                      event.preventDefault();
                      openExternalUrl(resolvedHref);
                      onExternalLink();
                    }
                  : undefined
              }
            />
          );
        },
      }}
    >
      {content}
    </ProgressiveMarkdown>
  );
});

/** The wiki link plugin adds these attributes. The types of the renderer do not contain them. */
function getWikiAttribute(props: object, name: string): string | undefined {
  const value: unknown = Reflect.get(props, name);
  return typeof value === "string" ? value : undefined;
}

function resolveMarkdownLinkHref(href: string): string | null {
  const trimmedHref = href.trim();

  if (!trimmedHref) {
    return null;
  }

  if (trimmedHref.startsWith(MARKDOWN_HASH_PREFIX)) {
    return trimmedHref;
  }

  try {
    const resolvedUrl = new URL(trimmedHref, window.location.href);
    return MARKDOWN_SUPPORTED_LINK_PROTOCOLS.has(resolvedUrl.protocol) ? resolvedUrl.toString() : null;
  } catch {
    return null;
  }
}

function isViewerSearchInputFocused(): boolean {
  return document.activeElement instanceof HTMLElement && document.activeElement.getAttribute(VIEWER_SEARCH_INPUT_ATTRIBUTE) === "true";
}

function isMarkdownEditorTextInputFocused(): boolean {
  const activeElement = document.activeElement;

  if (!(activeElement instanceof HTMLElement)) {
    return false;
  }

  if (!activeElement.closest(".sambee-markdown-editor")) {
    return false;
  }

  return activeElement.matches('textarea, [contenteditable="true"]');
}

function getEditorErrorMessage(error: unknown, fallbackMessage: string): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message;
  }

  return fallbackMessage;
}

function withOpacity(color: string, opacity: number): string {
  const normalizedOpacity = Math.max(0, Math.min(1, opacity));
  const hex = color.trim().replace(/^#/, "");

  if (/^[0-9a-fA-F]{3}$/.test(hex)) {
    const redHex = hex.slice(0, 1);
    const greenHex = hex.slice(1, 2);
    const blueHex = hex.slice(2, 3);
    const red = Number.parseInt(redHex + redHex, 16);
    const green = Number.parseInt(greenHex + greenHex, 16);
    const blue = Number.parseInt(blueHex + blueHex, 16);
    return `rgba(${red}, ${green}, ${blue}, ${normalizedOpacity})`;
  }

  if (/^[0-9a-fA-F]{6}$/.test(hex)) {
    const red = Number.parseInt(hex.slice(0, 2), 16);
    const green = Number.parseInt(hex.slice(2, 4), 16);
    const blue = Number.parseInt(hex.slice(4, 6), 16);
    return `rgba(${red}, ${green}, ${blue}, ${normalizedOpacity})`;
  }

  const rgbMatch = color.match(/rgba?\(([^)]+)\)/i);

  if (rgbMatch) {
    const channels = (rgbMatch[1] ?? "").split(",").map((value) => value.trim());
    const [red = "0", green = "0", blue = "0"] = channels;
    return `rgba(${red}, ${green}, ${blue}, ${normalizedOpacity})`;
  }

  return color;
}

type PendingUnsavedChangesAction = "cancel-edit" | "stay-edit" | "navigate";
type MarkdownSearchCloseReason = "escape" | "toggle";
type EditorModuleLoadState = "idle" | "loading" | "loaded" | "failed";

const DRAFT_SNAPSHOT_DEBOUNCE_MS = 250;

function preserveMarkdownEditorSelection(editorRef: React.RefObject<MarkdownRichEditorHandle | null>): void {
  editorRef.current?.preserveSelection();
}

/**
 * Markdown Viewer Component
 * Displays markdown files with syntax highlighting and GitHub-flavored markdown support.
 * Integrated with ViewerControls and keyboard shortcuts system.
 */
export const MarkdownViewer: React.FC<ViewerComponentProps> = ({
  connectionId,
  path,
  fileSize,
  fileModifiedAt,
  onClose,
  isReadOnly: connectionIsReadOnly = false,
  virtualSource,
  navigation,
  onDeleteRequest,
  deletePending = false,
  isTransitioning = false,
  isReplacement = false,
  initialNoteCommand,
  initialDocument,
}) => {
  const isReadOnly = connectionIsReadOnly || virtualSource !== undefined;
  const contentProviders = useContentProviderRegistry();
  const { t } = useTranslation();
  const [content, setContent] = useState<string>(initialDocument?.text ?? "");
  const [preparedPreview, setPreparedPreview] = useState<{ source: string; tree: MarkdownRoot } | null>(
    initialDocument?.tree ? { source: initialDocument.text, tree: initialDocument.tree } : null
  );
  // Strict Mode repeats the mount. During this time, use the loaded document again, and do not start an edit.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  /** The version of the file that `content` belongs to. */
  const fileRevision = useRef<FileRevision | null>(initialDocument?.revision ?? null);
  const [draftContent, setDraftContent] = useState<string>("");
  const [loading, setLoading] = useState(!initialDocument);
  const [error, setError] = useState<string | null>(null);
  const [contentLoadAttempt, setContentLoadAttempt] = useState(0);
  const [editError, setEditError, editErrorOccurrence] = useViewerOperationError();
  const [printError, setPrintError, printErrorOccurrence] = useViewerOperationError();
  const [shareRevision, setShareRevision] = useState(0);
  const [draftStorageWarning, setDraftStorageWarning] = useState<string | null>(null);
  const [normalizationPending, setNormalizationPending] = useState(false);
  const [recoveryDraft, setRecoveryDraft] = useState<DraftSnapshot | null>(null);
  const [isResumingRecoveryDraft, setIsResumingRecoveryDraft] = useState(false);
  const [resumedRecoveryDraft, setResumedRecoveryDraft] = useState(false);
  const [showViewerHelp, setShowViewerHelp] = useState(false);
  const [showEditorHelp, setShowEditorHelp] = useState(false);
  const [showCommands, setShowCommands] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [isAcquiring, setIsAcquiring] = useState(false);
  const [readOnlyReason, setReadOnlyReason] = useState<ViewerReadOnlyReason | null>(null);
  const [lockNoticeOccurrence, setLockNoticeOccurrence] = useState(0);
  const [heartbeatWarning, setHeartbeatWarning] = useState(false);
  const [conflict, setConflict] = useState<{
    serverContent: string;
    /** `null` if the editor contains the draft, possibly with edits that are newer than the failed save. */
    draftContent: string | null;
  } | null>(null);
  const acquisitionPending = useRef(false);
  const acquisitionAbort = useRef<AbortController | null>(null);
  const releasePromise = useRef<Promise<void> | null>(null);
  const editActivation = useRef(0);
  const pendingEditRecovery = useRef<{ session: ContentEditSession; activation: number } | null>(null);
  const [editSession, setEditSession] = useState<ContentEditSession | null>(null);
  const [viewerSearchText, setViewerSearchText] = useState("");
  const [editorSearchCaseSensitive, setEditorSearchCaseSensitive] = useState(false);
  const [editorSearchFocusTarget, setEditorSearchFocusTarget] = useState<"find" | "replace" | null>(null);
  const [editorSearchMode, setEditorSearchMode] = useState<"find" | "replace">("find");
  const [editorSearchRegexp, setEditorSearchRegexp] = useState(false);
  const [editorSearchReplaceText, setEditorSearchReplaceText] = useState("");
  const [editorSearchText, setEditorSearchText] = useState("");
  const [editorSearchWholeWord, setEditorSearchWholeWord] = useState(false);
  const [searchMatches, setSearchMatches] = useState(0);
  const [currentSearchMatch, setCurrentSearchMatch] = useState(0);
  const [searchPanelOpen, setSearchPanelOpen] = useState(false);
  const [editorSearchAutoNavigate, setEditorSearchAutoNavigate] = useState(true);
  const [editorBoundaryKey, setEditorBoundaryKey] = useState(0);
  const [editorFailed, setEditorFailed] = useState(false);
  const [editorLoadState, setEditorLoadState] = useState<EditorModuleLoadState>("idle");
  const [editorLoadError, setEditorLoadError] = useState<Error | null>(null);
  const [editorLoadNonce, setEditorLoadNonce] = useState(0);
  const [EditorComponent, setEditorComponent] = useState<MarkdownRichEditorComponent | null>(null);
  const [editorMounted, setEditorMounted] = useState(false);
  const [editorReady, setEditorReady] = useState(false);
  const [openingFromRetry, setOpeningFromRetry] = useState(false);
  const showPreview = !isEditing || (!editorReady && !editorLoadError && !editorFailed);
  const openingEditor = showPreview && (isAcquiring || (isEditing && readOnlyReason === null));
  const [pendingUnsavedChangesAction, setPendingUnsavedChangesAction] = useState<PendingUnsavedChangesAction | null>(null);
  const [wordWrapEnabled, setWordWrapEnabled] = useTextEditorWordWrapPreference(true);
  const [editorSearchState, setEditorSearchState] = useState<MarkdownRichEditorSearchState>({
    searchText: "",
    searchMatches: 0,
    currentMatch: 0,
    isSearchOpen: false,
    isSearchable: true,
    isValid: true,
    viewMode: "rich-text",
  });
  const contentRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<MarkdownRichEditorHandle | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const unsavedChangesCancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const editSessionRef = useRef<ContentEditSession | null>(null);
  const previewSearchRef = useRef<ReturnType<typeof createViewportDomTextSearch> | null>(null);
  const [previewSearchRevision, setPreviewSearchRevision] = useState(0);
  const previewGenerationCounter = useRef(0);
  const previewGeneration = useMemo<MarkdownPreviewGeneration>(
    () => ({
      id: ++previewGenerationCounter.current,
      source: content,
      tree: preparedPreview?.source === content ? preparedPreview.tree : undefined,
      requests: createRef<readonly CodeBlockRequest[]>(),
    }),
    [content, preparedPreview]
  );
  const previewRevision = `${previewGeneration.id}:plain`;
  const latestPreviewGeneration = useRef(previewGeneration);
  latestPreviewGeneration.current = previewGeneration;
  const [readyPreviewGeneration, setReadyPreviewGeneration] = useState<MarkdownPreviewGeneration | null>(null);
  const previewReady = content.length < PROGRESSIVE_MARKDOWN_MIN_UNITS || readyPreviewGeneration === previewGeneration;
  const handlePreviewPending = useCallback((generation: MarkdownPreviewGeneration) => {
    if (latestPreviewGeneration.current === generation) setReadyPreviewGeneration(null);
  }, []);
  const handlePreviewReady = useCallback((generation: MarkdownPreviewGeneration) => {
    if (latestPreviewGeneration.current === generation) setReadyPreviewGeneration(generation);
  }, []);
  const handlePreviewFailure = useCallback(
    (generation: MarkdownPreviewGeneration, failure: unknown) => {
      if (latestPreviewGeneration.current !== generation) return;
      logError("Unable to finish rendering Markdown; close and reopen the file to retry", { error: failure });
      setError(t("viewer.renderingFailed"));
    },
    [t]
  );
  useEffect(() => {
    if (!showPreview) setReadyPreviewGeneration(null);
  }, [showPreview]);
  const activeMatchRef = useRef(currentSearchMatch);
  activeMatchRef.current = currentSearchMatch;
  const lastPreviewSearch = useRef<{ generation: number; query: string } | null>(null);
  const editBaselineContentRef = useRef("");
  const isEditingRef = useRef(false);
  const fetchWithRetry = useApiRetry();

  const { currentTheme } = useSambeeTheme();
  const muiTheme = useTheme();
  const isMobile = useMediaQuery(muiTheme.breakpoints.down("sm"));
  const shareEnabled = isMobile && supportsNativeShare();
  const { viewerBg, toolbarBg, toolbarText, viewerText, linkColor, linkHoverColor } = getViewerColors(currentTheme, "markdown");
  const markdownTableSurfaceColors = getMarkdownTableSurfaceColors(muiTheme);
  const searchHighlightColors = useMemo(() => getSearchHighlightColors(muiTheme, currentTheme), [currentTheme, muiTheme]);
  const markdownEditorTheme = useMemo(
    () => ({
      activeLineBackground: muiTheme.palette.action.selected,
      borderColor: withOpacity(viewerText, muiTheme.palette.mode === "dark" ? 0.32 : 0.16),
      currentSearchMatchBackground: searchHighlightColors.currentMatch,
      isDarkMode: muiTheme.palette.mode === "dark",
      linkColor,
      otherSearchMatchBackground: searchHighlightColors.otherMatches,
      selectionBackground: withOpacity(linkColor, muiTheme.palette.mode === "dark" ? 0.3 : 0.18),
      surfaceBackground: viewerBg,
      tableAlternateRowBackground: markdownTableSurfaceColors.alternateRowBackground,
      tableBackground: markdownTableSurfaceColors.tableBackground,
      tableBorderColor: markdownTableSurfaceColors.border,
      tableHeaderBackground: markdownTableSurfaceColors.headerBackground,
      tableHeaderText: markdownTableSurfaceColors.headerText,
      textColor: viewerText,
    }),
    [
      linkColor,
      markdownTableSurfaceColors.alternateRowBackground,
      markdownTableSurfaceColors.border,
      markdownTableSurfaceColors.headerBackground,
      markdownTableSurfaceColors.headerText,
      markdownTableSurfaceColors.tableBackground,
      muiTheme.palette.action.selected,
      muiTheme.palette.mode,
      searchHighlightColors.currentMatch,
      searchHighlightColors.otherMatches,
      viewerBg,
      viewerText,
    ]
  );
  const currentSearchText = showPreview ? viewerSearchText : editorSearchText;
  const activeViewerSearchText = showPreview && searchPanelOpen ? viewerSearchText : "";

  // Extract filename from path
  const filename = path.split("/").pop() || path;
  const printDocument = useViewerDocumentTitle(filename);

  const focusViewerContent = useCallback(() => {
    if (!showPreview) {
      return;
    }

    contentRef.current?.focus({ preventScroll: true });
  }, [showPreview]);

  useEffect(() => {
    const viewport = contentRef.current;
    if (isEditing || loading || error || !viewport) return;
    let restore: (() => void) | undefined;
    let frame: number | undefined;
    const beforePrint = () => {
      if (frame !== undefined) cancelAnimationFrame(frame);
      const scroll = [viewport, ...viewport.querySelectorAll("pre, table")].map((element) => ({
        element,
        top: element.scrollTop,
        left: element.scrollLeft,
      }));
      const selection = window.getSelection();
      const ranges = selection ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange()) : [];
      const focus = document.activeElement;
      restore = () => {
        if (focus instanceof HTMLElement && focus.isConnected) focus.focus({ preventScroll: true });
        if (selection && ranges.every((range) => range.startContainer.isConnected && range.endContainer.isConnected)) {
          selection.removeAllRanges();
          for (const range of ranges) selection.addRange(range);
        }
        for (const { element, top, left } of scroll) {
          element.scrollTop = top;
          element.scrollLeft = left;
        }
      };
    };
    const afterPrint = () => {
      frame = requestAnimationFrame(() => {
        restore?.();
        restore = undefined;
        frame = undefined;
      });
    };
    window.addEventListener("beforeprint", beforePrint);
    window.addEventListener("afterprint", afterPrint);
    return () => {
      window.removeEventListener("beforeprint", beforePrint);
      window.removeEventListener("afterprint", afterPrint);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [error, isEditing, loading]);

  const restoreEditingFocus = useCallback(() => {
    if (!isEditing) {
      return;
    }

    return scheduleRetriableFocusRestore({
      delaysMs: MARKDOWN_VIEWER_RESTORE_FOCUS_DELAYS_MS,
      attemptRestore: () => {
        if (editorRef.current?.restorePreservedSelection() === true) {
          return true;
        }

        if (isMarkdownEditorTextInputFocused()) {
          return true;
        }

        editorRef.current?.focus();
        return isMarkdownEditorTextInputFocused();
      },
    });
  }, [isEditing]);

  const unsavedChangesDialogOpen = pendingUnsavedChangesAction !== null;
  const editBaselineContent = editBaselineContentRef.current;

  const setEditBaselineContent = useCallback((nextContent: string) => {
    editBaselineContentRef.current = nextContent;
  }, []);

  useEffect(() => {
    isEditingRef.current = isEditing;
  }, [isEditing]);

  const handleEditorSearchStateChange = useCallback((nextState: MarkdownRichEditorSearchState) => {
    setEditorSearchState((previousState) => (areMarkdownSearchStatesEqual(previousState, nextState) ? previousState : nextState));
  }, []);

  useEffect(() => {
    if (!isEditing) {
      return;
    }

    // Do not key this effect off editorLoadState. It sets that state itself,
    // and including it here causes the cleanup to cancel the in-flight load.
    if (EditorComponent) {
      return;
    }

    let cancelled = false;

    setEditorLoadState("loading");
    setEditorLoadError(null);

    void (async () => {
      try {
        const module = await loadMarkdownRichEditor();

        if (cancelled) {
          return;
        }

        setEditorComponent(() => module.default as MarkdownRichEditorComponent);
        setEditorLoadState("loaded");
      } catch (error) {
        if (cancelled) {
          return;
        }

        const resolvedError = error instanceof Error ? error : new Error(t("viewer.edit.editorLoadFailedReason"));
        setEditorLoadError(resolvedError);
        setEditorLoadState("failed");
        logError(
          "Markdown editor failed to load",
          {
            error,
            path,
            connectionId,
            nonce: editorLoadNonce,
          },
          "viewer",
          resolvedError
        );
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [EditorComponent, connectionId, editorLoadNonce, isEditing, path, t]);

  const canPreloadEditor = !isReadOnly && !loading && !error && previewReady;
  useEffect(() => {
    if (!canPreloadEditor || !window.requestIdleCallback) return;
    const request = window.requestIdleCallback(() => {
      loadMarkdownRichEditor().catch((error: unknown) => {
        logInfo("The editor was not loaded in advance. The next edit tries again.", { error }, "MarkdownViewer");
      });
    });
    return () => window.cancelIdleCallback(request);
  }, [canPreloadEditor]);

  const {
    beginBaselineSyncWindow,
    clearBaselineSyncWindow,
    clearPendingBaselineSync,
    handleEditorChange,
    handleEditorUserEdit,
    getEditGeneration,
    markEditSessionPristine,
    requestRestoreEditingFocus,
  } = useMarkdownEditSession({
    isEditing,
    isSaving,
    contentRef,
    hasPendingUnsavedChangesAction: unsavedChangesDialogOpen,
    restoreEditingFocus,
    setDraftContent,
    setEditBaselineContent,
  });

  // Load content for resource changes or explicit Retry.
  // Entering edit mode is a local UI transition and must not re-trigger loading,
  // otherwise the editor subtree is briefly replaced by the loading state.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Explicit Retry must read the same resource again.
  useEffect(() => {
    const abortController = new AbortController();

    const showDocument = ({ text, revision, tree }: MarkdownDocument) => {
      fileRevision.current = revision;
      setPreparedPreview(tree ? { source: text, tree } : null);
      setContent(text);
      if (!isEditingRef.current && !isReadOnly) {
        const recoveredDraft = loadDraft(connectionId, path, "markdown");
        setDraftContent(text);
        setEditBaselineContent(text);
        setResumedRecoveryDraft(false);
        setRecoveryDraft(recoveredDraft && recoveredDraft.content !== recoveredDraft.baseline ? recoveredDraft : null);
      }
    };

    const loadContent = async () => {
      let sourceLoaded = false;
      try {
        setLoading(true);
        setError(null);
        const source = await fetchWithRetry(
          () => readMarkdownSource(connectionId, path, { signal: abortController.signal, virtualSource }, contentProviders),
          {
            signal: abortController.signal,
            maxRetries: 1,
            retryDelay: 1000,
          }
        );
        sourceLoaded = true;
        const document = await prepareMarkdownDocument(source, abortController.signal);
        if (abortController.signal.aborted) return;
        showDocument(document);
      } catch (err) {
        if (abortController.signal.aborted) {
          return;
        }

        // Show "server busy" only for actual transient/network errors
        const errorMessage =
          !sourceLoaded && checkIsTransientError(err)
            ? getTransientErrorMessage()
            : getApiErrorMessage(err, "Failed to load markdown file", { includeOriginalMessage: true });

        setError(errorMessage);
        logError("Error loading markdown:", {
          error: err,
          path,
          connectionId,
          detail: isApiError(err) ? err.response?.data?.detail : undefined,
        });
      } finally {
        if (!abortController.signal.aborted) setLoading(false);
      }
    };

    if (initialDocument && !mounted) showDocument(initialDocument);
    else void loadContent();

    return () => {
      abortController.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectionId, contentProviders, fetchWithRetry, isReadOnly, path, setEditBaselineContent, virtualSource, contentLoadAttempt]);

  const snapshotDraft = useCallback(() => {
    if (!isEditingRef.current) {
      return;
    }

    try {
      const editor = editorRef.current;
      if (!editor) throw new Error("The Markdown editor is not mounted");
      const latestContent = editor.captureSnapshotSync().serialize();
      if (latestContent === editBaselineContentRef.current) {
        clearDraft(connectionId, path, "markdown");
        setDraftStorageWarning(null);
      } else {
        const result = saveDraft(connectionId, path, "markdown", editBaselineContentRef.current, latestContent);
        if (result.saved || result.reason === "no-user") {
          setDraftStorageWarning(null);
        } else {
          setDraftStorageWarning(
            result.reason === "too-large" ? t("viewer.edit.recovery.tooLargeWarning") : t("viewer.edit.recovery.storageUnavailableWarning")
          );
        }
      }
    } catch (error) {
      logError("Markdown recovery snapshot failed; keep the editor open and save the file", {
        error,
        connectionId,
        path,
      });
      if (editorRef.current) setDraftStorageWarning(t("viewer.edit.recovery.storageUnavailableWarning"));
    }
  }, [connectionId, path, t]);

  useEffect(() => {
    if (!isEditing || normalizationPending) return;
    // Without a delay, the editor does not contain a new text from the file yet.
    const delay = draftContent === editBaselineContentRef.current ? 0 : DRAFT_SNAPSHOT_DEBOUNCE_MS;
    const timeoutId = window.setTimeout(snapshotDraft, delay);
    return () => window.clearTimeout(timeoutId);
  }, [draftContent, isEditing, normalizationPending, snapshotDraft]);

  useEffect(() => {
    const unregister = registerDraftSnapshot(snapshotDraft);
    window.addEventListener("pagehide", snapshotDraft);
    return () => {
      unregister();
      window.removeEventListener("pagehide", snapshotDraft);
    };
  }, [snapshotDraft]);

  // Auto-focus the content when loaded so keyboard scrolling works
  useEffect(() => {
    if (loading || error || isEditing || !contentRef.current) {
      return;
    }

    // Small delay to ensure dialog transition is complete.
    const timeoutId = window.setTimeout(() => {
      if (isViewerSearchInputFocused() || (!isMobile && document.activeElement?.closest("button, a, [role='menuitem']"))) return;
      focusViewerContent();
    }, MARKDOWN_VIEWER_CONTENT_AUTOFOCUS_DELAY_MS);

    return () => {
      window.clearTimeout(timeoutId);
    };
  }, [error, focusViewerContent, isEditing, isMobile, loading]);

  useEffect(() => {
    if (showPreview) {
      return;
    }

    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [showPreview]);

  const handleNormalizationStateChange = useCallback(
    (pending: boolean, error?: Error) => {
      setNormalizationPending(pending);
      if (error) setEditError(error.message);
    },
    [setEditError]
  );
  const hasUnsavedChanges = isEditing && (normalizationPending || draftContent !== editBaselineContent);
  const unsavedChangesIndicator = hasUnsavedChanges ? (
    <Box
      component="span"
      role="status"
      aria-label={t("viewer.edit.unsavedIndicatorAria")}
      title={t("viewer.edit.unsavedIndicator")}
      sx={{
        width: isMobile ? 7 : 8,
        height: isMobile ? 7 : 8,
        borderRadius: "50%",
        backgroundColor: toolbarText,
        opacity: 1,
        flexShrink: 0,
        alignSelf: "flex-start",
        mt: "-0.26em",
      }}
    />
  ) : null;

  const readOnlyIndicator =
    isReadOnly || readOnlyReason !== null ? (
      <ViewerFilenameBadge label={t("settings.connectionDialog.accessMode.readOnlyLabel")} toolbarText={toolbarText} />
    ) : null;

  const filenameAdornment = (
    <Box sx={{ display: "flex", alignItems: "center", gap: isMobile ? 0.75 : 1 }}>
      {unsavedChangesIndicator}
      {readOnlyIndicator}
    </Box>
  );

  const releaseEditSession = useCallback((): Promise<void> => {
    if (releasePromise.current) return releasePromise.current;
    const session = editSessionRef.current;
    if (!session) {
      return Promise.resolve();
    }
    editSessionRef.current = null;
    const pending = session
      .release()
      .catch((err) => {
        logError("Failed to release markdown edit lock", { error: err, path, connectionId });
      })
      .finally(() => {
        setEditSession((current) => (current === session ? null : current));
        releasePromise.current = null;
      });
    releasePromise.current = pending;
    return pending;
  }, [connectionId, path]);

  const invalidateEditSession = useCallback(
    (session: ContentEditSession | null, reason: "lost" | "permission-denied" | "locked" | "unavailable"): Promise<void> | undefined => {
      if (!session) return;
      const recovery = pendingEditRecovery.current;
      const activation = editActivation.current;
      if (editSessionRef.current !== session) {
        // An in-flight Save can report a terminal failure after the heartbeat releases its session.
        if (reason === "lost" || recovery?.session !== session || recovery.activation !== activation) return;
      }
      pendingEditRecovery.current = reason === "lost" ? { session, activation } : null;
      setReadOnlyReason(reason);
      return releaseEditSession();
    },
    [releaseEditSession]
  );

  useEffect(() => {
    if (!isEditing || !editSession) {
      return;
    }

    let active = true;
    let pending = false;
    let consecutiveFailures = 0;
    const intervalId = window.setInterval(() => {
      if (!active || pending) return;
      pending = true;
      void editSession
        .heartbeat()
        .then(() => {
          consecutiveFailures = 0;
          if (active) setHeartbeatWarning(false);
        })
        .catch((err) => {
          if (!active || editSessionRef.current !== editSession) return;
          if (err instanceof ExpiredEditLockError || (isApiError(err) && err.response?.status === 403)) {
            snapshotDraft();
            void invalidateEditSession(editSession, err instanceof ExpiredEditLockError ? "lost" : "permission-denied");
          } else {
            consecutiveFailures += 1;
            setHeartbeatWarning(consecutiveFailures >= VIEWER_EDIT_HEARTBEAT_FAILURE_THRESHOLD);
          }
          logError("Failed to refresh markdown edit lock", { error: err, path, connectionId });
        })
        .finally(() => {
          pending = false;
        });
    }, VIEWER_EDIT_HEARTBEAT_MS);

    return () => {
      active = false;
      window.clearInterval(intervalId);
    };
  }, [connectionId, editSession, invalidateEditSession, isEditing, path, snapshotDraft]);

  useEffect(() => {
    return () => {
      editActivation.current += 1;
      acquisitionAbort.current?.abort();
      if (editSessionRef.current) {
        void editSessionRef.current.release().catch((err) => {
          logError("Failed to release markdown edit lock during cleanup", { error: err, path, connectionId });
        });
      }
    };
  }, [connectionId, path]);

  // Download handler
  const handleDownload = useCallback(
    async (_event?: KeyboardEvent) => {
      try {
        if (virtualSource) {
          downloadViewerBlob(await readVirtualContent(virtualSource, path, { download: true }, contentProviders), filename);
          return;
        }
        downloadViewerBlob(await readViewerContent(connectionId, path, { kind: "raw" }, { download: true }, contentProviders), filename);
      } catch (err) {
        logError("Failed to download file", { error: err, path, connectionId });
      }
    },
    [connectionId, contentProviders, path, filename, virtualSource]
  );

  const loadShareFile = useCallback(
    (signal: AbortSignal) =>
      readViewerContent(connectionId, path, { kind: "raw" }, { signal, virtualSource }, contentProviders).then((blob) =>
        createShareFile(blob, filename)
      ),
    [connectionId, contentProviders, filename, path, virtualSource]
  );
  const nativeSharing = useViewerSharing({
    entryPoint: "markdown",
    identity: `${connectionId}:${path}:${fileModifiedAt}:${shareRevision}`,
    enabled: shareEnabled && !loading && !isSaving && !error,
    loadFile: loadShareFile,
  });

  useEffect(() => {
    const requests = previewGeneration.requests.current;
    if (isEditing || loading || !previewReady || error || !requests?.length) return;
    const controller = new AbortController();
    let dispose: (() => void) | undefined;
    void prepareMarkdownSyntax(requests, controller.signal)
      .then((results) => {
        if (controller.signal.aborted || latestPreviewGeneration.current !== previewGeneration) return;
        const viewport = contentRef.current;
        const root = viewport?.querySelector<HTMLElement>(MARKDOWN_SEARCH_ROOT_SELECTOR);
        if (viewport && root) {
          dispose = publishMarkdownSyntax(root, viewport, { requests, results }, controller.signal);
        }
      })
      .catch((failure: unknown) => {
        if (!controller.signal.aborted)
          logError(
            "Markdown syntax preparation failed; retaining plain text",
            { operation: "prepare" },
            "MarkdownViewer",
            failure instanceof Error ? failure : undefined
          );
      });
    return () => {
      controller.abort();
      dispose?.();
    };
  }, [error, isEditing, loading, previewGeneration, previewReady]);

  useLayoutEffect(() => {
    const viewport = contentRef.current;
    const markdownRoot = viewport?.querySelector(MARKDOWN_SEARCH_ROOT_SELECTOR);
    if (!showPreview || loading || !previewReady || error || !viewport || !(markdownRoot instanceof HTMLElement)) return;
    if (markdownRoot?.getAttribute("data-markdown-preview-revision") !== previewRevision) return;
    const search = createViewportDomTextSearch(markdownRoot, viewport, () => setPreviewSearchRevision((revision) => revision + 1));
    previewSearchRef.current = search;
    if (!search.supported) {
      logInfo(
        "Preview search highlighting is unavailable in this browser; counts and navigation remain available. Use a browser supporting CSS Highlights for visible matches."
      );
    }
    return () => {
      search.dispose();
      if (previewSearchRef.current === search) previewSearchRef.current = null;
    };
  }, [error, loading, previewRevision, previewReady, showPreview]);

  useLayoutEffect(() => {
    const search = previewSearchRef.current;
    if (!showPreview || !activeViewerSearchText.trim() || loading || !previewReady || error) {
      search?.setQuery("", previewSearchRevision);
      setSearchMatches(0);
      setCurrentSearchMatch(0);
      return;
    }

    if (!search) {
      setSearchMatches(0);
      setCurrentSearchMatch(0);
      return;
    }

    const count = search.setQuery(activeViewerSearchText, previewSearchRevision);
    const unchangedSearch =
      lastPreviewSearch.current?.generation === previewGeneration.id && lastPreviewSearch.current.query === activeViewerSearchText;
    const initialMatch = count > 0 ? (unchangedSearch ? Math.max(1, Math.min(activeMatchRef.current, count)) : 1) : 0;
    lastPreviewSearch.current = { generation: previewGeneration.id, query: activeViewerSearchText };
    setSearchMatches(count);
    setCurrentSearchMatch(initialMatch);
    search.activate(initialMatch, !unchangedSearch);
  }, [activeViewerSearchText, error, loading, previewGeneration.id, previewReady, previewSearchRevision, showPreview]);

  useEffect(() => {
    previewSearchRef.current?.activate(currentSearchMatch);
  }, [currentSearchMatch]);

  useEffect(() => {
    if (!isEditing || !editorFailed) {
      return;
    }

    setSearchMatches(0);
    setCurrentSearchMatch(0);
  }, [editorFailed, isEditing]);

  useEffect(() => {
    if (showPreview) {
      return;
    }

    setSearchMatches(editorSearchState.searchMatches);
    setCurrentSearchMatch(editorSearchState.currentMatch);

    if (searchPanelOpen && !editorSearchState.isSearchable) {
      setSearchPanelOpen(false);
    }
  }, [editorSearchState.currentMatch, editorSearchState.isSearchable, editorSearchState.searchMatches, searchPanelOpen, showPreview]);

  const cancelEditAcquisition = useCallback(() => {
    editActivation.current += 1;
    acquisitionAbort.current?.abort();
  }, []);

  const exitEditMode = useCallback(
    async (nextContent = content) => {
      cancelEditAcquisition();
      clearPendingBaselineSync();
      clearBaselineSyncWindow();
      // The editor closes immediately. A new edit session waits for the release.
      void releaseEditSession();
      if (searchPanelOpen && !showPreview) {
        setViewerSearchText(editorSearchText);
      } else if (!searchPanelOpen) {
        setViewerSearchText("");
      }
      setDraftContent(nextContent);
      setEditBaselineContent(nextContent);
      markEditSessionPristine();
      setEditError(null);
      setReadOnlyReason(null);
      setHeartbeatWarning(false);
      setConflict(null);
      setDraftStorageWarning(null);
      setEditorLoadError(null);
      setEditorFailed(false);
      setEditorMounted(false);
      setEditorReady(false);
      setEditorBoundaryKey((previousKey) => previousKey + 1);
      setIsEditing(false);
      setPendingUnsavedChangesAction(null);
    },
    [
      clearBaselineSyncWindow,
      cancelEditAcquisition,
      clearPendingBaselineSync,
      content,
      editorSearchText,
      markEditSessionPristine,
      releaseEditSession,
      searchPanelOpen,
      showPreview,
      setEditBaselineContent,
      setEditError,
    ]
  );

  const closeViewer = useCallback(async () => {
    clearPendingBaselineSync();
    clearBaselineSyncWindow();
    void releaseEditSession();
    setPendingUnsavedChangesAction(null);
    onClose();
  }, [clearBaselineSyncWindow, clearPendingBaselineSync, onClose, releaseEditSession]);

  const readDocument = useCallback(
    (signal: AbortSignal) => readMarkdownDocument(connectionId, path, { signal, virtualSource }, contentProviders),
    [connectionId, contentProviders, path, virtualSource]
  );

  const handleEnterEditMode = useCallback(
    async (initialDraft?: string, { preserveEditError = false } = {}): Promise<boolean> => {
      if (editSessionRef.current || acquisitionPending.current) return Boolean(editSessionRef.current);
      if (deletePending || isReadOnly || loading || (!isEditing && !previewReady) || error || isSaving || isTransitioning) {
        return false;
      }

      if (!preserveEditError) setEditError(null);
      setEditorLoadError(null);
      const activation = ++editActivation.current;
      acquisitionPending.current = true;
      setOpeningFromRetry(readOnlyReason === "locked" || readOnlyReason === "unavailable" || readOnlyReason === "lost");
      setIsAcquiring(true);
      const abortController = new AbortController();
      acquisitionAbort.current = abortController;
      let acquiredSession: ContentEditSession | null = null;

      try {
        await releasePromise.current;
        if (activation !== editActivation.current) return false;
        const editor = isEditing ? editorRef.current : null;
        let retainedDraft = isEditing ? draftContent : (initialDraft ?? content);
        if (editor) {
          try {
            retainedDraft = (await editor.captureSnapshot(abortController.signal)).serialize();
          } catch (error) {
            if (activation !== editActivation.current) return false;
            setLockNoticeOccurrence((previous) => previous + 1);
            logError("Could not prepare the Markdown draft for edit lock recovery; retry editing", { error, connectionId, path });
            return false;
          }
          if (activation !== editActivation.current) return false;
        }
        const editResult = await beginViewerTextEdit(connectionId, path, contentProviders);
        if (activation !== editActivation.current) {
          if (editResult.kind === "acquired") await editResult.session.release();
          return false;
        }
        if (editResult.kind !== "acquired") {
          setReadOnlyReason(editResult.kind);
          setLockNoticeOccurrence((previous) => previous + 1);
          if (initialDraft !== undefined) setEditError(t(`viewer.text.readOnlyReasons.${editResult.kind}`));
          return false;
        }
        acquiredSession = editResult.session;
        let freshContent = content;
        let freshRevision = editResult.session.revision;
        // Other programs can change the file while it is open here.
        if (freshRevision === null || freshRevision !== fileRevision.current) {
          const fresh = await readDocument(abortController.signal);
          freshContent = fresh.text;
          freshRevision = fresh.revision ?? freshRevision;
        }
        if (activation !== editActivation.current) {
          await editResult.session.release();
          acquiredSession = null;
          return false;
        }
        editSessionRef.current = editResult.session;
        setEditSession(editResult.session);
        fileRevision.current = freshRevision;

        const savedFileChanged = freshContent !== content;
        const draftChanged = retainedDraft !== editBaselineContentRef.current;
        const needsConflictDecision = isEditing && savedFileChanged && draftChanged && retainedDraft !== freshContent;
        setReadOnlyReason(needsConflictDecision ? "conflict" : null);
        setHeartbeatWarning(false);
        setConflict(needsConflictDecision ? { serverContent: freshContent, draftContent: retainedDraft } : null);
        if (isEditing) {
          setContent(freshContent);
          if (savedFileChanged && !draftChanged) setDraftContent(freshContent);
          if (!needsConflictDecision) setEditBaselineContent(freshContent);
          if (retainedDraft === freshContent) {
            clearDraft(connectionId, path, "markdown");
            setDraftStorageWarning(null);
          }
          return true;
        }
        setContent(freshContent);
        setDraftContent(normalizeMarkdownTableCellLineBreaks(initialDraft ?? freshContent));
        setEditBaselineContent(freshContent);
        setEditorSearchAutoNavigate(true);
        clearPendingBaselineSync();
        beginBaselineSyncWindow();
        markEditSessionPristine();
        setEditorLoadState((previousState) => {
          if (EditorComponent) {
            return "loaded";
          }

          return previousState === "failed" ? "idle" : previousState;
        });
        setEditorFailed(false);
        setEditorMounted(false);
        setEditorReady(false);
        setEditorBoundaryKey((previousKey) => previousKey + 1);
        setIsEditing(true);
        navigation?.onModeChange("edit");
        return true;
      } catch (err) {
        if (acquiredSession) {
          if (editSessionRef.current === acquiredSession) {
            editSessionRef.current = null;
            setEditSession(null);
          }
          await acquiredSession
            .release()
            .catch((releaseError) => logError("Failed to release unused markdown edit lock", { error: releaseError, connectionId, path }));
        }
        if (activation !== editActivation.current) return false;
        setReadOnlyReason(isApiError(err) && err.response?.status === 403 ? "permission-denied" : "unavailable");
        const message = getApiErrorMessage(err, t("viewer.text.lockFailedReason"), { includeOriginalMessage: true });
        setEditError(t("viewer.text.lockFailed", { message }));
        logError("Failed to enter markdown edit mode", { error: err, path, connectionId });
        return false;
      } finally {
        if (acquisitionAbort.current === abortController) acquisitionAbort.current = null;
        acquisitionPending.current = false;
        setIsAcquiring(false);
      }
    },
    [
      beginBaselineSyncWindow,
      clearPendingBaselineSync,
      connectionId,
      contentProviders,
      content,
      deletePending,
      draftContent,
      isEditing,
      isSaving,
      isTransitioning,
      EditorComponent,
      error,
      isReadOnly,
      loading,
      previewReady,
      markEditSessionPristine,
      path,
      readDocument,
      readOnlyReason,
      setEditBaselineContent,
      t,
      navigation,
      setEditError,
    ]
  );

  const handleResumeRecoveryDraft = useCallback(() => {
    const recoveredDraft = recoveryDraft;
    if (!recoveredDraft || isResumingRecoveryDraft) {
      return;
    }

    setIsResumingRecoveryDraft(true);
    void handleEnterEditMode(recoveredDraft.content)
      .then((enteredEditMode) => {
        if (enteredEditMode) {
          setRecoveryDraft(null);
          setResumedRecoveryDraft(true);
        }
      })
      .finally(() => setIsResumingRecoveryDraft(false));
  }, [handleEnterEditMode, isResumingRecoveryDraft, recoveryDraft]);

  const routedEditing = useRoutedViewerEditing({
    navigation,
    isEditing,
    isSaving,
    isAcquiring,
    loading: !mounted || loading || deletePending || (!isEditing && !previewReady),
    dirty: hasUnsavedChanges,
    enterEdit: handleEnterEditMode,
    exitEdit: exitEditMode,
    cancelAcquisition: cancelEditAcquisition,
    requestUnsavedChanges: () => {
      preserveMarkdownEditorSelection(editorRef);
      setPendingUnsavedChangesAction("navigate");
    },
  });

  const saveAvailable =
    isEditing &&
    editorMounted &&
    editorLoadState === "loaded" &&
    !editorLoadError &&
    !editorFailed &&
    editSession !== null &&
    !isReadOnly &&
    readOnlyReason === null &&
    !isAcquiring &&
    !isSaving &&
    !isTransitioning &&
    !routedEditing.isExiting;
  const canSave = editorReady && saveAvailable;

  useLayoutEffect(() => {
    if (editorReady || !saveAvailable) return;

    // Commit the first writable editor and enabled Save together. Later lock loss must not bring back the preview.
    setEditorSearchText(searchPanelOpen ? viewerSearchText : "");
    if (searchPanelOpen) setEditorSearchFocusTarget("find");
    setEditorReady(true);
  }, [editorReady, saveAvailable, searchPanelOpen, viewerSearchText]);

  useEffect(() => {
    const recovery = pendingEditRecovery.current;
    if (editSession || isSaving || !recovery) return;
    const { activation } = recovery;
    pendingEditRecovery.current = null;
    if (activation !== editActivation.current || !isEditing || readOnlyReason !== "lost") return;
    if (conflict || pendingUnsavedChangesAction || routedEditing.isExiting || navigation?.mode === "view") return;
    void handleEnterEditMode(undefined, { preserveEditError: true });
  }, [
    conflict,
    editSession,
    handleEnterEditMode,
    isEditing,
    isSaving,
    navigation?.mode,
    pendingUnsavedChangesAction,
    readOnlyReason,
    routedEditing.isExiting,
  ]);

  useEffect(() => {
    if (deletePending && navigation?.mode === "edit") navigation.onModeChange("view", true);
  }, [deletePending, navigation]);

  const handleDiscardRecoveryDraft = useCallback(() => {
    clearDraft(connectionId, path, "markdown");
    setDraftContent(content);
    setEditBaselineContent(content);
    setEditError(null);
    setRecoveryDraft(null);
  }, [connectionId, content, path, setEditBaselineContent, setEditError]);

  const handleCancelEdit = useCallback(async () => {
    if (navigation) {
      navigation.onModeChange("view");
      return;
    }
    if (hasUnsavedChanges) {
      preserveMarkdownEditorSelection(editorRef);
      setPendingUnsavedChangesAction("cancel-edit");
      return;
    }

    await exitEditMode();
  }, [exitEditMode, hasUnsavedChanges, navigation]);

  const persistDraft = useCallback(
    async (afterSave: PendingUnsavedChangesAction = "stay-edit") => {
      emitMarkdownDebugTrace("MarkdownViewer", "persistDraft:start", {
        afterSave,
        isEditing,
        isReadOnly,
        draftContentLength: draftContent.length,
      });

      if (!isEditing) {
        emitMarkdownDebugTrace("MarkdownViewer", "persistDraft:skipped", { reason: "not-editing" });
        return false;
      }

      if (isReadOnly || readOnlyReason !== null || isAcquiring) {
        emitMarkdownDebugTrace("MarkdownViewer", "persistDraft:skipped", { reason: "read-only" });
        return false;
      }

      if (afterSave === "stay-edit") {
        requestRestoreEditingFocus();
        editorRef.current?.preserveSelection();
      }

      setEditError(null);
      setIsSaving(true);
      let writingTarget = false;

      try {
        const editor = editorRef.current;
        if (!editor) throw new Error("Markdown editor is no longer available for saving");
        const saveGeneration = getEditGeneration();
        emitMarkdownDebugTrace("MarkdownViewer", "persistDraft:flush-start");
        const snapshot = await editor.captureSnapshot();
        emitMarkdownDebugTrace("MarkdownViewer", "persistDraft:flush-resolved");
        const savedContent = snapshot.serialize();
        emitMarkdownDebugTrace("MarkdownViewer", "persistDraft:getCanonicalMarkdown", {
          savedContentLength: savedContent.length,
          revision: snapshot.revision,
        });

        if (!editSession) throw new Error("Edit session is no longer active");
        writingTarget = true;
        const outcome = await saveUnlessChanged({
          session: editSession,
          text: savedContent,
          mimeType: "text/markdown;charset=utf-8",
          known: { text: content, revision: fileRevision.current },
          read: () => readDocument(new AbortController().signal),
        });
        if (outcome.status === "changed") {
          snapshotDraft();
          fileRevision.current = outcome.current.revision;
          setContent(outcome.current.text);
          setConflict({ serverContent: outcome.current.text, draftContent: null });
          setReadOnlyReason("conflict");
          return false;
        }
        fileRevision.current = outcome.revision;
        noteIndexClient.noteSaved({ connectionId, path });
        emitMarkdownDebugTrace("MarkdownViewer", "persistDraft:save-resolved", {
          savedContentLength: savedContent.length,
        });
        let hasNewerEdits = getEditGeneration() !== saveGeneration;
        if (hasNewerEdits) {
          try {
            hasNewerEdits = editor.captureSnapshotSync().serialize() !== savedContent;
          } catch (error) {
            logInfo(
              "Markdown Save completed; newer edits remain dirty because their snapshot is not ready",
              { error, path, connectionId },
              "MarkdownViewer"
            );
          }
        }
        clearPendingBaselineSync();
        if (hasNewerEdits) clearBaselineSyncWindow();
        else beginBaselineSyncWindow();
        setPreparedPreview((prepared) => (prepared?.source === savedContent ? prepared : null));
        setContent(savedContent);
        setShareRevision((revision) => revision + 1);
        setEditBaselineContent(savedContent);
        if (!hasNewerEdits) {
          setDraftContent(savedContent);
          markEditSessionPristine();
          clearDraft(connectionId, path, "markdown");
        }

        if (afterSave === "cancel-edit" && !hasNewerEdits) {
          await exitEditMode(savedContent);
        }

        return !hasNewerEdits;
      } catch (err) {
        emitMarkdownDebugTrace("MarkdownViewer", "persistDraft:error", {
          message: err instanceof Error ? err.message : String(err),
        });
        const failure = classifyFileFailure(err, path);
        const lockExpired = err instanceof ExpiredEditLockError;
        snapshotDraft();
        if (failure.kind === "missing") {
          publishMissingPhysicalFile({ connectionId, path });
          await invalidateEditSession(editSession, "unavailable");
        } else if (lockExpired || (isApiError(err) && [403, 409].includes(err.response?.status ?? 0))) {
          await invalidateEditSession(editSession, lockExpired ? "lost" : err.response?.status === 403 ? "permission-denied" : "locked");
        }
        if (lockExpired) {
          setEditError(t("viewer.text.saveFailedLockExpired"));
        } else {
          setEditError(
            writingTarget
              ? `${t("viewer.edit.saveFailed")} ${failure.message}`
              : getApiErrorMessage(err, t("viewer.edit.saveFailed"), { includeOriginalMessage: true })
          );
        }
        logError("Failed to save markdown", { error: err, path, connectionId });
        return false;
      } finally {
        emitMarkdownDebugTrace("MarkdownViewer", "persistDraft:finally", {
          afterSave,
        });
        setIsSaving(false);

        if (afterSave === "stay-edit") {
          window.requestAnimationFrame(() => {
            restoreEditingFocus();
          });
        }
      }
    },
    [
      beginBaselineSyncWindow,
      clearBaselineSyncWindow,
      clearPendingBaselineSync,
      connectionId,
      content,
      draftContent,
      editSession,
      exitEditMode,
      getEditGeneration,
      isEditing,
      isReadOnly,
      markEditSessionPristine,
      path,
      readDocument,
      requestRestoreEditingFocus,
      restoreEditingFocus,
      setEditBaselineContent,
      t,
      readOnlyReason,
      invalidateEditSession,
      snapshotDraft,
      setEditError,
      isAcquiring,
    ]
  );

  const keptScrollTop = useRef<number | null>(null);
  const changedOutside = useOutsideFileChanges({
    connectionId,
    path,
    enabled: !loading && !error && virtualSource === undefined,
    busy: isSaving || isAcquiring || conflict !== null || recoveryDraft !== null || isTransitioning || (isEditing && !editorReady),
    dirty: hasUnsavedChanges,
    isDirty: () => {
      if (!isEditing) return false;
      try {
        return editorRef.current?.captureSnapshotSync().serialize() !== editBaselineContentRef.current;
      } catch {
        // The editor still processes an edit.
        return true;
      }
    },
    text: content,
    revision: fileRevision,
    read: readDocument,
    onChange: (text) => {
      if (showPreview) keptScrollTop.current = contentRef.current?.scrollTop ?? null;
      setContent(text);
      setDraftContent(normalizeMarkdownTableCellLineBreaks(text));
      setEditBaselineContent(text);
      setShareRevision((revision) => revision + 1);
      if (isEditing) {
        clearPendingBaselineSync();
        beginBaselineSyncWindow();
        markEditSessionPristine();
      }
    },
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: The new preview replaces the old one, and a long preview grows until it is ready.
  useLayoutEffect(() => {
    const viewport = contentRef.current;
    if (keptScrollTop.current === null || !viewport) return;
    viewport.scrollTop = keptScrollTop.current;
    if (previewReady) keptScrollTop.current = null;
  }, [previewRevision, previewReady]);

  const handleSave = useCallback(async () => {
    if (!canSave) return;
    await persistDraft("stay-edit");
  }, [canSave, persistDraft]);

  const handleRequestClose = useCallback(async () => {
    if (isEditing) {
      await handleCancelEdit();
      return;
    }

    await closeViewer();
  }, [closeViewer, handleCancelEdit, isEditing]);

  const handleUnsavedChangesDialogClose = useCallback(() => {
    routedEditing.cancelNavigation();
    setPendingUnsavedChangesAction(null);
  }, [routedEditing]);

  useEffect(() => {
    if (!unsavedChangesDialogOpen) {
      return;
    }

    return scheduleRetriableFocusRestore({
      delaysMs: MARKDOWN_VIEWER_UNSAVED_DIALOG_AUTOFOCUS_DELAYS_MS,
      attemptRestore: () => {
        const cancelButton = unsavedChangesCancelButtonRef.current;

        if (!cancelButton || cancelButton.disabled) {
          return false;
        }

        if (document.activeElement === cancelButton) {
          return true;
        }

        cancelButton.focus();
        return document.activeElement === cancelButton;
      },
    });
  }, [unsavedChangesDialogOpen]);

  const handleUnsavedChangesDialogExited = useCallback(() => {
    const cleanupFocus = restoreEditingFocus();

    if (!cleanupFocus) {
      return;
    }

    window.setTimeout(() => {
      cleanupFocus();
    }, MARKDOWN_VIEWER_UNSAVED_DIALOG_RESTORE_FOCUS_DELAY_MS);
  }, [restoreEditingFocus]);

  const handleUnsavedChangesDialogEntered = useCallback(() => {
    const focusCancelButton = () => {
      unsavedChangesCancelButtonRef.current?.focus();
    };

    focusCancelButton();
    window.requestAnimationFrame(focusCancelButton);
  }, []);

  const handleUnsavedChangesDiscard = useCallback(async () => {
    if (resumedRecoveryDraft) {
      clearDraft(connectionId, path, "markdown");
    }

    if (pendingUnsavedChangesAction === "navigate") await routedEditing.completeNavigation();
    else await exitEditMode();
  }, [connectionId, exitEditMode, path, resumedRecoveryDraft, pendingUnsavedChangesAction, routedEditing]);

  const handleUnsavedChangesSave = useCallback(async () => {
    if (!pendingUnsavedChangesAction) {
      return;
    }

    if (pendingUnsavedChangesAction === "navigate") {
      if (await persistDraft("stay-edit")) await routedEditing.completeNavigation();
    } else await persistDraft(pendingUnsavedChangesAction);
  }, [pendingUnsavedChangesAction, persistDraft, routedEditing]);

  // Toggle fullscreen mode
  const handleToggleFullscreen = useCallback(() => {
    if (!dialogRef.current) return;

    if (!document.fullscreenElement) {
      dialogRef.current.requestFullscreen().catch((err) => {
        logError("Failed to enable fullscreen", { error: err });
      });
    } else {
      document.exitFullscreen();
    }
  }, []);

  const closeSearchPanel = useCallback(
    ({ preserveQuery, restoreFocus }: { preserveQuery: boolean; restoreFocus: boolean }) => {
      setSearchPanelOpen(false);

      if (!showPreview) {
        setEditorSearchFocusTarget(null);
        setEditorSearchMode("find");
      }

      if (!preserveQuery) {
        if (!showPreview) {
          setEditorSearchText("");
          setEditorSearchAutoNavigate(true);
        } else {
          setViewerSearchText("");
        }
      }

      if (!restoreFocus) {
        return;
      }

      if (showPreview) {
        focusViewerContent();
        return;
      }

      const restoreFocusToEditorMatch = () => {
        if (editorRef.current?.focusCurrentSearchResult() === true) {
          return true;
        }

        editorRef.current?.focus();
        return false;
      };

      if (restoreFocusToEditorMatch()) {
        return;
      }

      window.requestAnimationFrame(() => {
        restoreFocusToEditorMatch();
      });
    },
    [focusViewerContent, showPreview]
  );

  const handleEscape = useCallback(
    (_event?: KeyboardEvent) => {
      if (searchPanelOpen || isViewerSearchInputFocused()) {
        closeSearchPanel({ preserveQuery: !showPreview, restoreFocus: true });
      } else if (isEditing) {
        void handleCancelEdit();
      } else if (document.fullscreenElement) {
        document.exitFullscreen();
      } else {
        void handleRequestClose();
      }
    },
    [closeSearchPanel, handleCancelEdit, handleRequestClose, isEditing, searchPanelOpen, showPreview]
  );

  const handleOpenSearch = useCallback(
    (_event?: KeyboardEvent) => {
      if (loading || error || (showPreview ? !previewReady : !editorSearchState.isSearchable)) {
        return;
      }

      if (!showPreview) {
        const selectedText = editorRef.current?.getPrimarySelectionText() ?? "";

        setEditorSearchAutoNavigate(false);
        setEditorSearchMode("find");
        setEditorSearchFocusTarget("find");
        setEditorSearchText(selectedText);
        setEditorSearchReplaceText("");
      }

      setSearchPanelOpen(true);
    },
    [editorSearchState.isSearchable, error, loading, previewReady, showPreview]
  );

  const handleOpenReplace = useCallback(() => {
    if (loading || error || !isEditing || !editorReady || !editorSearchState.isSearchable) {
      return;
    }

    const selectedText = editorRef.current?.getPrimarySelectionText() ?? "";
    setEditorSearchAutoNavigate(false);
    setEditorSearchMode("replace");
    setEditorSearchFocusTarget(selectedText.trim().length > 0 ? "replace" : "find");
    setEditorSearchText(selectedText);
    setEditorSearchReplaceText("");

    setSearchPanelOpen(true);
  }, [editorReady, editorSearchState.isSearchable, error, isEditing, loading]);

  const handleSearchChange = useCallback(
    (text: string) => {
      if (!showPreview) {
        setEditorSearchAutoNavigate(false);
        setEditorSearchText(text);
        return;
      }

      setViewerSearchText(text);
    },
    [showPreview]
  );

  const activeEditorSearchText = isEditing && searchPanelOpen ? editorSearchText : "";
  const editorShouldBeReadOnly = readOnlyReason !== null || isAcquiring || Boolean(isSaving && pendingUnsavedChangesAction);
  const editorCommandsAvailable = isEditing && editorReady && !editorShouldBeReadOnly && !editorFailed && !editorLoadError;
  const searchControlsDisabled = isSaving || !editorReady || Boolean(editorLoadError) || editorFailed;
  const { canNavigate, canReplace, findHistory, replaceHistory, runFind, runReplace } = useCodeMirrorFindReplaceCommands({
    available: searchPanelOpen && editorCommandsAvailable && !isSaving,
    replaceMode: editorSearchMode === "replace" && !routedEditing.isExiting,
    regexp: editorSearchRegexp,
    replacement: editorSearchReplaceText,
    searchState: editorSearchState,
    searchText: editorSearchText,
  });

  const scrollToHeading = useCallback((heading: string): boolean => {
    const root = contentRef.current?.querySelector(MARKDOWN_SEARCH_ROOT_SELECTOR);
    const element = root && findHeading(root, heading);
    element?.scrollIntoView({ block: "start" });
    return Boolean(element);
  }, []);
  const openedAtHeading = useRef(false);
  const linkedHeading = navigation?.heading;
  useEffect(() => {
    if (openedAtHeading.current || !showPreview || loading || error || !previewReady) return;
    openedAtHeading.current = true;
    if (linkedHeading) scrollToHeading(linkedHeading);
  }, [error, linkedHeading, loading, previewReady, scrollToHeading, showPreview]);
  const documentLinks = useDocumentLinks({ connectionId, path, virtualSource, navigation, scrollToHeading });
  const noteSuggestions = useNoteSuggestions({ connectionId, path, active: isEditing && virtualSource === undefined });
  const noteCommands = useNoteCommands({
    editorRef,
    available: isEditing
      ? editorCommandsAvailable || openingEditor
      : !isReadOnly && !loading && !error && previewReady && !deletePending && !isTransitioning,
    isEditing,
    editorReady: editorCommandsAvailable && !isSaving,
    enterEdit: handleEnterEditMode,
    index: noteSuggestions.index,
    onStart: noteSuggestions.refresh,
    initialCommand: initialNoteCommand,
  });

  useEffect(() => {
    if (!isEditing || !editorReady || editorLoadError || editorFailed || searchPanelOpen || noteCommands.active) {
      return;
    }

    const focusEditor = () =>
      scheduleRetriableFocusRestore({
        delaysMs: MARKDOWN_VIEWER_EDIT_FOCUS_RETRY_DELAYS_MS,
        attemptRestore: () => {
          if (isMarkdownEditorTextInputFocused() || isViewerSearchInputFocused() || document.activeElement?.closest('[role="menu"]')) {
            return true;
          }

          editorRef.current?.focus();
          return isMarkdownEditorTextInputFocused();
        },
      });

    if (!isMobile) return focusEditor();

    // Let More actions restore focus before the editor takes it.
    let cleanupFocus: ReturnType<typeof focusEditor> | undefined;
    const frame = window.requestAnimationFrame(() => {
      cleanupFocus = focusEditor();
    });
    return () => {
      window.cancelAnimationFrame(frame);
      cleanupFocus?.();
    };
  }, [editorFailed, editorLoadError, editorReady, isEditing, isMobile, noteCommands.active, searchPanelOpen]);

  const handleSearchPanelToggle = useCallback(
    (open: boolean) => {
      if (open && showPreview && !previewReady) return;
      if (open) {
        if (!showPreview) {
          setEditorSearchText("");
          setEditorSearchReplaceText("");
          setEditorSearchFocusTarget("find");
        }
        setSearchPanelOpen(true);
        return;
      }

      closeSearchPanel({ preserveQuery: !showPreview, restoreFocus: false });
    },
    [closeSearchPanel, previewReady, showPreview]
  );

  const handleSearchClose = useCallback(
    (reason: MarkdownSearchCloseReason) => {
      closeSearchPanel({ preserveQuery: !showPreview, restoreFocus: reason === "escape" });
    },
    [closeSearchPanel, showPreview]
  );

  const runEditorCommand = useCallback(
    (commandLabel: string, command: () => void) => {
      if (!editorCommandsAvailable) {
        return;
      }

      setEditError(null);

      try {
        command();
      } catch (err) {
        const message = getEditorErrorMessage(err, t("viewer.edit.commandFailedReason"));
        setEditError(t("viewer.edit.commandFailed", { action: commandLabel, message }));
        logError("Markdown editor command failed", { error: err, path, connectionId, command: commandLabel });
      }
    },
    [connectionId, editorCommandsAvailable, path, t, setEditError]
  );

  const handleReplaceCurrent = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    runEditorCommand(t("viewer.edit.replace"), () => {
      runReplace(() => {
        setEditorSearchAutoNavigate(false);
        editor.replaceCurrentSearchResult();
      });
    });
  }, [runEditorCommand, runReplace, t]);

  const handleReplaceAll = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    runEditorCommand(t("viewer.edit.replaceAll"), () => {
      runReplace(() => {
        setEditorSearchAutoNavigate(false);
        editor.replaceAllSearchResults();
      });
    });
  }, [runEditorCommand, runReplace, t]);

  const handleEditorCrashed = useCallback(
    (error: Error, errorInfo: ErrorInfo) => {
      setEditorFailed(true);
      logError("Markdown editor crashed", { error, path, connectionId, componentStack: errorInfo.componentStack }, "viewer");
    },
    [connectionId, path]
  );

  const handleRetryEditor = useCallback(() => {
    if (editorReady && searchPanelOpen) setViewerSearchText(editorSearchText);
    setEditError(null);
    setEditorFailed(false);
    setEditorLoadError(null);
    setEditorMounted(false);
    setEditorReady(false);

    if (editorLoadState === "failed") {
      setEditorComponent(null);
      setEditorLoadState("idle");
      setEditorLoadNonce((previousValue) => previousValue + 1);
      return;
    }

    setEditorBoundaryKey((previousKey) => previousKey + 1);
  }, [editorLoadState, editorReady, editorSearchText, searchPanelOpen, setEditError]);

  const handleToggleInlineCode = useCallback(() => {
    runEditorCommand(t("viewer.shortcuts.inlineCode"), () => {
      editorRef.current?.toggleInlineCode();
    });
  }, [runEditorCommand, t]);

  const handleToggleBold = useCallback(() => {
    runEditorCommand(t("viewer.shortcuts.bold"), () => {
      editorRef.current?.toggleBold();
    });
  }, [runEditorCommand, t]);

  const handleToggleItalic = useCallback(() => {
    runEditorCommand(t("viewer.shortcuts.italic"), () => {
      editorRef.current?.toggleItalic();
    });
  }, [runEditorCommand, t]);

  const handleCreateLink = useCallback(() => {
    runEditorCommand(t("viewer.shortcuts.createLink"), () => {
      editorRef.current?.createLink();
    });
  }, [runEditorCommand, t]);

  const handleInsertTable = useCallback(() => {
    runEditorCommand(t("viewer.shortcuts.insertTable"), () => {
      editorRef.current?.insertTable();
    });
  }, [runEditorCommand, t]);

  const handleInsertThematicBreak = useCallback(() => {
    runEditorCommand(t("viewer.shortcuts.insertThematicBreak"), () => {
      editorRef.current?.insertThematicBreak();
    });
  }, [runEditorCommand, t]);

  const handleInsertCodeBlock = useCallback(() => {
    runEditorCommand(t("viewer.shortcuts.insertCodeBlock"), () => {
      editorRef.current?.insertCodeBlock();
    });
  }, [runEditorCommand, t]);

  const handleSearchNext = useCallback(
    (_event?: KeyboardEvent) => {
      if (!showPreview) {
        const editor = editorRef.current;
        if (!canNavigate || !editor) return;
        runEditorCommand(t("common.search.nextMatch"), () => {
          runFind(() => {
            editor.focusCurrentSearchResult();
            editor.nextSearchResult();
          });
        });
        return;
      }

      if (searchMatches === 0) {
        return;
      }

      setCurrentSearchMatch((previousMatch) => (previousMatch >= searchMatches ? 1 : previousMatch + 1));
    },
    [canNavigate, runEditorCommand, runFind, searchMatches, showPreview, t]
  );

  const handleSearchPrevious = useCallback(
    (_event?: KeyboardEvent) => {
      if (!showPreview) {
        const editor = editorRef.current;
        if (!canNavigate || !editor) return;
        runEditorCommand(t("common.search.previousMatch"), () => {
          runFind(() => {
            editor.focusCurrentSearchResult();
            editor.previousSearchResult();
          });
        });
        return;
      }

      if (searchMatches === 0) {
        return;
      }

      setCurrentSearchMatch((previousMatch) => (previousMatch <= 1 ? searchMatches : previousMatch - 1));
    },
    [canNavigate, runEditorCommand, runFind, searchMatches, showPreview, t]
  );

  /**
   * Handles Escape not already consumed by a capture-phase shortcut or child.
   * 1. If a toolbar button/input has focus → blur it (hide focus ring)
   * 2. If in fullscreen → exit fullscreen
   * 3. Otherwise → close the viewer
   */
  const handlePaperKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (unsavedChangesDialogOpen) {
        return;
      }

      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      event.stopPropagation();
      if (isMarkdownEditorTextInputFocused()) {
        handleEscape();
        return;
      }
      if (blurActiveToolbarControl(contentRef)) return;
      handleEscape();
    },
    [handleEscape, unsavedChangesDialogOpen]
  );

  const handleShowViewerHelp = useCallback(() => {
    setShowViewerHelp(true);
  }, []);

  const handleShowEditorHelp = useCallback(() => {
    setShowEditorHelp(true);
  }, []);

  const handleShowCommands = useCallback(() => {
    preserveMarkdownEditorSelection(editorRef);
    setShowCommands(true);
  }, []);

  const deleteAction = useViewerDeleteAction(
    !deletePending &&
      !isEditing &&
      !isAcquiring &&
      !routedEditing.isExiting &&
      !isTransitioning &&
      !isReadOnly &&
      !loading &&
      previewReady &&
      !error &&
      navigation?.mode !== "edit"
      ? onDeleteRequest
      : undefined
  );
  const markdownViewerShortcuts = useMemo(
    () => [
      ...(deleteAction ? [deleteAction.shortcut] : []),
      {
        ...COMMON_SHORTCUTS.DOWNLOAD,
        handler: handleDownload,
        enabled: !isEditing,
      },
      {
        ...COMMON_SHORTCUTS.SEARCH,
        handler: handleOpenSearch,
        enabled: showPreview && !loading && !error,
      },
      {
        ...COMMON_SHORTCUTS.NEXT_MATCH,
        handler: handleSearchNext,
        enabled: showPreview && searchMatches > 0,
      },
      {
        ...COMMON_SHORTCUTS.PREVIOUS_MATCH,
        handler: handleSearchPrevious,
        enabled: showPreview && searchMatches > 0,
      },
      {
        ...COMMON_SHORTCUTS.EDIT,
        handler: () => {
          void handleEnterEditMode();
        },
        enabled: !isEditing && !isAcquiring && !isReadOnly && !deletePending,
      },
      {
        ...VIEWER_SHORTCUTS.FULLSCREEN,
        handler: handleToggleFullscreen,
        enabled: !isEditing,
      },
      {
        ...COMMON_SHORTCUTS.CLOSE,
        handler: handleEscape,
        allowInInput: false,
        enabled: !isEditing && !unsavedChangesDialogOpen,
      },
      {
        ...VIEWER_SHORTCUTS.COMMAND_PALETTE,
        handler: handleShowCommands,
        enabled: !isEditing,
      },
      {
        ...BROWSER_SHORTCUTS.SHOW_HELP,
        handler: handleShowViewerHelp,
        enabled: !isEditing,
      },
      {
        ...BROWSER_SHORTCUTS.SHOW_HELP_ALTERNATE,
        handler: handleShowViewerHelp,
        enabled: !isEditing,
      },
    ],
    [
      deleteAction,
      deletePending,
      handleDownload,
      handleEnterEditMode,
      handleEscape,
      handleOpenSearch,
      handleSearchNext,
      handleSearchPrevious,
      handleShowCommands,
      handleShowViewerHelp,
      handleToggleFullscreen,
      error,
      isAcquiring,
      isEditing,
      isReadOnly,
      loading,
      searchMatches,
      showPreview,
      unsavedChangesDialogOpen,
    ]
  );

  const markdownEditorShortcuts = useMemo(
    () => [
      {
        ...COMMON_SHORTCUTS.DOWNLOAD,
        handler: handleDownload,
        enabled: isEditing,
      },
      {
        ...COMMON_SHORTCUTS.SEARCH,
        handler: handleOpenSearch,
        enabled: editorReady && !loading && !error && editorSearchState.isSearchable,
      },
      {
        ...COMMON_SHORTCUTS.NEXT_MATCH,
        handler: handleSearchNext,
        enabled: canNavigate,
      },
      {
        ...COMMON_SHORTCUTS.PREVIOUS_MATCH,
        handler: handleSearchPrevious,
        enabled: canNavigate,
      },
      {
        ...COMMON_SHORTCUTS.SAVE,
        handler: () => {
          void handleSave();
        },
        enabled: canSave,
      },
      {
        ...MARKDOWN_EDITOR_SHORTCUTS.BOLD,
        handler: handleToggleBold,
        enabled: isEditing && !isSaving,
      },
      {
        ...CODEMIRROR_EDITOR_SHORTCUTS.REPLACE,
        handler: handleOpenReplace,
        enabled: editorReady && !isSaving,
      },
      {
        ...CODEMIRROR_EDITOR_SHORTCUTS.REPLACE_CURRENT,
        handler: handleReplaceCurrent,
        enabled: canReplace,
      },
      {
        ...CODEMIRROR_EDITOR_SHORTCUTS.REPLACE_ALL,
        handler: handleReplaceAll,
        enabled: canReplace,
      },
      {
        ...CODEMIRROR_EDITOR_SHORTCUTS.TOGGLE_CASE_SENSITIVE,
        handler: () => setEditorSearchCaseSensitive((enabled) => !enabled),
        enabled: isEditing && searchPanelOpen,
      },
      {
        ...CODEMIRROR_EDITOR_SHORTCUTS.TOGGLE_WHOLE_WORD,
        handler: () => setEditorSearchWholeWord((enabled) => !enabled),
        enabled: isEditing && searchPanelOpen,
      },
      {
        ...CODEMIRROR_EDITOR_SHORTCUTS.TOGGLE_REGULAR_EXPRESSION,
        handler: () => setEditorSearchRegexp((enabled) => !enabled),
        enabled: isEditing && searchPanelOpen,
      },
      {
        ...CODEMIRROR_EDITOR_SHORTCUTS.TOGGLE_WORD_WRAP,
        handler: () => setWordWrapEnabled(!wordWrapEnabled),
        enabled: isEditing && !isSaving,
      },
      {
        ...MARKDOWN_EDITOR_SHORTCUTS.ITALIC,
        handler: handleToggleItalic,
        enabled: isEditing && !isSaving,
      },
      {
        ...MARKDOWN_EDITOR_SHORTCUTS.CREATE_LINK,
        handler: handleCreateLink,
        enabled: isEditing && !isSaving,
      },
      {
        ...MARKDOWN_EDITOR_SHORTCUTS.INSERT_TABLE,
        handler: handleInsertTable,
        enabled: isEditing && !isSaving,
      },
      {
        ...MARKDOWN_EDITOR_SHORTCUTS.INSERT_THEMATIC_BREAK,
        handler: handleInsertThematicBreak,
        enabled: isEditing && !isSaving,
      },
      {
        ...MARKDOWN_EDITOR_SHORTCUTS.INLINE_CODE,
        handler: handleToggleInlineCode,
        enabled: isEditing && !isSaving,
      },
      {
        ...MARKDOWN_EDITOR_SHORTCUTS.CODE_BLOCK,
        handler: handleInsertCodeBlock,
        enabled: isEditing && !isSaving,
      },
      {
        ...COMMON_SHORTCUTS.CLOSE,
        handler: handleEscape,
        allowInInput: false,
        enabled: isEditing && !unsavedChangesDialogOpen,
      },
      {
        ...VIEWER_SHORTCUTS.COMMAND_PALETTE,
        handler: handleShowCommands,
        enabled: isEditing,
      },
      {
        ...MARKDOWN_EDITOR_SHORTCUTS.SHOW_HELP,
        handler: handleShowEditorHelp,
        enabled: isEditing,
      },
    ],
    [
      canNavigate,
      canReplace,
      canSave,
      editorSearchState.isSearchable,
      editorReady,
      error,
      handleCreateLink,
      handleDownload,
      handleEscape,
      handleInsertCodeBlock,
      handleInsertTable,
      handleInsertThematicBreak,
      handleOpenSearch,
      handleOpenReplace,
      handleReplaceAll,
      handleReplaceCurrent,
      handleSave,
      handleSearchNext,
      handleSearchPrevious,
      handleShowCommands,
      handleShowEditorHelp,
      handleToggleBold,
      handleToggleInlineCode,
      handleToggleItalic,
      isEditing,
      isSaving,
      loading,
      searchPanelOpen,
      setWordWrapEnabled,
      unsavedChangesDialogOpen,
      wordWrapEnabled,
    ]
  );

  const isSearchable = showPreview
    ? !loading && previewReady && !error && content.trim().length > 0
    : !editorFailed && editorReady && !editorLoadError && editorSearchState.isSearchable;

  useKeyboardShortcuts({
    active: !showViewerHelp && !showEditorHelp,
    shortcuts: [
      ...markdownViewerShortcuts,
      ...markdownEditorShortcuts,
      {
        ...COMMON_SHORTCUTS.RETRY_EDITING,
        handler: () => void handleEnterEditMode(),
        allowInInput: true,
        enabled:
          (readOnlyReason === "locked" || readOnlyReason === "unavailable" || readOnlyReason === "lost") &&
          !isAcquiring &&
          !isSaving &&
          !isTransitioning,
      },
    ],
    inputSelector: "input, textarea",
  });

  const primaryAction =
    isEditing && editorReady
      ? createSaveToolbarAction({
          onClick: () => void handleSave(),
          isMobile,
          disabled: !canSave,
        })
      : isReadOnly || (isMobile && (readOnlyReason !== null || (openingEditor && openingFromRetry) || (!showPreview && !editorReady)))
        ? undefined
        : createEditToolbarAction({
            onClick: () => void handleEnterEditMode(),
            isMobile,
            disabled:
              isEditing ||
              isAcquiring ||
              loading ||
              !previewReady ||
              !!error ||
              (!isMobile && (deletePending || isTransitioning || readOnlyReason !== null)),
          });
  const printAction = !isEditing
    ? createPrintToolbarAction({
        isMobile,
        disabled: loading || !previewReady || !!error,
        onClick: () => {
          setPrintError(null);
          try {
            printDocument();
          } catch (error) {
            logError("Unable to open Markdown print dialog", { error });
            setPrintError(t("viewer.printError"));
          }
        },
      })
    : undefined;
  const paletteCommands = useMemo(
    () =>
      printAction && !printAction.disabled
        ? [...noteCommands.commands, { id: printAction.id, title: printAction.label, run: printAction.onClick }]
        : noteCommands.commands,
    [noteCommands.commands, printAction]
  );
  const canRetryEditing = readOnlyReason === "locked" || readOnlyReason === "unavailable" || readOnlyReason === "lost";
  const retryAction: ViewerToolbarAction | undefined =
    canRetryEditing || (openingEditor && openingFromRetry)
      ? {
          id: "retry-editing",
          kind: "icon",
          icon: <Refresh fontSize={isMobile ? "small" : "medium"} />,
          label: t("viewer.text.retryEditing"),
          title: withShortcut(COMMON_SHORTCUTS.RETRY_EDITING),
          disabled: openingEditor || isAcquiring || isSaving || isTransitioning,
          onClick: () => void handleEnterEditMode(),
        }
      : undefined;
  const actions = [printAction, primaryAction, deleteAction?.action, retryAction].filter((action) => action !== undefined);
  const mainAction = editorReady ? primaryAction : (retryAction ?? primaryAction);
  const helpLabel = t("fileBrowser.chrome.helpMenu.keyboardShortcuts");
  const primaryActionBusy = openingEditor || (editorReady && routedEditing.isExiting);
  const desktopActions = {
    keepPrimaryFocusable: primaryActionBusy || (!editorReady && (isEditing || isAcquiring || readOnlyReason !== null)),
    primary: mainAction && {
      ...mainAction,
      id: "markdown-primary",
      ...(primaryActionBusy && {
        disabled: true,
        busy: true,
      }),
    },
    menu: [
      ...(printAction ? [printAction] : []),
      ...(editorReady && retryAction ? [retryAction] : []),
      {
        id: "keyboard-shortcuts",
        kind: "icon" as const,
        icon: <Keyboard />,
        label: helpLabel,
        title: withShortcut({ ...(isEditing ? MARKDOWN_EDITOR_SHORTCUTS.SHOW_HELP : BROWSER_SHORTCUTS.SHOW_HELP), description: helpLabel }),
        opens: "dialog" as const,
        onClick: isEditing ? handleShowEditorHelp : handleShowViewerHelp,
      },
      ...(deleteAction ? [deleteAction.action] : []),
    ],
  };
  const lockNotice = useViewerLockNotice(readOnlyReason, editError, editErrorOccurrence + lockNoticeOccurrence);
  const notices: ViewerNotice[] = [];
  if (lockNotice) notices.push(lockNotice);
  else if (editError) notices.push({ id: "edit-error", message: editError, severity: "error", occurrence: editErrorOccurrence });
  if (changedOutside && conflict === null)
    notices.push({ id: "changed-outside", message: t("viewer.text.changedOutside"), severity: "warning" });
  if (documentLinks.problem) {
    const { message, occurrence } = documentLinks.problem;
    notices.push({ id: "link-problem", message, severity: "warning", occurrence });
  }
  if (printError) notices.push({ id: "print-error", message: printError, severity: "error", occurrence: printErrorOccurrence });
  if (heartbeatWarning && readOnlyReason === null)
    notices.push({ id: "heartbeat", message: t("viewer.text.heartbeatFailed"), severity: "warning" });
  if (draftStorageWarning) notices.push({ id: "draft-storage", message: draftStorageWarning, severity: "warning" });

  // Log when markdown viewer opens
  useEffect(() => {
    logInfo("Markdown viewer opened", { filename, path });
  }, [filename, path]);

  // Cleanup when component unmounts
  useEffect(() => {
    return () => {
      logInfo("Markdown viewer closed");
      // Exit fullscreen if still active when component unmounts
      if (document.fullscreenElement) {
        document.exitFullscreen();
      }
    };
  }, []);

  const handleDialogClose = useCallback(
    (_event: unknown, reason: string) => {
      if (reason === "escapeKeyDown") {
        return;
      }

      void handleRequestClose();
    },
    [handleRequestClose]
  );

  let editProgressMessage = null;
  if (isTransitioning) editProgressMessage = t("viewer.links.opening");
  else if (!loading && !error) {
    if (isAcquiring && (!openingEditor || openingFromRetry)) editProgressMessage = t("viewer.text.acquiring");
    else if (openingEditor) editProgressMessage = t("viewer.edit.openingEditor");
    else if (documentLinks.pendingLabel !== null) editProgressMessage = t("viewer.links.searching", { name: documentLinks.pendingLabel });
  }

  return (
    <>
      {!isEditing && !loading && !error && <GlobalStyles styles={MARKDOWN_VIEWER_PRINT_STYLES} />}
      <Dialog
        data-markdown-print-viewer={!isEditing && !loading && !error ? "true" : undefined}
        aria-busy={isTransitioning}
        open
        transitionDuration={isReplacement ? 0 : undefined}
        onClose={handleDialogClose}
        maxWidth={false}
        fullScreen
        ref={dialogRef}
        disableEnforceFocus
        sx={{
          "& .MuiDialog-container": {
            alignItems: "stretch",
            justifyContent: "stretch",
          },
        }}
        slotProps={{
          paper: {
            onKeyDown: handlePaperKeyDown,
            sx: {
              margin: 0,
              width: "100%",
              maxWidth: "100%",
              height: "100%",
              maxHeight: "100%",
              display: "flex",
              flexDirection: "column",
              backgroundColor: viewerBg,
            },
          },
        }}
      >
        <Box
          data-markdown-print-frame="true"
          sx={{
            position: "relative",
            width: "100%",
            height: "100%",
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
            boxSizing: "border-box",
          }}
        >
          {/* Markdown Controls Overlay */}
          <Box
            data-markdown-print-controls="true"
            sx={{
              flexShrink: 0,
              zIndex: 1,
            }}
          >
            <ViewerControls
              filename={filename}
              filenameAdornment={filenameAdornment}
              contentRef={contentRef}
              reserveSave={!isReadOnly}
              phoneStatus={{
                readOnly: isReadOnly || readOnlyReason !== null,
                unsaved: hasUnsavedChanges,
              }}
              toolbarBackground={toolbarBg}
              toolbarText={toolbarText}
              actions={actions}
              desktopActions={desktopActions}
              config={{
                download: true,
                share: shareEnabled,
                search: true,
              }}
              onClose={() => {
                void handleRequestClose();
              }}
              search={{
                searchText: currentSearchText,
                onSearchChange: handleSearchChange,
                searchMatches,
                currentMatch: currentSearchMatch,
                onSearchNext: handleSearchNext,
                onSearchPrevious: handleSearchPrevious,
                searchPanelOpen,
                onSearchPanelToggle: handleSearchPanelToggle,
                onOpenReplace:
                  editorCommandsAvailable && !isReadOnly && !isSaving && !isTransitioning && !routedEditing.isExiting
                    ? handleOpenReplace
                    : undefined,
                onSearchClose: handleSearchClose,
                clearSearchOnClose: showPreview,
                isSearchable,
                searchUnavailableTitle: !showPreview ? t("viewer.edit.searchUnavailable") : undefined,
                hideSearchPanel: !showPreview,
              }}
              onDownload={handleDownload}
              phoneActions={[
                ...noteCommands.commands.map(
                  (command): ViewerToolbarAction => ({
                    id: command.id,
                    kind: "icon",
                    label: command.title,
                    icon: <PlaylistAdd fontSize="small" />,
                    onClick: command.run,
                    opens: "dialog",
                  })
                ),
                ...(shareEnabled
                  ? createViewerShareActions({
                      onFile: nativeSharing.shareFile,
                      onText: () =>
                        nativeSharing.shareText(() => {
                          if (!isEditing) return content;
                          const editor = editorRef.current;
                          if (!editor) throw new Error("The Markdown editor is not mounted for sharing");
                          return editor.captureSnapshotSync().serialize();
                        }),
                      fileDisabled: !nativeSharing.ready || isSaving,
                      filePreparing: nativeSharing.preparing,
                      textDisabled: loading || Boolean(error) || (isEditing && normalizationPending),
                      disabled: nativeSharing.sharing,
                    })
                  : []),
              ]}
              editorSearchPanel={
                !showPreview && (
                  <CodeMirrorFindReplacePopover
                    inline={isMobile}
                    shortcuts={markdownEditorShortcuts}
                    canNavigate={canNavigate}
                    canReplace={canReplace}
                    caseSensitive={editorSearchCaseSensitive}
                    currentMatch={currentSearchMatch}
                    disabled={searchControlsDisabled}
                    findHistory={findHistory}
                    focusTarget={searchControlsDisabled ? null : editorSearchFocusTarget}
                    isReplaceMode={editorSearchMode === "replace" && !editorShouldBeReadOnly}
                    isSearchValid={editorSearchState.isValid}
                    searchPending={editorSearchState.pending}
                    searchError={editorSearchState.error}
                    onCaseSensitiveChange={setEditorSearchCaseSensitive}
                    onClose={() => closeSearchPanel({ preserveQuery: true, restoreFocus: true })}
                    onFindNext={handleSearchNext}
                    onFindPrevious={handleSearchPrevious}
                    onFocusHandled={() => setEditorSearchFocusTarget(null)}
                    onRegexChange={setEditorSearchRegexp}
                    onReplaceAll={handleReplaceAll}
                    onReplaceChange={setEditorSearchReplaceText}
                    onReplaceCurrent={handleReplaceCurrent}
                    onSearchChange={handleSearchChange}
                    onWholeWordChange={setEditorSearchWholeWord}
                    open={searchPanelOpen}
                    regex={editorSearchRegexp}
                    replaceHistory={replaceHistory}
                    replaceText={editorSearchReplaceText}
                    searchMatches={searchMatches}
                    searchText={editorSearchText}
                    wholeWord={editorSearchWholeWord}
                  />
                )
              }
            />
          </Box>

          <ViewerNotifications
            key={JSON.stringify([connectionId, path])}
            notices={notices.map((notice) => ({ ...notice, duration: VIEWER_LOCK_NOTICE_DURATION_MS }))}
            toolbarBackground={toolbarBg}
            toolbarText={toolbarText}
            suppressed={Boolean(unsavedChangesDialogOpen || recoveryDraft || conflict)}
          />
          {nativeSharing.failureDialog}

          <Box
            data-markdown-print-content=""
            sx={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", position: "relative" }}
          >
            <Box
              ref={contentRef}
              data-testid="markdown-viewer-content"
              tabIndex={0}
              sx={{
                flex: 1,
                display: "flex",
                flexDirection: "column",
                position: "relative",
                overflowY: showPreview ? "auto" : "hidden",
                overflowX: "hidden",
                minHeight: 0,
                width: "100%",
                paddingBottom: "env(safe-area-inset-bottom, 0px)",
                backgroundColor: viewerBg,
                "&:focus": {
                  outline: "none",
                },
              }}
            >
              {loading ? (
                <Box
                  sx={{
                    display: "flex",
                    justifyContent: "center",
                    alignItems: "center",
                    height: "100%",
                  }}
                >
                  <CircularProgress />
                </Box>
              ) : error ? (
                <Box sx={{ p: 2 }}>
                  <Alert
                    severity="error"
                    sx={{ overflowWrap: "anywhere" }}
                    action={
                      <Button
                        color="inherit"
                        size="small"
                        startIcon={<Refresh />}
                        onClick={() => setContentLoadAttempt((attempt) => attempt + 1)}
                      >
                        {t("common.actions.retry")}
                      </Button>
                    }
                  >
                    {error}
                  </Alert>
                </Box>
              ) : null}
              {!loading && !error && isEditing && (EditorComponent || editorLoadError) && (
                <Box
                  sx={{
                    // Mount CodeMirror at the document width without replacing the preview before it is ready.
                    ...(showPreview && { position: "absolute", inset: 0, visibility: "hidden" }),
                    p: 0,
                    flex: 1,
                    minHeight: 0,
                    display: "flex",
                    overflow: "hidden",
                    "& .sambee-markdown-editor": {
                      flex: 1,
                      minHeight: 0,
                      [CODEMIRROR_EDITOR_HORIZONTAL_INSET_CSS_VARIABLE]: muiTheme.spacing(CODEMIRROR_EDITOR_CONTENT_PADDING.xs),
                      [muiTheme.breakpoints.up("sm")]: {
                        [CODEMIRROR_EDITOR_HORIZONTAL_INSET_CSS_VARIABLE]: muiTheme.spacing(CODEMIRROR_EDITOR_CONTENT_PADDING.sm),
                      },
                    },
                    "& .sambee-markdown-editor .cm-content": {
                      pt: CODEMIRROR_EDITOR_CONTENT_PADDING,
                    },
                  }}
                >
                  {editorLoadError ? (
                    <Box sx={{ display: "flex", flexDirection: "column", gap: 2, py: 2 }}>
                      <Alert severity="error">
                        <Box component="div" sx={{ fontWeight: 600, mb: 0.5 }}>
                          {t("viewer.edit.editorLoadTitle")}
                        </Box>
                        {t("viewer.edit.editorLoadMessage")}
                      </Alert>
                      <Box sx={{ display: "flex", gap: 1, flexWrap: "wrap" }}>
                        <Button variant="contained" onClick={handleRetryEditor}>
                          {t("viewer.edit.retryEditor")}
                        </Button>
                        <Button
                          variant="outlined"
                          onClick={() => {
                            void handleCancelEdit();
                          }}
                        >
                          {t("viewer.edit.returnToPreview")}
                        </Button>
                      </Box>
                    </Box>
                  ) : EditorComponent ? (
                    <MarkdownEditorErrorBoundary
                      key={editorBoundaryKey}
                      title={t("viewer.edit.editorCrashTitle")}
                      description={t("viewer.edit.editorCrashMessage")}
                      retryLabel={t("viewer.edit.retryEditor")}
                      returnToPreviewLabel={t("viewer.edit.returnToPreview")}
                      onError={handleEditorCrashed}
                      onRetry={handleRetryEditor}
                      onReturnToPreview={() => {
                        void handleCancelEdit();
                      }}
                    >
                      <EditorComponent
                        ref={editorRef}
                        className="sambee-markdown-editor"
                        markdown={draftContent}
                        diffMarkdown={content}
                        theme={markdownEditorTheme}
                        lineWrapping={wordWrapEnabled}
                        onChange={handleEditorChange}
                        onUserEdit={handleEditorUserEdit}
                        onNormalizationStateChange={handleNormalizationStateChange}
                        ariaLabel={t("viewer.edit.editorLabel")}
                        onReady={() => setEditorMounted(true)}
                        readOnly={editorShouldBeReadOnly || routedEditing.isExiting}
                        searchText={activeEditorSearchText}
                        searchOpen={searchPanelOpen}
                        searchAutoNavigate={editorSearchAutoNavigate}
                        searchCaseSensitive={editorSearchCaseSensitive}
                        onSearchStateChange={handleEditorSearchStateChange}
                        searchRegexp={editorSearchRegexp}
                        searchReplaceText={editorSearchReplaceText}
                        searchWholeWord={editorSearchWholeWord}
                        noteSuggestions={noteSuggestions.suggestions}
                      />
                    </MarkdownEditorErrorBoundary>
                  ) : null}
                </Box>
              )}
              {!loading && !error && showPreview && (
                <Box
                  key={previewRevision}
                  data-markdown-search-root="true"
                  data-markdown-preview-revision={previewRevision}
                  onClickCapture={(event) => {
                    if (!previewReady && event.target instanceof Element && event.target.closest('a[href^="#"]')) event.preventDefault();
                  }}
                  style={getSyntaxVariables(muiTheme, linkColor)}
                  sx={{
                    ...getMarkdownContentStyles(viewerText, linkColor, linkHoverColor),
                    ...(!previewReady ? { "@media print": { display: "none !important" } } : {}),
                    "--sambee-search-other": searchHighlightColors.otherMatches,
                    "--sambee-search-current": searchHighlightColors.currentMatch,
                    "--sambee-search-foreground": viewerText,
                  }}
                >
                  <DocumentLinksContext.Provider value={documentLinks.links}>
                    <NotePropertiesList source={content} />
                    <MarkdownPreview
                      generation={previewGeneration}
                      onExternalLink={focusViewerContent}
                      onPending={handlePreviewPending}
                      onReady={handlePreviewReady}
                      onFailure={handlePreviewFailure}
                    />
                  </DocumentLinksContext.Provider>
                </Box>
              )}
              {showPreview && !loading && !error && !previewReady && (
                <Box sx={{ display: "none", "@media print": { display: "block" } }}>{t("viewer.renderingPrintPending")}</Box>
              )}
            </Box>
            <ViewerProgress
              key={JSON.stringify([connectionId, path])}
              variant="line"
              message={editProgressMessage}
              suppressed={Boolean(unsavedChangesDialogOpen || recoveryDraft || conflict)}
            />
          </Box>
        </Box>
      </Dialog>

      <RecoveredDraftDialog
        draft={recoveryDraft}
        fileSize={fileSize}
        fileModifiedAt={fileModifiedAt}
        error={editError}
        isResuming={isResumingRecoveryDraft}
        onDiscard={handleDiscardRecoveryDraft}
        onResume={handleResumeRecoveryDraft}
      />

      <ResponsiveDialogShell
        container={viewerFullscreenContainer}
        open={unsavedChangesDialogOpen}
        onClose={handleUnsavedChangesDialogClose}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            handleUnsavedChangesDialogClose();
          }
        }}
        title={t("viewer.edit.unsavedChangesTitle")}
        description={t("viewer.edit.unsavedChangesExitMessage")}
        actionNotice={
          editError || lockNotice ? (
            <Alert severity={editError ? "error" : "info"} role={editError ? "alert" : "status"}>
              {editError || lockNotice?.message}
            </Alert>
          ) : null
        }
        maxWidth="xs"
        disableAutoFocus
        disableEnforceFocus
        disableRestoreFocus
        onTransitionEntered={handleUnsavedChangesDialogEntered}
        onTransitionExited={handleUnsavedChangesDialogExited}
        actions={
          <>
            <Button
              ref={unsavedChangesCancelButtonRef}
              onClick={handleUnsavedChangesDialogClose}
              disabled={isSaving}
              autoFocus
              variant="outlined"
              sx={settingsUtilityButtonSx}
            >
              {t("common.actions.cancel")}
            </Button>
            <Button onClick={() => void handleUnsavedChangesDiscard()} disabled={isSaving} color="error" variant="contained">
              {t("common.actions.discard")}
            </Button>
            <Button
              onClick={() => void handleUnsavedChangesSave()}
              disabled={isSaving || readOnlyReason !== null || isAcquiring}
              variant="contained"
            >
              {t("common.actions.save")}
            </Button>
          </>
        }
      >
        {null}
      </ResponsiveDialogShell>

      <ResponsiveDialogShell
        container={viewerFullscreenContainer}
        open={conflict !== null}
        onClose={() => {}}
        disableClose
        title={t("viewer.text.conflictTitle")}
        description={t("viewer.text.conflictDescription")}
        maxWidth="xs"
        actions={
          conflict ? (
            <>
              <Button
                variant="outlined"
                autoFocus
                onClick={() => {
                  setDraftContent(conflict.serverContent);
                  setEditBaselineContent(conflict.serverContent);
                  clearDraft(connectionId, path, "markdown");
                  markEditSessionPristine();
                  // The question about unsaved changes has no purpose now.
                  handleUnsavedChangesDialogClose();
                  setConflict(null);
                  setReadOnlyReason((reason) => (reason === "conflict" ? null : reason));
                }}
              >
                {t("viewer.text.useSavedFile")}
              </Button>
              <Button
                variant="contained"
                onClick={() => {
                  if (conflict.draftContent !== null) setDraftContent(conflict.draftContent);
                  setEditBaselineContent(conflict.serverContent);
                  setConflict(null);
                  setReadOnlyReason((reason) => (reason === "conflict" ? null : reason));
                }}
              >
                {t("viewer.text.keepDraft")}
              </Button>
            </>
          ) : null
        }
      >
        {null}
      </ResponsiveDialogShell>

      <ViewerCommandPalette
        open={showCommands}
        onClose={() => setShowCommands(false)}
        shortcuts={isEditing ? markdownEditorShortcuts : markdownViewerShortcuts}
        commands={paletteCommands}
      />
      {noteCommands.dialog}
      {documentLinks.dialog}

      <KeyboardShortcutsHelp
        open={showViewerHelp}
        container={viewerFullscreenContainer}
        onClose={() => setShowViewerHelp(false)}
        shortcuts={markdownViewerShortcuts}
        title={t("keyboardShortcutsHelp.titles.markdownViewer")}
      />
      <KeyboardShortcutsHelp
        open={showEditorHelp}
        container={viewerFullscreenContainer}
        onClose={() => setShowEditorHelp(false)}
        shortcuts={markdownEditorShortcuts}
        title={t("keyboardShortcutsHelp.titles.markdownEditor")}
      />
    </>
  );
};

export default memo(MarkdownViewer);
