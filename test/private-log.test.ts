// Nothing about a person's food, health or whereabouts may reach the server's log. The people and
// notes here are made up.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import type { Asker } from "../src/agents.ts";
import { ROOT } from "../src/app.ts";
import { buildOrLoadPlan } from "../src/main.ts";
import { dailyTargets } from "../src/nutrition.ts";
import { Planner } from "../src/planner.ts";
import { createServer, startScheduler } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { parseTrip } from "../src/travel.ts";
import { isoDate } from "../src/training.ts";
import type { DayPlan } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { planFor, TODAY } from "./meal-fixtures.ts";

// 2026-11-30 is a Monday, a training day for the default profile (Mon/Wed/Fri).
const MONDAY = "2026-11-30";

const PERSON = profile({
  allergies: "peanut",
  dislikes: "mushrooms",
  constraints: ["gluten_free"],
  conditions: ["heart_condition"],
  injuries: "No lunges",
  medicalNotes: "stage 4 CKD, nephrologist limits protein to 48 g/day",
  doctorCleared: false,
  planMode: "morning",
  planTime: "06:30",
});
const PRIVATE =
  /peanut|mushroom|gluten|lunge|heart|clinician|clearance|injury|allerg|lisbon|kidney|ckd|nephro|48 g/i;

const bench = { ...WORKOUT.exercises[0]!, sets: 3, intensity: "RPE 5" };
const SAFE_WORKOUT = { ...WORKOUT, exercises: [bench] };
/** Breaks the restriction and the clearance hold. */
const BAD_WORKOUT = {
  ...SAFE_WORKOUT,
  title: "Heart-friendly session without lunges",
  exercises: [{ ...bench, name: "Walking lunges", intensity: "RPE 9" }],
};
const TARGETS = dailyTargets(PERSON, [], { trainingDay: true });
const dayMeals = (ingredients?: string[]) => meals(TARGETS.calories, TARGETS.proteinG, ingredients);
const BAD_MEALS = dayMeals(["peanut butter", "mushrooms", "wheat bread"]);
/** Not JSON, and the parser's error quotes it. */
const BROKEN = '{"meals": peanut}';

function personStore(): Store {
  const store = new Store(":memory:");
  store.saveProfile(PERSON);
  return store;
}

function startTrip(store: Store, today = MONDAY) {
  const trip = {
    location: "Lisbon",
    durationDays: 3,
    equipment: "bodyweight",
    primaryFoodSource: "full_kitchen",
  };
  store.startTrip(parseTrip(trip, today, new Date(`${today}T06:00:00`)), today);
}

/** A single-user server that keeps its log lines. */
async function serve(t: TestContext, store: Store, asker: Asker, now: Date) {
  const logs: string[] = [];
  const server = createServer({
    app: { status: async () => [] },
    store,
    planner: new Planner(asker, store, () => now),
    publicDir: path.join(ROOT, "public"),
    now: () => now,
    log: (...line: unknown[]) => logs.push(line.join(" ")),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (url: string, body: unknown) => {
    const res = await fetch(base + url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  };
  return { logs, post };
}

test("a first answer that breaks an allergy and a restriction is retried without the log saying which", async (t) => {
  const { asker, calls } = scriptedAsker((agent, attempt) => {
    if (agent === "exercise") return attempt === 1 ? BAD_WORKOUT : SAFE_WORKOUT;
    return attempt === 1 ? BAD_MEALS : dayMeals();
  });
  const { logs, post } = await serve(t, personStore(), asker, new Date(`${MONDAY}T09:00:00`));
  assert.equal((await post("/api/plan", { date: MONDAY })).status, 200);

  // The model is still told what to put right.
  const told = (agent: string) =>
    calls.filter((c) => c.agent === agent)[1]?.messages.at(-1)?.content ?? "";
  assert.match(told("exercise"), /lunge/i);
  assert.match(told("diet"), /peanut/);
  // The diet agent is given the medical notes; the log below is not.
  const diet = JSON.stringify(calls.find((c) => c.agent === "diet")?.messages);
  assert.match(diet, /nephrologist limits protein to 48 g/);

  const count = (agent: string) => told(agent).match(/^- /gm)!.length;
  const lines = logs.join("\n");
  assert.match(
    lines,
    new RegExp(`exercise agent: asking again to fix ${count("exercise")} problem`),
  );
  assert.match(lines, new RegExp(`diet agent: asking again to fix ${count("diet")} problem`));
  assert.doesNotMatch(lines, PRIVATE);
});

test("when every answer breaks the rules, the plan shows the problems and the log doesn't", async (t) => {
  const { asker } = scriptedAsker((agent) => (agent === "exercise" ? BAD_WORKOUT : BAD_MEALS));
  const { logs, post } = await serve(t, personStore(), asker, new Date(`${MONDAY}T09:00:00`));
  const { status, text } = await post("/api/plan", { date: MONDAY });
  assert.equal(status, 200);
  const plan = JSON.parse(text) as DayPlan;
  assert.match(plan.meals.warnings.join("\n"), /peanut/);
  assert.match(plan.workout.cautions.join("\n"), /lunges/i);
  assert.equal(logs.filter((line) => line.includes("asking again to fix")).length, 2);
  assert.doesNotMatch(logs.join("\n"), PRIVATE);
});

test("the scheduler's log has no trip location, title or problem in it", async () => {
  const now = () => new Date(`${MONDAY}T07:00:00`);
  // The scheduler leaves the meals for the person to choose, so only the exercise agent is asked.
  for (const workout of [{ ...BAD_WORKOUT, title: "Lisbon hotel session" }, BROKEN]) {
    const store = personStore();
    startTrip(store);
    const { asker, calls } = scriptedAsker(() => workout);
    const logs: string[] = [];
    const ended = Promise.withResolvers<void>();
    const stop = startScheduler({
      app: { status: async () => [] },
      store,
      planner: new Planner(asker, store, now),
      publicDir: "",
      now,
      log: (...line: unknown[]) => {
        logs.push(line.join(" "));
        if (/^plan for \S+ (ready|failed)/.test(logs.at(-1)!)) ended.resolve();
      },
    });
    await ended.promise;
    stop();
    const lines = logs.join("\n");
    assert.match(calls[0]!.messages[0]!.content as string, /Lisbon/, "the trip was in use");
    assert.match(lines, /planning Monday .*, travelling$/m);
    assert.match(
      lines,
      workout === BROKEN
        ? /^plan for 2026-11-30 failed: the model gave no usable answer \(1 problem\)$/m
        : /^plan for 2026-11-30 ready$/m,
    );
    assert.doesNotMatch(lines, PRIVATE);
  }
});

test("every request that asks a model keeps its problems out of the log when no answer is usable", async (t) => {
  const store = personStore();
  store.savePlan(planFor(TODAY));
  const { asker } = scriptedAsker(() => BROKEN);
  const { logs, post } = await serve(t, store, asker, new Date(`${TODAY}T13:00:00`));
  const pizza = { date: TODAY, title: "Pizza", calories: 900, proteinG: 40, carbsG: 90, fatG: 40 };
  const replaces = { slot: "Lunch", title: "Lunch bowl" };
  const logged = await post("/api/meal-log", { ...pizza, replaces, source: "photo", model: "M" });
  assert.equal(logged.status, 200, logged.text);

  const requests: [string, string, unknown][] = [
    ["diet agent", "/api/plan", { date: TODAY }],
    ["dining agent", "/api/dining", { menuText: "Grilled salmon", linkTravel: false }],
    ["meal estimate", "/api/meal-log/estimate", { date: TODAY, description: "Rice and beans" }],
    ["rebalance", "/api/meals/rebalance", {}],
    ["pantry meal", "/api/meals/pantry", { date: TODAY, ingredients: "rice, eggs" }],
    ["diet agent", "/api/shopping-list", { startDate: "2026-12-21", days: 1 }],
  ];
  for (const [who, url, body] of requests) {
    logs.length = 0;
    const { status, text } = await post(url, body);
    assert.equal(status, 500, `${url}: ${text}`);
    assert.match(text, /did not return a usable plan: .*peanut/, `${url}: the person sees why`);
    const lines = logs.join("\n");
    assert.match(lines, new RegExp(`^${who}: asking again to fix 1 problem$`, "m"), url);
    assert.match(lines, /^error: the model gave no usable answer \(1 problem\)$/m, url);
    assert.doesNotMatch(lines, PRIVATE, url);
  }
});

test("the plan command still shows the person their problems and trip in the terminal", async (t) => {
  const shown: string[] = [];
  t.mock.method(console, "error", (line: string) => shown.push(line));
  const { asker } = scriptedAsker((agent) => (agent === "exercise" ? BAD_WORKOUT : BAD_MEALS));
  const store = personStore();
  // The command goes by the real clock, so the trip starts today and every day is for training.
  const person = { ...PERSON, trainingDays: [0, 1, 2, 3, 4, 5, 6] };
  store.saveProfile(person);
  const date = isoDate(new Date());
  startTrip(store, date);
  await buildOrLoadPlan(asker, store, person, { date });
  const lines = shown.join("\n");
  assert.match(lines, /^· planning .*, travelling in Lisbon$/m);
  assert.match(lines, /^· diet agent: fixing: .*peanut/m);
  assert.match(lines, /^· exercise agent: fixing: .*lunges/im);
});
