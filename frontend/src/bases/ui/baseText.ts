import type { ParseKeys, TFunction } from "i18next";
import { formatLocalizedNumber, formatLocalizedTime } from "../../utils/localeFormatting";
import type { BaseSaveProblem } from "../baseFile";
import { fileName, withoutNoteExtension } from "../noteFiles";
import { NOTE_SCAN_LIMITS } from "../noteScan";
import type { BaseColumn, BaseProblem, BaseRow, BaseStatus, BaseSummary, CellSaveProblem, SummaryKind } from "../protocol";
import type { CellFormatter, CellValue } from "../values";
import type { EditRefusal } from "./tableModel";
import type { UnsavedEdit } from "./useBaseData";

/** Texts of the table. All of them name the note, the column, or the setting, so that the user knows what to do. */

export const FACT_COLUMNS = [
  "name",
  "file",
  "basename",
  "fullname",
  "path",
  "folder",
  "ext",
  "size",
  "ctime",
  "mtime",
  "tags",
  "links",
  "embeds",
  "properties",
] as const;

/** The worker sends no label for facts about the file, because only the page has the translations. */
export function withColumnLabel(t: TFunction, column: BaseColumn): BaseColumn {
  if (column.label) return column;
  const name = column.id.slice(column.id.indexOf(".") + 1);
  const fact = FACT_COLUMNS.find((known) => known === name);
  return { ...column, label: fact ? t(`bases.facts.${fact}`) : name };
}

export const noteName = (path: string): string => withoutNoteExtension(fileName(path));

type ErrorValue = Extract<CellValue, { type: "error" }>;

/** Each code uses only some of the details. */
function formulaErrorMessage(t: TFunction, { code, details }: ErrorValue): string {
  const { name = "", type = "", value = "", text = "", expected = "", index = "", left = "", right = "" } = details;
  return t(`bases.cell.errors.${code}`, { name, type, value, text, expected, index, left, right });
}

/** The text of every value, also of a checkbox and of an error. It is empty only for an empty value. */
export function cellText(t: TFunction, format: CellFormatter, value: CellValue): string {
  if (value?.type === "checkbox") return t(value.value ? "bases.cell.checked" : "bases.cell.unchecked");
  if (value?.type === "error") return t("bases.cell.error");
  return format(value);
}

export const errorDetails = (t: TFunction, value: ErrorValue): string =>
  t("bases.cell.errorDetails", { formula: value.formula, message: formulaErrorMessage(t, value) });

/** The other labels are short enough for each column in all languages. Columns with dates are never very narrow. */
const SHORT_SUMMARY_LABELS = {
  average: "bases.summaryShort.average",
  min: "bases.summaryShort.min",
  max: "bases.summaryShort.max",
  median: "bases.summaryShort.median",
  stddev: "bases.summaryShort.stddev",
  range: "bases.summaryShort.range",
  checked: "bases.cell.checked",
  unchecked: "bases.cell.unchecked",
  filled: "bases.summaryShort.filled",
  unique: "bases.summaryShort.unique",
} as const satisfies Partial<Record<SummaryKind, ParseKeys>>;

const hasShortLabel = (kind: SummaryKind): kind is keyof typeof SHORT_SUMMARY_LABELS => Object.hasOwn(SHORT_SUMMARY_LABELS, kind);

/** The name of a summary, and an abbreviation for a narrow column. The user chose the name of a custom summary. */
export function summaryLabels(t: TFunction, summary: BaseSummary): { full: string; short: string } {
  if (summary.kind === "custom") return { full: summary.name, short: summary.name };
  const full = t(`bases.summary.${summary.kind}`);
  return { full, short: hasShortLabel(summary.kind) ? t(SHORT_SUMMARY_LABELS[summary.kind]) : full };
}

export const scopeName = (t: TFunction, scope: string): string => scope || t("bases.connectionRoot");

export function describeRefusal(t: TFunction, refusal: EditRefusal, column: BaseColumn, row: BaseRow): string {
  switch (refusal.kind) {
    case "connection":
      return t("bases.edit.readOnlyConnection");
    case "formula":
      return t("bases.edit.readOnlyFormula", { column: column.label });
    case "file":
      return t("bases.edit.readOnlyFile", { column: column.label });
    case "row":
      return t(`bases.edit.readOnlyRow.${refusal.reason}`, { name: noteName(row.id) });
    case "value":
      return t(`bases.edit.readOnlyValue.${refusal.reason}`, { column: column.label });
  }
}

export function describeSaveProblem(
  t: TFunction,
  format: CellFormatter,
  { rowId, columnLabel }: UnsavedEdit,
  problem: CellSaveProblem
): string {
  const name = noteName(rowId);
  if (problem.kind !== "changed") return t(`bases.edit.problems.${problem.kind}`, { name });
  const value = cellText(t, format, problem.value);
  return value
    ? t("bases.edit.problems.changed", { name, column: columnLabel, value })
    : t("bases.edit.problems.changedEmpty", { name, column: columnLabel });
}

/** Why a base with unsaved changes was not saved. */
export const describeBaseSaveProblem = (t: TFunction, problem: BaseSaveProblem): string =>
  problem.kind === "failed" ? t("bases.draft.problems.failed", { message: problem.message }) : t(`bases.draft.problems.${problem.kind}`);

export function describeProblem(t: TFunction, problem: BaseProblem): string {
  switch (problem.kind) {
    case "file":
      return t(`bases.problems.file.${problem.reason}`);
    case "invalid": {
      const { line, setting } = problem;
      const reason = problem.problem === "setting" && setting === null ? "structure" : problem.problem;
      return t(`bases.problems.invalid.${reason}`, { line, setting: setting ?? "" });
    }
    case "not-supported":
      return t("bases.problems.notSupported", { name: problem.name });
    case "syntax":
    case "slow":
      return t(`bases.problems.${problem.kind}`, { expression: problem.expression });
    case "notes":
      return t(`bases.problems.notes.${problem.problem}`, { folder: problem.path || t("bases.connectionRoot") });
    case "not-started":
      return t("bases.problems.notStarted");
    case "stopped":
      return t("bases.problems.stopped");
  }
}

/** Limits that the user can avoid only with another folder. */
type LimitProblem = "too-many-files" | "too-many-notes";
export const isLimitProblem = (problem: BaseStatus["problem"]): problem is LimitProblem =>
  problem === "too-many-files" || problem === "too-many-notes";

export const describeLimit = (t: TFunction, problem: LimitProblem): string =>
  t(`bases.notices.${problem}`, {
    limit: formatLocalizedNumber(problem === "too-many-files" ? NOTE_SCAN_LIMITS.entries : NOTE_SCAN_LIMITS.notes),
  });

/** Why the shown results are not complete or not current. */
export function describeUpdateProblem(t: TFunction, { problem, updatedAt, notes }: BaseStatus): string {
  if (updatedAt === null || isLimitProblem(problem) || problem === "time-limit") {
    return t("bases.states.incomplete", { read: formatLocalizedNumber(notes.read), total: formatLocalizedNumber(notes.total) });
  }
  const time = formatLocalizedTime(new Date(updatedAt), "short");
  if (problem === "connection") return t("bases.states.connectionLost", { time });
  const message = t("bases.states.updateFailed", { time });
  // The user can solve these problems.
  return problem === "companion-unavailable" || problem === "companion-update"
    ? `${message} ${t(`bases.problems.notes.${problem}`)}`
    : message;
}
