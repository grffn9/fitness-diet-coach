import assert from "node:assert/strict";
import { test } from "node:test";
import { computeDiningContext } from "../src/dining.ts";
import { dailyTargets } from "../src/nutrition.ts";
import { Planner } from "../src/planner.ts";
import { dashboardState, readinessState } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { addDays, parseDate } from "../src/training.ts";
import type { CheckIn, Profile, Targets } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

const MONDAY = "2026-11-30";
const TUESDAY = "2026-12-01";

const macros = ({ calories, proteinG, carbsG, fatG }: Omit<Targets, "why">) => ({
  calories,
  proteinG,
  carbsG,
  fatG,
});

/** The targets for `date` from each place that works them out, before and in the day's plan. */
async function everyTarget(user: Profile, date: string, checkIns: CheckIn[]) {
  const store = new Store(":memory:");
  store.saveProfile(user);
  for (const checkIn of checkIns) store.saveCheckIn(checkIn);
  const { asker } = scriptedAsker((agent, _attempt, messages) => {
    if (agent === "exercise") return WORKOUT;
    const { targets } = JSON.parse(messages[0]?.content ?? "{}");
    return meals(targets.calories, targets.proteinG);
  });
  const planner = new Planner(asker, store);
  const dashboardOn = (day: string) =>
    dashboardState({ store, planner, now: () => parseDate(day) }).targetsByDate?.[date];

  const today = dashboardOn(date);
  const dayBefore = dashboardOn(addDays(date, -1));
  const readiness = readinessState(store, date)?.targets;
  assert.ok(today && dayBefore && readiness);
  // Without a plan, dining works the targets out itself.
  const dining = computeDiningContext(user, store, {
    date,
    eaten: {},
    remainingMacros: null,
    consumedSlots: [],
  }).targets;
  const plan = await planner.plan(date);
  return { plan, today, dayBefore, readiness, dining };
}

test("a training day turned into a recovery day has the same targets everywhere", async () => {
  const user = profile({ trainingDays: [1, 2, 4, 5] });
  const checkIns: CheckIn[] = [
    {
      date: MONDAY,
      sleepHours: 4.5,
      externalWorkouts: [{ type: "Basketball", durationMinutes: 90, intensity: "high" }],
    },
  ];
  const { plan, today, dayBefore, readiness, dining } = await everyTarget(user, TUESDAY, checkIns);
  assert.equal(plan.workout.rest, true);
  // Baseline calories are held, without the 100 kcal a planned rest day takes off.
  const restDay = dailyTargets(user, checkIns, { date: TUESDAY, trainingDay: false });
  assert.equal(today.calories, restDay.calories + 100);
  assert.deepEqual(plan.meals.targets, today);
  assert.deepEqual(dayBefore, today);
  assert.deepEqual(readiness, today);
  assert.deepEqual(dining, macros(today));
});

test("a day's targets use the same weigh-ins everywhere, at the edge of the history window", async () => {
  const user = profile({ historyDays: 7 });
  // Gaining too fast, but only the day before still sees the first weigh-in in its own window.
  const checkIns: CheckIn[] = [
    { date: addDays(TUESDAY, -8), weightKg: 78 },
    { date: addDays(TUESDAY, -4), weightKg: 79 },
    { date: MONDAY, weightKg: 80 },
  ];
  const { plan, today, dayBefore, readiness, dining } = await everyTarget(user, TUESDAY, checkIns);
  assert.deepEqual(dayBefore, today);
  assert.deepEqual(plan.meals.targets, today);
  assert.deepEqual(readiness, today);
  assert.deepEqual(dining, macros(today));
});
