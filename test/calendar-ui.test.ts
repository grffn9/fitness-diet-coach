import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { ROOT } from "../src/app.ts";
import { all, Node, OT, text, withExtras } from "./checkin-harness.ts";
import { profile } from "./helpers.ts";
import { planFor } from "./meal-fixtures.ts";

const TODAY = "2026-12-02";
const TOMORROW = "2026-12-03";
const PAST = "2026-11-20";
const EMPTY_INTAKE = { planned: [], logged: [], totals: {}, loggedTotals: {} };
const TARGETS = { calories: 2000, proteinG: 140, carbsG: 200, fatG: 60, why: [] };

const DAYS = [
  { date: "2026-10-05", title: "Leg day", status: "skipped" },
  { date: PAST, title: "Push day", status: "done" },
];
const PAST_DAY = {
  date: PAST,
  plan: withExtras(PAST, [{ ...OT, timing: "" }]),
  checkIn: {
    date: PAST,
    workout: "done",
    rpe: 7,
    pain: "left knee",
    weightKg: 80,
    extraSessions: [{ key: "wrist-ot", title: "Wrist OT", status: "partial", rpe: 3 }],
    externalWorkouts: [{ type: "Soccer", durationMinutes: 45, intensity: "high" }],
  },
  intake: {
    ...EMPTY_INTAKE,
    logged: [{ id: "a", title: "Burrito", calories: 800, proteinG: 40, carbsG: 90, fatG: 30 }],
    totals: { calories: 2200, proteinG: 150, carbsG: 230, fatG: 65 },
  },
};

type Reply = { status: number; body: unknown };

function harness(replies: Record<string, Reply | Promise<Reply>> = {}, extra: object = {}) {
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  const elements = new Map<string, Node>();
  const $ = (selector: string) => {
    if (!elements.has(selector)) elements.set(selector, new Node());
    return elements.get(selector)!;
  };
  const answers: Record<string, Reply | Promise<Reply>> = {
    "/api/days": { status: 200, body: { days: DAYS } },
    [`/api/day?date=${PAST}`]: { status: 200, body: PAST_DAY },
    ...replies,
  };
  const context = vm.createContext({
    URL,
    Node,
    window: { location: { protocol: "http:" }, scrollTo() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: {
      querySelector: $,
      querySelectorAll: () => [],
      createElement: (tag: string) => Object.assign(new Node(), { tagName: tag.toUpperCase() }),
      createTextNode: (value: string) => Object.assign(new Node(), { textContent: value }),
    },
    setInterval: () => 1,
    clearInterval() {},
    fetch: async (url: string) => {
      const reply = await answers[url];
      assert.ok(reply, `unexpected request ${url}`);
      return new Response(JSON.stringify(reply.body), { status: reply.status });
    },
  });
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  const state = {
    profile: profile(),
    today: TODAY,
    tomorrow: TOMORROW,
    next: TOMORROW,
    split: { label: "Full body", why: "" },
    targets: TARGETS,
    plans: { [TODAY]: planFor(TODAY), [TOMORROW]: null },
    checkIns: [],
    history: [],
    ...extra,
  };
  vm.runInContext(
    `renderCheckIn = () => {}; renderWeight = () => {}; renderHistory = () => {};
     renderShopping = () => {}; renderDining = () => {};
     state = ${JSON.stringify(state)}; renderDashboard();`,
    context,
  );
  const run = (code: string) => vm.runInContext(code, context) as unknown;
  const cells = () => all($("#calendar-days"), (n) => n.tagName === "BUTTON");
  const cell = (date: string) => cells().find((c) => c.attrs["data-date"] === date)!;
  const press = (date: string) => cell(date).listeners.click![0]!({});
  return { $, run, cells, cell, press };
}

const enabled = (cells: Node[]) =>
  cells.filter((c) => !("disabled" in c.attrs)).map((c) => c.attrs["data-date"]);

test("the calendar opens on this month with today, tomorrow and saved days to choose", async () => {
  const ui = harness();
  await ui.run("toggleCalendar()");
  assert.equal(ui.$("#calendar").hidden, false);
  assert.equal(ui.$("#calendar-toggle").attrs["aria-expanded"], "true");
  assert.match(ui.$("#calendar-month").textContent, /December.*2026/);
  assert.equal(ui.cells().length, 31);
  assert.deepEqual(enabled(ui.cells()), [TODAY, TOMORROW]);
  assert.equal(ui.cell(TODAY).attrs["aria-current"], "date");
  assert.equal(ui.cell(TODAY).attrs["aria-pressed"], "true");

  await ui.run("toggleCalendar()");
  assert.equal(ui.$("#calendar").hidden, true);
  assert.equal(ui.$("#calendar-toggle").attrs["aria-expanded"], "false");
});

test("earlier months go back to the first saved day and say how each workout went", async () => {
  const ui = harness();
  await ui.run("toggleCalendar()");
  assert.equal(ui.$("#calendar-next").disabled, true);
  ui.run("moveCalendar(-1)");
  assert.match(ui.$("#calendar-month").textContent, /November/);
  assert.equal(ui.cells().length, 30);
  assert.deepEqual(enabled(ui.cells()), [PAST]);
  assert.match(ui.cell(PAST).attrs["aria-label"]!, /Friday.*Push day.*done/);
  assert.match(text(ui.cell(PAST)), /20 Done/);
  ui.run("moveCalendar(-1)");
  assert.deepEqual(enabled(ui.cells()), ["2026-10-05"]);
  assert.equal(ui.$("#calendar-prev").disabled, true, "nothing was saved before October");
  assert.equal(ui.$("#calendar-next").disabled, false);
});

test("choosing a past day shows its workout, meals and check-in, read-only", async () => {
  const ui = harness();
  await ui.run("toggleCalendar()");
  ui.run("moveCalendar(-1)");
  await ui.press(PAST);

  assert.equal(ui.$("#calendar").hidden, true);
  assert.match(ui.$("#greeting").textContent, /Friday/);
  assert.match(text(ui.$("#workout-card")), /Push day/);
  assert.doesNotMatch(text(ui.$("#workout-card")), /Later today/);
  const mealsCard = ui.$("#meals-card");
  assert.match(text(mealsCard), /Breakfast bowl/);
  assert.match(text(mealsCard), /Burrito/);
  assert.equal(all(mealsCard, (n) => n.tagName === "BUTTON").length, 0, "nothing to change");

  const checkIn = text(ui.$("#past-checkin"));
  for (const part of [/RPE 7/, /left knee/, /80 kg/, /Wrist OT/, /RPE 3/, /Soccer.*45 min/]) {
    assert.match(checkIn, part);
  }
  assert.equal(ui.$("#past-checkin").hidden, false);
  assert.equal(ui.$("#checkin-card").hidden, true);
  for (const id of ["#build-plan", "#place-bar", "#travel-plan"]) {
    assert.equal(ui.$(id).hidden, true, `${id} can't change a past day`);
  }
  assert.doesNotMatch(text(ui.$("#plan-status")), /automatic/);
});

test("a past workout keeps its sets, reps and loads to read, with nothing to start", async () => {
  const ui = harness();
  await ui.run(`chooseDay("${PAST}")`);
  const card = ui.$("#workout-card");
  assert.match(text(card), /5 min bike/);
  assert.match(text(card), /Bench press.*4 × 6-8 · RPE 7 · rest 2 min/);
  assert.match(text(card), /Chest stretch/);
  assert.match(text(card), /Putty grip squeezes.*3 × 10 · easy · rest 30 s/);
  assert.equal(all(card, (n) => n.tagName === "BUTTON").length, 0);
});

test("going back to today brings the build button and check-in form back", async () => {
  const ui = harness();
  await ui.run(`chooseDay("${PAST}")`);
  await ui.run(`chooseDay("${TODAY}")`);
  assert.equal(ui.run("selectedDay"), "today");
  assert.equal(ui.$("#past-checkin").hidden, true);
  for (const id of ["#build-plan", "#checkin-card", "#place-bar"]) {
    assert.equal(ui.$(id).hidden, false, id);
  }
});

test("a past day without a plan or check-in says so instead of showing today's targets", async () => {
  const bare = { date: PAST, plan: null, checkIn: null, intake: PAST_DAY.intake };
  const ui = harness({ [`/api/day?date=${PAST}`]: { status: 200, body: bare } });
  await ui.run(`chooseDay("${PAST}")`);
  assert.match(text(ui.$("#workout-card")), /No workout was saved/);
  assert.match(text(ui.$("#meals-card")), /Burrito/);
  assert.match(text(ui.$("#past-checkin")), /No check-in/);
  for (const id of ["#meals-card", "#exercise-link"]) {
    assert.doesNotMatch(text(ui.$(id)), /2000/, `${id} doesn't borrow today's targets`);
  }
});

test("a trip or gym choice of today doesn't mark a past plan as out of date", async () => {
  const day = { ...PAST_DAY, plan: { ...PAST_DAY.plan, trainingChoice: "home" } };
  const ui = harness({ [`/api/day?date=${PAST}`]: { status: 200, body: day } });
  await ui.run(`chooseDay("${PAST}")`);
  assert.equal(ui.$("#training-stale").hidden, true);
  assert.equal(ui.$("#place-stale").hidden, true);
  assert.equal(ui.$("#travel-banner").hidden, true);
});

test("a day that can't load leaves the current one up and says why", async () => {
  const ui = harness({
    [`/api/day?date=${PAST}`]: { status: 404, body: { error: "Nothing was saved for that day" } },
  });
  await ui.run("toggleCalendar()");
  await ui.run(`chooseDay("${PAST}")`);
  assert.equal(ui.run("selectedDay"), "today");
  assert.equal(ui.$("#calendar").hidden, false);
  assert.match(ui.$("#calendar-msg").textContent, /Nothing was saved/);
});

test("a slow day doesn't replace the one chosen after it", async () => {
  let answer!: (reply: Reply) => void;
  const slow = new Promise<Reply>((resolve) => (answer = resolve));
  const ui = harness({ [`/api/day?date=${PAST}`]: slow });
  const pending = ui.run(`chooseDay("${PAST}")`);
  await ui.run(`chooseDay("${TOMORROW}")`);
  answer({ status: 200, body: PAST_DAY });
  await pending;
  assert.equal(ui.run("selectedDay"), "tomorrow");
});
