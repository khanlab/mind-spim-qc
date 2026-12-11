/**
 * Folder browser over the helper's /api/fs/roots and /api/fs: drives, home,
 * recent folders; Blaze acquisitions are marked and open with one click.
 */
import { formatGiB, HelperError, type FsListing, type Helper } from "../helper/helper";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]) {
  const e = Object.assign(document.createElement(tag), props);
  e.append(...children);
  return e;
}

export interface Browser {
  /** shows the roots and the last folder (or the first root) */
  show(helper: Helper): Promise<void>;
  hide(): void;
}

/** `onOpen(path)` is called with a Blaze folder's path. */
export function folderBrowser(onOpen: (path: string) => void): Browser {
  const box = $("fs-browser");
  const roots = $<HTMLSelectElement>("fs-roots");
  const pathInput = $<HTMLInputElement>("fs-path");
  const list = $("fs-list");
  const info = $("fs-info");
  let helper: Helper | null = null;
  let current: FsListing | null = null;
  let seq = 0;

  async function go(path: string) {
    if (!helper) return;
    const my = ++seq;
    info.textContent = `Listing ${path}…`;
    info.classList.remove("error");
    try {
      const listing = await helper.fs(path);
      if (my !== seq) return;
      current = listing;
      sessionStorage.setItem("spimqc.fs.last", listing.path);
      render(listing);
    } catch (e) {
      if (my !== seq) return;
      info.textContent = e instanceof HelperError ? e.message : String(e);
      info.classList.add("error");
    }
  }

  function render(l: FsListing) {
    // not while the user is typing a path in it
    if (document.activeElement !== pathInput) pathInput.value = l.path;
    $<HTMLButtonElement>("fs-up").disabled = l.parent === null;
    const dirs = l.entries.filter((e) => e.kind === "dir");
    const nFiles = l.entries.length - dirs.length;
    const items: HTMLElement[] = [];
    if (l.blaze) {
      const b = el("button", { textContent: "Open this acquisition" });
      b.onclick = () => onOpen(l.path);
      items.push(el("li", { className: "blaze here" }, el("span", { className: "tag" }, "Blaze"), " this folder ", b));
    }
    for (const d of dirs) {
      const child = joinChild(l.path, d.name);
      const name = el("button", { className: "link name", textContent: d.name, title: child });
      name.onclick = () => void go(child);
      const li = el("li", { className: d.blaze ? "blaze" : "" }, name);
      if (d.blaze) {
        const open = el("button", { className: "secondary", textContent: "Open" });
        open.onclick = () => onOpen(child);
        li.prepend(el("span", { className: "tag" }, "Blaze"), " ");
        li.append(" ", open);
      }
      items.push(li);
    }
    if (!dirs.length && !l.blaze) items.push(el("li", { className: "empty" }, "no folders here"));
    list.replaceChildren(...items);
    info.textContent = `${dirs.length} folder${dirs.length === 1 ? "" : "s"}, ${nFiles} file${nFiles === 1 ? "" : "s"}` + (l.free_bytes ? ` · ${formatGiB(l.free_bytes)} free` : "");
  }

  roots.onchange = () => roots.value && void go(roots.value);
  $("fs-up").onclick = () => current?.parent && void go(current.parent);
  $<HTMLFormElement>("fs-form").onsubmit = (e) => {
    e.preventDefault();
    pathInput.blur();
    const p = pathInput.value.trim().replace(/^"(.*)"$/, "$1");
    if (p) void go(p);
  };

  return {
    async show(h: Helper) {
      helper = h;
      box.hidden = false;
      const asked = seq;
      try {
        const r = await h.fsRoots();
        const opts: (HTMLOptionElement | HTMLOptGroupElement)[] = [new Option("Go to…", "")];
        const g1 = el("optgroup", { label: "Places" });
        for (const root of r.roots) g1.append(new Option(root.label + (root.free_bytes ? ` (${formatGiB(root.free_bytes)} free)` : ""), root.path));
        opts.push(g1);
        if (r.recent.length) {
          const g2 = el("optgroup", { label: "Recent" });
          for (const p of r.recent) g2.append(new Option(p, p));
          opts.push(g2);
        }
        roots.replaceChildren(...opts);
        const start = sessionStorage.getItem("spimqc.fs.last") ?? r.recent[0]?.replace(/[\\/][^\\/]+[\\/]?$/, "") ?? r.roots[0]?.path;
        // unless the user went somewhere while the roots were loading
        if (start && seq === asked) await go(start);
      } catch (e) {
        info.textContent = e instanceof HelperError ? e.message : String(e);
        info.classList.add("error");
      }
    },
    hide() {
      helper = null;
      box.hidden = true;
    },
  };
}

/** A child of a folder, with the folder's separator. */
export function joinChild(dir: string, name: string): string {
  const sep = /^[A-Za-z]:/.test(dir) || dir.startsWith("\\\\") ? "\\" : "/";
  return dir.endsWith(sep) ? dir + name : dir + sep + name;
}
