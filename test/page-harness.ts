// Starts the shipped public/app.js in front of a real server, with a stand-in for the browser's page.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { ROOT } from "../src/app.ts";

export class Node {
  tagName = "";
  className = "";
  ownText = "";
  hidden = false;
  disabled = false;
  checked = false;
  value = "";
  validity = { badInput: false };
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  childNodes: Node[] = [];
  listeners: Record<string, ((event: unknown) => unknown)[]> = {};
  classList = { toggle() {} };
  get children() {
    return this.childNodes;
  }
  get textContent(): string {
    return this.ownText + this.childNodes.map((n) => n.textContent).join(" ");
  }
  set textContent(value: string) {
    this.ownText = value;
    this.childNodes = [];
  }
  setAttribute(key: string, value: string) {
    this.attrs[key] = value;
    if (key === "value") this.value = value;
  }
  getAttribute(key: string) {
    return this.attrs[key] ?? null;
  }
  append(...children: Node[]) {
    this.childNodes.push(...children);
  }
  replaceChildren(...children: Node[]) {
    this.ownText = "";
    this.childNodes = children;
  }
  addEventListener(type: string, listener: (event: unknown) => unknown) {
    (this.listeners[type] ??= []).push(listener);
  }
  querySelectorAll() {
    return [];
  }
  closest() {
    return null;
  }
  getBoundingClientRect() {
    return { top: 0 };
  }
  focus() {}
  reset() {}
  scrollIntoView() {}
}

/** An element whose form controls exist as soon as the page asks for one. */
const element = (): Node & Record<string, Node> =>
  new Proxy(new Node(), {
    get(el, name) {
      if (typeof name === "string" && !(name in el)) Object.assign(el, { [name]: element() });
      return Reflect.get(el, name, el);
    },
  }) as Node & Record<string, Node>;

export const all = (node: Node, match: (n: Node) => boolean): Node[] => [
  ...(match(node) ? [node] : []),
  ...node.childNodes.flatMap((c) => all(c, match)),
];

type Answer = (method: string, url: string) => Response | null;

/**
 * Opens the page served at `base` and waits for it to load. `control.intercept` can answer in the
 * server's place, or throw as a dropped connection does. The `intercept` option does so from the
 * first request. `cookie` signs someone in.
 */
export async function openPage(
  base: string,
  { cookie = "", intercept = () => null }: { cookie?: string; intercept?: Answer } = {},
) {
  const elements = new Map<string, ReturnType<typeof element>>();
  const $ = (selector: string) => {
    if (!elements.has(selector)) elements.set(selector, element());
    return elements.get(selector)!;
  };
  for (const view of ["auth", "profile", "workout"]) $(`#${view}-view`).hidden = true;
  const navigate = Object.assign(new Node(), { dataset: { view: "dashboard" } });
  const timers = new Map<number, { run: () => unknown; every: number }>();
  const storage = new Map<string, string>();
  const requests: string[] = [];
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const body = new Node();
  let focused = body;
  const onPage = () => [...elements.values()].flatMap((el) => all(el, () => true));
  /** An element the page made, which can take the focus while it's on the page. */
  const made = (tag: string) => {
    const el = Object.assign(new Node(), {
      tagName: tag.toUpperCase(),
      focus: () => void (focused = el),
      selectionStart: 0,
      selectionEnd: 0,
      setSelectionRange(start: number, end: number) {
        Object.assign(el, { selectionStart: start, selectionEnd: end });
      },
    });
    return Object.defineProperty(el, "isConnected", { get: () => onPage().includes(el) });
  };
  /** As in a browser, taking the focused element off the page leaves the focus on the body. */
  const activeElement = () => (focused === body || onPage().includes(focused) ? focused : body);
  const page = Object.assign(new Node(), {
    querySelector: $,
    querySelectorAll: (selector: string) => {
      if (selector === "nav [data-view]") return [navigate];
      // A label that names its units is there only if the shipped page has it.
      const unitLabel = /^\[(data-unit="[^"]+")\]$/.exec(selector)?.[1];
      if (unitLabel && html.includes(unitLabel)) return [$(selector)];
      return /^[A-Z]+\d?$/.test(selector) ? onPage().filter((n) => n.tagName === selector) : [];
    },
    createElement: made,
    createTextNode: (value: string) => Object.assign(new Node(), { ownText: value }),
  });
  Object.defineProperty(page, "activeElement", { get: activeElement });
  let waiting = 0;
  let nextTimer = 1;
  const control: { intercept: Answer } = { intercept };
  const holds = new Map<string, (reply: Promise<Response>) => Promise<Response>>();
  /** Sends a request with the page's cookie, and keeps the cookie a sign-in or sign-out sets. */
  const send = async (url: string, options: RequestInit) => {
    const headers = { ...(options.headers as Record<string, string>), ...(cookie && { cookie }) };
    const reply = await fetch(base + url, { ...options, headers });
    cookie = reply.headers.get("set-cookie")?.split(";")[0] ?? cookie;
    return reply;
  };
  const context = vm.createContext({
    URL,
    Node,
    navigator: {},
    window: { location: { protocol: "http:" }, scrollTo() {} },
    document: page,
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    setInterval: (run: () => unknown, every: number) => {
      timers.set(nextTimer, { run, every });
      return nextTimer++;
    },
    clearInterval: (id: number) => timers.delete(id),
    fetch: async (url: string, options: RequestInit) => {
      requests.push(`${options.method} ${url}`);
      waiting++;
      try {
        const request = `${options.method} ${url}`;
        const hold = holds.get(request);
        // Not awaited, so run() goes on without a reply that is being held back.
        if (hold && holds.delete(request)) return hold(send(url, options));
        return control.intercept(String(options.method), url) ?? (await send(url, options));
      } finally {
        waiting--;
      }
    },
  });
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);

  /** Does something on the page and waits for every request that follows from it. */
  const run = async (action: () => unknown) => {
    await action();
    let quiet = 0;
    while (quiet < 5) {
      await new Promise((r) => setTimeout(r, 1));
      quiet = waiting ? 0 : quiet + 1;
    }
  };
  const fire = (node: Node, type: string) =>
    run(async () => {
      for (const listener of node.listeners[type] ?? []) {
        await listener({ target: node, preventDefault() {} });
      }
    });
  await run(() => vm.runInContext("start()", context));
  // In the evening the page opens on tomorrow's plan. These tests start on today's.
  await run(() => vm.runInContext("chooseDay(state.today)", context));
  const form = $("#checkin-form");
  return {
    $,
    form,
    requests,
    control,
    eval: (code: string) => vm.runInContext(code, context) as unknown,
    run,
    /**
     * Keeps back the reply to the next such request, like "POST /api/plan". `answered` settles once
     * the server has replied, and `release` passes that reply on, or another one in its place.
     */
    hold(request: string) {
      const answered = Promise.withResolvers<Response>();
      const released = Promise.withResolvers<Response | undefined>();
      holds.set(request, async (reply) => {
        const real = await reply;
        answered.resolve(real);
        return (await released.promise) ?? real;
      });
      return { answered: answered.promise, release: released.resolve };
    },
    /** Everything the page shows and holds, to compare before and after. */
    snapshot: () => ({
      elements: Object.fromEntries(
        [...elements].map(([selector, el]) => [
          selector,
          [el.textContent, el.className, el.value, el.hidden, el.disabled],
        ]),
      ),
      state: vm.runInContext(
        "JSON.stringify({ state, currentUser, shopping, building, generatingShopping, buildFailure })",
        context,
      ) as string,
    }),
    greeting: () => $("#greeting").textContent,
    day: () => $("#checkin-date").textContent,
    message: () => $("#checkin-msg").textContent,
    /** The minutes pass with the page open: its timers run once. */
    tick: () => run(() => Promise.all([...timers.values()].map((t) => t.run()))),
    dayTimers: () => [...timers.values()].filter((t) => t.every >= 10_000 && t.every <= 300_000),
    async hide() {
      Object.assign(page, { hidden: true });
      await fire(page, "visibilitychange");
    },
    async wake() {
      Object.assign(page, { hidden: false });
      await fire(page, "visibilitychange");
    },
    async type(name: string, value: string) {
      form[name]!.value = value;
      await fire(form, "input");
    },
    save: () => fire(form, "submit"),
    async tap(label: RegExp, within: string) {
      const buttons = all($(within), (n) => n.tagName === "BUTTON");
      const found = buttons.find((b) => label.test(b.textContent));
      assert.ok(found, `no ${label} among: ${buttons.map((b) => b.textContent).join(", ")}`);
      await fire(found, "click");
    },
    field: (name: string, within: string) =>
      all($(within), (n) => n.attrs.name === name)[0] as Node,
    fire,
    /** The element the keyboard is on. */
    focused: activeElement,
    goToDashboard: () => fire(navigate, "click"),
  };
}
