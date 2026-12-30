import type { TFunction } from "i18next";
import { validateTag } from "../notes/tags";

/** Explains why a text is not a tag. `null` means that the tag is valid. */
export function tagError(t: TFunction, tag: string): string | null {
  switch (validateTag(tag)) {
    case "empty":
      return t("viewer.properties.errors.tagEmpty");
    case "space":
      return t("viewer.properties.errors.tagSpace");
    case "characters":
      return t("viewer.properties.errors.tagCharacters");
    case "numeric":
      return t("viewer.properties.errors.tagNumeric");
    case "empty-part":
      return t("viewer.properties.errors.tagEmptyPart");
    case null:
      return null;
  }
}
