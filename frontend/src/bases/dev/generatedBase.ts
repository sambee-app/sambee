import {
  fullPropertyId,
  namedViews,
  ownValue,
  propertyLabel,
  SUMMARY_KIND_BY_NAME,
  toSortKeys,
  viewColumnIds,
  viewIds,
} from "../baseProperties";
import type { BaseSessionRequest } from "../baseSession";
import { parseBase } from "../engine/format/file";
import type { Base } from "../engine/query/base";
import { isSameFileName, type LinkValue, linkToFile } from "../links";
import {
  type BaseColumn,
  type BaseGroup,
  type BaseQuery,
  type BaseRequest,
  type BaseResponse,
  type BaseResult,
  type BaseRow,
  type BaseStatus,
  type BaseSummaries,
  type CellId,
  cellKey,
  type RowHeight,
  type SortKey,
  type SummaryKind,
} from "../protocol";
import { type CellFormatter, type CellValue, createCellFormatter } from "../values";
import { toYaml } from "../yamlText";

/** Generated data for the table preview. It uses the same messages as the bases worker, but it has no notes and no files. */

const SEED = 20_261_229;
const DAY_MS = 86_400_000;
const FIRST_DAY = Date.UTC(2026, 6, 1);
const MINUTES_PER_DAY = 1_440;

/** Mulberry32. The data is the same after each reload, so that screenshots are comparable. */
function createRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const STATUSES = ["In progress", "Planned", "Waiting", "Done", "Paused"];
const TAGS = [
  "web",
  "design",
  "sales",
  "internal",
  "research",
  "inbox/to-read",
  "client/north",
  "client/south",
  "urgent",
  "long-term-planning",
];
const PEOPLE = ["Anna Berg", "Björn Dahl", "Chiara Rossi", "Daichi Mori", "Elif Kaya", "Fatou Diop"];
/** There is no note for this person. */
const MISSING_PERSON = "Greta Holm";
const personPath = (name: string) => `People/${name}.md`;
const CITIES = ["Berlin", "Lisbon", "Osaka", "Toronto", "Zürich"];
const TOPICS = [
  "Website relaunch",
  "Price list",
  "Trade fair booth",
  "Customer survey",
  "Office move",
  "Product photos",
  "Newsletter",
  "Training plan",
];
const LONG_TEXT =
  "The first draft is ready, but the numbers for the second quarter are missing. Ask the team in the next meeting, then send the document to all partners before the end of the week.";

const COLUMNS: readonly BaseColumn[] = [
  { id: "file.name", label: "Name", type: "link", source: "file" },
  { id: "note.status", label: "Status", type: "text", source: "note" },
  { id: "note.due", label: "Due", type: "date", source: "note" },
  { id: "note.done", label: "Done", type: "checkbox", source: "note" },
  { id: "note.tags", label: "Tags", type: "tags", source: "note" },
  { id: "note.budget", label: "Budget", type: "number", source: "note" },
  { id: "note.owner", label: "Owner", type: "link", source: "note" },
  { id: "note.summary", label: "Summary", type: "text", source: "note" },
  { id: "note.team", label: "Team", type: "list", source: "note" },
  { id: "note.spent", label: "Spent", type: "number", source: "note" },
  { id: "formula.remaining", label: "Remaining", type: "number", source: "formula" },
  { id: "note.city", label: "City", type: "text", source: "note" },
  { id: "note.meeting", label: "Next meeting", type: "datetime", source: "note" },
  { id: "note.priority", label: "Priority", type: "number", source: "note" },
  { id: "note.approved", label: "Approved", type: "checkbox", source: "note" },
  { id: "note.started", label: "Started", type: "date", source: "note" },
  { id: "formula.score", label: "Score", type: "number", source: "formula" },
  { id: "note.reference", label: "Reference", type: "text", source: "note" },
  { id: "file.size", label: "Size", type: "number", source: "file" },
  { id: "file.mtime", label: "Modified", type: "datetime", source: "file" },
];

const MAX_FILES = 100;

type CellChanged = Extract<BaseResponse, { type: "cell-changed" }>;

/** The names of the properties in the notes. */
export const PREVIEW_PROPERTIES: readonly string[] = COLUMNS.filter(({ source }) => source === "note").map(({ label }) => label);

/** The unsaved changes of the preview start with this text. */
export const PREVIEW_BASE = toYaml({
  // The page translates the names of the facts about the file.
  properties: Object.fromEntries(COLUMNS.filter(({ source }) => source !== "file").map(({ id, label }) => [id, { displayName: label }])),
  views: [
    {
      type: "table",
      name: "Active",
      groupBy: { property: "note.status", direction: "ASC" },
      order: ["file.name", "note.status", "note.due", "note.done", "note.tags", "note.budget", "note.owner", "note.summary"],
      sort: [{ property: "note.due", direction: "ASC" }],
      summaries: { "note.due": "Earliest", "note.budget": "Sum", "note.done": "Checked" },
    },
    {
      type: "table",
      name: "All columns",
      order: COLUMNS.map(({ id }) => id),
      sort: [{ property: "file.name", direction: "ASC" }],
      summaries: { "note.budget": "Average", "note.due": "Latest" },
    },
    {
      type: "table",
      name: "Details with high rows",
      order: ["file.name", "note.summary", "note.team", "note.tags", "note.status"],
      sort: [{ property: "file.name", direction: "ASC" }],
      rowHeight: "tall",
    },
  ],
});

/** The settings of a view that the preview supports. */
interface ViewDefinition {
  id: string;
  rowHeight: RowHeight;
  columns: readonly BaseColumn[];
  group: SortKey | null;
  sort: readonly SortKey[];
  summaries: readonly [columnId: string, kind: SummaryKind][];
}

function toDefinition(base: Base, viewId: string): ViewDefinition {
  const views = base.views ?? [];
  const view = views[viewIds(views).indexOf(viewId)];
  if (!view) throw new Error(`The preview has no view with the ID ${viewId}.`);
  const sizes = view["columnSize"] as Record<string, number> | undefined;
  return {
    id: viewId,
    rowHeight: view["rowHeight"] === "tall" ? "tall" : "short",
    columns: viewColumnIds(view).flatMap((id) => {
      const column = COLUMNS.find((known) => known.id === id);
      const width = ownValue(sizes, id);
      return column ? { ...column, label: propertyLabel(base, id), ...(width !== undefined && { width }) } : [];
    }),
    group: toSortKeys(view.groupBy && [view.groupBy])[0] ?? null,
    sort: toSortKeys(view.sort),
    summaries: Object.entries(view.summaries ?? {}).flatMap(([id, name]): [string, SummaryKind][] => {
      const kind = SUMMARY_KIND_BY_NAME.get(name);
      return kind ? [[fullPropertyId(id), kind]] : [];
    }),
  };
}

const isoDate = (day: number) => new Date(FIRST_DAY + day * DAY_MS).toISOString().slice(0, 10);

function generateRow(index: number, random: () => number): CellValue[] {
  const pick = <Value>(values: readonly Value[]): Value => values[Math.floor(random() * values.length)] as Value;
  const some = (values: readonly string[], maximum: number) => [
    ...new Set(Array.from({ length: Math.floor(random() * (maximum + 1)) }, () => pick(values))),
  ];
  const optional = (value: CellValue): CellValue => (random() < 0.15 ? null : value);
  const datetime = (day: number): CellValue => {
    const minutes = Math.floor((random() * MINUTES_PER_DAY) / 15) * 15;
    return {
      type: "datetime",
      value: `${isoDate(day)}T${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`,
    };
  };
  const list = (type: "list" | "tags", items: string[]): CellValue => (items.length > 0 ? { type, items } : null);

  const longName = index % 23 === 7 ? ", second version with all corrections from the last meeting" : "";
  const name = `${pick(TOPICS)} ${index + 1}${longName}`;
  const day = Math.floor(random() * 365);
  const budget = Math.round(random() * 200) * 50;
  const spent = Math.round(budget * random());
  const owner = pick(PEOPLE);
  return [
    { type: "link", text: name, target: `Projects/${name}.md` },
    optional({ type: "text", value: pick(STATUSES) }),
    optional({ type: "date", value: isoDate(day) }),
    { type: "checkbox", value: random() < 0.3 },
    list("tags", some(TAGS, index % 11 === 0 ? 9 : 4)),
    optional({ type: "number", value: budget }),
    optional(random() < 0.1 ? { type: "link", text: MISSING_PERSON, target: null } : linkToFile(personPath(owner))),
    optional({ type: "text", value: LONG_TEXT.slice(0, 20 + Math.floor(random() * LONG_TEXT.length)) }),
    list("list", some(PEOPLE, 5)),
    { type: "number", value: spent },
    { type: "number", value: budget - spent },
    optional({ type: "text", value: pick(CITIES) }),
    optional(datetime(day + 7)),
    optional({ type: "number", value: 1 + Math.floor(random() * 5) }),
    optional({ type: "checkbox", value: random() < 0.5 }),
    optional({ type: "date", value: isoDate(day - 60) }),
    random() < 0.04
      ? { type: "error", formula: "score", code: "number-from-type", details: { type: "Object" } }
      : { type: "number", value: Math.round(random() * 1_000) / 10 },
    optional({ type: "text", value: `REF-${100_000 + index}` }),
    { type: "number", value: 200 + Math.floor(random() * 40_000) },
    datetime(day),
  ];
}

const comparable = (value: CellValue): string | number | null => {
  if (value === null || value.type === "error") return null;
  switch (value.type) {
    case "checkbox":
      return Number(value.value);
    case "link":
      return value.text;
    case "list":
    case "tags":
      return value.items.join("\n");
    default:
      return value.value;
  }
};

/** Column indexes and sort keys refer to the complete rows. The view selects the columns at the end. */
export class GeneratedBase {
  private rows: CellValue[][] = [];
  private readonly collator: Intl.Collator;
  private readonly format: CellFormatter;
  private query: BaseQuery | null = null;
  private revision = 1;
  private definition: Base = parseBase(PREVIEW_BASE);
  /** The view and the columns of the last result. */
  private sentRows = "";
  private shownRows: { row: number; keys: string }[] = [];
  /** Rows that an edit gave another position than the table shows. */
  private readonly movedRows = new Set<number>();
  /** The value before each edit. */
  private readonly history = new Map<number, CellValue>();
  /** Values of cells with an edit that is not saved. */
  private readonly savedValues = new Map<string, CellValue>();

  constructor(
    count: number,
    locale: string,
    private readonly random = createRandom(SEED)
  ) {
    this.collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });
    this.format = createCellFormatter(locale);
    this.rows = Array.from({ length: count }, (_, index) => generateRow(index, random));
  }

  get base(): BaseResponse {
    return { type: "base", scope: "Projects", views: namedViews(this.definition) };
  }

  /** The preview cannot show a text with an error. */
  setText(text: string): void {
    this.definition = parseBase(text);
  }

  /** `knownRevision` is the data that the table already has. */
  run(query: BaseQuery, knownRevision: string | null): BaseResult {
    const view = toDefinition(this.definition, query.viewId);
    const columnIndexes = this.columnIndexes(view);
    const search = query.search.toLowerCase();
    let order = this.rows.map((_, index) => index);
    if (search) {
      order = order.filter((index) =>
        columnIndexes.some((column) =>
          this.format(this.rows[index]?.[column] ?? null)
            .toLowerCase()
            .includes(search)
        )
      );
    }
    this.sortRows(order, view);
    this.shownRows = order.map((row) => ({ row, keys: this.sortKeys(row, view) }));
    this.movedRows.clear();
    const groups = view.group ? this.groupRows(order, view) : null;
    const settings = { columns: view.columns, rowHeight: view.rowHeight };
    const rowSettings = JSON.stringify([view.id, settings]);
    if (this.sentRows !== rowSettings) this.revision += 1;
    const revision = String(this.revision);
    this.query = query;
    this.sentRows = rowSettings;
    return {
      viewId: view.id,
      ...(knownRevision !== revision && {
        data: {
          revision,
          settings: { ...settings, total: this.rows.length },
          rows: this.rows.map((_, index) => this.toRow(index, columnIndexes)),
        },
      }),
      order: Uint32Array.from(order),
      groups,
      summaries: this.summarize(order, view),
    };
  }

  /** Restores the value before an edit. */
  undo(requestId: number, undoOf: number, cell: CellId): CellChanged | null {
    return this.edit(requestId, cell, this.history.get(undoOf) ?? null);
  }

  saved({ rowId, columnId }: CellId): void {
    this.savedValues.delete(cellKey(rowId, columnId));
  }

  /** Gives up an edit that was not saved. */
  discard(cell: CellId): CellChanged | null {
    const value = this.savedValues.get(cellKey(cell.rowId, cell.columnId)) ?? null;
    this.saved(cell);
    return this.edit(null, cell, value);
  }

  edit(requestId: number | null, { rowId, columnId }: CellId, value: CellValue): CellChanged | null {
    const index = this.rows.findIndex((cells) => this.rowId(cells) === rowId);
    const cells = this.rows[index];
    const column = COLUMNS.findIndex(({ id }) => id === columnId);
    if (!cells || column < 0 || !this.query) return null;
    const stored = this.resolveLink(value);
    if (requestId !== null) {
      const previous = cells[column] ?? null;
      const key = cellKey(rowId, columnId);
      this.history.set(requestId, previous);
      if (!this.savedValues.has(key)) this.savedValues.set(key, previous);
    }
    cells[column] = stored;
    const budget = this.numberAt(cells, "note.budget");
    const spent = this.numberAt(cells, "note.spent");
    cells[COLUMNS.findIndex(({ id }) => id === "formula.remaining")] = { type: "number", value: budget - spent };

    const view = toDefinition(this.definition, this.query.viewId);
    const shown = this.shownRows.find(({ row }) => row === index);
    if (shown && shown.keys !== this.sortKeys(index, view)) this.movedRows.add(index);
    else this.movedRows.delete(index);
    const order = this.shownRows.map(({ row }) => row);
    // The rows stay in their groups until the user updates the results.
    const groups = view.group && this.lastGroups ? this.summarizeGroups(order, this.lastGroups, view) : null;
    return {
      type: "cell-changed",
      requestId,
      rowId,
      columnId,
      value: stored,
      rows: [this.toRow(index, this.columnIndexes(view))],
      groups,
      summaries: this.summarize(order, view),
      orderChanged: this.movedRows.size > 0,
    };
  }

  /** Changes some rows, as another user does. */
  changeRows(): BaseResult | null {
    if (!this.query) return null;
    for (let change = 0; change < Math.min(20, this.rows.length); change += 1) {
      const row = this.rows[Math.floor(this.random() * this.rows.length)];
      if (row) row[1] = { type: "text", value: STATUSES[change % STATUSES.length] as string };
    }
    this.rows.push(generateRow(this.rows.length, this.random));
    this.revision += 1;
    return this.run(this.query, null);
  }

  suggestFiles(text: string): readonly LinkValue[] {
    const search = text.toLowerCase();
    return this.files.filter((file) => file.text.toLowerCase().includes(search)).slice(0, MAX_FILES);
  }

  private get files(): readonly LinkValue[] {
    return [...PEOPLE.map(personPath), ...this.rows.map(this.rowId)].map(linkToFile);
  }

  private resolveLink(value: CellValue): CellValue {
    if (value?.type !== "link" || value.target !== null) return value;
    return this.files.find(({ text }) => isSameFileName(text, value.text)) ?? value;
  }

  private lastGroups: readonly BaseGroup[] | null = null;

  private readonly rowId = (cells: readonly CellValue[]) => (cells[0]?.type === "link" ? (cells[0].target ?? "") : "");
  private readonly columnIndexes = ({ columns }: ViewDefinition) =>
    columns.map(({ id }) => COLUMNS.findIndex((column) => column.id === id));

  private toRow(index: number, columns: readonly number[]): BaseRow {
    const cells = this.rows[index] ?? [];
    return { id: this.rowId(cells), cells: columns.map((column) => cells[column] ?? null) };
  }

  private numberAt(cells: readonly CellValue[], columnId: string): number {
    const value = cells[COLUMNS.findIndex(({ id }) => id === columnId)];
    return value?.type === "number" ? value.value : 0;
  }

  private sortKeys(row: number, { group, sort }: ViewDefinition): string {
    const ids = [...(group ? [group] : []), ...sort].map(({ columnId }) => columnId);
    return JSON.stringify(ids.map((id) => comparable(this.rows[row]?.[COLUMNS.findIndex((column) => column.id === id)] ?? null)));
  }

  private sortRows(order: number[], { group, sort }: ViewDefinition): void {
    const keys = [...(group ? [group] : []), ...sort].map(({ columnId, descending }) => {
      const column = COLUMNS.findIndex(({ id }) => id === columnId);
      return { direction: descending ? -1 : 1, values: this.rows.map((cells) => comparable(cells[column] ?? null)) };
    });
    order.sort((left, right) => {
      for (const { direction, values } of keys) {
        const first = values[left] ?? null;
        const second = values[right] ?? null;
        if (first === second) continue;
        // Empty values are always at the end.
        if (first === null) return 1;
        if (second === null) return -1;
        const compared =
          typeof first === "number" && typeof second === "number" ? first - second : this.collator.compare(String(first), String(second));
        if (compared !== 0) return compared * direction;
      }
      return left - right;
    });
  }

  private groupRows(order: readonly number[], view: ViewDefinition): readonly BaseGroup[] {
    const column = COLUMNS.findIndex(({ id }) => id === view.group?.columnId);
    const groups: { value: CellValue; count: number }[] = [];
    for (const index of order) {
      const value = this.rows[index]?.[column] ?? null;
      const last = groups.at(-1);
      if (last && comparable(last.value) === comparable(value)) last.count += 1;
      else groups.push({ value, count: 1 });
    }
    this.lastGroups = this.summarizeGroups(order, groups, view);
    return this.lastGroups;
  }

  private summarizeGroups(
    order: readonly number[],
    groups: readonly { value: CellValue; count: number }[],
    view: ViewDefinition
  ): BaseGroup[] {
    let start = 0;
    return groups.map(({ value, count }) => {
      const members = order.slice(start, start + count);
      start += count;
      return { id: JSON.stringify(comparable(value)), value, count, summaries: this.summarize(members, view) };
    });
  }

  private summarize(order: readonly number[], view: ViewDefinition): BaseSummaries {
    return Object.fromEntries(
      view.summaries.map(([columnId, kind]) => {
        const column = COLUMNS.findIndex(({ id }) => id === columnId);
        const values = order.flatMap((index) => this.rows[index]?.[column] ?? []);
        return [columnId, { kind, value: summarizeValues(kind, values) }];
      })
    );
  }
}

/** The preview calculates only the summaries that its views need. All others stay empty. */
function summarizeValues(kind: SummaryKind, values: readonly CellValue[]): CellValue {
  if (kind === "checked") {
    return { type: "number", value: values.filter((value) => value?.type === "checkbox" && value.value).length };
  }
  if (kind === "earliest" || kind === "latest") {
    const dates = values.flatMap((value) => (value?.type === "date" ? value.value : [])).sort();
    const date = kind === "earliest" ? dates[0] : dates.at(-1);
    return date ? { type: "date", value: date } : null;
  }
  if (kind !== "sum" && kind !== "average") return null;
  const numbers = values.flatMap((value) => (value?.type === "number" ? value.value : []));
  const sum = numbers.reduce((total, number) => total + number, 0);
  if (numbers.length === 0) return null;
  return { type: "number", value: kind === "sum" ? sum : Math.round((sum / numbers.length) * 100) / 100 };
}

/** `complete` is false while the first reading runs. */
export function createStatus(total: number, read: number, complete: boolean, checkPause: number | null): BaseStatus {
  return {
    update: complete ? null : { phase: "reading", read, total },
    problem: null,
    complete,
    updatedAt: complete ? Date.now() : null,
    checkPause,
    notes: { read, total },
    incompleteNotes: { items: [], count: 0 },
    deniedFolders: { items: [], count: 0 },
    unsafeNames: 0,
    tags: TAGS.map((tag, index) => ({ tag, count: TAGS.length - index })),
  };
}

/** What happens to the next saves. */
export type SaveMode = "normal" | "slow" | "locked" | "changed";

/** Additional messages that only the preview page sends. */
export type PreviewRequest =
  | BaseRequest
  | Extract<BaseSessionRequest, { type: "show-draft" }>
  | { type: "preview-options"; rows: number; readingSeconds: number; locale: string }
  | { type: "preview-saves"; mode: SaveMode }
  | { type: "preview-files"; searchId: number; text: string }
  | { type: "preview-change" };

export type PreviewResponse = BaseResponse | { type: "preview-files"; searchId: number; files: readonly LinkValue[] };
