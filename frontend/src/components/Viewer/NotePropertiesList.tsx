import {
  CalendarToday,
  CheckBox,
  CheckBoxOutlineBlank,
  CheckBoxOutlined,
  FormatListBulleted,
  Link,
  LocalOfferOutlined,
  Notes,
  Numbers,
  Schedule,
  Shortcut,
  type SvgIconComponent,
} from "@mui/icons-material";
import { Box, Typography } from "@mui/material";
import { Fragment, memo, type ReactNode, useId, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ALIASES_PROPERTY, isSamePropertyName, readProperties, toCellValue } from "../../bases/notes/properties";
import { findWikiLinks, wikiLinkText } from "../../bases/notes/wikiLinks";
import { type CellValue, createCellFormatter } from "../../bases/values";
import { getCurrentRegionalLocale } from "../../i18n";
import { DocumentLink } from "./DocumentLink";
import { describeInvalidProperties } from "./NotePropertyDialog";

const WEB_ADDRESS = /^https?:\/\/\S+$/i;

const TYPE_ICONS: Readonly<Record<NonNullable<CellValue>["type"], SvgIconComponent>> = {
  text: Notes,
  number: Numbers,
  date: CalendarToday,
  datetime: Schedule,
  checkbox: CheckBoxOutlined,
  list: FormatListBulleted,
  tags: LocalOfferOutlined,
  link: Link,
  error: Notes,
};

const getIcon = (name: string, value: CellValue): SvgIconComponent =>
  isSamePropertyName(name, ALIASES_PROPERTY) ? Shortcut : TYPE_ICONS[value?.type ?? "text"];

/** The document styles define this color for links. It fits the background in each theme. */
const ACCENT_COLOR = "var(--sambee-syntax-link)";

const listItemSx = { px: 1, borderRadius: 1, overflowWrap: "anywhere", backgroundColor: "action.hover" } as const;
const tagSx = {
  px: 1,
  borderRadius: 4,
  overflowWrap: "anywhere",
  color: ACCENT_COLOR,
  backgroundColor: `color-mix(in srgb, ${ACCENT_COLOR} 12%, transparent)`,
} as const;

/** The properties of a document above its text. Users change them in the editor. */
export const NotePropertiesList = memo(function NotePropertiesList({ source }: { source: string }) {
  const { t } = useTranslation();
  const headingId = useId();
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
        const Icon = value.value ? CheckBox : CheckBoxOutlineBlank;
        return (
          <Icon
            role="img"
            aria-label={t(value.value ? "bases.cell.checked" : "bases.cell.unchecked")}
            sx={{ fontSize: "1.25rem", verticalAlign: "text-bottom", color: value.value ? ACCENT_COLOR : "inherit" }}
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
                <Box key={index} component="span" sx={value.type === "tags" ? tagSx : listItemSx}>
                  {item}
                </Box>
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
        mb: 4,
        fontSize: "0.9375rem",
        lineHeight: 1.5,
        // The properties describe the file. A printed document contains only the text.
        "@media print": { display: "none" },
      }}
    >
      {properties.status === "invalid" ? (
        <Typography variant="body2" role="note" sx={{ color: "inherit" }}>
          {describeInvalidProperties(t, properties)}
        </Typography>
      ) : (
        <>
          <Typography id={headingId} component="div" sx={{ mb: 0.75, color: "inherit", fontWeight: 600 }}>
            {t("viewer.properties.label")}
          </Typography>
          <Box
            component="dl"
            aria-labelledby={headingId}
            sx={{
              display: "grid",
              gridTemplateColumns: "fit-content(min(42%, 16rem)) minmax(0, 1fr)",
              columnGap: 3,
              rowGap: 0.75,
              m: 0,
            }}
          >
            {properties.entries.map(({ name, value }) => {
              const cell = toCellValue(name, value);
              const Icon = getIcon(name, cell);
              return (
                <Fragment key={name}>
                  <Box component="dt" sx={{ display: "flex", gap: 1, m: 0, fontWeight: 400, opacity: 0.75 }}>
                    <Icon aria-hidden="true" sx={{ flexShrink: 0, mt: "0.2em", fontSize: "1.0625rem" }} />
                    <Box component="span" sx={{ minWidth: 0, overflowWrap: "anywhere" }}>
                      {name}
                    </Box>
                  </Box>
                  <Box component="dd" sx={{ m: 0, minWidth: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                    {renderValue(cell)}
                  </Box>
                </Fragment>
              );
            })}
          </Box>
        </>
      )}
    </Box>
  );
});
