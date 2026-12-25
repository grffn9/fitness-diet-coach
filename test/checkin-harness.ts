import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { ROOT } from "../src/app.ts";
import type { DayPlan, ExtraSession } from "../src/types.ts";
import { profile, WORKOUT } from "./helpers.ts";
import { planFor } from "./meal-fixtures.ts";

// Shared by the check-in tests: two extra sessions, a plan that holds them, and a small DOM
// harness that runs the real public/app.js check-in form.

export const OT: ExtraSession = {
  title: "Wrist OT",
  timing: "Evening",
  durationMinutes: 15,
  exercises: [
    {
      name: "Putty grip squeezes",
      sets: 3,
      reps: "10",
      rest: "30 s",
      intensity: "easy",
      notes: "",
    },
  ],
  notes: "Kept apart from the workout, as your OT asks.",
};

export const STRETCH: ExtraSession = {
  title: "Nightly stretch",
  timing: "Before bed",
  durationMinutes: 10,
  exercises: [
    { name: "Calf stretch", sets: 2, reps: "30 s", rest: "", intensity: "easy", notes: "" },
  ],
  notes: "",
};

export const withExtras = (date: string, extraSessions: ExtraSession[]): DayPlan => ({
  ...planFor(date),
  workout: { ...WORKOUT, extraSessions },
});

export class Node {
  tagName = "";
  className = "";
  textContent = "";
  hidden = false;
  disabled = false;
  value = "";
  validity = { badInput: false };
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  childNodes: Node[] = [];
  listeners: Record<string, ((event: unknown) => unknown)[]> = {};
  get children() {
    return this.childNodes;
  }
  setAttribute(key: string, value: string) {
    this.attrs[key] = value;
    if (key === "value") this.value = value;
  }
  append(...children: Node[]) {
    this.childNodes.push(...children);
  }
  replaceChildren(...children: Node[]) {
    this.childNodes = children;
  }
  addEventListener(type: string, listener: (event: unknown) => unknown) {
    (this.listeners[type] ??= []).push(listener);
  }
  focus() {}
  querySelectorAll() {
    return [];
  }
  classList = { toggle() {} };
}

export const text = (node: Node): string =>
  [node.textContent, ...node.childNodes.map(text)].filter(Boolean).join(" ");
export const all = (node: Node, match: (n: Node) => boolean): Node[] => [
  ...(match(node) ? [node] : []),
  ...node.childNodes.flatMap((c) => all(c, match)),
];

/** Runs the page's check-in form. Given `base`, it talks to the real server there. */
export function checkInHarness(state: Record<string, unknown>, base = "") {
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  const elements = new Map<string, Node>();
  const form = new Node() as Node & Record<string, Node>;
  for (const name of [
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
  ]) {
    Object.assign(form, { [name]: new Node() });
  }
  elements.set("#checkin-form", form);
  const posts: Record<string, unknown>[] = [];
  const context = vm.createContext({
    URL,
    Node,
    window: { location: { protocol: "http:" }, scrollTo() {} },
    document: {
      querySelector(selector: string) {
        if (!elements.has(selector)) elements.set(selector, new Node());
        return elements.get(selector);
      },
      querySelectorAll: () => [],
      createElement: (tag: string) => Object.assign(new Node(), { tagName: tag.toUpperCase() }),
      createTextNode: (value: string) => Object.assign(new Node(), { textContent: value }),
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setInterval: () => 1,
    clearInterval() {},
    fetch: async (url: string, options: RequestInit = {}) => {
      if (options.method === "POST") posts.push(JSON.parse(String(options.body)));
      if (base) return fetch(base + url, options);
      return new Response(JSON.stringify(options.method === "POST" ? {} : state));
    },
  });
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  vm.runInContext(
    `state = ${JSON.stringify(state)}; renderDashboard = () => {}; renderCheckIn();`,
    context,
  );
  const box = elements.get("#extra-session-checkins")!;
  return {
    box,
    elements,
    run: (code: string) => vm.runInContext(code, context),
    form,
    selects: () => all(box, (n) => n.tagName === "SELECT"),
    posts,
    save: () =>
      (context as unknown as { saveCheckIn: (e: unknown) => Promise<void> }).saveCheckIn({
        preventDefault() {},
      }),
  };
}

export const TODAY = "2026-12-21";
export const uiState = (plan: DayPlan | null, checkIn?: object) => ({
  profile: profile(),
  today: TODAY,
  tomorrow: "2026-12-22",
  next: TODAY,
  plans: { [TODAY]: plan },
  checkIns: checkIn ? [checkIn] : [],
  history: [],
});
