import { Box, Typography } from "@mui/material";
import { useTranslation } from "react-i18next";
import { DialogIdentifierDisplay } from "./DialogIdentifierDisplay";

const MAX_VISIBLE_ITEMS = 6;

interface DialogItemListProps {
  label: string;
  /** Items that can have different parents also show their location, because names can be the same. */
  items: readonly { name: string; location?: string }[];
}

/** Lists the items that a confirmation applies to. */
export function DialogItemList({ label, items }: DialogItemListProps) {
  const { t } = useTranslation();
  const values = items.map(({ name, location }) => (location === undefined ? name : `${location.replace(/\/$/, "")}/${name}`));
  const remainingCount = items.length - MAX_VISIBLE_ITEMS;

  return (
    <Box component="section" aria-label={label} sx={{ display: "flex", flexDirection: "column", gap: 0.75, minWidth: 0 }}>
      <Typography variant="body2" sx={{ color: (theme) => theme.palette.text.secondary }}>
        {label}
      </Typography>
      {values.slice(0, MAX_VISIBLE_ITEMS).map((value, index) => (
        <DialogIdentifierDisplay key={value} value={value} kind={items[index]?.location === undefined ? "fileName" : "path"} />
      ))}
      {remainingCount > 0 ? (
        <Typography variant="body2">{t("fileBrowser.confirmDelete.moreItems", { count: remainingCount })}</Typography>
      ) : null}
    </Box>
  );
}
