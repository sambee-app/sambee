import type { Root } from "mdast";
import { type ContentProviderRegistry, readViewerContent, type VirtualItemHandle } from "../../pages/FileBrowser/contentProviders";
import type { FileRevision } from "../../services/fileRevision";
import { normalizeMarkdownSource } from "../../utils/markdownCodePreparation";
import { recordMarkdownPreparation } from "../../utils/markdownSyntax";
import type { VersionedText } from "./saveUnlessChanged";

/** The text of a Markdown file in the form that the viewer shows. */
export interface MarkdownDocument extends VersionedText {
  /** Set if the preparation already parsed the text. */
  tree?: Root;
}

interface ReadOptions {
  signal: AbortSignal;
  virtualSource?: VirtualItemHandle;
}

export async function readMarkdownSource(
  connectionId: string,
  path: string,
  options: ReadOptions,
  registry: ContentProviderRegistry
): Promise<VersionedText> {
  let revision: FileRevision | null = null;
  const onRevision = (value: FileRevision) => {
    revision = value;
  };
  const blob = await readViewerContent(connectionId, path, { kind: "text" }, { ...options, onRevision }, registry);
  const start = performance.now();
  const text = await blob.text();
  recordMarkdownPreparation("decode-elapsed", start);
  return { text, revision };
}

export async function prepareMarkdownDocument({ text, revision }: VersionedText, signal: AbortSignal): Promise<MarkdownDocument> {
  const start = performance.now();
  let tree: Root | undefined;
  const normalized = await normalizeMarkdownSource(text, signal, (prepared) => {
    tree = prepared;
  });
  signal.throwIfAborted();
  recordMarkdownPreparation("load-normalization-elapsed", start);
  return { text: normalized, revision, tree };
}

export async function readMarkdownDocument(
  connectionId: string,
  path: string,
  options: ReadOptions,
  registry: ContentProviderRegistry
): Promise<MarkdownDocument> {
  return prepareMarkdownDocument(await readMarkdownSource(connectionId, path, options, registry), options.signal);
}
