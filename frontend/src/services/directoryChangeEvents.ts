import type { DirectoryChange } from "../pages/FileBrowser/types";

const listeners = new Set<(change: DirectoryChange) => void>();

/** Reports that items in a folder can be different now. Each viewer checks its own file. */
export function publishDirectoryChange(change: DirectoryChange): void {
  for (const listener of listeners) listener(change);
}

export function subscribeDirectoryChanges(listener: (change: DirectoryChange) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
