import { describe, expect, it } from "vitest";
import { Current, type Entry, type HelperList } from "./current";

const entry = (host: string, status: Entry["status"], fromLink = false) => ({ host, status, fromLink, helper: { host }, version: status === "ok" ? {} : null }) as unknown as Entry;

function setup(list: Entry[], { tab = {} as Record<string, string>, first = null as string | null } = {}) {
  const helpers = {
    list,
    get: (h: string) => helpers.list.find((e) => e.host === h) ?? null,
    get active() {
      return helpers.list.find((e) => e.status === "ok") ?? null;
    },
  } satisfies HelperList as { list: Entry[] } & HelperList;
  const current = new Current(helpers, { getItem: (k) => tab[k] ?? null, setItem: (k, v) => void (tab[k] = v) }, first);
  return { helpers, current, tab, host: () => current.value?.host ?? null };
}

/** The entry's state after a poll. */
const set = (e: Entry, status: Entry["status"]) => Object.assign(e, { status, version: status === "ok" ? {} : null });

describe("the helper a tab uses", () => {
  it("waits for this tab's helper, though another answers first", () => {
    const [a, b] = [entry("a", "ok"), entry("b", "connecting")];
    const t = setup([a, b], { tab: { "spimqc.helper.tab": "b" } });
    expect(t.current.update()).toBe(false);
    set(b, "ok");
    expect(t.current.update()).toBe(true);
    expect(t.host()).toBe("b");
  });

  it("uses another when this tab's helper is away, or takes too long", () => {
    const t = setup([entry("a", "ok"), entry("b", "error")], { tab: { "spimqc.helper.tab": "b" } });
    t.current.update();
    expect(t.host()).toBe("a");
    const slow = setup([entry("a", "ok"), entry("b", "connecting")]);
    slow.current.update();
    expect(slow.host()).toBeNull();
    slow.current.update(true);
    expect(slow.host()).toBe("a");
  });

  it("stays when its helper stops answering", () => {
    const [a, b] = [entry("a", "ok"), entry("b", "ok")];
    const t = setup([a, b]);
    t.current.update();
    set(a, "error");
    expect(t.current.update()).toBe(false);
    expect(t.host()).toBe("a");
    set(a, "ok");
    expect(t.current.update()).toBe(false);
  });

  it("the helper in the address goes before this tab's", () => {
    const t = setup([entry("a", "ok"), entry("b", "ok")], { tab: { "spimqc.helper.tab": "a" }, first: "b" });
    t.current.update();
    expect(t.host()).toBe("b");
    expect(t.tab["spimqc.helper.tab"]).toBe("b");
  });

  it("changes to one the user chose, or whose link was opened here", () => {
    const [a, b] = [entry("a", "ok"), entry("b", "ok")];
    const t = setup([a, b]);
    t.current.update();
    expect(t.current.choose("b")).toBe(true);
    expect(t.host()).toBe("b");
    const c = entry("c", "connecting", true);
    t.helpers.list = [a, b, c];
    t.current.update();
    expect(t.host()).toBe("b"); // until it answers
    set(c, "ok");
    t.current.update();
    expect(t.host()).toBe("c");
    expect(t.current.choose("a")).toBe(true); // the link counts once
    expect(t.current.update()).toBe(false);
  });

  it("a restarted or forgotten helper", () => {
    const [a, b] = [entry("a", "ok"), entry("b", "ok")];
    const t = setup([a, b]);
    t.current.update();
    const old = t.current.value;
    const a2 = entry("a", "connecting");
    t.helpers.list = [a2, b];
    t.current.update();
    set(a2, "ok");
    t.current.update();
    expect(t.host()).toBe("a");
    expect(t.current.value).not.toBe(old);
    t.helpers.list = [b];
    t.current.update();
    expect(t.host()).toBe("b");
    t.helpers.list = [];
    expect(t.current.update()).toBe(true);
    expect(t.host()).toBeNull();
  });
});
