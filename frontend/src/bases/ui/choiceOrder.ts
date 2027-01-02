import { getCurrentRegionalLocale } from "../../i18n";
import { createCollate } from "../engine/values/value";

/**
 * The order of the values, files, and properties that the user can choose. Files and properties have two parts: first the
 * ones that the column or the view uses, and then all others. A line separates the parts.
 */

export interface Choice {
  /** Belongs to the second part. */
  isOther?: boolean;
}

/** The line is below this choice. */
export const endsFirstPart = (choices: readonly Choice[], index: number): boolean =>
  !choices[index]?.isOther && choices[index + 1]?.isOther === true;

/** Alphabetical order, with the same rules as for a sorted column. */
export function sortedByText<Item>(items: readonly Item[], textOf: (item: Item) => string): Item[] {
  const collate = createCollate(getCurrentRegionalLocale());
  return items.toSorted((left, right) => collate(textOf(left), textOf(right)));
}
