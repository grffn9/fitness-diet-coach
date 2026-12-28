import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatMessage } from "model-backends";
import {
  acceptRebalance,
  checkRebalance,
  discardRebalance,
  MIN_MEAL_CALORIES,
  proposeRebalance,
  rebalanceDay,
  RebalanceError,
  rebalanceOffer,
  rebalancePrompt,
} from "../src/rebalance.ts";
import { Planner } from "../src/planner.ts";
import { Store } from "../src/store.ts";
import { swapOwnMeal, undoSwap } from "../src/swap.ts";
import { dayIntake } from "../src/intake.ts";
import type { DayPlan, Meal } from "../src/types.ts";
import { profile } from "./helpers.ts";
import { estimateAsker, logged, planFor, TODAY } from "./meal-fixtures.ts";

/** 13:00 local time, so lunch at 12:30 is past and dinner at 18:30 is still to come. */
const AFTER_LUNCH = new Date(2026, 11, 20, 13, 0);
/** 10:00 local time: breakfast is past, lunch and dinner are still to come. */
const MORNING = new Date(2026, 11, 20, 10, 0);

/** A rebalanced dinner the model might plan. */
function dinner(overrides: Partial<Meal> = {}): Meal {
  return {
    slot: "Dinner",
    suggestedTime: "18:30",
    title: "Salmon with greens",
    ingredients: ["150 g salmon", "200 g green beans"],
    instructions: "Bake the salmon, steam the beans.",
    recipe: ["Bake the salmon at 200 C for 12 minutes.", "Steam the beans for 5 minutes."],
    prepMinutes: 15,
    eatingMinutes: 20,
    estimatedCost: 4,
    drink: "Water",
    alcoholDrinks: 0,
    calories: 480,
    proteinG: 45,
    carbsG: 20,
    fatG: 24,
    ...overrides,
  };
}

/** A dinner that hits the aim exactly. */
const dinnerFor = (store: Store, now: Date, overrides: Partial<Meal> = {}) => {
  const { aim } = rebalanceDay(store, now);
  return dinner({
    calories: aim.calories,
    proteinG: aim.proteinG,
    carbsG: aim.carbsG,
    fatG: aim.fatG,
    ...overrides,
  });
};

function storeWith(plan: DayPlan, overrides: Record<string, unknown> = {}) {
  const store = new Store(":memory:");
  store.saveProfile(profile(overrides));
  store.savePlan(plan);
  return store;
}

const promptOf = (messages: ChatMessage[]) =>
  JSON.parse(String(messages[0]?.content)) as Record<string, unknown> & {
    targets: { calories: number; proteinG: number };
    today: {
      now: string;
      alreadyEaten: { title: string }[];
      mealsToReplan: { slot: string; title: string }[];
      minimums: { mainMealCalories: number };
    };
    hardRules: { allergies: string; constraints: string[]; dietStyle: string };
    limits: {
      foodBudgetPerDay: number | null;
      cookingMinutesPerDay: number | null;
      drinking: { maxAlcoholicDrinksToday: number };
    };
  };

test("the meals still to come are those neither replaced by a logged meal nor already past", () => {
  const store = storeWith(planFor(TODAY));
  store.saveMealLog(
    logged({ title: "Pizza", calories: 1100, replaces: { slot: "Lunch", title: "Lunch bowl" } }),
  );
  const day = rebalanceDay(store, MORNING);
  assert.deepEqual(day.open, [2], "breakfast is past and lunch was replaced; dinner is open");
  assert.deepEqual(
    day.kept.map((k) => [k.index, k.why]),
    [
      [0, "eaten"],
      [1, "logged"],
    ],
  );
  // 2100 kcal targets, less the 700 kcal breakfast eaten as planned and the 1100 kcal pizza.
  assert.equal(day.left.calories, 300);
  assert.equal(day.left.proteinG, 150 - 50 - 50);
});

test("the aim is what's left of today's unchanged targets, never under the sensible minimums", () => {
  const store = storeWith(planFor(TODAY));
  store.saveMealLog(
    logged({
      title: "Large pizza",
      calories: 1500,
      proteinG: 60,
      carbsG: 170,
      fatG: 65,
      replaces: { slot: "Lunch", title: "Lunch bowl" },
    }),
  );
  const day = rebalanceDay(store, AFTER_LUNCH);
  assert.equal(day.plan.meals.targets.calories, 2100, "the day's targets are not touched");
  assert.equal(day.left.calories, 2100 - 700 - 1500, "the day is already over");
  assert.equal(day.aim.calories, MIN_MEAL_CALORIES, "dinner is planned at the minimum, not less");
  assert.ok(day.aim.proteinG >= 20, "and still with real protein");
  const energy = day.aim.proteinG * 4 + day.aim.carbsG * 4 + day.aim.fatG * 9;
  assert.ok(Math.abs(energy - day.aim.calories) <= 15, "the aim's macros add up to its calories");
  assert.match(day.note, /minimum/i);
  assert.match(day.note, /over/i, "it says the day will end over target instead of cutting");

  // With room left, the aim is exactly what's left.
  const light = storeWith(planFor(TODAY));
  light.saveMealLog(
    logged({
      title: "Salad",
      calories: 500,
      proteinG: 40,
      carbsG: 40,
      fatG: 20,
      replaces: { slot: "Lunch", title: "Lunch bowl" },
    }),
  );
  const roomy = rebalanceDay(light, AFTER_LUNCH);
  assert.equal(roomy.aim.calories, 2100 - 700 - 500);
  assert.equal(roomy.aim.proteinG, 150 - 50 - 40);
  assert.equal(roomy.note, "");
});

test("a rebalance in pregnancy keeps the day at the least carbs, or says it can't", () => {
  const LOW = { sex: "female", age: 45, heightCm: 160, weightKg: 60, activityLevel: "sedentary" };
  const day = (conditions: string[], lunch: Record<string, unknown>) => {
    const plan = planFor(TODAY, (i) =>
      i === 0 ? { calories: 300, proteinG: 15, carbsG: 40, fatG: 9 } : {},
    );
    const store = storeWith(plan, { ...LOW, goal: "lose_fat", conditions });
    store.saveMealLog(logged({ ...lunch, replaces: { slot: "Lunch", title: "Lunch bowl" } }));
    return rebalanceDay(store, AFTER_LUNCH);
  };
  const energy = ({ aim }: ReturnType<typeof day>) =>
    aim.proteinG * 4 + aim.carbsG * 4 + aim.fatG * 9;

  // Little protein so far: the protein still to come would crowd out the carbs.
  const fatty = { calories: 430, proteinG: 10, carbsG: 30, fatG: 30 };
  const kept = day(["pregnancy"], fatty);
  assert.ok(40 + 30 + kept.aim.carbsG >= 174, `dinner aims at ${kept.aim.carbsG} g carbs`);
  assert.ok(15 + 10 + kept.aim.proteinG >= 71, `and at ${kept.aim.proteinG} g protein`);
  assert.equal(kept.aim.calories, kept.left.calories);
  assert.ok(Math.abs(energy(kept) - kept.aim.calories) <= 10);
  assert.equal(kept.note, "");

  // A lunch that uses up the calories leaves no room, and the note says so.
  const big = day(["pregnancy"], { calories: 1100, proteinG: 60, carbsG: 30, fatG: 80 });
  assert.equal(big.aim.calories, MIN_MEAL_CALORIES);
  assert.match(big.note, /about \d+ g short of 175 g of carbs.*clinician/);
  assert.ok(Math.abs(energy(big) - big.aim.calories) <= 10);
  assert.doesNotMatch(day([], fatty).note, /pregnancy/);
});

test("nothing can be rebalanced with no plan, no logged meal or no meal still to come", () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  assert.throws(() => rebalanceDay(store, AFTER_LUNCH), RebalanceError);
  store.savePlan(planFor(TODAY));
  assert.throws(() => rebalanceDay(store, AFTER_LUNCH), /Log a meal/);
  assert.equal(rebalanceOffer(store, AFTER_LUNCH), null, "no offer until a meal is logged");
  store.saveMealLog(logged({ replaces: { slot: "Lunch", title: "Lunch bowl" } }));
  assert.deepEqual(rebalanceOffer(store, AFTER_LUNCH), {
    mealsToCome: [{ slot: "Dinner", title: "Dinner bowl" }],
  });
  const night = new Date(2026, 11, 20, 21, 0);
  assert.throws(() => rebalanceDay(store, night), /no meals left/i);
  assert.equal(rebalanceOffer(store, night), null);
});

test("the diet agent replans only the meals to come, with every rule and what's left of the limits", async () => {
  const plan = planFor(TODAY, (i) => (i === 0 ? { drink: "Water", alcoholDrinks: 0 } : {}));
  const store = storeWith(plan, {
    allergies: "peanut",
    constraints: ["gluten_free"],
    dietStyle: "pescatarian",
    foodBudgetAmount: 70,
    foodBudgetPeriod: "weekly",
    cookingMinutes: 45,
    drinkingLevel: "moderate",
    drinksPerWeek: 7,
  });
  store.saveMealLog(
    logged({
      title: "Burger and a beer",
      calories: 1100,
      proteinG: 45,
      carbsG: 90,
      fatG: 55,
      alcoholDrinks: 1,
      replaces: { slot: "Lunch", title: "Lunch bowl" },
    }),
  );
  const answer = dinnerFor(store, AFTER_LUNCH);
  const { asker, calls } = estimateAsker(() => ({
    meals: [answer],
    rationale: "A light, high-protein dinner after a big lunch.",
  }));
  const planner = new Planner(asker, store);
  const before = JSON.stringify(store.plan(TODAY));
  const proposal = await proposeRebalance(planner, store, AFTER_LUNCH);

  assert.equal(JSON.stringify(store.plan(TODAY)), before, "nothing changes until it's accepted");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.options.task, "diet-rebalance");
  assert.match(String(calls[0]!.options.instructions), /only the meals in today\.mealsToReplan/);
  const prompt = promptOf(calls[0]!.messages);
  assert.deepEqual(
    prompt.today.mealsToReplan.map((m) => m.title),
    ["Dinner bowl"],
  );
  assert.deepEqual(
    prompt.today.alreadyEaten.map((m) => m.title),
    ["Breakfast bowl", "Burger and a beer"],
  );
  assert.equal(prompt.today.now, "13:00");
  assert.equal(prompt.targets.calories, 2100 - 700 - 1100);
  assert.equal(prompt.hardRules.allergies, "peanut");
  assert.equal(prompt.hardRules.dietStyle, "pescatarian");
  assert.match(prompt.hardRules.constraints.join(" "), /gluten-free/);
  assert.equal(prompt.limits.foodBudgetPerDay, 10 - 3.5, "the breakfast eaten used its cost");
  assert.equal(prompt.limits.cookingMinutesPerDay, 45 - 15, "and its cooking time");
  assert.equal(
    prompt.limits.drinking.maxAlcoholicDrinksToday,
    1,
    "the beer at lunch counts toward today's 2-drink cap",
  );
  assert.equal(prompt.today.minimums.mainMealCalories, MIN_MEAL_CALORIES);

  assert.equal(proposal.date, TODAY);
  assert.deepEqual(proposal.replaces, [{ slot: "Dinner", title: "Dinner bowl" }]);
  assert.equal(proposal.meals[0]!.title, "Salmon with greens");
  assert.deepEqual(proposal.issues, []);
  assert.deepEqual(proposal.warnings, []);
  assert.equal(proposal.model, "Vision model");
});

test("a replanned meal that breaks a rule, comes too early or is too small is sent back", async () => {
  const store = storeWith(planFor(TODAY), { allergies: "peanut" });
  store.saveMealLog(
    logged({
      title: "Pizza",
      calories: 1300,
      proteinG: 50,
      carbsG: 150,
      fatG: 55,
      replaces: { slot: "Lunch", title: "Lunch bowl" },
    }),
  );
  const fixed = dinnerFor(store, AFTER_LUNCH);
  const { asker, calls } = estimateAsker((attempt) =>
    attempt === 1
      ? {
          meals: [
            dinner({
              title: "Satay skewers",
              ingredients: ["peanut sauce", "chicken"],
              suggestedTime: "12:00",
              calories: 150,
              proteinG: 20,
              carbsG: 5,
              fatG: 5,
            }),
          ],
          rationale: "Tiny dinner to make up for lunch.",
        }
      : { meals: [fixed], rationale: "A sensible minimum dinner." },
  );
  const planner = new Planner(asker, store);
  const proposal = await proposeRebalance(planner, store, AFTER_LUNCH);
  assert.equal(calls.length, 2, "the first answer was sent back");
  const fix = String(calls[1]!.messages.at(-1)?.content);
  assert.match(fix, /peanut/i);
  assert.match(fix, /already passed/);
  assert.match(fix, /too small/);
  assert.equal(proposal.meals[0]!.title, "Salmon with greens");
  assert.match(proposal.note, /minimum/i);
});

test("a replanned meal that breaks an allergy never beats a safe one with more problems", async () => {
  const store = storeWith(planFor(TODAY), { allergies: "peanut", cookingMinutes: 45 });
  store.saveMealLog(logged({ replaces: { slot: "Lunch", title: "Lunch bowl" } }));
  const unsafe = dinnerFor(store, AFTER_LUNCH, { ingredients: ["peanut sauce", "chicken"] });
  const early = dinnerFor(store, AFTER_LUNCH, { suggestedTime: "12:00", prepMinutes: 90 });
  const { asker, calls } = estimateAsker((attempt) => ({
    meals: [attempt === 1 ? unsafe : early],
  }));
  const planner = new Planner(asker, store);
  const proposal = await proposeRebalance(planner, store, AFTER_LUNCH);
  assert.equal(calls.length, 2);
  assert.deepEqual(proposal.warnings, []);
  assert.equal(proposal.meals[0]!.prepMinutes, 90);
  assert.equal(proposal.issues.length, 2, "what the safe meal missed is still shown");
});

test("a replanned meal is checked against an allergy written with extra words", async () => {
  const store = storeWith(planFor(TODAY), { allergies: "peanuts or severe kiwi" });
  store.saveMealLog(logged({ replaces: { slot: "Lunch", title: "Lunch bowl" } }));
  const unsafe = dinnerFor(store, AFTER_LUNCH, { ingredients: ["1 kiwi", "chicken"] });
  const { asker, calls } = estimateAsker(() => ({ meals: [unsafe] }));
  const proposal = await proposeRebalance(new Planner(asker, store), store, AFTER_LUNCH);
  assert.equal(calls.length, 2, "it is sent back once");
  assert.deepEqual(proposal.warnings, ["Dinner: '1 kiwi' (allergy: severe kiwi)"]);
});

test("groceries a rebalance adds are checked, sent back, and warned about on the day", async () => {
  const store = storeWith(planFor(TODAY), { allergies: "peanut" });
  store.saveMealLog(logged({ replaces: { slot: "Lunch", title: "Lunch bowl" } }));
  const { asker, calls } = estimateAsker(() => ({
    meals: [dinnerFor(store, AFTER_LUNCH)],
    groceryList: ["salmon", "peanut butter"],
  }));
  const planner = new Planner(asker, store);
  const proposal = await proposeRebalance(planner, store, AFTER_LUNCH);
  const warning = "Grocery list: 'peanut butter' (allergy: peanut)";
  assert.equal(calls.length, 2, "it is sent back once");
  assert.deepEqual(proposal.warnings, [warning]);
  assert.deepEqual(proposal.issues, []);
  const saved = acceptRebalance(planner, store, proposal.id, AFTER_LUNCH);
  assert.deepEqual(saved.meals.warnings, [warning]);
  assert.ok(saved.meals.groceryList.includes("chicken"), "the day's own list is kept");
});

test("a rebalance with a safe grocery list beats one without", async () => {
  const store = storeWith(planFor(TODAY), { allergies: "peanut", cookingMinutes: 30 });
  store.saveMealLog(logged({ replaces: { slot: "Lunch", title: "Lunch bowl" } }));
  const { asker } = estimateAsker((attempt) =>
    attempt === 1
      ? { meals: [dinnerFor(store, AFTER_LUNCH)], groceryList: ["peanut butter"] }
      : { meals: [dinnerFor(store, AFTER_LUNCH, { suggestedTime: "12:00", prepMinutes: 90 })] },
  );
  const proposal = await proposeRebalance(new Planner(asker, store), store, AFTER_LUNCH);
  assert.deepEqual(proposal.warnings, []);
  assert.equal(proposal.meals[0]!.prepMinutes, 90);
});

test("accepting swaps in the rebalanced meals and keeps the targets, the logged and the eaten meals", async () => {
  const plan = planFor(TODAY);
  const store = storeWith(plan);
  const pizza = logged({
    title: "Pizza",
    calories: 1100,
    proteinG: 45,
    carbsG: 120,
    fatG: 45,
    replaces: { slot: "Lunch", title: "Lunch bowl" },
  });
  store.saveMealLog(pizza);
  const answer = dinnerFor(store, AFTER_LUNCH);
  const { asker } = estimateAsker(() => ({
    meals: [answer],
    groceryList: ["salmon", "green beans"],
    rationale: "Light dinner.",
  }));
  const planner = new Planner(asker, store);
  const proposal = await proposeRebalance(planner, store, AFTER_LUNCH);
  assert.throws(
    () => acceptRebalance(planner, store, "someone-else", AFTER_LUNCH),
    /no longer available/,
  );

  const saved = acceptRebalance(planner, store, proposal.id, AFTER_LUNCH);
  assert.deepEqual(saved, store.plan(TODAY));
  assert.deepEqual(
    saved.meals.meals.map((m) => m.title),
    ["Breakfast bowl", "Lunch bowl", "Salmon with greens"],
  );
  assert.deepEqual(saved.meals.meals[0], plan.meals.meals[0], "the eaten breakfast is kept as is");
  assert.deepEqual(saved.meals.targets, plan.meals.targets, "the day's targets are unchanged");
  assert.equal(saved.createdAt, plan.createdAt);
  assert.equal(saved.meals.rebalanced?.model, "Vision model");
  assert.deepEqual(saved.meals.rebalanced?.forLogs, [pizza.id]);
  assert.deepEqual(saved.meals.rebalanced?.replaced, ["Dinner bowl"]);
  assert.ok(saved.meals.groceryList.includes("salmon"));
  assert.equal(saved.meals.guidance?.totalPrepMinutes, 15 + 15 + 15);

  const intake = dayIntake(TODAY, saved, store.mealLogs(TODAY));
  assert.equal(intake.planned[1]!.replacedBy, pizza.id, "the pizza still replaces the lunch");
  assert.equal(intake.totals.calories, 700 + 1100 + 300);
  assert.equal(rebalanceOffer(store, AFTER_LUNCH), null, "no offer again for the same logs");
  assert.throws(
    () => acceptRebalance(planner, store, proposal.id, AFTER_LUNCH),
    /no longer available/,
  );
});

test("a rebalance is refused once the day has changed, and can be discarded", async () => {
  const store = storeWith(planFor(TODAY));
  store.saveMealLog(logged({ replaces: { slot: "Lunch", title: "Lunch bowl" } }));
  const { asker } = estimateAsker(() => ({ meals: [dinner()], rationale: "Dinner." }));
  const planner = new Planner(asker, store);

  const first = await proposeRebalance(planner, store, AFTER_LUNCH);
  store.saveMealLog(logged({ title: "Cookie", calories: 200, proteinG: 2, carbsG: 30, fatG: 9 }));
  assert.throws(() => acceptRebalance(planner, store, first.id, AFTER_LUNCH), /changed/);

  const second = await proposeRebalance(planner, store, AFTER_LUNCH);
  const before = JSON.stringify(store.plan(TODAY));
  assert.equal(discardRebalance(planner, second.id), true);
  assert.equal(discardRebalance(planner, second.id), false);
  assert.throws(
    () => acceptRebalance(planner, store, second.id, AFTER_LUNCH),
    /no longer available/,
  );
  assert.equal(JSON.stringify(store.plan(TODAY)), before, "discarding changes nothing");

  // A rebalance from yesterday can't be accepted today.
  const third = await proposeRebalance(planner, store, AFTER_LUNCH);
  const tomorrow = new Date(2026, 11, 21, 9, 0);
  assert.throws(() => acceptRebalance(planner, store, third.id, tomorrow), /changed|no longer/);
});

/** Lunch logged as a 500 kcal burrito, and a planner whose model answers with `dinner()`. */
function afterBurrito(onAsk: () => void = () => {}) {
  const store = storeWith(planFor(TODAY));
  const burrito = logged({ calories: 500, replaces: { slot: "Lunch", title: "Lunch bowl" } });
  store.saveMealLog(burrito);
  const { asker } = estimateAsker(() => {
    onAsk();
    return { meals: [dinner()], rationale: "Dinner." };
  });
  return { store, burrito, planner: new Planner(asker, store) };
}

test("a rebalance is refused once a logged meal's numbers were corrected", async () => {
  for (const change of [
    { calories: 1500 },
    { proteinG: 10 },
    { carbsG: 10 },
    { fatG: 40 },
    { alcoholDrinks: 1 },
  ]) {
    const { store, burrito, planner } = afterBurrito();
    const { id } = await proposeRebalance(planner, store, AFTER_LUNCH);
    store.replaceMealLog({ ...burrito, ...change, edited: true });
    assert.throws(
      () => acceptRebalance(planner, store, id, AFTER_LUNCH),
      /changed.*corrected/,
      JSON.stringify(change),
    );
    assert.deepEqual(store.plan(TODAY), planFor(TODAY), "the plan is left as it was");
  }
});

test("a rebalance is refused when a logged meal was corrected while the coach was writing it", async () => {
  const { store, burrito, planner } = afterBurrito(() =>
    store.replaceMealLog({ ...burrito, calories: 1500, edited: true }),
  );
  const { id } = await proposeRebalance(planner, store, AFTER_LUNCH);
  assert.throws(() => acceptRebalance(planner, store, id, AFTER_LUNCH), /changed/);
});

test("correcting a logged meal after a rebalance offers a new one, but renaming it doesn't", async () => {
  const { store, burrito, planner } = afterBurrito();
  const first = await proposeRebalance(planner, store, AFTER_LUNCH);
  acceptRebalance(planner, store, first.id, AFTER_LUNCH);
  assert.equal(rebalanceOffer(store, AFTER_LUNCH), null);

  store.replaceMealLog({ ...burrito, title: "Beef burrito", edited: true });
  assert.equal(rebalanceOffer(store, AFTER_LUNCH), null, "a new name changes no numbers");

  store.replaceMealLog({ ...burrito, calories: 1500, edited: true });
  assert.deepEqual(rebalanceOffer(store, AFTER_LUNCH), {
    mealsToCome: [{ slot: "Dinner", title: "Salmon with greens" }],
  });

  const second = await proposeRebalance(planner, store, AFTER_LUNCH);
  acceptRebalance(planner, store, second.id, AFTER_LUNCH);
  assert.equal(rebalanceOffer(store, AFTER_LUNCH), null, "the new one took the correction in");
});

test("a plan rebalanced before logged numbers were saved with it gets no new offer", () => {
  const store = storeWith(planFor(TODAY));
  const burrito = logged({ replaces: { slot: "Lunch", title: "Lunch bowl" } });
  store.saveMealLog(burrito);
  const plan = planFor(TODAY);
  plan.meals.rebalanced = {
    at: AFTER_LUNCH.toISOString(),
    model: "Vision model",
    forLogs: [burrito.id],
    replaced: ["Dinner bowl"],
    note: "",
    rationale: "",
  };
  store.savePlan(plan);
  assert.equal(rebalanceOffer(store, AFTER_LUNCH), null);

  store.saveMealLog(logged({ title: "Cookie", calories: 200 }));
  assert.ok(rebalanceOffer(store, AFTER_LUNCH), "another logged meal is still offered one");
});

/** A 500 kcal burrito logged for lunch, with the person's own meal in place of dinner. */
function withOwnMeal(
  macros: Partial<{ calories: number; proteinG: number; carbsG: number; fatG: number }> = {},
  overrides: Record<string, unknown> = {},
) {
  const plan = planFor(TODAY);
  plan.meals.meals.push({
    ...plan.meals.meals[2]!,
    slot: "Snack",
    title: "Yogurt cup",
    suggestedTime: "20:30",
    calories: 200,
    proteinG: 15,
    carbsG: 20,
    fatG: 6,
  });
  const store = storeWith(plan, overrides);
  store.saveMealLog(
    logged({ title: "Burrito", calories: 500, replaces: { slot: "Lunch", title: "Lunch bowl" } }),
  );
  const { asker, calls } = estimateAsker(() => {
    const { aim } = rebalanceDay(store, AFTER_LUNCH);
    const snack = { slot: "Snack", suggestedTime: "20:30", title: "Coach's new snack" };
    return { meals: [dinner({ ...aim, ...snack })] };
  });
  const planner = new Planner(asker, store);
  const swapIn = (title: string, at = 2, change = {}) =>
    swapOwnMeal(
      planner,
      store,
      {
        date: TODAY,
        replaces: { index: at, title: store.plan(TODAY)!.meals.meals[at]!.title },
        title,
        ingredients: [],
        macros: { calories: 600, proteinG: 45, carbsG: 60, fatG: 20, ...macros, ...change },
      },
      AFTER_LUNCH,
    );
  swapIn("Homemade lasagna");
  return { store, planner, calls, swapIn };
}

const titlesOf = (store: Store) => store.plan(TODAY)!.meals.meals.map((meal) => meal.title);

test("a rebalance keeps a meal the person swapped in and fits the others round it", async () => {
  const { store, planner, calls } = withOwnMeal();
  assert.deepEqual(rebalanceOffer(store, AFTER_LUNCH), {
    mealsToCome: [{ slot: "Snack", title: "Yogurt cup" }],
  });
  const mine = store.plan(TODAY)!.meals.meals[2]!;
  const proposal = await proposeRebalance(planner, store, AFTER_LUNCH);
  assert.equal(proposal.left.calories, 2100 - 700 - 500 - 600);
  assert.deepEqual(proposal.replaces, [{ slot: "Snack", title: "Yogurt cup" }]);
  assert.deepEqual(proposal.keeps, [{ slot: "Dinner", title: "Homemade lasagna" }]);
  assert.equal(proposal.note, "");

  const { today } = promptOf(calls[0]!.messages);
  assert.deepEqual((today as unknown as { chosenByUser: unknown }).chosenByUser, [
    {
      title: "Homemade lasagna",
      slot: "Dinner",
      at: "18:30",
      calories: 600,
      proteinG: 45,
      carbsG: 60,
      fatG: 20,
    },
  ]);
  assert.ok(!today.alreadyEaten.some((meal) => meal.title === "Homemade lasagna"));

  const saved = acceptRebalance(planner, store, proposal.id, AFTER_LUNCH);
  assert.deepEqual(titlesOf(store), [
    "Breakfast bowl",
    "Lunch bowl",
    "Homemade lasagna",
    "Coach's new snack",
  ]);
  assert.deepEqual(saved.meals.meals[2], mine, "with its numbers, and still able to be undone");
  assert.deepEqual(saved.meals.rebalanced?.replaced, ["Yogurt cup"]);
});

test("a meal swapped again is kept as it is now, and undoing it gives it back to the coach", async () => {
  const { store, planner, swapIn } = withOwnMeal();
  swapIn("Leftover curry", 2, { calories: 400 });
  const proposal = await proposeRebalance(planner, store, AFTER_LUNCH);
  assert.deepEqual(proposal.keeps, [{ slot: "Dinner", title: "Leftover curry" }]);
  assert.equal(proposal.left.calories, 2100 - 700 - 500 - 400);

  undoSwap(planner, store, TODAY, { index: 2, title: "Leftover curry" }, AFTER_LUNCH);
  assert.deepEqual(rebalanceDay(store, AFTER_LUNCH).open, [2, 3]);
});

test("a rebalance is refused when a meal was swapped after it, even for one of the same name", async () => {
  const { store, planner, swapIn } = withOwnMeal();
  const { id } = await proposeRebalance(planner, store, AFTER_LUNCH);
  swapIn("Yogurt cup", 3, { calories: 350 });
  assert.throws(() => acceptRebalance(planner, store, id, AFTER_LUNCH), /planned meal was changed/);
  assert.equal(store.plan(TODAY)!.meals.meals[3]!.calories, 350);
});

test("an extra the person added stays, though it has no time", () => {
  const { store, planner } = withOwnMeal();
  swapOwnMeal(
    planner,
    store,
    {
      date: TODAY,
      replaces: null,
      title: "Protein shake",
      ingredients: [],
      macros: { calories: 150, proteinG: 30, carbsG: 5, fatG: 2 },
    },
    AFTER_LUNCH,
  );
  const day = rebalanceDay(store, AFTER_LUNCH);
  assert.deepEqual(day.open, [3]);
  assert.equal(day.left.calories, 2100 - 700 - 500 - 600 - 150);
});

test("a rebalance says when the meals the person chose keep the day off its targets", () => {
  const big = withOwnMeal({ calories: 1200, proteinG: 20, carbsG: 150, fatG: 58 });
  const over = rebalanceDay(big.store, AFTER_LUNCH);
  assert.equal(over.aim.calories, 100, "the snack is held at its minimum");
  assert.match(over.note, /the meal you chose \(Homemade lasagna\) are already 300 kcal over/);
  assert.match(over.note, /about 400 kcal over target/);
  assert.match(over.note, /With Homemade lasagna kept, today ends about .* over its fat target/);

  // Room for calories, but too little for the protein the meal lacks.
  const low = withOwnMeal({ calories: 750, proteinG: 0, carbsG: 100, fatG: 20 });
  const short = rebalanceDay(low.store, AFTER_LUNCH);
  assert.equal(short.left.calories, 150);
  assert.match(short.note, /^With Homemade lasagna kept, .* g short of its protein target/);
  const kidneys = withOwnMeal(
    { calories: 750, proteinG: 0, carbsG: 100, fatG: 20 },
    {
      conditions: ["kidney_disease"],
    },
  );
  assert.doesNotMatch(rebalanceDay(kidneys.store, AFTER_LUNCH).note, /short of its protein/);
});

test("with only chosen meals left there is nothing to rebalance, and it says why", () => {
  const { store, swapIn } = withOwnMeal();
  swapIn("Apple", 3);
  assert.equal(rebalanceOffer(store, AFTER_LUNCH), null);
  assert.throws(() => rebalanceDay(store, AFTER_LUNCH), /ones you chose/);
});

test("a replanned meal at the time of a chosen one is sent back", () => {
  const { store } = withOwnMeal();
  const day = rebalanceDay(store, AFTER_LUNCH);
  const at = (suggestedTime: string) =>
    checkRebalance({ meals: [dinner({ ...day.aim, slot: "Snack", suggestedTime })] }, day, [])
      .problems;
  assert.match(at("18:35").join(), /overlaps Homemade lasagna at 18:30/);
  assert.deepEqual(at("20:30"), []);
});

test("a plan saved with no swap on its meals is rebalanced as before", () => {
  const store = storeWith(planFor(TODAY));
  store.saveMealLog(logged({ replaces: { slot: "Lunch", title: "Lunch bowl" } }));
  const day = rebalanceDay(store, AFTER_LUNCH);
  assert.deepEqual(day.open, [2]);
  assert.doesNotMatch(rebalancePrompt(day, store), /chosenByUser/);
});
