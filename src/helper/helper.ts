/**
 * Connection to a local `spimprep serve` helper (khanlab/SPIMprep,
 * spimprep_core/docs/helper-api.md), on the generic client of khanlab/browserlink
 * (npm browserlink): here are only spimprep's own fields and texts.
 */
import {
  apiProblem as genericApiProblem,
  describe as describeGeneric,
  Helper as GenericHelper,
  type CheckResult as GenericCheckResult,
  type FsEntry as GenericFsEntry,
  type FsListing as GenericFsListing,
  type HelperError,
  type HelperVersion as GenericVersion,
  type RunView as GenericRunView,
} from "browserlink";

export {
  API_VERSION,
  baseName,
  filesPath,
  formatGiB,
  HelperError,
  helperFolder,
  isNewer,
  isWindowsPath,
  joinPath,
  ndjsonLines,
  parseFragment,
  SUPPORTED_API,
  validHost,
  type CheckProblem,
  type FsRoots,
  type HelperAddress,
  type HelperProblem,
  type QueueState,
  type RunEvent,
  type RunQc,
  type RunState,
  type SourceFolder,
  type UpdateStatus,
} from "browserlink";
import { parseFragment, validHost, type HelperAddress } from "browserlink";

const STORAGE_KEY = "spimqc.helper";

export interface HelperVersion extends GenericVersion {
  spimprep_version: string;
}

export interface FsEntry extends GenericFsEntry {
  blaze?: boolean;
}

export interface FsListing extends GenericFsListing {
  blaze: boolean;
  entries: FsEntry[];
}

export interface CheckResult extends GenericCheckResult {
  acquisition: {
    prefix: string;
    tiles: number[];
    n_tiles?: number;
    channels: string[];
    shape_zyx: number[];
    spacing_zyx_um: number[];
    bytes: number;
  } | null;
  disk?: { work_bytes: number; output_bytes: number; formats: string[]; free_bytes: number | null; work_free_bytes: number | null };
}

export interface CheckRequest {
  input: string;
  output?: string;
  work?: string;
  formats?: string[];
  channels?: string[];
}

export interface RunRequest {
  input: string;
  output: string;
  formats?: string[] | null;
  channels?: string[] | null;
  work?: string | null;
  clean_work?: boolean;
  set?: Record<string, unknown>;
}

export interface RunView extends GenericRunView {
  outputs: Record<string, string>;
  formats: string[] | null;
  channels: string[] | null;
  work: string;
  spimprep_version: string;
}

const label = (v: HelperVersion) => `spimprep ${v.spimprep_version}`;

/** A HelperError("version") when this site doesn't support the helper's API, else null. */
export function apiProblem(v: HelperVersion): HelperError | null {
  return genericApiProblem(v, label(v));
}

/** One line about the helper's computer, e.g. "spimprep 0.2.0 · 32 cores · 128 GB · NVIDIA RTX A5000". */
export function describe(v: HelperVersion): string {
  return describeGeneric(v, label(v));
}

export class Helper extends GenericHelper<HelperVersion, RunView> {
  override problem(v: HelperVersion): HelperError | null {
    return apiProblem(v);
  }
  override check<C extends GenericCheckResult = CheckResult>(body: CheckRequest): Promise<C> {
    return super.check<C>(body);
  }
  override submitRun(body: RunRequest): Promise<RunView> {
    return super.submitRun(body);
  }
}

export interface StorageLike {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
  removeItem(k: string): void;
}

/**
 * Takes a helper link out of the address bar into storage. Returns the stored
 * address (from this link or an earlier one in this tab), and whether a link was
 * in the address. Call once when the page loads.
 */
export function takeAddress(
  loc: { hash: string; pathname: string; search: string },
  storage: StorageLike,
  replace: (url: string) => void,
): { address: HelperAddress | null; fromLink: boolean; badLink: boolean } {
  const { address, rest } = parseFragment(loc.hash);
  const hadLink = rest !== loc.hash;
  if (hadLink) {
    replace(loc.pathname + loc.search + rest);
    if (address) storage.setItem(STORAGE_KEY, JSON.stringify(address));
  }
  return { address: address ?? stored(storage), fromLink: hadLink && !!address, badLink: hadLink && !address };
}

export function stored(storage: StorageLike): HelperAddress | null {
  try {
    const a = JSON.parse(storage.getItem(STORAGE_KEY) ?? "null");
    return a && typeof a.host === "string" && typeof a.token === "string" && validHost(a.host) ? a : null;
  } catch {
    return null;
  }
}

export function forget(storage: StorageLike) {
  storage.removeItem(STORAGE_KEY);
}

