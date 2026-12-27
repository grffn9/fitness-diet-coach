import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { dailyTargets } from "../src/nutrition.ts";
import { parseTrainingChoice } from "../src/places.ts";
import { Planner } from "../src/planner.ts";
import { Store } from "../src/store.ts";
import { swapOwnMeal } from "../src/swap.ts";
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

/** Today's targets for `date` from the saved profile, as the planner works them out. */
const targetsFor = (store: Store, date: string) =>
  dailyTargets(store.profile!, [], {
    date,
    trainingDay: date === TODAY,
    pregnancy: store.profile!.conditions.includes("pregnancy"),
  });

/**
 * Builds the plan for `date`, and says whether the diet agent was asked. `lunch` and `meal`
 * change what the diet agent answers: the lunch's ingredients, and fields of every meal.
 */
async function build(
  store: Store,
  date: string,
  exercise: string,
  { lunch = ["rice"], meal = {} }: { lunch?: string[]; meal?: Record<string, unknown> } = {},
) {
  const targets = targetsFor(store, date);
  const run = ++dietRuns;
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "diet"
      ? meals(targets.calories, targets.proteinG, lunch, (i) => ({
          title: `Run ${run} meal ${i}`,
          ...meal,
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

/**
 * Plans `date` for the gym, saves the profile with `changes`, picks home and plans it again.
 * Today's plan is replaced in place; a later day's is dropped first, so both ways are covered.
 */
async function replanAfter(
  date: string,
  changes: Record<string, unknown>,
  { before = {}, answer = {} }: { before?: Record<string, unknown>; answer?: object } = {},
) {
  const store = new Store(":memory:");
  store.saveProfile(both(before), TODAY);
  choose(store, date, "gym");
  const old = (await build(store, date, "Cable row", answer)).plan;
  store.saveProfile(both({ ...before, ...changes }), TODAY);
  choose(store, date, "home");
  return { store, old, ...(await build(store, date, "Dumbbell row")) };
}

for (const [day, date] of [
  ["today", TODAY],
  ["a later day", TOMORROW],
] as const) {
  test(`${day}: meals that break an allergy saved since are planned again`, async () => {
    const { plan, dietAsked } = await replanAfter(
      date,
      { allergies: "peanut" },
      { answer: { lunch: ["2 tbsp peanut sauce"] } },
    );
    assert.equal(dietAsked, true);
    assert.doesNotMatch(JSON.stringify(plan.meals), /peanut/);
    assert.deepEqual(plan.meals.warnings, []);
  });

  test(`${day}: a pregnancy saved since plans the meals again for its own targets`, async () => {
    const { store, old, plan, dietAsked } = await replanAfter(
      date,
      { conditions: ["pregnancy"] },
      { before: { sex: "female", goal: "lose_fat" } },
    );
    assert.equal(dietAsked, true);
    assert.deepEqual(plan.meals.targets, targetsFor(store, date));
    assert.ok(plan.meals.targets.calories > old.meals.targets.calories);
  });

  test(`${day}: meals over a limit or off a target changed since are planned again`, async () => {
    // The scripted meals take 45 minutes to cook, and are sized for 80 kg.
    for (const changes of [{ cookingMinutes: 20 }, { weightKg: 120 }, { mealsPerDay: 4 }]) {
      const { store, plan, dietAsked } = await replanAfter(date, changes);
      assert.equal(dietAsked, true, JSON.stringify(changes));
      assert.deepEqual(plan.meals.targets, targetsFor(store, date));
    }
  });

  test(`${day}: meals that still fit are kept, with the targets and limits as they are now`, async () => {
    const { store, old, plan, dietAsked } = await replanAfter(date, {
      name: "Alex",
      injuries: "sore knee",
      weightKg: 81,
      cookingMinutes: 60,
    });
    assert.equal(dietAsked, false);
    assert.deepEqual(plan.meals.meals, old.meals.meals);
    assert.notDeepEqual(plan.meals.targets, old.meals.targets);
    assert.deepEqual(plan.meals.targets, targetsFor(store, date));
    assert.equal(plan.meals.guidance?.cookingMinutes, 60);
  });
}

test("a medication or allergy the word checks can't see still plans the meals again", async () => {
  for (const changes of [
    { medications: "warfarin" },
    { allergies: "sulphites" },
    { medicalNotes: "reflux, nothing spicy" },
    { injuries: "sore knee, kidney disease" },
  ]) {
    const { dietAsked } = await replanAfter(TOMORROW, changes);
    assert.equal(dietAsked, true, JSON.stringify(changes));
  }
});

test("a dislike saved since plans the meals again only when a meal has it", async () => {
  assert.equal((await replanAfter(TOMORROW, { dislikes: "rice" })).dietAsked, true);
  assert.equal((await replanAfter(TOMORROW, { dislikes: "olives" })).dietAsked, false);
});

test("a dislike saved since that only the grocery list has warns, and keeps the meals", async () => {
  const store = new Store(":memory:");
  store.saveProfile(both(), TODAY);
  choose(store, TODAY, "gym");
  const { plan: old } = await build(store, TODAY, "Cable row");
  store.savePlan({ ...old, meals: { ...old.meals, groceryList: ["rice", "olives"] } });
  store.saveProfile(both({ dislikes: "olives" }), TODAY);
  choose(store, TODAY, "home");
  const { plan, dietAsked } = await build(store, TODAY, "Dumbbell row");
  assert.equal(dietAsked, false);
  assert.deepEqual(plan.meals.meals, old.meals.meals);
  assert.deepEqual(plan.meals.warnings, ["Grocery list: 'olives' (dislike: olives)"]);
});

test("problems the plan already had don't plan the meals again", async () => {
  // Both tries go over the cooking limit and use a disliked food, so the plan is saved with both.
  const { old, plan, dietAsked } = await replanAfter(
    TOMORROW,
    {},
    { before: { dislikes: "olives" }, answer: { lunch: ["olives"], meal: { prepMinutes: 30 } } },
  );
  assert.equal(old.meals.warnings.length, 1);
  assert.equal(old.meals.issues?.length, 1);
  assert.equal(dietAsked, false);
  assert.deepEqual(plan.meals, old.meals);
});

test("an issue on kept meals goes once the limit it was about no longer applies", async () => {
  const { old, plan, dietAsked } = await replanAfter(
    TOMORROW,
    { cookingMinutes: 120 },
    { answer: { meal: { prepMinutes: 30 } } },
  );
  assert.equal(old.meals.issues?.length, 1);
  assert.equal(dietAsked, false);
  assert.deepEqual(plan.meals.issues, []);
});

test("a meal the person swapped in is kept with the day, until their diet rules change", async () => {
  for (const date of [TODAY, TOMORROW]) {
    const store = new Store(":memory:");
    store.saveProfile(both({ dislikes: "olives" }), TODAY);
    choose(store, date, "gym");
    const { plan: coach } = await build(store, date, "Cable row");
    // Their own lunch: far over the coach's, and with a food they said they dislike.
    const swapped = swapOwnMeal(
      new Planner(scriptedAsker(() => "").asker, store, () => NOW),
      store,
      {
        date,
        replaces: { index: 1, title: coach.meals.meals[1]!.title },
        title: "Olive and peanut noodles",
        ingredients: ["olives", "peanuts", "noodles"],
        macros: { calories: 1900, proteinG: 40, carbsG: 200, fatG: 90 },
      },
      NOW,
    );
    assert.equal(swapped.meals.warnings.length, 1);

    choose(store, date, "home");
    const kept = await build(store, date, "Dumbbell row");
    assert.equal(kept.dietAsked, false);
    assert.deepEqual(kept.plan.meals, swapped.meals);

    // A new allergy wins over the choice they made before it: the whole day is planned again.
    store.saveProfile(both({ dislikes: "olives", allergies: "peanut" }), TODAY);
    choose(store, date, "gym");
    const again = await build(store, date, "Cable row");
    assert.equal(again.dietAsked, true);
    assert.ok(again.plan.meals.meals.every((meal) => !meal.swap));
    assert.doesNotMatch(JSON.stringify(again.plan.meals), /peanut/);
  }
});
