/** Identifies the version of a file. Only compare it, because each backend has its own format. */
export type FileRevision = string;

export const FILE_REVISION_HEADER = "x-sambee-file-revision";
export const FILE_CHANGED_CODE = "file_changed";

/** Another program changed the file after Sambee read it. Nothing was written. */
export class FileChangedError extends Error {
  constructor(
    /** The revision that the file has now, if it is known. */
    readonly revision: FileRevision | null = null
  ) {
    super("The file was changed by another program");
    this.name = "FileChangedError";
  }
}

interface FileFacts {
  revision?: string | null;
  modified_at?: string;
  size?: number;
}

/** An older Companion does not report revisions. Then, the same facts from the file details replace it. */
export function getFileRevision({ revision, modified_at, size }: FileFacts): FileRevision | null {
  return revision ?? (modified_at && size !== undefined ? `${modified_at}-${size}` : null);
}
