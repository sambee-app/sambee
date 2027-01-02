import { ArrowDownward, ArrowUpward, Clear, Sort, Tune, ViewAgendaOutlined } from "@mui/icons-material";
import { Box, Button, IconButton, MenuItem, MenuList, TextField, Typography } from "@mui/material";
import { type ReactNode, type Ref, useId, useRef } from "react";
import { useTranslation } from "react-i18next";
import { viewerFullscreenContainer } from "../../components/Viewer/viewerSurfaces";
import { TOUCH_TARGET_MIN_SIZE_PX } from "../../theme/constants";
import type { SortKey } from "../protocol";
import { BarPanel, BaseBarButton, type ColumnChoices, columnItems } from "./BaseBarControls";
import { BaseSheet } from "./BaseSheet";
import { endsFirstPart } from "./choiceOrder";
import { ColumnIcon } from "./propertyIcons";
import type { ViewEdits } from "./useViewEdits";
import type { PropertyOption } from "./viewOptions";

/** The controls for the sort order and the group. They are in panels. On phones, one sheet contains all of them. */

const ROW_BUTTON_SIZE_PX = 32;
const DISABLED_OPACITY = 0.38;
const DIRECTION_WIDTH_PX = { mouse: 136, touch: 160 } as const;
const ASCENDING = "ascending";
const DESCENDING = "descending";

interface ChoiceFieldProps {
  label: string;
  /** Without this, the label is only for screen readers. */
  showLabel?: boolean;
  value: string;
  disabled: boolean;
  isTouch: boolean;
  width?: number;
  inputRef?: Ref<HTMLInputElement>;
  onChange: (value: string) => void;
  children: ReactNode;
}

function ChoiceField({ label, showLabel, value, disabled, isTouch, width, inputRef, onChange, children }: ChoiceFieldProps) {
  return (
    <TextField
      select
      size="small"
      label={showLabel ? label : undefined}
      value={value}
      disabled={disabled}
      inputRef={inputRef}
      onChange={(event) => onChange(event.target.value)}
      slotProps={{
        // A visible label is also the text of the empty field.
        select: { displayEmpty: !showLabel, MenuProps: { container: viewerFullscreenContainer } },
        htmlInput: showLabel ? undefined : { "aria-label": label },
      }}
      sx={{
        flex: width ? `0 0 ${width}px` : "1 1 160px",
        minWidth: 0,
        "& .MuiInputBase-root, & .MuiInputLabel-root": { fontSize: isTouch ? 16 : 14 },
        "& .MuiInputBase-root": { minHeight: isTouch ? TOUCH_TARGET_MIN_SIZE_PX : undefined },
      }}
    >
      {children}
    </TextField>
  );
}

const columnOption = (column: PropertyOption, index: number, columns: readonly PropertyOption[]) => (
  <MenuItem key={column.id} value={column.id} divider={endsFirstPart(columns, index)}>
    <Box component="span" sx={{ display: "flex", alignItems: "center", gap: 1, minWidth: 0 }}>
      <ColumnIcon column={column} />
      <Box component="span" sx={{ overflow: "hidden", textOverflow: "ellipsis" }}>
        {column.label}
      </Box>
    </Box>
  </MenuItem>
);

interface DirectionFieldProps {
  sortKey: SortKey;
  /** Name of the property. */
  name: string;
  disabled: boolean;
  isTouch: boolean;
  onChange: (key: SortKey) => void;
}

function DirectionField({ sortKey, name, disabled, isTouch, onChange }: DirectionFieldProps) {
  const { t } = useTranslation();
  return (
    <ChoiceField
      label={t("bases.viewSettings.direction", { name })}
      value={sortKey.descending ? DESCENDING : ASCENDING}
      disabled={disabled}
      isTouch={isTouch}
      width={isTouch ? DIRECTION_WIDTH_PX.touch : DIRECTION_WIDTH_PX.mouse}
      onChange={(value) => onChange({ ...sortKey, descending: value === DESCENDING })}
    >
      <MenuItem value={ASCENDING}>{t("bases.viewSettings.ascending")}</MenuItem>
      <MenuItem value={DESCENDING}>{t("bases.viewSettings.descending")}</MenuItem>
    </ChoiceField>
  );
}

interface RowButtonProps {
  label: string;
  icon: ReactNode;
  disabled: boolean;
  isTouch: boolean;
  onClick: () => void;
}

/** It can have the focus also if it is disabled. Otherwise, the focus would get lost at the end of the list. */
function RowButton({ label, icon, disabled, isTouch, onClick }: RowButtonProps) {
  const size = isTouch ? TOUCH_TARGET_MIN_SIZE_PX : ROW_BUTTON_SIZE_PX;
  return (
    <IconButton
      color="inherit"
      aria-label={label}
      title={label}
      aria-disabled={disabled}
      onClick={disabled ? undefined : onClick}
      sx={{ width: size, height: size, opacity: disabled ? DISABLED_OPACITY : 1 }}
    >
      {icon}
    </IconButton>
  );
}

interface EditorProps {
  edits: ViewEdits;
  isTouch: boolean;
}

/** All properties. The ones in the table come first. */
const viewProperties = ({ columns, options }: ViewEdits): readonly PropertyOption[] => options(columns.map(({ id }) => id));

interface SortEditorProps extends EditorProps {
  onSort: (sort: readonly SortKey[]) => void;
  /** A property has a new position. */
  onMoved: (name: string, position: number, count: number) => void;
}

function SortEditor({ edits, isTouch, onSort, onMoved }: SortEditorProps) {
  const { t } = useTranslation();
  const addField = useRef<HTMLInputElement>(null);
  const { sort, isLocked } = edits;
  const properties = viewProperties(edits);
  const isFree = ({ id }: PropertyOption) => sort.every(({ columnId }) => columnId !== id);
  const shared = { disabled: isLocked, isTouch };
  return (
    <Box sx={{ display: "flex", flexDirection: "column", gap: isTouch ? 2 : 1 }}>
      {sort.map((key, index) => {
        const name = properties.find(({ id }) => id === key.columnId)?.label ?? "";
        const change = (next: SortKey) => onSort(sort.with(index, next));
        const moveTo = (position: number) => {
          onSort(sort.toSpliced(index, 1).toSpliced(position, 0, key));
          onMoved(name, position + 1, sort.length);
        };
        return (
          <Box key={key.columnId} sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}>
            <ChoiceField
              {...shared}
              label={t("bases.viewSettings.property", { position: index + 1 })}
              value={key.columnId}
              onChange={(columnId) => change({ ...key, columnId })}
            >
              {properties.filter((column) => column.id === key.columnId || isFree(column)).map(columnOption)}
            </ChoiceField>
            <DirectionField {...shared} sortKey={key} name={name} onChange={change} />
            <Box sx={{ display: "flex" }}>
              <RowButton
                label={t("bases.viewSettings.moveUp", { name })}
                icon={<ArrowUpward fontSize="small" />}
                disabled={isLocked || index === 0}
                isTouch={isTouch}
                onClick={() => moveTo(index - 1)}
              />
              <RowButton
                label={t("bases.viewSettings.moveDown", { name })}
                icon={<ArrowDownward fontSize="small" />}
                disabled={isLocked || index === sort.length - 1}
                isTouch={isTouch}
                onClick={() => moveTo(index + 1)}
              />
              <RowButton
                label={t("bases.viewSettings.remove", { name })}
                icon={<Clear fontSize="small" />}
                disabled={isLocked}
                isTouch={isTouch}
                onClick={() => {
                  onSort(sort.toSpliced(index, 1));
                  addField.current?.focus();
                }}
              />
            </Box>
          </Box>
        );
      })}
      <Box sx={{ display: "flex" }}>
        <ChoiceField
          {...shared}
          label={t("bases.viewSettings.addSort")}
          showLabel
          value=""
          inputRef={addField}
          onChange={(columnId) => onSort([...sort, { columnId, descending: false }])}
        >
          {properties.filter(isFree).map(columnOption)}
        </ChoiceField>
      </Box>
    </Box>
  );
}

interface GroupEditorProps extends EditorProps {
  onGroup: (group: SortKey | null) => void;
}

function GroupEditor({ edits, isTouch, onGroup }: GroupEditorProps) {
  const { t } = useTranslation();
  const { group, isLocked } = edits;
  const properties = viewProperties(edits);
  const shared = { disabled: isLocked, isTouch };
  return (
    <Box sx={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 1 }}>
      <ChoiceField
        {...shared}
        label={t("bases.viewSettings.groupProperty")}
        value={group?.columnId ?? ""}
        onChange={(columnId) => onGroup(columnId ? { columnId, descending: group?.descending ?? false } : null)}
      >
        <MenuItem value="">{t("bases.viewSettings.noGroup")}</MenuItem>
        {properties.map(columnOption)}
      </ChoiceField>
      {group && (
        <DirectionField
          {...shared}
          sortKey={group}
          name={properties.find(({ id }) => id === group.columnId)?.label ?? ""}
          onChange={onGroup}
        />
      )}
    </Box>
  );
}

/** On phones, each of them opens the same sheet. */
export type EditPanel = "sort" | "group";

interface BaseEditControlsProps extends SortEditorProps, GroupEditorProps {
  open: EditPanel | null;
  columnChoices: ColumnChoices;
  isPhone: boolean;
  /** There is no space for the texts of the buttons. */
  iconOnly: boolean;
  onOpenChange: (open: EditPanel | null) => void;
  onClosed: () => void;
}

/** The buttons **Sort** and **Group**. On phones, one button opens a sheet that also contains the columns. */
export function BaseEditControls({ open, columnChoices, isPhone, iconOnly, onOpenChange, onClosed, ...editors }: BaseEditControlsProps) {
  const { t } = useTranslation();
  const columnsTitle = useId();
  const sortLabel = t("bases.viewSettings.sort");
  const groupLabel = t("bases.viewSettings.group");
  const close = () => onOpenChange(null);
  if (!isPhone) {
    const panel = { isTouch: editors.isTouch, onClose: close, onClosed };
    return (
      <>
        <BarPanel
          {...panel}
          open={open === "sort"}
          onOpen={() => onOpenChange("sort")}
          label={sortLabel}
          icon={<Sort />}
          text={iconOnly ? undefined : sortLabel}
        >
          <SortEditor {...editors} />
        </BarPanel>
        <BarPanel
          {...panel}
          open={open === "group"}
          onOpen={() => onOpenChange("group")}
          label={groupLabel}
          icon={<ViewAgendaOutlined />}
          text={iconOnly ? undefined : groupLabel}
        >
          <GroupEditor {...editors} />
        </BarPanel>
      </>
    );
  }
  const sheetTitle = t("bases.viewSettings.sheetTitle");
  const heading = (text: string, id?: string) => (
    <Typography id={id} component="h3" sx={{ mb: 1.5, fontSize: 14, fontWeight: 600, color: "text.secondary" }}>
      {text}
    </Typography>
  );
  return (
    <>
      <BaseBarButton label={sheetTitle} icon={<Tune />} iconOnly isTouch onClick={() => onOpenChange("sort")} />
      <BaseSheet
        open={open !== null}
        title={sheetTitle}
        // The sheet covers almost the complete screen.
        action={
          <Button onClick={close} sx={{ minHeight: TOUCH_TARGET_MIN_SIZE_PX, flexShrink: 0 }}>
            {t("common.actions.close")}
          </Button>
        }
        onClose={close}
      >
        <Box sx={{ overflowY: "auto", overscrollBehavior: "contain" }}>
          <Box component="section" sx={{ p: 2 }}>
            {heading(sortLabel)}
            <SortEditor {...editors} />
          </Box>
          <Box component="section" sx={{ p: 2, borderTop: 1, borderColor: "divider" }}>
            {heading(groupLabel)}
            <GroupEditor {...editors} />
          </Box>
          <Box component="section" sx={{ pt: 2, borderTop: 1, borderColor: "divider" }}>
            <Box sx={{ px: 2 }}>{heading(t("bases.columns"), columnsTitle)}</Box>
            <MenuList aria-labelledby={columnsTitle} sx={{ pt: 0 }}>
              {columnItems(columnChoices, true)}
            </MenuList>
          </Box>
        </Box>
      </BaseSheet>
    </>
  );
}
