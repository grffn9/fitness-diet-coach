import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import vm from "node:vm";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { OT, withExtras } from "./checkin-harness.ts";
import { profile } from "./helpers.ts";
import { burritoEstimate, estimateAsker, logged } from "./meal-fixtures.ts";

// The page left open past midnight. The shipped public/app.js is really started, in front of a real
// server whose clock the test moves; the page's own clock never decides what day it is.

const MONDAY = "2026-12-21";
const TUESDAY = "2026-12-22";
const words = (date: string, options: Intl.DateTimeFormatOptions) =>
  new Date(`${date}T12:00:00`).toLocaleDateString(undefined, options);
const named = (date: string) => words(date, { weekday: "long", month: "short", day: "numeric" });
const short = (date: string) => words(date, { month: "short", day: "numeric" });

let store: Store;
let clock = new Date();
let base = "";
let server: ReturnType<typeof createServer>;

const at = (date: string, time: string) => (clock = new Date(`${date}T${time}:00`));

async function serve() {
  store = new Store(":memory:");
  const { asker } = estimateAsker(() => burritoEstimate());
  server = createServer({
    app: { status: async () => [] },
    store,
    planner: new Planner(asker, store),
    publicDir: path.join(ROOT, "public"),
    log: () => {},
    now: () => clock,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
}
beforeEach(async () => {
  await serve();
  store.saveProfile(profile({ maxSessionsPerDay: 3 }));
  store.savePlan(withExtras(MONDAY, [OT]));
  store.savePlan(withExtras(TUESDAY, []));
  at(MONDAY, "21:00");
});
afterEach(() => server.close());

class Node {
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

const all = (node: Node, match: (n: Node) => boolean): Node[] => [
  ...(match(node) ? [node] : []),
  ...node.childNodes.flatMap((c) => all(c, match)),
];

type Answer = (method: string, url: string) => Response | null;

/** Opens the page and waits for it to load. `control.intercept` can answer in the server's place. */
async function openPage() {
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
  const page = Object.assign(new Node(), {
    querySelector: $,
    querySelectorAll: (selector: string) => (selector === "nav [data-view]" ? [navigate] : []),
    createElement: (tag: string) => Object.assign(new Node(), { tagName: tag.toUpperCase() }),
    createTextNode: (value: string) => Object.assign(new Node(), { ownText: value }),
  });
  let waiting = 0;
  let nextTimer = 1;
  const control: { intercept: Answer } = { intercept: () => null };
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
        return control.intercept(String(options.method), url) ?? (await fetch(base + url, options));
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
    goToDashboard: () => fire(navigate, "click"),
  };
}

// ---------- Moving to the new day ----------

test("a page opened again the next morning shows the new day and checks in to it", async () => {
  store.saveCheckIn({ date: MONDAY, workout: "done", energy: 4 });
  const page = await openPage();
  await page.hide();
  assert.equal(page.day(), `today, ${short(MONDAY)}`);
  assert.equal(page.form.energy!.value, 4);
  await page.save();
  assert.match(page.message(), /^Saved/);

  at(TUESDAY, "07:30");
  await page.wake();
  assert.ok(page.greeting().includes(named(TUESDAY)), page.greeting());
  assert.equal(page.day(), `today, ${short(TUESDAY)}`);
  assert.equal(page.form.energy!.value, "", "Monday's answers are gone from the form");
  assert.equal(page.message(), "", "and so is what the page said about saving them");
  assert.equal(page.$("#checkin-held").hidden, true);

  await page.type("energy", "2");
  await page.save();
  assert.match(page.message(), /^Saved\. The next plan/);
  assert.equal(store.checkIn(TUESDAY)?.energy, 2);
  assert.equal(store.checkIn(MONDAY)?.energy, 4);
  assert.equal(store.checkIn(MONDAY)?.workout, "done");
});

test("a page that stays open moves on by itself, and not before the server does", async () => {
  const page = await openPage();
  assert.equal(page.dayTimers().length, 1);
  at(MONDAY, "23:59");
  await page.tick();
  assert.equal(page.day(), `today, ${short(MONDAY)}`);
  at(TUESDAY, "00:01");
  await page.tick();
  assert.equal(page.day(), `today, ${short(TUESDAY)}`);
  assert.equal(page.eval("selectedDay"), "today");
});

test("a hidden page asks nothing", async () => {
  const page = await openPage();
  await page.hide();
  const asked = page.requests.length;
  at(TUESDAY, "00:01");
  await page.tick();
  assert.equal(page.requests.length, asked);
});

for (const view of ["tomorrow", "past"]) {
  test(`the new day replaces a page left on ${view === "past" ? "a past day" : view}`, async () => {
    store.savePlan(withExtras("2026-12-18", []));
    const page = await openPage();
    const date = view === "past" ? "2026-12-18" : TUESDAY;
    await page.run(() => page.eval(`chooseDay("${date}")`));
    assert.equal(page.eval("selectedDay"), view);
    at(TUESDAY, "07:30");
    await page.wake();
    assert.equal(page.eval("selectedDay"), "today");
    assert.ok(page.greeting().includes(named(TUESDAY)));
  });
}

test("what was eaten on the old day isn't counted when dining out on the new one", async () => {
  store.saveMealLog({ ...logged(), date: MONDAY });
  const page = await openPage();
  assert.notEqual(page.eval("dining.loggedToday"), null);
  const dining = page.$("#dining-form");
  dining.eatenCalories!.value = "900";
  dining.venue!.value = "Taco place";
  at(TUESDAY, "07:30");
  await page.wake();
  assert.equal(dining.eatenCalories!.value, "");
  assert.equal(dining.venue!.value, "Taco place");
  assert.equal(page.eval("dining.loggedToday"), null);
});

// ---------- A check-in being typed ----------

test("a check-in typed before midnight is kept and saved to its own day", async () => {
  store.saveCheckIn({ date: MONDAY, pain: "left knee" });
  store.saveCheckIn({ date: TUESDAY, energy: 5 });
  const page = await openPage();
  await page.type("mealNotes", "Loved the curry");
  await page.type("pain", "");
  at(TUESDAY, "00:01");
  await page.tick();
  assert.ok(page.greeting().includes(named(TUESDAY)), "the rest of the page is on the new day");
  assert.equal(page.form.mealNotes!.value, "Loved the curry");
  assert.equal(page.day(), named(MONDAY));
  assert.equal(page.$("#checkin-held").hidden, false);
  assert.ok(page.$("#checkin-held").textContent.includes(`saved to that day`));

  await page.save();
  assert.equal(store.checkIn(MONDAY)?.mealNotes, "Loved the curry");
  assert.equal("pain" in store.checkIn(MONDAY)!, false, "an emptied answer is cleared there");
  assert.equal(store.checkIn(TUESDAY)?.mealNotes, undefined);
  assert.equal(page.message(), `Saved to ${named(MONDAY)}. The form is now for today.`);
  assert.equal(page.day(), `today, ${short(TUESDAY)}`);
  assert.equal(page.form.mealNotes!.value, "");
  assert.equal(page.form.energy!.value, 5);
  assert.equal(page.$("#checkin-held").hidden, true);
});

test("an extra session's answers go with the day they were typed on", async () => {
  const page = await openPage();
  const [status] = all(page.$("#extra-session-checkins"), (n) => n.tagName === "SELECT");
  status!.value = "done";
  await page.type("energy", "3");
  at(TUESDAY, "00:01");
  await page.tick();
  await page.save();
  assert.deepEqual(
    store.checkIn(MONDAY)?.extraSessions?.map((s) => [s.key, s.status]),
    [["wrist-ot", "done"]],
  );
  assert.equal(page.$("#extra-session-checkins").hidden, true, "Tuesday has no extra session");
});

test("an earlier day's check-in can be discarded for today's", async () => {
  const page = await openPage();
  await page.type("mealNotes", "Loved the curry");
  at(TUESDAY, "07:30");
  await page.wake();
  await page.tap(/Discard/, "#checkin-held");
  assert.equal(page.day(), `today, ${short(TUESDAY)}`);
  assert.equal(page.form.mealNotes!.value, "");
  await page.type("energy", "2");
  await page.save();
  assert.equal(store.checkIn(MONDAY), null);
  assert.equal(store.checkIn(TUESDAY)?.energy, 2);
});

test("a check-in saved before the page noticed midnight goes to the day it named", async () => {
  const page = await openPage();
  await page.type("energy", "2");
  at(TUESDAY, "00:00");
  await page.save();
  assert.equal(store.checkIn(MONDAY)?.energy, 2);
  assert.equal(store.checkIn(TUESDAY), null);
  assert.equal(page.day(), `today, ${short(TUESDAY)}`);
  assert.equal(page.form.energy!.value, "");
});

test("an expired sign-in found while checking the day leaves the page and the typing alone", async () => {
  const page = await openPage();
  await page.type("mealNotes", "Loved the curry");
  page.control.intercept = () => Response.json({ error: "Sign in" }, { status: 401 });
  await page.tick();
  assert.equal(page.form.mealNotes!.value, "Loved the curry");
  assert.equal(page.$("#dashboard-view").hidden, false);
  assert.equal(page.$("#auth-view").hidden, true);
});

// ---------- A guided workout ----------

const finishWorkout = async (page: Awaited<ReturnType<typeof openPage>>) => {
  while (page.eval("Boolean(player)")) {
    await page.tap(/^(Set \d+ done|Start set|Next:|Finish)/, "#workout-player");
  }
};

test("a workout that runs past midnight isn't interrupted and is checked in on its own day", async () => {
  const page = await openPage();
  await page.tap(/^Start workout/, "#workout-card");
  const step = page.$("#workout-player").textContent;
  at(TUESDAY, "00:01");
  await page.tick();
  await page.hide();
  await page.wake();
  assert.equal(page.$("#workout-view").hidden, false);
  assert.equal(page.$("#workout-player").textContent, step);

  await finishWorkout(page);
  assert.ok(page.greeting().includes(named(TUESDAY)), "the dashboard behind it has moved on");
  assert.equal(page.day(), named(MONDAY));
  assert.equal(page.form.workout!.value, "done");
  assert.equal(page.$("#checkin-finished").hidden, false);
  await page.save();
  assert.equal(store.checkIn(MONDAY)?.workout, "done");
  assert.equal(store.checkIn(TUESDAY), null);
  assert.equal(page.$("#checkin-finished").hidden, true);
  assert.equal(page.form.workout!.value, "", "Tuesday's workout isn't marked done");
});

test("a workout keeps its day even when something else brought in the new one", async () => {
  const page = await openPage();
  await page.tap(/^Start workout/, "#workout-card");
  at(TUESDAY, "00:01");
  // A plan build that ends during the workout refreshes the page underneath it.
  await page.run(() =>
    page.eval(`api("GET", "/api/state").then((s) => { state = s; renderDashboard(); })`),
  );
  assert.equal(page.$("#workout-view").hidden, false);
  await finishWorkout(page);
  assert.equal(page.day(), named(MONDAY));
  await page.save();
  assert.equal(store.checkIn(MONDAY)?.workout, "done");
  assert.equal(store.checkIn(TUESDAY), null);
});

test("leaving a workout after midnight moves the page to the new day", async () => {
  for (const leave of ["button", "nav"]) {
    at(MONDAY, "23:50");
    const page = await openPage();
    await page.tap(/^Start workout/, "#workout-card");
    at(TUESDAY, "00:01");
    await page.tick();
    if (leave === "nav") await page.goToDashboard();
    else await page.tap(/^Leave/, "#workout-player");
    assert.equal(page.day(), `today, ${short(TUESDAY)}`, leave);
  }
});

test("finishing today's workout doesn't answer an earlier day's unsaved check-in", async () => {
  const page = await openPage();
  await page.type("mealNotes", "Loved the curry");
  at(TUESDAY, "07:30");
  await page.wake();
  await page.tap(/^Start workout/, "#workout-card");
  await finishWorkout(page);
  assert.equal(page.day(), named(MONDAY));
  assert.equal(page.form.workout!.value, "");
  assert.equal(page.$("#checkin-finished").hidden, true);

  await page.save();
  assert.equal(store.checkIn(MONDAY)?.workout, undefined);
  assert.equal(page.day(), `today, ${short(TUESDAY)}`);
  assert.equal(page.form.workout!.value, "done", "it's filled in once the form is today's");
  assert.equal(page.$("#checkin-finished").hidden, false);
});

// ---------- Meals ----------

test("a meal being logged at midnight stays on its day, and the next one is the new day's", async () => {
  const page = await openPage();
  const meals = "#meals-card";
  await page.tap(/^Log a meal/, meals);
  const replaces = page.field("mealReplaces", meals);
  replaces.value = "1";
  await page.fire(replaces, "change");
  const note = page.field("mealNote", meals);
  note.value = "Burrito bowl";
  await page.fire(note, "input");
  at(TUESDAY, "00:01");
  await page.tick();
  assert.equal(page.field("mealNote", meals).value, "Burrito bowl");
  assert.ok(page.$(meals).textContent.includes(`You started this on ${named(MONDAY)}`));

  const lunch = store.plan(MONDAY)!.meals.meals[1]!;
  await page.tap(/^Estimate/, meals);
  await page.tap(/^Log this meal/, meals);
  assert.equal(store.mealLogs(TUESDAY).length, 0);
  assert.deepEqual(
    store.mealLogs(MONDAY).map((m) => m.replaces),
    [{ slot: lunch.slot, title: lunch.title }],
  );

  await page.tap(/^Log a meal/, meals);
  assert.ok(!page.$(meals).textContent.includes("You started this on"));
  page.field("mealNote", meals).value = "Another one";
  await page.fire(page.field("mealNote", meals), "input");
  await page.tap(/^Estimate/, meals);
  await page.tap(/^Log this meal/, meals);
  assert.equal(store.mealLogs(TUESDAY).length, 1);
  assert.equal(store.mealLogs(MONDAY).length, 1);
});

test("an empty meal form closes with the day", async () => {
  const page = await openPage();
  await page.tap(/^Log a meal/, "#meals-card");
  at(TUESDAY, "00:01");
  await page.tick();
  assert.equal(page.eval("mealLog"), null);
});
