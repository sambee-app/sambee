import { useCallback, useEffect } from "react";

/**
 * Keep the document filename in the tab title and omit its extension for PDF printing.
 * `title` replaces the filename in the tab, for viewers that show a different name.
 */
export function useViewerDocumentTitle(filename: string, title: string = filename): () => void {
  const extensionIndex = filename.lastIndexOf(".");
  const printTitle = extensionIndex > 0 ? filename.slice(0, extensionIndex) : filename;

  useEffect(() => {
    const previousTitle = document.title;
    document.title = title;
    const beforePrint = () => {
      if (document.title === title) document.title = printTitle;
    };
    const afterPrint = () => {
      if (document.title === printTitle) document.title = title;
    };
    window.addEventListener("beforeprint", beforePrint);
    window.addEventListener("afterprint", afterPrint);
    return () => {
      window.removeEventListener("beforeprint", beforePrint);
      window.removeEventListener("afterprint", afterPrint);
      if (document.title === title || document.title === printTitle) document.title = previousTitle;
    };
  }, [title, printTitle]);

  return useCallback(() => {
    const previousTitle = document.title;
    document.title = printTitle;
    try {
      window.print();
    } catch (error) {
      if (document.title === printTitle) document.title = previousTitle;
      throw error;
    }
  }, [printTitle]);
}
