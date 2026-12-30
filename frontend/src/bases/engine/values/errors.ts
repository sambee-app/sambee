/**
 * The errors of formulas. The code and the details let the user interface translate them. The English texts are those of
 * Obsidian, because a formula can use an error as text.
 */
const ERROR_TEXTS = {
  "unknown-field": 'Cannot find "{name}" on type {type}',
  "recursive-formula": "Infinite loop detected in formula",
  "not-negatable": "Unable to negate {value}",
  "list-index": "Array index must be an integer. Got {type}",
  "object-key": "Object access must be an string. Got {type}",
  "text-index": "String index must be an integer. Got {type}",
  "no-index": 'Cannot access index "{index}" of non-array value',
  "unknown-function": 'Cannot find function "{name}"',
  "unknown-method": 'Cannot find function "{name}" on type {type}',
  "invalid-operator": "Invalid operator between {left} and {right}",
  "too-few-arguments": 'Cannot call function "{name}", not enough arguments.',
  "too-many-arguments": 'Cannot call function "{name}", too many arguments.',
  "argument-type": 'Type error in "{name}", parameter "{parameter}". Expected {expected}, given {type}.',
  "number-from-type": 'Unable to convert "{type}" to a number.',
  "number-from-text": 'Unable to parse "{text}" as a number.',
  "repeat-count": "Invalid count value: {value}",
  "fixed-digits": "toFixed() digits argument must be between 0 and 100",
  /** Not from Obsidian. */
  "not-supported": "{name} is not supported",
  syntax: "Unable to parse formula",
  "invalid-date": "Invalid date",
} as const;

export type FormulaErrorCode = keyof typeof ERROR_TEXTS;

export interface FormulaError {
  code: FormulaErrorCode;
  /** The parts of the text, by the name of the placeholder. */
  details: Readonly<Record<string, string>>;
}

export const FORMULA_ERROR_CODES = Object.keys(ERROR_TEXTS) as readonly FormulaErrorCode[];

export const formulaErrorText = ({ code, details }: FormulaError): string =>
  ERROR_TEXTS[code].replace(/\{(\w+)\}/g, (_placeholder, name: string) => details[name] ?? "");
