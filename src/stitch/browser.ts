/** The helper's folder browser on the raw tiles page: Blaze acquisitions are marked and open with one click. */
import { folderBrowser as genericFolderBrowser, type FolderBrowser } from "browserlink/ui";

export { joinChild } from "browserlink";
export type Browser = FolderBrowser;

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

/** `onOpen(path)` is called with a Blaze folder's path. */
export function folderBrowser(onOpen: (path: string) => void): Browser {
  return genericFolderBrowser(
    { box: $("fs-browser"), roots: $("fs-roots"), form: $("fs-form"), path: $("fs-path"), up: $("fs-up"), list: $("fs-list"), info: $("fs-info") },
    { mark: "blaze", markLabel: "Blaze", openLabel: "Open this acquisition", onOpen, storageKey: "spimqc.fs.last" },
  );
}
