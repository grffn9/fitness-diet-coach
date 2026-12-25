import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { ROOT } from "../src/app.ts";
import type { DayPlan } from "../src/types.ts";
import { all, Node, text, TODAY, uiState } from "./checkin-harness.ts";

/** Runs the real public/app.js with a small DOM, a clock the test moves and a kept localStorage. */
export function workoutHarness(
  plan: DayPlan,
  options: {
    checkIn?: object;
    storage?: Map<string, string>;
    user?: string;
    /** Browser features the page finds, such as AudioContext. It has none of them otherwise. */
    browser?: object;
  } = {},
) {
  const storage = options.storage ?? new Map<string, string>();
  const elements = new Map<string, Node>();
  const $ = (selector: string) => {
    if (!elements.has(selector)) {
      elements.set(selector, Object.assign(new Node(), { reset() {}, dataset: {} }));
    }
    return elements.get(selector)!;
  };
  Object.assign($("#checkin-form"), {
    ...Object.fromEntries(
      [
        "workout",
        "rpe",
        "soreness",
        "mealAdherence",
        "energy",
        "sleepHours",
        "pain",
        "workoutNotes",
        "mealNotes",
        "weight",
      ].map((name) => [name, new Node()]),
    ),
  });
  Object.assign($("#auth-form"), { password: new Node() });
  const intervals = new Map<number, () => void>();
  let nextInterval = 1;
  let time = Date.parse("2026-12-21T17:00:00Z");
  const state = uiState(plan, options.checkIn) as Record<string, unknown>;
  const posts: Record<string, unknown>[] = [];
  const context = vm.createContext({
    URL,
    Node,
    clock: () => time,
    window: { location: { protocol: "http:" }, scrollTo() {} },
    navigator: {},
    document: {
      querySelector: $,
      querySelectorAll: () => [],
      createElement: (tag: string) => Object.assign(new Node(), { tagName: tag.toUpperCase() }),
      createTextNode: (value: string) => Object.assign(new Node(), { textContent: value }),
    },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    setInterval: (tick: () => void) => {
      intervals.set(nextInterval, tick);
      return nextInterval++;
    },
    clearInterval: (id: number) => intervals.delete(id),
    fetch: async (_url: string, init: RequestInit = {}) => {
      if (init.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        state.checkIns = [body];
      }
      return new Response(JSON.stringify(init.method === "POST" ? {} : state));
    },
    ...options.browser,
  });
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  const run = (code: string) => vm.runInContext(code, context) as unknown;
  // The dashboard's other cards aren't under test here.
  run(`Date.now = clock;
    state = ${JSON.stringify(state)}; currentUser = ${JSON.stringify({ id: options.user ?? "sam", username: "sam" })};
    renderDashboard = () => { renderWorkout(currentPlan()); renderCheckIn(); };
    selectedDay = "today"; renderDashboard(); show("dashboard");`);
  const card = $("#workout-card");
  const player = $("#workout-player");
  const buttons = (root: Node) => all(root, (n) => n.tagName === "BUTTON");
  return {
    $,
    run,
    storage,
    posts,
    intervals,
    card: () => text(card),
    player: () => text(player),
    labels: (root: "card" | "player" | "note" = "player") => buttons(rootOf(root)).map(text),
    async tap(label: string | RegExp, root: "card" | "player" | "note" = "player") {
      const found = buttons(rootOf(root)).find((b) =>
        typeof label === "string" ? text(b) === label : label.test(text(b)),
      );
      if (!found) {
        throw new Error(
          `no "${label}" button among: ${buttons(rootOf(root)).map(text).join(", ")}`,
        );
      }
      for (const listener of found.listeners.click ?? []) await listener({ target: found });
    },
    /** Moves the clock on and runs the page's timers, as a browser would. */
    wait(seconds: number) {
      time += seconds * 1000;
      for (const tick of [...intervals.values()]) tick();
    },
    save: () => run(`saveCheckIn({ preventDefault() {} })`) as Promise<void>,
  };
  function rootOf(name: "card" | "player" | "note") {
    return name === "card" ? card : name === "player" ? player : $("#checkin-finished");
  }
}

export { TODAY };
