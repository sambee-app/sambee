import { CellConverter } from "./baseCells";
import { findEntry, type UnsavedProperties } from "./baseEdits";
import { type BaseFile, type BaseHost, type EvaluationContext, type FileLink, RowScope } from "./engine/expr/evaluate";
import type { Base, BaseView, PropertyOrder } from "./engine/query/base";
import { arrangeRows, filterRows, type OnExpression, summarize } from "./engine/query/query";
import { createCollate, toText } from "./engine/values/value";
import type { LinkResolver } from "./linkResolver";
import type { NoteRecord } from "./noteCache";
import { joinPath, pathInScope } from "./noteFiles";
import { type FileFacts, isNotePath } from "./noteScan";
import type { NoteLink, ParsedNote } from "./notes/noteParser";
import { type NoteProperty, noteTags, TAGS_PROPERTY } from "./notes/properties";
import { readTagsProperty, tagKey } from "./notes/tags";
import { wikiLinkText } from "./notes/wikiLinks";
import {
  type BaseColumn,
  type BaseGroup,
  type BaseQuery,
  type BaseRow,
  type BaseSummaries,
  type BaseSummary,
  type BaseViewSettings,
  type ColumnSource,
  type RowHeight,
  type RowReadOnlyReason,
  type SortKey,
  SUMMARY_KINDS,
  type SummaryKind,
  splitPropertyId,
} from "./protocol";
import { type CellFormatter, type CellType, type CellValue, createCellFormatter } from "./values";

export const NAME_COLUMN_ID = "file.name";
const TABLE_LAYOUT = "table";
const COLUMN_SOURCES: ReadonlySet<string> = new Set<ColumnSource>(["note", "file", "formula"]);
const ROW_HEIGHTS: ReadonlySet<string> = new Set<RowHeight>(["short", "medium", "tall"]);
const EXTRA_TALL_PREFIX = "extra";
const HIDDEN_FILE = /(^|\/)\.[^/]*$/;

/** `status` and `note.status` are the same property. The table always uses the long form. */
export const fullPropertyId = (id: string): string =>
  COLUMN_SOURCES.has(id.split(".", 1)[0] ?? "") && id.includes(".") ? id : `note.${id}`;

/** Users choose the names, so a name can also be a member of every object, for example `constructor`. */
const ownValue = <Item>(record: Readonly<Record<string, Item>> | null | undefined, name: string): Item | undefined =>
  record && Object.hasOwn(record, name) ? record[name] : undefined;

const isoToMs = (text: string | null): number | null => {
  const ms = text === null ? Number.NaN : Date.parse(text);
  return Number.isNaN(ms) ? null : ms;
};

function toFileLink({ kind, target, heading, text }: NoteLink): FileLink {
  const link = heading ? `${target}#${heading}` : target;
  return {
    link,
    display: text ?? (kind === "name" ? wikiLinkText({ target, heading: heading ?? null, alias: null, embed: false }) : target),
  };
}

/**
 * All valid tags, in the order of Obsidian: first the text, then the properties. The index stores both in one list, but only
 * `entries` contains unsaved values.
 */
function fileTags(note: ParsedNote, entries: readonly NoteProperty[]): string[] {
  const inProperties = new Set(noteTags(note.properties).map(tagKey));
  const inText = note.tags.filter((tag) => !inProperties.has(tagKey(tag)));
  return [...inText, ...readTagsProperty(findEntry(entries, TAGS_PROPERTY)?.value)].map((tag) => `#${tag}`);
}

function readOnlyReason(path: string, record: NoteRecord | undefined): RowReadOnlyReason | undefined {
  if (!isNotePath(path)) return "not-a-note";
  if (!record) return "unread";
  if (record.error) return record.error;
  return record.note?.properties.status === "invalid" ? "invalid-properties" : undefined;
}

export interface EvaluationInput {
  base: Base;
  /** Path of the base in the connection. */
  basePath: string;
  /** Path of the vault or folder in the connection. */
  scope: string;
  files: ReadonlyMap<string, FileFacts>;
  records: ReadonlyMap<string, NoteRecord>;
  unsaved: UnsavedProperties;
  resolver: LinkResolver;
  locale: string;
  now: number;
  onExpression: OnExpression;
}

/** The rows of a view before the search, in the order of the file list. */
export interface ViewRows {
  settings: Omit<BaseViewSettings, "total">;
  rows: readonly BaseRow[];
  scopes: readonly RowScope[];
}

export interface ArrangedView {
  /** Number of rows before the search. */
  total: number;
  /** Indexes of the visible rows. */
  order: Uint32Array;
  groups: readonly BaseGroup[] | null;
  summaries: BaseSummaries;
}

/** Connects the engine with the notes of one vault or folder. The values stay the same until there is a new evaluation. */
export class BaseEvaluation {
  readonly converter: CellConverter;
  private readonly context: EvaluationContext;
  private readonly scopes = new Map<string, RowScope>();
  private readonly fileValues = new Map<string, BaseFile | null>();
  private readonly format: CellFormatter;

  constructor(private readonly input: EvaluationInput) {
    const { base, basePath, scope, resolver, locale, now } = input;
    const host: BaseHost = {
      file: (path) => {
        let file = this.fileValues.get(path);
        if (file === undefined) {
          file = this.createFile(path);
          this.fileValues.set(path, file);
        }
        return file;
      },
      resolve: (link, from) => resolver.resolve(link, from),
    };
    this.context = {
      host,
      now,
      thisPath: pathInScope(basePath, scope),
      formulas: base.formulas ?? {},
      collate: createCollate(locale),
    };
    this.format = createCellFormatter(locale);
    this.converter = new CellConverter({
      locale,
      now,
      resolve: (link, from) => resolver.resolve(link, from),
      toConnectionPath: (path) => joinPath(scope, path),
    });
  }

  /** The rows that pass the filters. */
  viewRows(view: BaseView): ViewRows {
    const { base, files, onExpression } = this.input;
    // The server can send the files in any order. The same files must always give the same result.
    const all = Array.from(files.keys())
      .filter((path) => !HIDDEN_FILE.test(path))
      .sort()
      .map((path) => this.scopeOf(path));
    const { rows: scopes } = filterRows(all, [base.filters, view.filters], onExpression);
    const columns = this.columnsOf(view);
    const rows = this.rowsOf(scopes, columns);
    const types = columns.map((column, index) => ({ ...column, type: mostFrequentType(rows, index) }));
    const { type, rowHeight } = view;
    return {
      settings: {
        columns: types,
        rowHeight: toRowHeight(rowHeight),
        ...(type !== TABLE_LAYOUT && { otherLayout: type }),
      },
      rows,
      scopes,
    };
  }

  arrange(view: BaseView, { settings, rows, scopes }: ViewRows, { sort, search, hiddenColumns }: Omit<BaseQuery, "viewId">): ArrangedView {
    const { onExpression } = this.input;
    const order = sort ? sort.map(toPropertyOrder) : view.sort;
    const arranged = arrangeRows(scopes, { ...view, sort: order }, this.context.collate, onExpression);
    const indexes = new Map(scopes.map((scope, index) => [scope, index]));
    const text = search.toLowerCase();
    // A result without a visible match would look like an error.
    const searched = settings.columns.map(({ id }) => !hiddenColumns.includes(id));
    const isVisible = (scope: RowScope): boolean =>
      !text ||
      (rows[indexes.get(scope) ?? -1]?.cells.some((cell, index) => searched[index] && this.format(cell).toLowerCase().includes(text)) ??
        false);
    const visible = arranged.rows.filter(isVisible);
    const groups = arranged.groups
      ?.map(({ key, rows: members }) => ({ key, members: members.filter(isVisible) }))
      // Without a search, the base can define groups that have no rows.
      .filter(({ members }) => !text || members.length > 0)
      .map(({ key, members }) => ({
        // The engine groups by this text. The cell value can be less exact, for example without the seconds of a time.
        id: JSON.stringify(key && toText(key)),
        value:
          key === null ? null : this.converter.value(key, view.groupBy ? splitPropertyId(fullPropertyId(view.groupBy.property)).name : ""),
        count: members.length,
        summaries: this.summariesOf(view, settings.columns, members),
      }));
    return {
      total: arranged.rows.length,
      order: Uint32Array.from(visible, (scope) => indexes.get(scope) ?? 0),
      groups: groups ?? null,
      summaries: this.summariesOf(view, settings.columns, visible),
    };
  }

  /** Rows by path. The filters can exclude some of them now. A file that does not exist anymore has no row. */
  rowsByPath(paths: readonly string[], columns: readonly BaseColumn[]): ReadonlyMap<string, BaseRow> {
    const known = paths.filter((path) => this.input.files.has(path));
    const rows = this.rowsOf(
      known.map((path) => this.scopeOf(path)),
      columns
    );
    return new Map(rows.map((row) => [row.id, row]));
  }

  summariesByPath(view: BaseView, columns: readonly BaseColumn[], paths: readonly string[]): BaseSummaries {
    return this.summariesOf(
      view,
      columns,
      paths.map((path) => this.scopeOf(path))
    );
  }

  private scopeOf(path: string): RowScope {
    let scope = this.scopes.get(path);
    if (!scope) {
      scope = new RowScope(this.context, pathInScope(path, this.input.scope));
      this.scopes.set(path, scope);
    }
    return scope;
  }

  private propertiesOf(path: string): readonly NoteProperty[] {
    const properties = this.input.records.get(path)?.note?.properties;
    return this.input.unsaved.applyTo(path, properties?.status === "valid" ? properties.entries : []);
  }

  private createFile(pathInVault: string): BaseFile | null {
    const { scope, files, records } = this.input;
    const path = joinPath(scope, pathInVault);
    const facts = files.get(path);
    if (!facts) return null;
    const note = records.get(path)?.note;
    const entries = this.propertiesOf(path);
    const embeds = note?.embeds.map(toFileLink) ?? [];
    return {
      path: pathInVault,
      size: facts.size,
      ctime: isoToMs(facts.created),
      mtime: isoToMs(facts.modified),
      frontmatter: Object.fromEntries(entries.map(({ name, value }) => [name, value])),
      ...(note && { tags: fileTags(note, entries), links: [...note.links.map(toFileLink), ...embeds], embeds }),
    };
  }

  private columnsOf({ order = [], columnSize }: BaseView): BaseColumn[] {
    const { properties } = this.input.base;
    const widths = new Map(
      Object.entries(columnSize !== null && typeof columnSize === "object" ? columnSize : {}).map(([id, width]) => [
        fullPropertyId(id),
        width,
      ])
    );
    // The name is always the first column, because it opens the note.
    const ids = new Set([NAME_COLUMN_ID, ...order.map(fullPropertyId)]);
    return [...ids].map((id) => {
      const { source, name } = splitPropertyId(id);
      const displayName = (ownValue(properties, id) ?? (source === "note" ? ownValue(properties, name) : undefined))?.["displayName"];
      const width: unknown = widths.get(id);
      return {
        id,
        // The page translates the names of file facts.
        label: typeof displayName === "string" && displayName ? displayName : source === "file" ? "" : name,
        type: null,
        source,
        ...(typeof width === "number" && width > 0 && { width }),
      };
    });
  }

  private rowsOf(scopes: readonly RowScope[], columns: readonly BaseColumn[]): BaseRow[] {
    const { base, scope, records, onExpression } = this.input;
    // One column after another, so that a slow formula has a name.
    const cells = columns.map(({ id }): CellValue[] => {
      const { source, name } = splitPropertyId(id);
      onExpression(source === "formula" ? (ownValue(base.formulas, name) ?? id) : id);
      if (id === NAME_COLUMN_ID) return scopes.map(({ path }) => this.converter.file(path));
      if (source === "note") {
        return scopes.map(({ path }) =>
          this.converter.property(name, findEntry(this.propertiesOf(joinPath(scope, path)), name)?.value, path)
        );
      }
      return scopes.map((row) => this.converter.value(row.property(id), name));
    });
    return scopes.map((row, index) => {
      const path = joinPath(scope, row.path);
      const readOnly = readOnlyReason(path, records.get(path));
      return { id: path, cells: cells.map((column) => column[index] ?? null), ...(readOnly && { readOnly }) };
    });
  }

  private summariesOf(view: BaseView, columns: readonly BaseColumn[], scopes: readonly RowScope[]): BaseSummaries {
    const { base, onExpression } = this.input;
    const summaries: Record<string, BaseSummary> = {};
    for (const [property, name] of Object.entries(view.summaries ?? {})) {
      const column = columns.find(({ id }) => id === fullPropertyId(property));
      const kind = SUMMARY_KIND_BY_NAME.get(name);
      const expression = ownValue(base.summaries, name);
      if (!column || (!kind && expression === undefined)) continue;
      onExpression(expression ?? property);
      const result = summarize(base, this.context, scopes, property, name);
      // The first or last day of a column without times also has no time.
      const value = this.converter.value(result.type === "Date" && column.type === "date" ? { ...result, time: false } : result, name);
      summaries[column.id] = kind ? { kind, value } : { kind: "custom", name, value };
    }
    return summaries;
  }
}

/** The names of the summaries in the file, for example `Average`. */
const SUMMARY_KIND_BY_NAME: ReadonlyMap<string, SummaryKind> = new Map(
  SUMMARY_KINDS.map((kind) => [kind.charAt(0).toUpperCase() + kind.slice(1), kind])
);

function toRowHeight(value: unknown): RowHeight {
  if (typeof value !== "string") return "short";
  if (value.startsWith(EXTRA_TALL_PREFIX)) return "extra-tall";
  return ROW_HEIGHTS.has(value) ? (value as RowHeight) : "short";
}

const toPropertyOrder = ({ columnId, descending }: SortKey): PropertyOrder => ({
  property: columnId,
  direction: descending ? "DESC" : "ASC",
});

export const toSortKeys = (sort: readonly PropertyOrder[] | undefined): SortKey[] =>
  (sort ?? []).map(({ property, direction }) => ({ columnId: fullPropertyId(property), descending: direction === "DESC" }));

function mostFrequentType(rows: readonly BaseRow[], column: number): CellType | null {
  const counts = new Map<CellType, number>();
  let best: CellType | null = null;
  for (const { cells } of rows) {
    const type = cells[column]?.type;
    if (type === undefined || type === "error") continue;
    const count = (counts.get(type) ?? 0) + 1;
    counts.set(type, count);
    if (best === null || count > (counts.get(best) ?? 0)) best = type;
  }
  return best;
}
