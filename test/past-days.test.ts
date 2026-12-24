import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { planFor } from "./meal-fixtures.ts";

const TODAY = "2026-11-30";
const LONG_AGO = "2026-06-01"; // Far outside the profile's few weeks of history.
const CHECKED_IN = "2026-07-04";
const LOGGED = "2026-08-09";

const store = new Store(":memory:");
const { asker } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2700, 150)));
const server = createServer({
  app: { status: async () => [] },
  store,
  planner: new Planner(asker, store),
  publicDir: path.join(ROOT, "public"),
  now: () => new Date(`${TODAY}T10:00:00`),
});
let base = "";

const log = {
  id: "log-1",
  date: LOGGED,
  loggedAt: `${LOGGED}T12:00:00.000Z`,
  title: "Burrito",
  replaces: null,
  calories: 800,
  proteinG: 40,
  carbsG: 90,
  fatG: 30,
  fiberG: 5,
  sugarG: 5,
  sodiumMg: 900,
  alcoholDrinks: 0,
};

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const get = async (route: string) => {
  const res = await fetch(base + route);
  return { status: res.status, body: await res.json() };
};

test("past days need a profile first", async () => {
  assert.equal((await get("/api/days")).status, 409);
  assert.equal((await get(`/api/day?date=${LONG_AGO}`)).status, 409);
});

test("every day before today with anything saved is listed, however old", async () => {
  store.saveProfile(profile());
  store.savePlan(planFor(LONG_AGO));
  store.saveCheckIn({ date: LONG_AGO, workout: "done", rpe: 7 });
  store.saveCheckIn({ date: CHECKED_IN, weightKg: 80 });
  store.saveMealLog(log as unknown as Parameters<Store["saveMealLog"]>[0]);
  store.savePlan(planFor(TODAY));
  store.savePlan(planFor("2026-12-01"));

  const { status, body } = await get("/api/days");
  assert.equal(status, 200);
  assert.deepEqual(body, {
    days: [
      { date: LONG_AGO, title: planFor(LONG_AGO).workout.title, status: "done" },
      { date: CHECKED_IN, title: null, status: null },
      { date: LOGGED, title: null, status: null },
    ],
  });
});

test("a past day comes with its plan, check-in and what was eaten", async () => {
  const day = (await get(`/api/day?date=${LONG_AGO}`)).body;
  assert.equal(day.date, LONG_AGO);
  assert.equal(day.plan.workout.title, planFor(LONG_AGO).workout.title);
  assert.equal(day.checkIn.rpe, 7);
  assert.deepEqual(day.intake.logged, []);

  const logged = (await get(`/api/day?date=${LOGGED}`)).body;
  assert.equal(logged.plan, null);
  assert.equal(logged.checkIn, null);
  assert.equal(logged.intake.totals.calories, 800);
});

test("a day with nothing saved is a 404, and a bad date a 400", async () => {
  assert.equal((await get("/api/day?date=2026-06-02")).status, 404);
  assert.equal((await get("/api/day?date=June")).status, 400);
  assert.equal((await get("/api/day")).status, 400);
});
