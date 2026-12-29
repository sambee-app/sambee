import type { ReactNode } from "react";
import type { WikiLink } from "../../bases/notes/wikiLinks";
import { markdownTarget, wikiTarget } from "./documentLinks";
import { useDocumentLinksContext } from "./useDocumentLinks";

interface DocumentLinkProps {
  /** The address of a Markdown link, or a link in double brackets. */
  link: string | Pick<WikiLink, "target" | "heading">;
  children?: ReactNode;
}

/** A link to another file of the connection. Sambee opens it in the same viewer. */
export function DocumentLink({ link, children }: DocumentLinkProps) {
  const { documentPath, canOpen, open } = useDocumentLinksContext();
  const target = typeof link === "string" ? markdownTarget(documentPath, link) : wikiTarget(documentPath, link);
  if (!target || !canOpen) return <span>{children}</span>;
  return (
    // The file is not known before the click, so the address cannot contain it.
    // biome-ignore lint/a11y/useValidAnchor: A button cannot wrap with the text of a paragraph.
    <a
      href="#"
      onClick={(event) => {
        event.preventDefault();
        open(target);
      }}
    >
      {children}
    </a>
  );
}
