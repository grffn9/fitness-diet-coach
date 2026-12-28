import assert from "node:assert/strict";
import { test } from "node:test";
import { computeDiningContext } from "../src/dining.ts";
import { formatPlan } from "../src/main.ts";
import { currentPlan, dayTargets, Planner, withCurrentTargets } from "../src/planner.ts";
import {
  acceptRebalance,
  proposeRebalance,
  rebalanceDay,
  RebalanceError,
} from "../src/rebalance.ts";
import { dashboardState } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { pantryDay } from "../src/swap.ts";
import { addDays } from "../src/training.ts";
import type { DayPlan, Macros } from "../src/types.ts";
import { estimateAsker, logged, planFor, TODAY } from "./meal-fixtures.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

const YESTERDAY = addDays(TODAY, -1);
const TOMORROW = addDays(TODAY, 1);
const NOW = new Date(2026, 11, 20, 13, 0);

const KETO = { sex: "female", dietStyle: "keto" };
const PREGNANT = { ...KETO, conditions: ["pregnancy"] };

const macros = ({ calories, proteinG, carbsG, fatG }: Macros) => ({
  calories,
  proteinG,
  carbsG,
  fatG,
});

/** A store with a plan the planner built for each of `dates`, from the profile `before`. */
async function planned(before: Record<string, unknown>, dates = [YESTERDAY, TODAY, TOMORROW]) {
  const store = new Store(":memory:");
  store.saveProfile(profile(before), YESTERDAY);
  const { asker } = scriptedAsker((agent, _attempt, messages) => {
    if (agent === "exercise") return WORKOUT;
    const { targets } = JSON.parse(messages[0]?.content ?? "{}");
    return meals(targets.calories, targets.proteinG, ["rice"], {
      carbsG: Math.round(targets.carbsG / 3),
      fatG: Math.round(targets.fatG / 3),
    });
  });
  const planner = new Planner(asker, store, () => NOW);
  for (const date of dates) await planner.plan(date);
  const shown = (date: string) => currentPlan(store.plan(date), store, store.profile!, TODAY)!;
  return { store, planner, shown };
}

/** Forgets what the plans' targets came from, as on plans saved before that was kept. */
function makeOld(store: Store, dates: string[], withRules = true) {
  for (const date of dates) {
    const plan: DayPlan = { ...store.plan(date)! };
    delete plan.targetsFor;
    if (!withRules) delete plan.dietRules;
    store.savePlan(plan);
  }
}

test("a plan made on keto shows the pregnancy's targets once the profile says so", async () => {
  const { store, planner, shown } = await planned(KETO);
  const before = JSON.stringify([YESTERDAY, TODAY, TOMORROW].map((date) => store.plan(date)));
  assert.equal(shown(TODAY).meals.targets.carbsG, 25);
  assert.equal(shown(TODAY).meals.targetsNote, undefined);

  store.saveProfile(profile(PREGNANT), TODAY);
  const state = dashboardState({ store, planner, now: () => NOW });
  for (const date of [TODAY, TOMORROW]) {
    const { targets, targetsNote } = state.plans![date]!.meals;
    assert.ok(targets.carbsG >= 175, `${date}: ${targets.carbsG} g carbs`);
    assert.match(targets.caution ?? "", /Keto is off during pregnancy/);
    assert.match(targetsNote ?? "", /targets have changed.* 25 g carbs .*rebuild the day/);
  }
  assert.equal(shown(YESTERDAY), store.plan(YESTERDAY), "a past day keeps what it had");
  assert.match(formatPlan(shown(TODAY)), /! Your targets have changed/);
  assert.equal(
    JSON.stringify([YESTERDAY, TODAY, TOMORROW].map((date) => store.plan(date))),
    before,
    "the saved plans aren't changed",
  );
});

test("a plan made on keto shows the pregnancy's targets once the notes say GDM", async () => {
  const { store, shown } = await planned(KETO, [TODAY]);
  store.saveProfile(profile({ ...KETO, medicalNotes: "had GDM in 2019" }), TODAY);
  assert.equal(shown(TODAY).meals.targets.carbsG, 25);
  store.saveProfile(profile({ ...KETO, medicalNotes: "GDM" }), TODAY);
  assert.ok(shown(TODAY).meals.targets.carbsG >= 175);
});

test("the targets shown are the ones a rebuild gives, on a training and on a rest day", async () => {
  const { store, planner, shown } = await planned(KETO, [TODAY, TOMORROW]);
  store.saveProfile(profile({ ...PREGNANT, pregnancyDueDate: addDays(TODAY, 60) }), TODAY);
  for (const date of [TODAY, TOMORROW]) {
    const now = shown(date).meals.targets;
    const rebuilt = await planner.plan(date);
    assert.deepEqual(now, rebuilt.meals.targets);
    assert.equal(shown(date).meals.targetsNote, undefined, "a rebuilt day has nothing to say");
  }
});

test("plans saved before they said what their targets came from are caught too", async () => {
  for (const withRules of [true, false]) {
    const { store, shown } = await planned(KETO);
    makeOld(store, [YESTERDAY, TODAY], withRules);
    assert.deepEqual(shown(TODAY).meals.targets, store.plan(TODAY)?.meals.targets);

    store.saveProfile(profile(PREGNANT), TODAY);
    assert.ok(shown(TODAY).meals.targets.carbsG >= 175);
    assert.equal(shown(YESTERDAY).meals.targets.carbsG, 25);

    store.saveProfile(profile({ sex: "female" }), TODAY);
    assert.ok(shown(TODAY).meals.targets.carbsG > 100, "keto taken off the profile");
  }
});

test("an old plan made for a pregnancy gets the numbers the rules give now", () => {
  const store = new Store(":memory:");
  store.saveProfile(profile({ sex: "female", conditions: ["pregnancy"] }), TODAY);
  store.savePlan(planFor(TODAY));
  const shown = currentPlan(store.plan(TODAY), store, store.profile!, TODAY)!;
  const { targets } = dayTargets(store, store.profile!, TODAY, true);
  assert.deepEqual(shown.meals.targets, targets);
});

test("a saved pregnancy plan under the least carbs now shows at least 175 g", async () => {
  const person = {
    ...{ sex: "female", age: 45, heightCm: 145, weightKg: 45, activityLevel: "sedentary" },
    ...{ goal: "lose_fat", conditions: ["pregnancy"] },
  };
  const { store, shown } = await planned(person, [TODAY]);
  const plan = store.plan(TODAY)!;
  // What the same person got before the minimum counted on every diet.
  const targets = { calories: 1200, proteinG: 90, carbsG: 126, fatG: 37, why: [] };
  const targetsFor = { ...plan.targetsFor!, key: "from older rules" };
  store.savePlan({ ...plan, meals: { ...plan.meals, targets }, targetsFor });
  assert.equal(shown(TODAY).meals.targets.carbsG, 175);
  assert.match(shown(TODAY).meals.targetsNote ?? "", /126 g carbs .* to .* 175 g carbs/);
});

test("targets made by other rules than the app's now are worked out again", async () => {
  const { store, shown } = await planned(KETO, [TODAY]);
  const plan = store.plan(TODAY)!;
  const targets = { ...plan.meals.targets, carbsG: 60 };
  const targetsFor = { ...plan.targetsFor!, key: "from older rules" };
  store.savePlan({ ...plan, meals: { ...plan.meals, targets }, targetsFor });
  assert.equal(shown(TODAY).meals.targets.carbsG, 25);
});

test("a check-in or a new plan time leaves a saved plan's targets alone", async () => {
  const { store, shown } = await planned(KETO, [TODAY]);
  store.saveCheckIn({ date: TODAY, weightKg: 90 });
  store.saveProfile(profile({ ...KETO, planMode: "morning", planTime: "05:30" }), TODAY);
  assert.deepEqual(shown(TODAY).meals, store.plan(TODAY)?.meals);
});

test("a small change shows the new numbers without a note", async () => {
  const { store, shown } = await planned(KETO, [TODAY]);
  store.saveProfile(profile({ ...KETO, weightKg: 80.5 }), TODAY);
  assert.notEqual(shown(TODAY).meals.targets.calories, store.plan(TODAY)?.meals.targets.calories);
  assert.equal(shown(TODAY).meals.targetsNote, undefined);
});

test("problems with the old targets go away, and the others stay", async () => {
  const { store, shown } = await planned(KETO, [TODAY]);
  const plan = store.plan(TODAY)!;
  const time = "meals take 90 min to prepare but the cooking limit is 45 min a day";
  const issues = ["meals have 60 g carbs but the target is 25 g", time];
  store.savePlan({ ...plan, meals: { ...plan.meals, issues } });
  store.saveProfile(profile(PREGNANT), TODAY);
  assert.deepEqual(shown(TODAY).meals.issues, [time]);
});

test("dining, a swapped meal and a rebalance aim at the targets as they are now", async () => {
  const { store, planner, shown } = await planned(KETO);
  const lunch = store.plan(TODAY)!.meals.meals[1]!;
  store.saveProfile(profile(PREGNANT), TODAY);
  const { targets } = shown(TODAY).meals;

  const request = { eaten: {}, remainingMacros: null, consumedSlots: [] };
  const dining = (date: string) =>
    computeDiningContext(store.profile!, store, { date, ...request }, TODAY).targets;
  assert.deepEqual(dining(TODAY), macros(targets));
  assert.equal(dining(YESTERDAY).carbsG, 25, "a past day keeps what it had");

  const { aim } = pantryDay(
    planner,
    store,
    {
      kind: "coach",
      date: TODAY,
      replaces: { index: 1, title: lunch.title },
      slot: null,
      have: [],
    },
    NOW,
  );
  assert.ok(aim.carbsG > targets.carbsG / 4, `lunch aims at ${aim.carbsG} g carbs`);
  assert.ok(Math.abs(aim.calories - targets.calories / 3) < 5);

  store.saveMealLog(
    logged({ carbsG: 20, replaces: { slot: lunch.slot, title: lunch.title }, date: TODAY }),
  );
  const day = rebalanceDay(store, NOW);
  assert.equal(day.left.carbsG, targets.carbsG - 20 - day.plan.meals.meals[0]!.carbsG);
});

test("an accepted rebalance keeps the targets its meals were aimed at", async () => {
  const { store } = await planned(KETO, [TODAY]);
  store.saveProfile(profile(PREGNANT), TODAY);
  store.saveMealLog(logged({ replaces: { slot: "Lunch", title: "Lunch bowl" } }));
  const { aim } = rebalanceDay(store, NOW);
  const dinner = { ...store.plan(TODAY)!.meals.meals[2]!, ...aim, title: "Rice and beans" };
  const planner = new Planner(estimateAsker(() => ({ meals: [dinner] })).asker, store, () => NOW);

  const { id } = await proposeRebalance(planner, store, NOW);
  const saved = acceptRebalance(planner, store, id, NOW);
  assert.ok(saved.meals.targets.carbsG >= 175);
  assert.equal(saved.meals.targetsNote, undefined);
  assert.equal(withCurrentTargets(saved, store, store.profile!, TODAY), saved);

  // Meals aimed at targets that have changed since can't be used.
  const { id: late } = await proposeRebalance(planner, store, NOW);
  store.saveProfile(profile(KETO), TODAY);
  assert.throws(() => acceptRebalance(planner, store, late, NOW), RebalanceError);
});

test("a day that asks says only that the chosen meals were sized to the old targets", async () => {
  const { store, shown } = await planned(KETO, [TODAY]);
  const plan = store.plan(TODAY)!;
  const [breakfast] = plan.meals.meals;
  const open = [{ slot: "Dinner", suggestedTime: "18:30" }];
  store.saveProfile(profile(PREGNANT), TODAY);
  store.savePlan({ ...plan, meals: { ...plan.meals, meals: [breakfast!], open } });
  assert.match(shown(TODAY).meals.targetsNote ?? "", /already chosen were sized to the old ones/);
  store.savePlan({ ...plan, meals: { ...plan.meals, meals: [], open } });
  assert.equal(shown(TODAY).meals.targetsNote, undefined);
  assert.ok(shown(TODAY).meals.targets.carbsG >= 175);
});
