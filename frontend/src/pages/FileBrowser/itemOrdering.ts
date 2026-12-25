import { FileType } from "../../types";
import { compareLocalizedStrings } from "../../utils/localeFormatting";
import type { BrowserItem } from "./contentProviders";
import type { SortField } from "./types";

function lowerCaseExtension(name: string): string {
  return name.includes(".") ? name.split(".").pop()?.toLowerCase() || "" : "";
}

/** Returns the display order of a list: folders first, then files, each in the selected order. */
export function sortBrowserItems(items: readonly BrowserItem[], sortBy: SortField, sortDirection: "asc" | "desc"): BrowserItem[] {
  const compare = (a: BrowserItem, b: BrowserItem) => {
    const left = a.entry;
    const right = b.entry;
    let comparison = 0;
    switch (sortBy) {
      case "name":
        comparison = compareLocalizedStrings(left.name, right.name);
        break;
      case "size":
        comparison = (left.size || 0) - (right.size || 0);
        break;
      case "modified": {
        const dateA = left.modified_at ? new Date(left.modified_at).getTime() : 0;
        const dateB = right.modified_at ? new Date(right.modified_at).getTime() : 0;
        comparison = dateA - dateB;
        break;
      }
      case "type":
        comparison = compareLocalizedStrings(lowerCaseExtension(left.name), lowerCaseExtension(right.name));
        if (comparison === 0) comparison = compareLocalizedStrings(left.name, right.name);
        break;
      default:
        comparison = 0;
    }
    return sortDirection === "asc" ? comparison : -comparison;
  };

  const directories: BrowserItem[] = [];
  const files: BrowserItem[] = [];
  for (const item of items) (item.entry.type === FileType.DIRECTORY ? directories : files).push(item);
  return [...directories.sort(compare), ...files.sort(compare)];
}
