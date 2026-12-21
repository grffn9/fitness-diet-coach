import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import vm from "node:vm";
import { EXERCISE_INSTRUCTIONS, exercisePrompt } from "../src/agents.ts";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { parseCheckIn, ValidationError } from "../src/profile.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { chooseSplit, extraSessionKeys, workoutGuardrails } from "../src/training.ts";
import type { DayPlan, ExtraSession } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { planFor } from "./meal-fixtures.ts";

const SUNDAY = "2026-11-29";
const MONDAY = "2026-11-30";

const OT: ExtraSession = {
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

const STRETCH: ExtraSession = {
  title: "Nightly stretch",
  timing: "Before bed",
  durationMinutes: 10,
  exercises: [
    { name: "Calf stretch", sets: 2, reps: "30 s", rest: "", intensity: "easy", notes: "" },
  ],
  notes: "",
};

const withExtras = (date: string, extraSessions: ExtraSession[]): DayPlan => ({
  ...planFor(date),
  workout: { ...WORKOUT, extraSessions },
});

// ---------- Keys ----------

test("each extra session gets a key from its title that a rebuilt plan keeps", () => {
  assert.deepEqual(extraSessionKeys([OT, STRETCH]), ["wrist-ot", "nightly-stretch"]);
  // A rebuilt plan that keeps the titles keeps the keys, whatever else changed.
  assert.deepEqual(
    extraSessionKeys([
      { ...STRETCH, timing: "Evening" } as ExtraSession,
      { ...OT, durationMinutes: 20 },
    ]),
    ["nightly-stretch", "wrist-ot"],
  );
  // The same title twice, a title that collides with a numbered key, and no usable title.
  assert.deepEqual(
    extraSessionKeys([
      { title: "Stretch" },
      { title: "Stretch" },
      { title: "Stretch 2" },
      { title: "  ¡¿  " },
    ]),
    ["stretch", "stretch-2", "stretch-2-2", "session"],
  );
  assert.deepEqual(extraSessionKeys([]), []);
});

// ---------- Parsing ----------

test("a check-in takes one done, partial or skipped status per extra session", () => {
  const checkIn = parseCheckIn({
    date: MONDAY,
    workout: "done",
    extraSessions: [
      { key: "wrist-ot", title: "Wrist OT", status: "skipped" },
      { key: "nightly-stretch", title: " Nightly stretch ", status: "partial" },
    ],
  });
  assert.deepEqual(checkIn, {
    date: MONDAY,
    workout: "done",
    extraSessions: [
      { key: "wrist-ot", title: "Wrist OT", status: "skipped" },
      { key: "nightly-stretch", title: "Nightly stretch", status: "partial" },
    ],
  });
  // An empty list clears earlier reports; a check-in without the field has none.
  assert.deepEqual(parseCheckIn({ date: MONDAY, extraSessions: [] }).extraSessions, []);
  assert.equal("extraSessions" in parseCheckIn({ date: MONDAY, workout: "done" }), false);
});

test("a check-in refuses a bad extra-session report, saying which one", () => {
  const bad = (extraSessions: unknown) => {
    try {
      parseCheckIn({ date: MONDAY, extraSessions });
    } catch (error) {
      assert.ok(error instanceof ValidationError);
      return error.problems.join("\n");
    }
    assert.fail("expected a ValidationError");
  };
  const ok = { key: "wrist-ot", title: "Wrist OT", status: "done" };
  assert.match(bad({ ...ok }), /must be a list/);
  assert.match(bad([{ ...ok, status: "rest" }]), /Extra session 1: status must be one of/);
  assert.match(bad([ok, { ...ok, key: "wrist ot" }]), /Extra session 2: key must be/);
  assert.match(bad([ok, ok]), /Extra session 2: is listed twice/);
  assert.match(bad([{ ...ok, title: "" }]), /title is required/);
  assert.match(bad(["done"]), /Extra session 1 must be an object/);
  assert.match(
    bad(Array.from({ length: 7 }, (_, i) => ({ ...ok, key: `s-${i}` }))),
    /up to 6 sessions/,
  );
});

// ---------- Saving and reading over the API ----------

const store = new Store(":memory:");
const { asker } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2700, 150)));
const server = createServer({
  app: { status: async () => [] },
  store,
  planner: new Planner(asker, store),
  publicDir: path.join(ROOT, "public"),
  log: () => {},
});
let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const post = (url: string, body: unknown) =>
  fetch(base + url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const getState = async () => (await fetch(`${base}/api/state`)).json();

test("an extra session's status saves through the check-in and shows in the history", async () => {
  store.saveProfile(profile({ maxSessionsPerDay: 3 }));
  const { today } = await getState();
  const yesterday = new Date(Date.parse(`${today}T12:00:00Z`) - 86_400_000)
    .toISOString()
    .slice(0, 10);
  store.savePlan(withExtras(today, [OT, STRETCH]));
  store.savePlan(planFor(yesterday));
  store.saveCheckIn({ date: yesterday, workout: "done" });

  const saved = await post("/api/checkin", {
    date: today,
    workout: "partial",
    extraSessions: [{ key: "wrist-ot", title: "Wrist OT", status: "skipped" }],
  });
  assert.equal(saved.status, 200);
  let state = await getState();
  const reported = state.checkIns.find((c: { date: string }) => c.date === today);
  assert.equal(reported.workout, "partial");
  assert.deepEqual(reported.extraSessions, [
    { key: "wrist-ot", title: "Wrist OT", status: "skipped" },
  ]);
  const day = state.history.find((d: { date: string }) => d.date === today);
  assert.deepEqual(day.extraSessions, [
    { title: "Wrist OT", status: "skipped" },
    { title: "Nightly stretch", status: null },
  ]);
  // A day without extra sessions reads as it did before.
  const old = state.history.find((d: { date: string }) => d.date === yesterday);
  assert.equal("extraSessions" in old, false);
  assert.equal(old.status, "done");

  // A later save replaces the statuses and keeps the rest of the check-in.
  await post("/api/checkin", {
    date: today,
    extraSessions: [
      { key: "wrist-ot", title: "Wrist OT", status: "done" },
      { key: "nightly-stretch", title: "Nightly stretch", status: "partial" },
    ],
  });
  state = await getState();
  assert.equal(store.checkIn(today)?.workout, "partial");
  assert.deepEqual(state.history.find((d: { date: string }) => d.date === today).extraSessions, [
    { title: "Wrist OT", status: "done" },
    { title: "Nightly stretch", status: "partial" },
  ]);

  const refused = await post("/api/checkin", {
    date: today,
    extraSessions: [{ key: "wrist-ot", title: "Wrist OT", status: "maybe" }],
  });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).problems.join("\n"), /Extra session 1: status/);
  assert.equal(store.checkIn(today)?.extraSessions?.[0]?.status, "done", "nothing changed");
});

// ---------- What the exercise agent is told ----------

function promptFor(recent: { date: string; plan?: DayPlan; checkIn?: object }[]) {
  const p = profile({ maxSessionsPerDay: 3 });
  return JSON.parse(
    exercisePrompt(p, {
      date: MONDAY,
      weekday: "Monday",
      trainingDay: true,
      split: chooseSplit(p),
      sessionType: "full_body_a",
      flags: [],
      recent: recent as { date: string; plan?: DayPlan }[],
    }),
  );
}

test("the exercise agent's recent history reports each extra session and how it went", () => {
  const { recentHistory } = promptFor([
    {
      date: SUNDAY,
      plan: withExtras(SUNDAY, [OT, STRETCH]),
      checkIn: {
        date: SUNDAY,
        workout: "done",
        extraSessions: [
          { key: "nightly-stretch", title: "Nightly stretch", status: "done" },
          { key: "wrist-ot", title: "Wrist OT", status: "skipped" },
          // From a version of the plan that was rebuilt without this session.
          { key: "easy-run", title: "Easy run", status: "partial" },
        ],
      },
    },
  ]);
  assert.deepEqual(recentHistory[0].extraSessions, [
    {
      title: "Wrist OT",
      timing: "Evening",
      exercises: ["Putty grip squeezes 3x10 @ easy"],
      reported: "skipped",
    },
    {
      title: "Nightly stretch",
      timing: "Before bed",
      exercises: ["Calf stretch 2x30 s @ easy"],
      reported: "done",
    },
    { title: "Easy run", reported: "partial" },
  ]);
  assert.equal(recentHistory[0].reported.workout, "done", "the main session is reported apart");

  // An extra session nobody reported on yet still shows what it held.
  const unreported = promptFor([{ date: SUNDAY, plan: withExtras(SUNDAY, [OT]) }]);
  assert.deepEqual(unreported.recentHistory[0].extraSessions, [
    {
      title: "Wrist OT",
      timing: "Evening",
      exercises: ["Putty grip squeezes 3x10 @ easy"],
    },
  ]);
});

test("old plans and check-ins without extra sessions give the history they always did", () => {
  const { recentHistory } = promptFor([
    { date: SUNDAY, plan: planFor(SUNDAY), checkIn: { date: SUNDAY, workout: "done", rpe: 7 } },
    { date: MONDAY, checkIn: { date: MONDAY, workout: "skipped" } },
  ]);
  assert.deepEqual(recentHistory, [
    {
      date: SUNDAY,
      planned: {
        sessionType: "push",
        exercises: ["Bench press 4x6-8 @ RPE 7"],
        warmup: ["5 min bike"],
        cooldown: ["Chest stretch"],
      },
      reported: { workout: "done", rpe: 7 },
    },
    { date: MONDAY, reported: { workout: "skipped" } },
  ]);
});

test("the agent's instructions explain the extra sessions in its history", () => {
  assert.match(EXERCISE_INSTRUCTIONS, /recentHistory[^\n]*extraSessions[^\n]*reported/);
});

// ---------- Recent loads ----------

test("recent loads come from extra sessions too, with main sessions first", () => {
  const banded = (name: string, intensity: string): ExtraSession => ({
    ...STRETCH,
    title: "Evening rehab",
    exercises: [{ name, sets: 2, reps: "12", rest: "", intensity, notes: "" }],
  });
  const recent = [
    {
      date: SUNDAY,
      plan: withExtras(SUNDAY, [banded("Bench press", "20 kg"), banded("Farmer carry", "16 kg")]),
    },
    { date: "2026-11-27", plan: planFor("2026-11-27") },
  ];
  const { recentLoads } = workoutGuardrails(profile(), [], recent);
  assert.deepEqual(recentLoads.get("farmer carry"), { value: 16, unit: "kg", sets: 2 });
  // Bench press had no load in the main session (RPE only), so the extra session's load counts.
  assert.deepEqual(recentLoads.get("bench press"), { value: 20, unit: "kg", sets: 2 });

  const heavy = {
    ...planFor("2026-11-27"),
    workout: {
      ...WORKOUT,
      exercises: [{ ...WORKOUT.exercises[0]!, intensity: "60 kg" }],
    },
  };
  const mainFirst = workoutGuardrails(
    profile(),
    [],
    [recent[0]!, { date: "2026-11-27", plan: heavy }],
  );
  assert.deepEqual(
    mainFirst.recentLoads.get("bench press"),
    { value: 60, unit: "kg", sets: 4 },
    "a lighter evening variation doesn't cap the next workout",
  );
});

// ---------- The check-in form ----------

class Node {
  tagName = "";
  className = "";
  textContent = "";
  hidden = false;
  disabled = false;
  value = "";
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

const text = (node: Node): string =>
  [node.textContent, ...node.childNodes.map(text)].filter(Boolean).join(" ");
const all = (node: Node, match: (n: Node) => boolean): Node[] => [
  ...(match(node) ? [node] : []),
  ...node.childNodes.flatMap((c) => all(c, match)),
];

function checkInHarness(state: Record<string, unknown>) {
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
    fetch: async (_url: string, options: RequestInit = {}) => {
      if (options.method === "POST") posts.push(JSON.parse(String(options.body)));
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

const TODAY = "2026-12-21";
const uiState = (plan: DayPlan | null, checkIn?: object) => ({
  profile: profile(),
  today: TODAY,
  tomorrow: "2026-12-22",
  next: TODAY,
  plans: { [TODAY]: plan },
  checkIns: checkIn ? [checkIn] : [],
  history: [],
});

test("the check-in form shows one choice per extra session and saves each", async () => {
  const ui = checkInHarness(
    uiState(withExtras(TODAY, [OT, STRETCH]), {
      date: TODAY,
      workout: "done",
      extraSessions: [
        { key: "nightly-stretch", title: "Nightly stretch", status: "partial" },
        { key: "easy-run", title: "Easy run", status: "done" },
      ],
    }),
  );
  assert.equal(ui.box.hidden, false);
  const labels = all(ui.box, (n) => n.tagName === "LABEL").map(text);
  assert.equal(labels.length, 2);
  assert.match(labels[0]!, /^Wrist OT · Evening/);
  assert.match(labels[1]!, /^Nightly stretch · Before bed/);
  const [ot, stretch] = ui.selects();
  assert.deepEqual(
    ot!.childNodes.map((o) => [o.value, text(o)]),
    [
      ["", "—"],
      ["done", "Done"],
      ["partial", "Partly done"],
      ["skipped", "Skipped"],
    ],
  );
  assert.equal(ot!.value, "", "nothing reported yet");
  assert.equal(stretch!.value, "partial", "the saved status is filled in");

  ot!.value = "skipped";
  ui.form.workout!.value = "done";
  await ui.save();
  assert.deepEqual(ui.posts.at(-1)?.extraSessions, [
    { key: "wrist-ot", title: "Wrist OT", status: "skipped" },
    { key: "nightly-stretch", title: "Nightly stretch", status: "partial" },
    // A report on a session the plan no longer holds is kept.
    { key: "easy-run", title: "Easy run", status: "done" },
  ]);
  assert.equal(ui.posts.at(-1)?.workout, "done");
});

test("days without extra sessions show and send the check-in as before", async () => {
  for (const plan of [planFor(TODAY), withExtras(TODAY, []), null]) {
    const ui = checkInHarness(uiState(plan, { date: TODAY, workout: "done" }));
    assert.equal(ui.box.hidden, true);
    assert.equal(ui.selects().length, 0);
    await ui.save();
    assert.equal("extraSessions" in ui.posts.at(-1)!, false);
  }
});

test("the history list names each extra session's status, and old days read as before", () => {
  const ui = checkInHarness(uiState(null));
  ui.run(
    `state.history = ${JSON.stringify([
      { date: SUNDAY, title: "Push day", status: "done", meals: [], eaten: null },
      {
        date: MONDAY,
        title: "Pull day",
        status: "partial",
        meals: [],
        eaten: null,
        extraSessions: [
          { title: "Wrist OT", status: "skipped" },
          { title: "Nightly stretch", status: null },
        ],
      },
    ])}; renderHistory();`,
  );
  const [monday, sunday] = ui.elements
    .get("#history")!
    .childNodes.map((n) => text(n).replace(/\s+/g, " "));
  assert.match(monday!, /Pull day · Wrist OT: skipped · Nightly stretch: no check-in partial$/);
  assert.match(sunday!, /Push day done$/);
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  assert.match(html, /<div id="extra-session-checkins" class="grid two" hidden><\/div>/);
});

test("the page makes the same extra-session keys as the server", () => {
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  const context = vm.createContext({
    window: { location: { protocol: "http:" } },
    document: { querySelector: () => null, querySelectorAll: () => [] },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  const titles = [
    "Wrist OT",
    "Nightly stretch",
    "Stretch",
    "Stretch",
    "Stretch 2",
    "Évening mobilité",
    "",
    "A".repeat(90),
    "--Hip CARs--",
  ].map((title) => ({ title }));
  const page = vm.runInContext(`extraSessionKeys(${JSON.stringify(titles)})`, context);
  assert.deepEqual([...page], extraSessionKeys(titles));
});
