import { Typography } from "@mui/material";

/** The distance to the text of the menu item, in theme spacing units. */
const MIN_GAP = 3;

/**
 * The keyboard shortcut of a menu item, at the end of the line. It must be the last child of the item.
 * Phones do not have a keyboard, so they do not show it.
 */
export function MenuShortcut({ shortcut }: { shortcut: string | undefined }) {
  if (!shortcut) return null;
  return (
    <Typography
      component="kbd"
      variant="caption"
      sx={{
        display: { xs: "none", sm: "inline" },
        marginInlineStart: "auto",
        paddingInlineStart: MIN_GAP,
        color: "text.secondary",
        whiteSpace: "nowrap",
      }}
    >
      {shortcut}
    </Typography>
  );
}
