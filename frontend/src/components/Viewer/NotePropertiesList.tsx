import CheckBoxIcon from "@mui/icons-material/CheckBox";
import CheckBoxOutlineBlankIcon from "@mui/icons-material/CheckBoxOutlineBlank";
import { Box, Typography } from "@mui/material";
import { Fragment, memo, type ReactNode, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { readProperties, toCellValue } from "../../bases/notes/properties";
import { findWikiLinks, wikiLinkText } from "../../bases/notes/wikiLinks";
import { type CellValue, createCellFormatter } from "../../bases/values";
import { getCurrentRegionalLocale } from "../../i18n";
import { CompactBadge } from "../CompactBadge";
import { DocumentLink } from "./DocumentLink";
import { describeInvalidProperties } from "./NotePropertyDialog";

const WEB_ADDRESS = /^https?:\/\/\S+$/i;

/** The properties of a document above its text. Users change them in the editor. */
export const NotePropertiesList = memo(function NotePropertiesList({ source }: { source: string }) {
  const { t } = useTranslation();
  const properties = useMemo(() => readProperties(source), [source]);
  const format = useMemo(() => createCellFormatter(getCurrentRegionalLocale()), []);

  if (properties.status === "none" || (properties.status === "valid" && properties.entries.length === 0)) return null;

  const renderText = (text: string): ReactNode => {
    if (WEB_ADDRESS.test(text)) {
      return (
        <a href={text} target="_blank" rel="noopener noreferrer">
          {text}
        </a>
      );
    }
    const parts: ReactNode[] = [];
    let offset = 0;
    for (const link of findWikiLinks(text)) {
      parts.push(
        text.slice(offset, link.from),
        <DocumentLink key={link.from} link={link}>
          {wikiLinkText(link)}
        </DocumentLink>
      );
      offset = link.to;
    }
    return parts.length > 0 ? [...parts, text.slice(offset)] : text;
  };

  const renderValue = (value: CellValue): ReactNode => {
    if (value === null) return null;
    switch (value.type) {
      case "checkbox": {
        const Icon = value.value ? CheckBoxIcon : CheckBoxOutlineBlankIcon;
        return (
          <Icon
            role="img"
            aria-label={t(value.value ? "bases.cell.checked" : "bases.cell.unchecked")}
            sx={{ fontSize: 20, verticalAlign: "text-bottom" }}
          />
        );
      }
      case "tags":
      case "list":
        return (
          <Box component="span" sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 0.5 }}>
            {value.items.map((item, index) =>
              findWikiLinks(item).length > 0 || WEB_ADDRESS.test(item) ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: A list can contain the same value two times.
                <span key={index}>{renderText(item)}</span>
              ) : (
                // biome-ignore lint/suspicious/noArrayIndexKey: A list can contain the same value two times.
                <CompactBadge key={index} size="small" variant="outlined" label={item} sx={{ color: "inherit" }} />
              )
            )}
          </Box>
        );
      case "text":
        return renderText(value.value);
      case "link":
        return renderText(`[[${value.target ?? ""}${value.text === value.target ? "" : `|${value.text}`}]]`);
      default:
        return format(value);
    }
  };

  return (
    <Box
      data-testid="note-properties"
      sx={{
        mb: 3,
        pb: 1.5,
        borderBottom: 1,
        borderColor: "divider",
        fontSize: "0.875rem",
        lineHeight: 1.6,
        // The properties describe the file. A printed document contains only the text.
        "@media print": { display: "none" },
      }}
    >
      {properties.status === "invalid" ? (
        <Typography variant="body2" role="note" sx={{ color: "inherit" }}>
          {describeInvalidProperties(t, properties)}
        </Typography>
      ) : (
        <Box
          component="dl"
          aria-label={t("viewer.properties.label")}
          sx={{
            display: "grid",
            gridTemplateColumns: "minmax(auto, min(40%, 14rem)) minmax(0, 1fr)",
            columnGap: 2,
            rowGap: 0.25,
            m: 0,
          }}
        >
          {properties.entries.map(({ name, value }) => (
            <Fragment key={name}>
              <Box component="dt" sx={{ m: 0, fontWeight: 400, opacity: 0.75, overflowWrap: "anywhere" }}>
                {name}
              </Box>
              <Box component="dd" sx={{ m: 0, minWidth: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                {renderValue(toCellValue(name, value))}
              </Box>
            </Fragment>
          ))}
        </Box>
      )}
    </Box>
  );
});
