import { deleteValueByPath, getValueByPath, sortObjectKeys } from "@/keys";
import type { LocaleFile, LocaleObject } from "@/types";

/**
 * A change to one locale file, worked out before anything is written, so a preview and a
 * write report exactly the same changes.
 */
export interface FileChange {
  file: LocaleFile;
  /** What the file will hold. */
  data: LocaleObject;
  /** Keys taken out of the file; empty when it is only re-sorted. */
  removed: string[];
}

/** One change per file whose keys are out of order. */
export function planSort(files: LocaleFile[]): FileChange[] {
  return files.flatMap((file) => changeOf(file, sortObjectKeys(file.data), []));
}

/**
 * Removes `keys` from each file and sorts it. A key written twice (`"a.b"` and `a` → `b`)
 * is removed in both places. Files that would end up unchanged are left out.
 */
export function planRemoval(files: LocaleFile[], keys: string[]): FileChange[] {
  return files.flatMap((file) => {
    const data = structuredClone(file.data);
    const removed = keys.filter((key) => getValueByPath(data, key) !== undefined);

    for (const key of removed) {
      while (getValueByPath(data, key) !== undefined) {
        deleteValueByPath(data, key);
      }
    }

    return changeOf(file, sortObjectKeys(data), removed);
  });
}

/** Puts the planned data into each file and hands it to `save`. */
export function applyChanges(changes: FileChange[], save: (file: LocaleFile) => void): void {
  for (const change of changes) {
    change.file.data = change.data;
    save(change.file);
  }
}

function changeOf(file: LocaleFile, data: LocaleObject, removed: string[]): FileChange[] {
  return JSON.stringify(data) === JSON.stringify(file.data) ? [] : [{ file, data, removed }];
}
