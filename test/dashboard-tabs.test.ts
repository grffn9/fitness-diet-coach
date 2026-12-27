import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { ROOT } from "../src/app.ts";

const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");

/** The markup between an element's id and the start of the next one of the given kind. */
function block(id: string, next: RegExp): string {
  const start = html.indexOf(`id="${id}"`);
  assert.ok(start > 0, `index.html has #${id}`);
  const rest = html.slice(start + id.length);
  const end = rest.search(next);
  return end < 0 ? rest : rest.slice(0, end);
}

const TABS = [
  { name: "exercise", label: "Exercise", holds: ["workout-card"] },
  { name: "diet", label: "Diet", holds: ["meals-card", "shopping-card"] },
  { name: "checkin", label: "Check in", holds: ["checkin-card", "weight-chart", "history"] },
  { name: "away", label: "Travel &amp; dining", holds: ["travel-card", "dining-card"] },
];

test("the dashboard splits into Exercise, Diet, Check in and Travel & dining tabs", () => {
  const dashboard = block("dashboard-view", /<\/section>\s*<\/main>/);
  const tablist = /<div class="dash-tabs" role="tablist"[^>]*>([\s\S]*?)<\/div>/.exec(dashboard);
  assert.ok(tablist, "the dashboard has a tab list");
  const tabs = [...tablist[1]!.matchAll(/<button\b([^>]*)>\s*([\s\S]*?)\s*<\/button>/g)];
  assert.deepEqual(
    tabs.map((t) => t[2]),
    TABS.map((t) => t.label),
  );
  for (const [i, { name, holds }] of TABS.entries()) {
    const attrs = tabs[i]![1]!;
    assert.match(attrs, /role="tab"/);
    assert.match(attrs, new RegExp(`data-tab="${name}"`));
    assert.match(attrs, new RegExp(`aria-controls="panel-${name}"`));
    const panel = block(`panel-${name}`, /id="panel-/);
    assert.match(
      dashboard,
      new RegExp(`id="panel-${name}"[^>]*role="tabpanel"[^>]*aria-labelledby="tab-${name}"`),
    );
    for (const id of holds) assert.ok(panel.includes(`id="${id}"`), `#${id} is on ${name}`);
  }
  // The old "on this page" links went to cards that now sit on other tabs.
  assert.doesNotMatch(dashboard, /class="jump"/);
});

test("the plan's day, build button and place bar sit above the tabs, shared by both coaches", () => {
  const dashboard = block("dashboard-view", /<\/section>\s*<\/main>/);
  const tabsAt = dashboard.indexOf('class="dash-tabs"');
  for (const id of ["build-plan", "place-bar", "travel-banner", "clearance"]) {
    const at = dashboard.indexOf(`id="${id}"`);
    assert.ok(at > 0 && at < tabsAt, `#${id} is above the tabs`);
  }
  assert.match(dashboard, /class="day-switch"/);
});

test("the dates at each location live on the profile, not the dashboard", () => {
  const profile = block("profile-view", /<!-- Dashboard -->/);
  const dashboard = block("dashboard-view", /<\/section>\s*<\/main>/);
  assert.ok(profile.includes('id="places-card"'), "the profile holds the dates card");
  assert.ok(!dashboard.includes('id="places-card"'), "the dashboard no longer does");
  assert.ok(profile.includes('id="stay-form"'));
  // The dashboard keeps only the day's place, with a link to the dates on the profile.
  assert.ok(block("place-bar", /<\/div>/).includes('id="places-edit"'));
});

// ---------- Behavior, through the real public/app.js ----------

class Node {
  tagName = "";
  className = "";
  textContent = "";
  hidden = false;
  disabled = false;
  value = "";
  tabIndex = 0;
  focused = false;
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  childNodes: Node[] = [];
  listeners: Record<string, ((event: unknown) => unknown)[]> = {};
  setAttribute(key: string, value: string) {
    this.attrs[key] = value;
  }
  getAttribute(key: string) {
    return this.attrs[key] ?? null;
  }
  removeAttribute(key: string) {
    delete this.attrs[key];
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
  async fire(type: string, event: Record<string, unknown> = {}) {
    for (const listener of this.listeners[type] ?? []) {
      await listener({ target: this, preventDefault() {}, ...event });
    }
  }
  focus() {
    this.focused = true;
  }
  scrollIntoView() {}
  closest(): Node | null {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  classList = { toggle() {} };
}

const text = (node: Node): string =>
  [node.textContent, ...node.childNodes.map(text)].filter(Boolean).join(" ");

function all(node: Node, match: (n: Node) => boolean): Node[] {
  return [...(match(node) ? [node] : []), ...node.childNodes.flatMap((c) => all(c, match))];
}

function harness(stored: Record<string, string> = {}) {
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  const elements = new Map<string, Node>();
  const $ = (selector: string) => {
    if (!elements.has(selector)) elements.set(selector, new Node());
    return elements.get(selector)!;
  };
  const tabs = TABS.map(({ name }) =>
    Object.assign(new Node(), { dataset: { tab: name }, attrs: { role: "tab" } }),
  );
  const panels = TABS.map(({ name }) =>
    Object.assign(new Node(), { dataset: { panel: name }, hidden: name !== "exercise" }),
  );
  const storage = { ...stored };
  const views: string[] = [];
  const context = vm.createContext({
    URL,
    Node,
    window: { location: { protocol: "http:" }, scrollTo() {} },
    localStorage: {
      getItem: (key: string) => storage[key] ?? null,
      setItem: (key: string, value: string) => (storage[key] = value),
      removeItem: (key: string) => delete storage[key],
    },
    document: {
      querySelector: $,
      querySelectorAll: (selector: string) =>
        selector === ".dash-tabs [data-tab]" ? tabs : selector === "[data-panel]" ? panels : [],
      createElement: (tag: string) => Object.assign(new Node(), { tagName: tag.toUpperCase() }),
      createTextNode: (value: string) => Object.assign(new Node(), { textContent: value }),
    },
    setInterval: () => 1,
    clearInterval() {},
    fetch: () => Promise.reject(new Error("no network in this test")),
    views,
  });
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  vm.runInContext(
    `show = (view) => views.push(view);
     renderWorkout = () => {}; renderMeals = () => {}; renderCheckIn = () => {};
     renderWeight = () => {}; renderHistory = () => {}; renderShopping = () => {};
     renderDining = () => {}; renderTravel = () => {}; renderPlaces = () => {};
     setupDashTabs();`,
    context,
  );
  const run = (code: string) => vm.runInContext(code, context) as unknown;
  const visible = () => panels.filter((p) => !p.hidden).map((p) => p.dataset.panel);
  const selected = () => tabs.filter((t) => t.attrs["aria-selected"] === "true");
  return { $, tabs, panels, storage, views, run, visible, selected };
}

const PLAN = {
  date: "2026-12-20",
  split: { label: "Upper/lower", why: "" },
  flags: [],
  workout: { rest: false, title: "Upper body A", sessionType: "strength", durationMinutes: 45 },
  meals: { targets: { calories: 2400, proteinG: 160, carbsG: 250, fatG: 80 }, meals: [] },
};

function withPlan(ui: ReturnType<typeof harness>, plan: unknown = PLAN) {
  ui.run(
    `state = ${JSON.stringify({
      profile: { name: "Sam", units: "metric" },
      today: "2026-12-20",
      tomorrow: "2026-12-21",
      next: "2026-12-21",
      split: { label: "Upper/lower", why: "" },
      targets: { calories: 2200, proteinG: 150, carbsG: 230, fatG: 75, why: [] },
      plans: plan ? { "2026-12-20": plan } : {},
    })}; selectedDay = "today";`,
  );
}

test("choosing a tab shows only its panel and marks it selected", async () => {
  const ui = harness();
  assert.deepEqual(ui.visible(), ["exercise"], "Exercise opens first");
  await ui.tabs[1]!.fire("click");
  assert.deepEqual(ui.visible(), ["diet"]);
  assert.deepEqual(
    ui.selected().map((t) => t.dataset.tab),
    ["diet"],
  );
  assert.deepEqual(
    ui.tabs.map((t) => t.tabIndex),
    [-1, 0, -1, -1],
    "only the selected tab is in the tab order",
  );
});

test("the arrow keys move between tabs, wrapping at the ends", async () => {
  const ui = harness();
  await ui.tabs[0]!.fire("keydown", { key: "ArrowRight" });
  assert.deepEqual(ui.visible(), ["diet"]);
  assert.equal(ui.tabs[1]!.focused, true);
  await ui.tabs[1]!.fire("keydown", { key: "End" });
  assert.deepEqual(ui.visible(), ["away"]);
  await ui.tabs[3]!.fire("keydown", { key: "ArrowRight" });
  assert.deepEqual(ui.visible(), ["exercise"]);
  await ui.tabs[0]!.fire("keydown", { key: "ArrowLeft" });
  assert.deepEqual(ui.visible(), ["away"]);
  await ui.tabs[3]!.fire("keydown", { key: "Home" });
  assert.deepEqual(ui.visible(), ["exercise"]);
});

test("the dashboard reopens on the tab chosen last time", async () => {
  const first = harness();
  await first.tabs[2]!.fire("click");
  const again = harness(first.storage);
  assert.deepEqual(again.visible(), ["checkin"]);
  assert.deepEqual(harness({ fdc_dash_tab: "nonsense" }).visible(), ["exercise"]);
});

test("Exercise links to the day's meals and Diet links to the day's workout", async () => {
  const ui = harness();
  withPlan(ui);
  ui.run("renderDashboard()");
  const toDiet = ui.$("#exercise-link");
  const toExercise = ui.$("#diet-link");
  assert.match(text(toDiet), /2400 kcal/);
  assert.match(text(toDiet), /160 g protein/);
  assert.match(text(toExercise), /Upper body A/);
  assert.match(text(toExercise), /45 min/);

  const [dietButton] = all(toDiet, (n) => n.tagName === "BUTTON");
  await dietButton!.fire("click");
  assert.deepEqual(ui.visible(), ["diet"]);
  const [exerciseButton] = all(toExercise, (n) => n.tagName === "BUTTON");
  await exerciseButton!.fire("click");
  assert.deepEqual(ui.visible(), ["exercise"]);
});

test("a caution on the day's targets shows on the meals card, outside the folded reasons", () => {
  const ui = harness();
  const caution = "Keto with diabetes: check with your clinician first.";
  const meals = {
    targets: { ...PLAN.meals.targets, why: [caution], caution },
    meals: [],
    warnings: [],
    groceryList: [],
  };
  withPlan(ui, { ...PLAN, meals, models: {} });
  ui.run("renderMeals()");
  const banners = () =>
    all(ui.$("#meals-card"), (n) => n.className === "banner warn").map((n) => text(n));
  assert.deepEqual(banners(), [caution]);
  const plain = { ...meals, targets: { ...PLAN.meals.targets, why: [] } };
  withPlan(ui, { ...PLAN, meals: plain, models: {} });
  ui.run("renderMeals()");
  assert.deepEqual(banners(), []);
});

test("the links still read sensibly on a rest day and before a plan is built", () => {
  const ui = harness();
  withPlan(ui, { ...PLAN, workout: { rest: true, title: "Recovery walk" } });
  ui.run("renderDashboard()");
  assert.match(text(ui.$("#diet-link")), /Rest day/);

  withPlan(ui, null);
  ui.run("renderDashboard()");
  assert.match(text(ui.$("#exercise-link")), /2200 kcal/, "falls back to the day's targets");
  assert.match(text(ui.$("#diet-link")), /workout/i);
});

test("ordering a dish from Going out to eat opens the Diet tab", async () => {
  const ui = harness();
  withPlan(ui);
  await ui.tabs[3]!.fire("click");
  ui.run(`orderDiningItem(
    { name: "Grilled salmon", calories: 600, proteinG: 45, carbsG: 20, fatG: 30 },
    { model: "scripted", venue: "Bistro" },
  )`);
  assert.deepEqual(ui.visible(), ["diet"]);
});

test("the dates card shows on the profile's locations page once there are two places", () => {
  const ui = harness();
  const pages = [new Node(), new Node(), new Node()];
  ui.$("#other-places").closest = () => pages[1]!;
  ui.run(
    `state = ${JSON.stringify({
      profile: { name: "Sam" },
      today: "2026-12-20",
      places: [
        { id: "main", name: "Campus" },
        { id: "home", name: "Home" },
      ],
    })}`,
  );
  const card = ui.$("#places-card");
  (ui.run("globalThis") as { pages: Node[] }).pages = pages;
  const on = (page: number) => {
    ui.run(`profilePages = pages; profilePage = ${page}; syncPlacesCard();`);
    return !card.hidden;
  };
  assert.equal(on(1), true);
  assert.equal(on(0), false, "other pages don't show it");
  ui.run('state.places = [{ id: "main", name: "Campus" }]');
  assert.equal(on(1), false, "one place has no dates to set");
  ui.run('state.places.push({ id: "home", name: "Home" }); state.profile = null');
  assert.equal(on(1), false, "not during first setup");
});

test("a tab picked from far down the last one opens at its top", async () => {
  const ui = harness();
  const jumps: string[] = [];
  const place = (name: string, top: number) =>
    Object.assign(ui.$(`#panel-${name}`), {
      getBoundingClientRect: () => ({ top }),
      scrollIntoView: () => jumps.push(name),
    });
  place("diet", -600);
  place("checkin", 200);
  await ui.tabs[1]!.fire("click");
  await ui.tabs[2]!.fire("click");
  assert.deepEqual(jumps, ["diet"], "a panel already in view stays put");
});

test("a split's name reads as words, with its letter as a capital", () => {
  const ui = harness();
  assert.equal(ui.run('sessionLabel("full_body_a")'), "full body A");
  assert.equal(ui.run('sessionLabel("push")'), "push");
});
