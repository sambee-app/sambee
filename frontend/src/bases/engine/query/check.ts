import type { Expr } from "../expr/ast";
import { BACKLINKS_FIELD } from "../expr/evaluate";
import { ExpressionSyntaxError, parseExpression } from "../expr/parse";
import type { Base, BaseView, FilterNode } from "./base";

/** Why a view cannot give correct results. */
export type ViewProblem = { kind: "not-supported"; name: string } | { kind: "syntax"; expression: string };

const BACKLINKS = "backlinks";
const FORMULA = "formula";
/** These objects contain names of the user, so `note.backlinks` is a normal property. */
const USER_NAMES = new Set(["note", FORMULA]);

function* expressionParts(expr: Expr): Generator<Expr> {
  yield expr;
  switch (expr.type) {
    case "object_access":
      yield* expressionParts(expr.object);
      return;
    case "array_access":
      yield* expressionParts(expr.array);
      yield* expressionParts(expr.index);
      return;
    case "function":
      if (expr.subject) yield* expressionParts(expr.subject);
      for (const argument of expr.args) yield* expressionParts(argument);
      return;
    case "arithmetic":
    case "comparison":
      yield* expressionParts(expr.left);
      yield* expressionParts(expr.right);
      return;
    case "not":
    case "negate":
      yield* expressionParts(expr.expr);
      return;
    case "paren_expr":
      yield* expressionParts(expr.value);
      return;
    case "array":
      for (const element of expr.elements) yield* expressionParts(element);
      return;
  }
}

/** The name in `object.name` or `object["name"]`. */
function accessedName(expr: Expr): { object: Expr; name: string } | null {
  if (expr.type === "object_access") return { object: expr.object, name: expr.index };
  if (expr.type === "array_access" && expr.index.type === "primitive" && typeof expr.index.value === "string") {
    return { object: expr.array, name: expr.index.value };
  }
  return null;
}

function* filterExpressions(filter: FilterNode | undefined): Generator<string> {
  if (filter === undefined) return;
  if (typeof filter === "string") yield filter;
  else for (const child of Object.values(filter).flat()) yield* filterExpressions(child as FilterNode);
}

/** Finds a filter that cannot run, and fields that Sambee does not support, also in the formulas that the view uses. */
export function checkView(base: Base, view: BaseView): ViewProblem | null {
  const formulas = new Set<string>();

  const checkExpression = (text: string): ViewProblem | null => {
    let expr: Expr;
    try {
      expr = parseExpression(text);
    } catch (error) {
      if (error instanceof ExpressionSyntaxError) return { kind: "syntax", expression: text };
      throw error;
    }
    for (const part of expressionParts(expr)) {
      const access = accessedName(part);
      if (!access) continue;
      const owner = access.object.type === "ident" ? access.object.id : (accessedName(access.object)?.name ?? null);
      if (owner === FORMULA) {
        const problem = checkFormula(access.name);
        if (problem) return problem;
      } else if (access.name === BACKLINKS && (owner === null || !USER_NAMES.has(owner))) {
        return { kind: "not-supported", name: BACKLINKS_FIELD };
      }
    }
    return null;
  };
  const checkFormula = (name: string): ViewProblem | null => {
    const text = base.formulas && Object.hasOwn(base.formulas, name) ? base.formulas[name] : undefined;
    if (text === undefined || formulas.has(name)) return null;
    formulas.add(name);
    const problem = checkExpression(text);
    // The cells of the formula show a syntax error, so the view can open.
    return problem?.kind === "syntax" ? null : problem;
  };
  const checkProperty = (id: string): ViewProblem | null => {
    if (id === BACKLINKS_FIELD) return { kind: "not-supported", name: id };
    return id.startsWith(`${FORMULA}.`) ? checkFormula(id.slice(FORMULA.length + 1)) : null;
  };

  for (const text of [...filterExpressions(base.filters), ...filterExpressions(view.filters)]) {
    const problem = checkExpression(text);
    if (problem) return problem;
  }
  const properties = [
    ...(view.order ?? []),
    ...(view.sort ?? []).map(({ property }) => property),
    ...(view.groupBy ? [view.groupBy.property] : []),
    ...Object.keys(view.summaries ?? {}),
  ];
  for (const id of properties) {
    const problem = checkProperty(id);
    if (problem) return problem;
  }
  for (const summary of Object.values(view.summaries ?? {})) {
    const text = base.summaries && Object.hasOwn(base.summaries, summary) ? base.summaries[summary] : undefined;
    const problem = text === undefined ? null : checkExpression(text);
    if (problem) return problem;
  }
  return null;
}
