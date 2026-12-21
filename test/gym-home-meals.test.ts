import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { dailyTargets } from "../src/nutrition.ts";
import { parseTrainingChoice } from "../src/places.ts";
import { Planner } from "../src/planner.ts";
import { Store } from "../src/store.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

// 2026-11-30 is a Monday, a training day for the default profile (Mon/Wed/Fri); Tuesday is not.
const TODAY = "2026-11-30";
const TOMORROW = "2026-12-01";
const NOW = new Date(`${TODAY}T10:00:00`);

const both = (overrides: Record<string, unknown> = {}) =>
  profile({
    trainingLocation: "both",
    equipment: "full_gym",
    homeEquipment: "adjustable dumbbells, pull-up bar",
    gymEquipment: "squat racks, cable machines",
    ...overrides,
  });

const choose = (store: Store, date: string, choice: string) =>
  store.setTrainingChoice(parseTrainingChoice({ date, choice }, TODAY), TODAY);

/** Each diet answer gets its own meal titles, so a replanned day is easy to tell apart. */
let dietRuns = 0;

/** Builds the plan for `date`, and says whether the diet agent was asked. */
async function build(store: Store, date: string, exercise: string) {
  const p = store.profile!;
  const targets = dailyTargets(p, [], { date, trainingDay: date === TODAY });
  const run = ++dietRuns;
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "diet"
      ? meals(targets.calories, targets.proteinG, ["rice"], (i) => ({
          title: `Run ${run} meal ${i}`,
        }))
      : {
          ...WORKOUT,
          exercises: [{ ...WORKOUT.exercises[0], name: exercise }],
        },
  );
  const plan = await new Planner(asker, store, () => NOW).plan(date);
  return { plan, dietAsked: calls.some((c) => c.agent === "diet") };
}

test("switching tomorrow from the gym to home rebuilds the workout and keeps the meals", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "coach-gym-home-meals-"));
  try {
    const store = new Store(dir);
    store.saveProfile(both());
    choose(store, TOMORROW, "gym");
    const before = (await build(store, TOMORROW, "Cable row")).plan;

    choose(store, TOMORROW, "home");
    assert.equal(store.plan(TOMORROW), null);
    // The dropped plan's meals outlive a restart, so the scheduler's rebuild keeps them too.
    const { plan, dietAsked } = await build(new Store(dir), TOMORROW, "Dumbbell row");
    assert.equal(dietAsked, false);
    assert.deepEqual(plan.meals, before.meals);
    assert.equal(plan.models.diet, before.models.diet);
    assert.equal(plan.trainingChoice, "home");
    assert.equal(plan.workout.exercises[0]?.name, "Dumbbell row");
    assert.equal(store.choiceReplacedPlan(TOMORROW), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rebuilding today after picking home keeps today's meals", async () => {
  const store = new Store(":memory:");
  store.saveProfile(both());
  choose(store, TODAY, "gym");
  const before = (await build(store, TODAY, "Cable fly")).plan;

  choose(store, TODAY, "home");
  assert.equal(store.plan(TODAY)?.trainingChoice, "gym");
  const { plan, dietAsked } = await build(store, TODAY, "Push-up");
  assert.equal(dietAsked, false);
  assert.deepEqual(plan.meals, before.meals);
  assert.equal(plan.trainingChoice, "home");

  // Back to either: still only the workout changes.
  choose(store, TODAY, "either");
  const again = await build(store, TODAY, "Bench press");
  assert.equal(again.dietAsked, false);
  assert.deepEqual(again.plan.meals, before.meals);
  assert.equal(again.plan.trainingChoice, undefined);
});

test("a plain rebuild with the same choice still plans new meals", async () => {
  const store = new Store(":memory:");
  store.saveProfile(both());
  choose(store, TODAY, "home");
  const before = (await build(store, TODAY, "Push-up")).plan;
  const { plan, dietAsked } = await build(store, TODAY, "Push-up");
  assert.equal(dietAsked, true);
  assert.notDeepEqual(plan.meals, before.meals);
});

test("a day that moved to another location plans its meals again", async () => {
  const store = new Store(":memory:");
  store.saveProfile(
    both({
      otherPlaces: [
        {
          id: "parents",
          name: "Parents' house",
          trainingLocation: "both",
          equipment: "full_gym",
          homeEquipment: "kettlebells",
          gymEquipment: "town gym",
          foodSource: "restaurants",
        },
      ],
    }),
  );
  choose(store, TOMORROW, "gym");
  await build(store, TOMORROW, "Cable row");
  choose(store, TOMORROW, "home");
  store.setStay({ placeId: "parents", from: TOMORROW, to: TOMORROW }, TODAY);
  const { plan, dietAsked } = await build(store, TOMORROW, "Kettlebell swing");
  assert.equal(dietAsked, true);
  assert.equal(plan.place?.id, "parents");
});
