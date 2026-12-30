import type { ComponentProps, ReactNode } from "react";
import type { WikiLink } from "../../bases/notes/wikiLinks";
import { decodeFragment, markdownTarget, wikiTarget } from "./documentLinks";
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

/**
 * A link to a heading or a footnote of the same document. The browser must not follow it: this would add a history entry
 * without the state of the open tabs, and Sambee would load the document again.
 */
export function HeadingLink({ href, children, ...props }: ComponentProps<"a"> & { href: string }) {
  const { openHeading } = useDocumentLinksContext();
  return (
    <a
      {...props}
      href={href}
      onClick={(event) => {
        event.preventDefault();
        openHeading(decodeFragment(href));
      }}
    >
      {children}
    </a>
  );
}
