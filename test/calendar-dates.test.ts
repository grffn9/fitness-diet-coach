import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { isCalendarDate } from "../src/profile.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { parseTrip } from "../src/travel.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { NOW, planFor, TODAY } from "./meal-fixtures.ts";

// Dates with the right digits that no calendar has.
const IMPOSSIBLE = ["2026-02-31", "2025-02-29", "2026-13-45", "2026-00-10"];
const SAVED = "2026-02-31";

// A file from before these dates were refused, with a plan saved under one.
const dir = mkdtempSync(path.join(os.tmpdir(), "coach-calendar-dates-test-"));
writeFileSync(
  path.join(dir, "coach.json"),
  JSON.stringify({ profile: profile(), plans: { [SAVED]: planFor(SAVED) } }),
);
const store = new Store(dir);
const { asker, calls } = scriptedAsker((agent) =>
  agent === "exercise" ? WORKOUT : meals(2700, 150),
);
const server = createServer({
  app: { status: async () => [] },
  store,
  planner: new Planner(asker, store),
  publicDir: path.join(ROOT, "public"),
  now: () => NOW,
  log: () => {},
});
let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const send = async (route: string, body?: unknown) => {
  const [method, url] = route.split(" ");
  const res = await fetch(base + url, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json() };
};

/** Every request that takes a date, complete but for the date. */
const REQUESTS: [route: string, body?: (date: string) => unknown][] = [
  ["GET /api/day?date=DATE"],
  ["GET /api/readiness?date=DATE"],
  ["GET /api/shopping-list?startDate=DATE"],
  ["PUT /api/meal-log?date=DATE&id=1", () => ({ title: "Soup" })],
  ["DELETE /api/meal-log?date=DATE&id=1"],
  ["DELETE /api/meals/swap?date=DATE&index=0&title=Lunch"],
  ["POST /api/plan", (date) => ({ date })],
  ["POST /api/travel/plan", (date) => ({ date })],
  ["POST /api/shopping-list", (startDate) => ({ startDate, days: 1 })],
  ["POST /api/shopping-list/generate", (startDate) => ({ startDate, days: 1 })],
  ["PUT /api/shopping-list/check", (startDate) => ({ startDate, key: "rice", checked: true })],
  ["POST /api/checkin", (date) => ({ date, weightKg: 80 })],
  ["POST /api/dining", (date) => ({ date, venue: "Cafe", menuText: "Soup 5" })],
  ["POST /api/meal-log/estimate", (date) => ({ date, description: "Soup" })],
  ["POST /api/meal-log", (date) => ({ date, title: "Soup", calories: 200 })],
  ["POST /api/meals/pantry", (date) => ({ date, have: "rice, eggs" })],
  [
    "POST /api/meals/swap",
    (date) => ({ date, title: "Soup", calories: 200, proteinG: 10, carbsG: 20, fatG: 8 }),
  ],
];

test("a calendar date is a day that exists, written YYYY-MM-DD", () => {
  for (const date of ["2026-02-28", "2024-02-29", "2026-12-31"]) assert.ok(isCalendarDate(date));
  for (const date of [...IMPOSSIBLE, "", "June", "2026-2-3", "2026-02-03T00:00", null, 20260203]) {
    assert.equal(isCalendarDate(date), false, String(date));
  }
});

for (const [route, body] of REQUESTS) {
  test(`${route} refuses a date that isn't on the calendar`, async () => {
    // One of the routes only plans during a trip.
    if (!store.activeTrip(TODAY)) {
      const trip = { location: "Oslo", durationDays: 5, equipment: "bands" };
      store.startTrip(parseTrip({ ...trip, primaryFoodSource: "restaurants" }, TODAY, NOW), TODAY);
    }
    const before = store.snapshot(TODAY);
    const asked = calls.length;
    for (const date of IMPOSSIBLE) {
      const res = await send(route.replace("DATE", date), body?.(date));
      assert.equal(res.status, 400, `${date}: ${JSON.stringify(res.body)}`);
      assert.match(res.body.error, /ate must be a calendar day in YYYY-MM-DD format/, date);
    }
    assert.equal(calls.length, asked, "no model is asked");
    assert.deepEqual(store.snapshot(TODAY), before, "nothing is saved");
  });
}

test("a plan already saved under an impossible date still loads and does no harm", async () => {
  assert.equal(new Store(dir).plan(SAVED)?.date, SAVED);
  assert.equal((await send("GET /api/state")).status, 200);
  const { days } = (await send("GET /api/days")).body;
  assert.deepEqual(
    days.map((d: { date: string }) => d.date),
    [SAVED],
  );
  // Close enough that the saved plan is part of the history the new one is written from.
  const planned = await send("POST /api/plan", { date: "2026-03-02" });
  assert.equal(planned.status, 200, JSON.stringify(planned.body));
  assert.equal(new Store(dir).plan(SAVED)?.date, SAVED);
});
