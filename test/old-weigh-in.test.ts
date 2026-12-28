import assert from "node:assert/strict";
import { test } from "node:test";
import { computeDiningContext } from "../src/dining.ts";
import { bmr, weightTrend } from "../src/nutrition.ts";
import { dayTargets, Planner } from "../src/planner.ts";
import { dashboardState, readinessState } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { addDays, parseDate } from "../src/training.ts";
import type { CheckIn, Profile } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

const WEIGHED = "2026-12-01";
// The history window is 21 days by default, so this is the first day that no longer sees it.
const AFTER_WINDOW = addDays(WEIGHED, 22);

function storeWith(user: Profile, checkIns: CheckIn[]): Store {
  const store = new Store(":memory:");
  store.saveProfile(user);
  for (const checkIn of checkIns) store.saveCheckIn(checkIn);
  return store;
}

const maintenance = (user: Profile, kg: number) =>
  `Maintenance about ${Math.round(bmr(user, kg) * 1.55)} `;

const maintenanceOn = (store: Store, user: Profile, date: string) =>
  dayTargets(store, user, date).targets.why.find((line) => line.startsWith("Maintenance")) ?? "";

test("the last weigh-in sets the weight after it leaves the history window", () => {
  const user = profile({ weightKg: 120, activityLevel: "moderate" });
  const store = storeWith(user, [
    { date: addDays(WEIGHED, -200), weightKg: 100 },
    { date: WEIGHED, weightKg: 90 },
    // A later check-in without a weight doesn't stand in for a weigh-in.
    { date: addDays(WEIGHED, 5), energy: 3 },
  ]);
  for (const days of [0, 21, 22, 60, 400]) {
    const line = maintenanceOn(store, user, addDays(WEIGHED, days));
    assert.ok(line.startsWith(maintenance(user, 90)), `${days} days later: ${line}`);
  }
  // A day before that weigh-in goes by the one before it, and one before them all by the profile.
  const before = maintenanceOn(store, user, addDays(WEIGHED, -1));
  assert.ok(before.startsWith(maintenance(user, 100)), before);
  const first = maintenanceOn(store, user, addDays(WEIGHED, -201));
  assert.ok(first.startsWith(maintenance(user, 120)), first);
});

test("a weigh-in in the history window comes before an older one", () => {
  const user = profile({ weightKg: 120, activityLevel: "moderate" });
  const store = storeWith(user, [
    { date: WEIGHED, weightKg: 90 },
    { date: AFTER_WINDOW, weightKg: 88 },
  ]);
  const line = maintenanceOn(store, user, addDays(AFTER_WINDOW, 1));
  assert.ok(line.startsWith(maintenance(user, 88)), line);
});

test("weigh-ins from before the history window don't change the weekly trend", () => {
  const user = profile({ goal: "lose_fat" });
  // Three weigh-ins in all, losing fast, but only two in the window: too few for a trend.
  const store = storeWith(user, [
    { date: WEIGHED, weightKg: 90 },
    { date: addDays(AFTER_WINDOW, -10), weightKg: 84 },
    { date: AFTER_WINDOW, weightKg: 80 },
  ]);
  const { trend, targets } = dayTargets(store, user, AFTER_WINDOW);
  assert.equal(trend.kgPerWeek, null);
  assert.equal(trend.points.length, 2);
  assert.equal(trend.latestKg, 80);
  assert.doesNotMatch(targets.why.join(" "), /kg\/week/);
  assert.deepEqual(weightTrend(user, [], 90), { kgPerWeek: null, latestKg: 90, points: [] });
});

test("the dashboard, plan, readiness and dining all go by the same old weigh-in", async () => {
  const user = profile({ weightKg: 120, activityLevel: "moderate" });
  const store = storeWith(user, [{ date: WEIGHED, weightKg: 90 }]);
  const { asker, calls } = scriptedAsker((agent, _attempt, messages) => {
    if (agent === "exercise") return WORKOUT;
    const { targets } = JSON.parse(messages[0]?.content ?? "{}");
    return meals(targets.calories, targets.proteinG);
  });
  const planner = new Planner(asker, store);
  const dashboardOn = (day: string) =>
    dashboardState({ store, planner, now: () => parseDate(day) });

  const today = dashboardOn(AFTER_WINDOW);
  const targets = today.targetsByDate?.[AFTER_WINDOW];
  assert.ok(targets && today.trend);
  assert.ok(targets.why.some((line) => line.startsWith(maintenance(user, 90))));
  assert.equal(today.trend.latestKg, 90);
  assert.deepEqual(today.trend.points, []);
  // The day before still has the weigh-in in its window; the day it shows as tomorrow doesn't.
  assert.deepEqual(dashboardOn(addDays(AFTER_WINDOW, -1)).targetsByDate?.[AFTER_WINDOW], targets);
  assert.deepEqual(readinessState(store, AFTER_WINDOW)?.targets, targets);
  const request = { date: AFTER_WINDOW, eaten: {}, remainingMacros: null, consumedSlots: [] };
  const { calories, proteinG, carbsG, fatG } = targets;
  // Without a plan, dining works the targets out itself.
  assert.deepEqual(computeDiningContext(user, store, request).targets, {
    calories,
    proteinG,
    carbsG,
    fatG,
  });

  const plan = await planner.plan(AFTER_WINDOW);
  assert.deepEqual(plan.meals.targets, targets);
  // The exercise agent is told the same weight, not the one from setup.
  const asked = calls.find((call) => call.agent === "exercise");
  assert.equal(JSON.parse(asked?.messages[0]?.content ?? "{}").athlete.weightKg, 90);
});
