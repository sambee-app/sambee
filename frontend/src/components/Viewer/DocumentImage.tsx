import BrokenImageIcon from "@mui/icons-material/BrokenImageOutlined";
import { Box } from "@mui/material";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { logger } from "../../services/logger";
import { type DocumentTarget, markdownTarget, wikiTarget } from "./documentLinks";
import { useDocumentLinksContext } from "./useDocumentLinks";

const EXTERNAL_ADDRESS = /^https?:/i;

interface DocumentImageProps {
  src?: string;
  /** Set for `![[image.png]]`. The image can be in another folder of the vault. */
  wikiName?: string;
  alt?: string;
  title?: string;
  width?: string | number;
  height?: string | number;
}

function Placeholder({ label, failed }: { label: string; failed: boolean }) {
  const { t } = useTranslation();
  return (
    <Box
      component="span"
      role="img"
      aria-label={failed ? t("viewer.images.failed", { name: label }) : t("viewer.images.loading", { name: label })}
      title={failed ? t("viewer.images.failed", { name: label }) : undefined}
      sx={{
        display: "inline-flex",
        alignItems: "center",
        gap: 1,
        maxWidth: "100%",
        px: 1,
        py: 0.5,
        border: 1,
        borderStyle: "dashed",
        borderColor: "divider",
        borderRadius: 1,
        opacity: 0.8,
        overflowWrap: "anywhere",
      }}
    >
      {failed && <BrokenImageIcon fontSize="small" />}
      {label}
    </Box>
  );
}

function StoredImage({ target, alt, ...props }: { target: DocumentTarget } & Omit<DocumentImageProps, "src" | "wikiName">) {
  const { loadImage } = useDocumentLinksContext();
  const [state, setState] = useState<{ url: string } | "loading" | "failed">("loading");

  useEffect(() => {
    const controller = new AbortController();
    let url: string | null = null;
    setState("loading");
    loadImage(target, controller.signal)
      .then((blob) => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setState({ url });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        logger.info("An image of a document could not be loaded.", { error, image: target.label }, "document-links");
        setState("failed");
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [loadImage, target]);

  const label = alt || target.label;
  if (typeof state === "string") return <Placeholder label={label} failed={state === "failed"} />;
  return <img {...props} src={state.url} alt={alt ?? ""} onError={() => setState("failed")} />;
}

/** Images of the connection need the sign-in of the user, so the browser cannot load them by their address. */
export function DocumentImage({ src, wikiName, ...props }: DocumentImageProps) {
  const { documentPath } = useDocumentLinksContext();
  const target = useMemo(
    () =>
      wikiName !== undefined
        ? wikiTarget(documentPath, { target: wikiName, heading: null })
        : src
          ? markdownTarget(documentPath, src)
          : null,
    [documentPath, src, wikiName]
  );
  if (target) return <StoredImage target={target} {...props} />;
  if (src && EXTERNAL_ADDRESS.test(src)) return <img {...props} src={src} alt={props.alt ?? ""} />;
  return <Placeholder label={props.alt || src || ""} failed />;
}
