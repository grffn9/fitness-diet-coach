import assert from "node:assert/strict";
import fs, { mkdtempSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { Planner } from "../src/planner.ts";
import { createServer, dashboardState } from "../src/server.ts";
import { loadCoachData, Store, updateJsonFile } from "../src/store.ts";
import { addDays } from "../src/training.ts";
import { parseTrip } from "../src/travel.ts";
import type { DayPlan, LoggedMeal } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "coach-data-reads-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const TODAY = "2026-12-01";
const now = () => new Date(2026, 11, 1, 12);

const dayPlan = (date: string, title = "Push day"): DayPlan => ({
  date,
  createdAt: `${date}T06:00:00.000Z`,
  split: { id: "full_body", label: "Full body", why: "", rotation: ["full_body"] },
  flags: [],
  workout: { ...WORKOUT, title },
  meals: {
    ...meals(2600, 150),
    targets: { calories: 2600, proteinG: 150, carbsG: 290, fatG: 80, why: [] },
    warnings: [],
  },
  models: { exercise: "Fake model", diet: "Fake model" },
});

const loggedMeal = (date: string): LoggedMeal => ({
  id: `meal-${date}`,
  date,
  createdAt: `${date}T08:00:00.000Z`,
  title: "Oats",
  items: [],
  replaces: null,
  calories: 420,
  proteinG: 20,
  carbsG: 60,
  fatG: 10,
  fiberG: 8,
  sugarG: 5,
  sodiumMg: 100,
  alcoholDrinks: 0,
  source: "description",
  model: "Fake model",
  edited: false,
});

/** Fills a store with a plan, a check-in and a logged meal for every day of the history. */
function fill(store: Store, dir: string, historyDays: number): void {
  store.saveProfile(profile({ historyDays }));
  const file = path.join(dir, "coach.json");
  const data = loadCoachData(file);
  for (let i = -historyDays; i <= 1; i++) {
    const date = addDays(TODAY, i);
    data.plans[date] = dayPlan(date);
    if (i > 0) continue;
    data.checkIns[date] = { date, workout: "done", rpe: 7, weightKg: 80 };
    data.mealLogs[date] = [loggedMeal(date)];
  }
  updateJsonFile(file, () => data);
}

/** Counts how often coach.json is read until `stop` is called. */
function countReads() {
  const original = fs.readFileSync;
  let reads = 0;
  fs.readFileSync = ((...args: Parameters<typeof original>) => {
    if (path.basename(String(args[0])) === "coach.json") reads++;
    return original(...args);
  }) as typeof original;
  syncBuiltinESMExports();
  return {
    stop: () => {
      fs.readFileSync = original;
      syncBuiltinESMExports();
      return reads;
    },
  };
}

async function readsDuring(run: () => unknown): Promise<number> {
  const counter = countReads();
  try {
    await run();
  } finally {
    counter.stop();
  }
  return counter.stop();
}

const { asker } = scriptedAsker(() => WORKOUT);

test("the dashboard state reads the data file once, whatever the history length", async () => {
  for (const historyDays of [21, 56]) {
    const dir = mkdtempSync(path.join(tempRoot, "state-"));
    const store = new Store(dir);
    fill(store, dir, historyDays);
    const planner = new Planner(asker, store, now);
    let state: ReturnType<typeof dashboardState> | undefined;
    const reads = await readsDuring(() => (state = dashboardState({ store, planner, now })));
    assert.ok(state?.profile, "the state has the profile");
    assert.equal(state.history.length, historyDays + 1);
    assert.ok(state.history.every((day) => day.eaten && day.status === "done"));
    assert.equal(reads, 1, `${historyDays} days of history`);
  }
});

test("a signed-in person's state request reads their file twice, whatever the history", async () => {
  for (const historyDays of [21, 56]) {
    const dir = mkdtempSync(path.join(tempRoot, "request-"));
    const auth = new AuthStore(dir);
    const { user, token } = await auth.register("sam", "sam-password-123");
    fill(auth.storeFor(user.id), path.join(dir, "users", user.id), historyDays);
    const server = createServer({
      app: { status: async () => [] },
      auth,
      asker,
      publicDir: path.join(ROOT, "public"),
      now,
      log: () => {},
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://localhost:${(server.address() as AddressInfo).port}/api/state`;
      const reads = await readsDuring(async () => {
        const res = await fetch(url, { headers: { authorization: `Bearer ${token}` } });
        assert.equal(res.status, 200);
        assert.equal((await res.json()).history.length, historyDays + 1);
      });
      // Opening the account's store checks the file, then the state reads it.
      assert.equal(reads, 2, `${historyDays} days of history`);
    } finally {
      server.close();
    }
  }
});

test("the dashboard state shows what another process has saved since the last one", () => {
  const dir = mkdtempSync(path.join(tempRoot, "other-"));
  const store = new Store(dir);
  fill(store, dir, 21);
  const planner = new Planner(asker, store, now);
  const title = () => dashboardState({ store, planner, now }).plans?.[TODAY]?.workout.title;
  assert.equal(title(), "Push day");
  new Store(dir).savePlan(dayPlan(TODAY, "Leg day"));
  assert.equal(title(), "Leg day");
});

test("the dashboard state ends a trip past its last day, and saves that", () => {
  const dir = mkdtempSync(path.join(tempRoot, "trip-"));
  const store = new Store(dir);
  fill(store, dir, 21);
  const start = addDays(TODAY, -5);
  const trip = parseTrip(
    {
      location: "Lisbon",
      durationDays: 3,
      equipment: "bodyweight",
      primaryFoodSource: "restaurants",
    },
    start,
    new Date(2026, 10, 26, 12),
  );
  store.startTrip(trip, start);
  const travelDay = { ...dayPlan(TODAY), travel: { location: "Lisbon" } } as unknown as DayPlan;
  store.savePlan(travelDay);

  const state = dashboardState({ store, planner: new Planner(asker, store, now), now });
  assert.equal(state.trip, null);
  assert.equal(state.plans?.[TODAY], null, "the trip's plan for today is gone from the page");
  const saved = loadCoachData(path.join(dir, "coach.json"));
  assert.equal(saved.trip, null);
  assert.equal(saved.pastTrips.length, 1);
});
