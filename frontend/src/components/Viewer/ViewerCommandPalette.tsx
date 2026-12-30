import SearchIcon from "@mui/icons-material/Search";
import { Box, InputAdornment, List, ListItemButton, TextField, Typography } from "@mui/material";
import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { filterCommands } from "../../config/commandSearch";
import { VIEWER_SHORTCUTS } from "../../config/keyboardShortcuts";
import { getViewerCommands, type ViewerCommand } from "../../config/viewerCommands";
import { type KeyboardShortcut, matchesKeyboardShortcut } from "../../hooks/useKeyboardShortcuts";
import { ResponsiveDialogShell } from "../Dialog/ResponsiveDialogShell";
import { QuickBarResultRow, quickBarDropdownActiveRow } from "../FileBrowser/QuickBarResultRow";
import { viewerFullscreenContainer } from "./viewerSurfaces";

const RESULTS_HEIGHT = "min(420px, 60dvh)";

interface ViewerCommandPaletteProps {
  open: boolean;
  onClose: () => void;
  shortcuts: readonly KeyboardShortcut[];
  /** Commands without a shortcut. They come first. */
  commands?: readonly ViewerCommand[];
}

interface CommandListProps {
  commands: readonly ViewerCommand[];
  onSelect: (command: ViewerCommand) => void;
  onClose: () => void;
}

function CommandList({ commands, onSelect, onClose }: CommandListProps) {
  const { t } = useTranslation();
  const id = useId();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const activeRef = useRef<HTMLDivElement>(null);
  const results = useMemo(() => filterCommands(commands, query), [commands, query]);
  const active = results[activeIndex];

  // biome-ignore lint/correctness/useExhaustiveDependencies: Scroll when another command becomes active.
  useEffect(() => {
    activeRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [activeIndex, results]);

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    const last = results.length - 1;
    if (matchesKeyboardShortcut(event.nativeEvent, VIEWER_SHORTCUTS.COMMAND_PALETTE)) onClose();
    else if (event.key === "ArrowDown") setActiveIndex(activeIndex >= last ? 0 : activeIndex + 1);
    else if (event.key === "ArrowUp") setActiveIndex(activeIndex <= 0 ? Math.max(last, 0) : activeIndex - 1);
    else if (event.key === "Enter" && active) onSelect(active);
    else return;
    event.preventDefault();
  };

  return (
    <>
      <TextField
        autoFocus
        fullWidth
        size="small"
        value={query}
        placeholder={t("viewer.commands.search")}
        onChange={(event) => {
          setQuery(event.target.value);
          setActiveIndex(0);
        }}
        onKeyDown={handleKeyDown}
        slotProps={{
          input: {
            startAdornment: (
              <InputAdornment position="start">
                <SearchIcon fontSize="small" />
              </InputAdornment>
            ),
          },
          htmlInput: {
            role: "combobox",
            "aria-label": t("viewer.commands.search"),
            "aria-expanded": true,
            "aria-controls": `${id}-list`,
            "aria-activedescendant": active ? `${id}-${active.id}` : undefined,
            autoComplete: "off",
          },
        }}
      />
      <List
        id={`${id}-list`}
        role="listbox"
        aria-label={t("viewer.commands.title")}
        sx={{ mt: 1, height: RESULTS_HEIGHT, overflowY: "auto" }}
      >
        {results.map((command, index) => (
          <ListItemButton
            key={command.id}
            id={`${id}-${command.id}`}
            ref={index === activeIndex ? activeRef : undefined}
            component="div"
            role="option"
            aria-selected={index === activeIndex}
            tabIndex={-1}
            onClick={() => onSelect(command)}
            onMouseDown={(event) => event.preventDefault()}
            sx={index === activeIndex ? quickBarDropdownActiveRow : undefined}
          >
            <QuickBarResultRow
              result={{
                kind: "result",
                id: command.id,
                value: command.id,
                icon: "command",
                primaryText: command.title,
                shortcutLabel: command.shortcutLabel,
              }}
            />
          </ListItemButton>
        ))}
        {results.length === 0 && (
          <Typography role="status" variant="body2" sx={{ p: 2, color: "text.secondary" }}>
            {t("viewer.commands.noResults", { query })}
          </Typography>
        )}
      </List>
    </>
  );
}

/** Runs the actions of a viewer by name. It opens with the same shortcut as the commands of the file browser. */
export function ViewerCommandPalette({ open, onClose, shortcuts, commands }: ViewerCommandPaletteProps) {
  const { t } = useTranslation();
  const previousFocus = useRef<Element | null>(null);
  const selected = useRef<ViewerCommand | null>(null);
  const available = useMemo(() => (open ? getViewerCommands(shortcuts, commands) : []), [open, shortcuts, commands]);

  useLayoutEffect(() => {
    if (open) previousFocus.current = document.activeElement;
  }, [open]);

  // The command starts after the palette released the focus, because commands can move the focus or open a dialog.
  useEffect(() => {
    if (open) return;
    if (previousFocus.current instanceof HTMLElement && previousFocus.current.isConnected) {
      previousFocus.current.focus({ preventScroll: true });
    }
    previousFocus.current = null;
    const command = selected.current;
    selected.current = null;
    command?.run();
  }, [open]);

  return (
    <ResponsiveDialogShell
      open={open}
      onClose={onClose}
      container={viewerFullscreenContainer}
      title={t("viewer.commands.title")}
      maxWidth="sm"
      disableRestoreFocus
    >
      <Box>
        <CommandList
          commands={available}
          onClose={onClose}
          onSelect={(command) => {
            selected.current = command;
            onClose();
          }}
        />
      </Box>
    </ResponsiveDialogShell>
  );
}
