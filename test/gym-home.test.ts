import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { ROOT } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { formatPlan } from "../src/main.ts";
import { dailyTargets } from "../src/nutrition.ts";
import { parseTrainingChoice } from "../src/places.ts";
import { Planner } from "../src/planner.ts";
import { ValidationError, withProfileDefaults } from "../src/profile.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { parseTrip } from "../src/travel.ts";
import type { DayPlan } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

// 2026-11-30 is a Monday, a training day for the default profile (Mon/Wed/Fri).
const TODAY = "2026-11-30";
const TOMORROW = "2026-12-01";
const NOW = new Date(`${TODAY}T10:00:00`);

/** Someone with a campus gym and a few things at home, who can train at either. */
const both = (overrides: Record<string, unknown> = {}) =>
  profile({
    trainingLocation: "both",
    equipment: "full_gym",
    homeEquipment: "adjustable dumbbells, pull-up bar",
    gymEquipment: "squat racks, cable machines",
    ...overrides,
  });

const exercise = (name: string) => ({
  name,
  sets: 3,
  reps: "10",
  rest: "90 s",
  intensity: "RPE 7",
  notes: "",
});

function promptOf(calls: { agent: string; messages: { content: string }[] }[], agent: string) {
  return JSON.parse(calls.find((c) => c.agent === agent)?.messages[0]?.content ?? "{}");
}

async function planWith(store: Store, first: string, second = first, date = TODAY) {
  const p = store.profile!;
  const targets = dailyTargets(p, [], { trainingDay: true });
  const { asker, calls } = scriptedAsker((agent, attempt) => {
    if (agent === "diet") return meals(targets.calories, targets.proteinG);
    return { ...WORKOUT, exercises: [exercise(attempt === 1 ? first : second)] };
  });
  const plan = await new Planner(asker, store, () => NOW).plan(date);
  return { plan, calls, prompt: promptOf(calls, "exercise") };
}

const choose = (store: Store, date: string, choice: string) =>
  store.setTrainingChoice(parseTrainingChoice({ date, choice }, TODAY), TODAY);

test("the gym-or-home choice is for today or tomorrow, and either clears it", () => {
  assert.deepEqual(parseTrainingChoice({ date: TODAY, choice: "home" }, TODAY), {
    date: TODAY,
    choice: "home",
  });
  assert.deepEqual(parseTrainingChoice({ date: TOMORROW, choice: "either" }, TODAY), {
    date: TOMORROW,
    choice: null,
  });
  for (const bad of [
    { date: TODAY, choice: "park" },
    { date: "2026-11-29", choice: "gym" },
    { date: "2026-12-02", choice: "gym" },
    { date: "soon", choice: "gym" },
  ]) {
    assert.throws(() => parseTrainingChoice(bad, TODAY), ValidationError, JSON.stringify(bad));
  }
});

test("choices are saved by day, cleared with either and dropped once the day has passed", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "coach-gym-home-"));
  try {
    const store = new Store(dir);
    store.saveProfile(both());
    choose(store, TODAY, "home");
    choose(store, TOMORROW, "gym");
    assert.equal(store.trainingChoice(TODAY), "home");
    assert.equal(new Store(dir).trainingChoice(TOMORROW), "gym");
    choose(store, TOMORROW, "either");
    assert.equal(store.trainingChoice(TOMORROW), null);
    // The next day, yesterday's choice is gone.
    store.setTrainingChoice({ date: TOMORROW, choice: "home" }, TOMORROW);
    assert.equal(store.trainingChoice(TODAY), null);
    assert.equal(store.trainingChoice(TOMORROW), "home");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the profile has no gym-or-home setting, and an old one is dropped on load", () => {
  assert.equal("trainingPreference" in profile({ trainingPreference: "gym" }), false);
  const old = { ...profile(), trainingPreference: "home" };
  assert.equal("trainingPreference" in withProfileDefaults(old), false);
});

test("staying home today plans with home equipment and sends gym-only exercises back", async () => {
  const store = new Store(":memory:");
  store.saveProfile(both());
  choose(store, TODAY, "home");
  const { plan, calls, prompt } = await planWith(store, "Cable fly", "Dumbbell floor press");

  assert.equal(prompt.athlete.trainingLocation, "home");
  assert.equal(prompt.athlete.availableEquipment.location, "home");
  assert.equal(prompt.athlete.homeEquipment, "adjustable dumbbells, pull-up bar");
  assert.equal("gymEquipment" in prompt.athlete, false);
  assert.equal(prompt.athlete.trainingChoice.choice, "home");
  assert.match(prompt.athlete.trainingChoice.rule, /stay home today/);
  const retry = calls.filter((c) => c.agent === "exercise")[1];
  assert.match(retry?.messages.at(-1)?.content ?? "", /requires cable which is unavailable/);
  assert.equal(plan.workout.exercises[0]?.name, "Dumbbell floor press");
  assert.equal(plan.trainingChoice, "home");
  assert.match(formatPlan(plan), /Training: at home/);
});

test("staying home where there is a gym too sends back a barbell the home list doesn't name", async () => {
  const store = new Store(":memory:");
  store.saveProfile(both());
  choose(store, TODAY, "home");
  const { plan, calls, prompt } = await planWith(store, "Barbell back squat", "Goblet squat");
  assert.match(prompt.athlete.availableEquipment.rule, /only what notes lists/);
  const retry = calls.filter((c) => c.agent === "exercise")[1];
  assert.match(retry?.messages.at(-1)?.content ?? "", /requires barbell which is unavailable/);
  assert.equal(plan.workout.exercises[0]?.name, "Goblet squat");
});

test("a home location with Full gym and nothing listed is told to plan bodyweight work", async () => {
  const store = new Store(":memory:");
  store.saveProfile(both({ trainingLocation: "home", homeEquipment: "" }));
  const { prompt } = await planWith(store, "Push-up");
  assert.match(prompt.athlete.availableEquipment.rule, /bodyweight work only/);
  store.saveProfile(both());
  const gymToo = (await planWith(store, "Barbell back squat")).prompt;
  assert.equal("rule" in gymToo.athlete.availableEquipment, false);
});

test("the profile form says what Full gym means at home", () => {
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8").replace(/\s+/g, " ");
  assert.match(html, /At home, Full gym means only what you list under Home equipment/);
  assert.match(html, /workouts there are bodyweight only/);
});

test("going to the gym today plans with gym equipment only", async () => {
  const store = new Store(":memory:");
  store.saveProfile(both());
  choose(store, TODAY, "gym");
  const { plan, prompt } = await planWith(store, "Cable fly");

  assert.equal(prompt.athlete.trainingLocation, "gym");
  assert.equal(prompt.athlete.gymEquipment, "squat racks, cable machines");
  assert.equal("homeEquipment" in prompt.athlete, false);
  assert.equal(prompt.athlete.trainingChoice.choice, "gym");
  assert.match(prompt.athlete.trainingChoice.rule, /go to the gym today/);
  assert.equal(plan.trainingChoice, "gym");
});

test("a day with no choice plans as the location is set", async () => {
  const store = new Store(":memory:");
  store.saveProfile(both());
  const { plan, prompt } = await planWith(store, "Cable fly");
  assert.equal(prompt.athlete.trainingLocation, "both");
  assert.equal("trainingChoice" in prompt.athlete, false);
  assert.equal(prompt.athlete.homeEquipment, "adjustable dumbbells, pull-up bar");
  assert.equal(prompt.athlete.gymEquipment, "squat racks, cable machines");
  assert.equal(plan.trainingChoice, undefined);
});

test("staying home at a gym-only location plans at home, bodyweight when nothing is listed", async () => {
  const store = new Store(":memory:");
  store.saveProfile(both({ trainingLocation: "gym", homeEquipment: "" }));
  choose(store, TODAY, "home");
  const { prompt } = await planWith(store, "Push-up");
  assert.equal(prompt.athlete.trainingLocation, "home");
  assert.equal(prompt.athlete.trainingChoice.choice, "home");
  assert.match(prompt.athlete.trainingChoice.rule, /bodyweight/);
});

test("the choice applies at another location for the day, and a trip ignores it", async () => {
  const store = new Store(":memory:");
  store.saveProfile(
    profile({
      otherPlaces: [
        {
          id: "parents",
          name: "Parents' house",
          trainingLocation: "both",
          equipment: "full_gym",
          homeEquipment: "kettlebells",
          gymEquipment: "town gym",
        },
      ],
    }),
  );
  store.setStay({ placeId: "parents", from: TODAY, to: TODAY }, TODAY);
  choose(store, TODAY, "home");
  const atParents = (await planWith(store, "Kettlebell swing")).prompt;
  assert.equal(atParents.athlete.trainingLocation, "home");
  assert.equal(atParents.athlete.homeEquipment, "kettlebells");
  assert.equal(atParents.athlete.trainingChoice.choice, "home");

  const travelling = new Store(":memory:");
  travelling.saveProfile(both());
  choose(travelling, TODAY, "home");
  travelling.startTrip(
    parseTrip(
      { location: "Tokyo", durationDays: 3, equipment: "bands", primaryFoodSource: "full_kitchen" },
      TODAY,
      NOW,
    ),
    TODAY,
  );
  const { plan, prompt } = await planWith(travelling, "Band row");
  assert.equal("trainingChoice" in prompt.athlete, false);
  assert.match(prompt.athlete.trainingLocation, /travelling in Tokyo/);
  assert.equal(plan.trainingChoice, undefined);
});

test("changing tomorrow's choice drops tomorrow's plan made for the other; today's is kept", async () => {
  const store = new Store(":memory:");
  store.saveProfile(both());
  choose(store, TODAY, "gym");
  choose(store, TOMORROW, "gym");
  await planWith(store, "Cable fly", "Cable fly", TODAY);
  await planWith(store, "Cable fly", "Cable fly", TOMORROW);
  choose(store, TODAY, "home");
  choose(store, TOMORROW, "home");
  assert.equal(store.plan(TODAY)?.trainingChoice, "gym");
  assert.equal(store.plan(TOMORROW), null);
});

test("the training choice API needs a session and returns the choice for today and tomorrow", async () => {
  const auth = new AuthStore(":memory:");
  const { asker } = scriptedAsker(() => WORKOUT);
  const server = createServer({
    app: { status: async () => [] },
    auth,
    asker,
    publicDir: path.join(ROOT, "public"),
    now: () => NOW,
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const anonymous = await fetch(`${base}/api/training-choice`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ date: TODAY, choice: "home" }),
    });
    assert.equal(anonymous.status, 401);

    const res = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "casey", password: "casey-password-123" }),
    });
    const token = ((await res.json()) as { token: string }).token;
    const call = async (method: string, url: string, body?: unknown) => {
      const r = await fetch(base + url, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, data: (await r.json()) as Record<string, unknown> };
    };
    const choice = { date: TOMORROW, choice: "home" };
    assert.equal((await call("PUT", "/api/training-choice", choice)).status, 409);
    const body = {
      name: "C",
      age: 25,
      sex: "female",
      heightCm: 165,
      weightKg: 60,
      goal: "strength",
      experience: "beginner",
      trainingDays: [1, 3, 5],
      equipment: "full_gym",
      trainingLocation: "both",
    };
    const saved = await call("PUT", "/api/profile", body);
    assert.deepEqual(saved.data.trainingChoiceByDate, { [TODAY]: "either", [TOMORROW]: "either" });
    const set = await call("PUT", "/api/training-choice", choice);
    assert.equal(set.status, 200);
    assert.deepEqual(set.data.trainingChoiceByDate, { [TODAY]: "either", [TOMORROW]: "home" });
    const bad = await call("PUT", "/api/training-choice", { date: TODAY, choice: "beach" });
    assert.equal(bad.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("the dashboard has a gym-or-home picker by the location picker, built without innerHTML", () => {
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const js = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  const bar = html.slice(html.indexOf('id="place-bar"'), html.indexOf('id="place-stale"'));
  for (const id of ["place-select", "training-select", "training-day"]) {
    assert.ok(bar.includes(`id="${id}"`), `#place-bar missing #${id}`);
    assert.ok(js.includes(`#${id}`), `app.js doesn't use #${id}`);
  }
  assert.ok(html.includes('id="training-stale"') && js.includes("#training-stale"));
  assert.match(js, /"\/api\/training-choice"/);
  // The profile form no longer has the setting.
  assert.doesNotMatch(html, /name="trainingPreference"/);
  assert.doesNotMatch(js, /trainingPreference/);
  assert.doesNotMatch(js, /innerHTML/);
  assert.equal(/\sstyle=/.test(html), false);

  // A plan is stale when it was built for the other choice; "either" matches a plan with none.
  const between = (start: string, end: string) => js.slice(js.indexOf(start), js.indexOf(end));
  const context = vm.createContext({});
  vm.runInContext(
    `${between("function choiceIsStale", "function renderTrainingChoice")}
     globalThis.stale = choiceIsStale;`,
    context,
  );
  const stale = (context as { stale: (plan: Partial<DayPlan>, choice: string) => boolean }).stale;
  assert.equal(stale({}, "either"), false);
  assert.equal(stale({}, "home"), true);
  assert.equal(stale({ trainingChoice: "home" }, "home"), false);
  assert.equal(stale({ trainingChoice: "gym" }, "home"), true);
  assert.equal(stale({ trainingChoice: "gym" }, "either"), true);
  assert.equal(stale({ trainingChoice: "gym", travel: {} as DayPlan["travel"] }, "home"), false);
});
