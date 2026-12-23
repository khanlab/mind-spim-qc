/**
 * Which of the connected helpers this tab uses: its folders are listed, and
 * paths are opened there. It changes only when the user chooses (a pill in the
 * header, or a helper link opened in this tab), or when its helper is forgotten:
 * not because a helper stops answering for a moment, nor because another tab
 * chose one. No DOM here.
 */
import type { HelperEntry } from "browserlink";
import type { Helper, HelperVersion, RunView } from "./helper";

export type Entry = HelperEntry<HelperVersion, RunView>;

export interface Connected {
  /** host:port: which helper this is */
  host: string;
  helper: Helper;
  version: HelperVersion;
}

/** The part of browserlink's Helpers that this needs. */
export interface HelperList {
  readonly list: readonly Entry[];
  get(host: string): Entry | null;
  readonly active: Entry | null;
}

export interface TabStorage {
  getItem(k: string): string | null;
  setItem(k: string, v: string): void;
}

/** this tab's helper, for the next page in it */
const TAB_KEY = "spimqc.helper.tab";

const toConnected = (e: Entry): Connected => ({ host: e.host, helper: e.helper as Helper, version: e.version! });

export class Current {
  value: Connected | null = null;
  private entry: Entry | null = null;
  /** to use as soon as it answers */
  private wanted: string | null;
  private readonly links = new WeakSet<Entry>();

  /** `first`: the helper named in the page's address, if any */
  constructor(
    private readonly helpers: HelperList,
    private readonly tab: TabStorage,
    first: string | null = null,
  ) {
    this.wanted = first ?? tab.getItem(TAB_KEY);
  }

  /** The user chose a helper. */
  choose(host: string): boolean {
    this.wanted = host;
    return this.update(true);
  }

  /**
   * Call after every change of the list; true when `value` changed. `settled`:
   * don't wait any longer for helpers that haven't answered.
   */
  update(settled = false): boolean {
    const before = this.value;
    for (const e of this.helpers.list) {
      if (!e.fromLink || this.links.has(e)) continue;
      this.links.add(e);
      this.wanted = e.host;
    }
    if (this.entry && !this.helpers.list.includes(this.entry)) {
      // forgotten, or restarted (another tab opened its new link)
      this.wanted ??= this.helpers.get(this.entry.host)?.host ?? null;
      this.use(null);
    }
    const wanted = this.wanted === null ? null : this.helpers.get(this.wanted);
    if (wanted?.status === "ok") this.use(wanted);
    else if (!this.entry) {
      const waiting = wanted ? wanted.status === "connecting" : this.helpers.list.some((e) => e.status === "connecting");
      if (!waiting || settled) this.use(this.helpers.active);
    }
    return this.value !== before;
  }

  private use(e: Entry | null) {
    if (e) {
      this.wanted = null;
      this.tab.setItem(TAB_KEY, e.host);
    }
    if (e === this.entry) return;
    this.entry = e;
    this.value = e && toConnected(e);
  }
}
