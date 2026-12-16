import assert from "node:assert/strict";
import { test } from "node:test";
import {
  bmr,
  checkMealLimits,
  checkMeals,
  dailyFoodBudget,
  dailyTargets,
  drinkingAllowance,
  mealGuidance,
  mealLimits,
  mentionsAlcohol,
  weightTrend,
} from "../src/nutrition.ts";
import type { CheckIn, Meal, MealLimits, Targets } from "../src/types.ts";
import { profile } from "./helpers.ts";

const meal = (
  slot: string,
  title: string,
  ingredients: string[],
  extra: Partial<Meal> = {},
): Meal => ({
  slot,
  title,
  suggestedTime: "12:00",
  ingredients,
  instructions: "",
  recipe: ["Prep the ingredients.", "Cook and serve."],
  prepMinutes: 10,
  eatingMinutes: 20,
  estimatedCost: null,
  drink: "",
  alcoholDrinks: 0,
  calories: 500,
  proteinG: 30,
  carbsG: 50,
  fatG: 15,
  ...extra,
});

test("BMR uses Mifflin-St Jeor", () => {
  assert.equal(bmr({ sex: "male", age: 30, heightCm: 180 }, 80), 1780);
  assert.equal(bmr({ sex: "female", age: 30, heightCm: 165 }, 60), 1320.25);
});

test("targets follow the goal and the day", () => {
  const p = profile({ goal: "lose_fat", activityLevel: "moderate" });
  const train = dailyTargets(p, [], { trainingDay: true });
  const rest = dailyTargets(p, [], { trainingDay: false });
  // 1780 × 1.55 × 0.8 = 2207, ±100 for the day.
  assert.equal(train.calories, 2310);
  assert.equal(rest.calories, 2110);
  assert.equal(train.proteinG, 160);
  assert.ok(train.carbsG > 0 && train.fatG > 0);
});

test("a stalled cut drops 150 kcal, a fast one adds 150", () => {
  const p = profile({ goal: "lose_fat", activityLevel: "moderate" });
  const flat: CheckIn[] = [
    { date: "2026-11-06", weightKg: 80 },
    { date: "2026-11-13", weightKg: 80.1 },
    { date: "2026-11-20", weightKg: 80 },
    { date: "2026-11-26", weightKg: 80 },
  ];
  assert.ok(Math.abs(weightTrend(p, flat).kgPerWeek ?? 1) < 0.05);
  assert.equal(dailyTargets(p, flat, { trainingDay: true }).calories, 2160);

  const fast: CheckIn[] = [
    { date: "2026-11-06", weightKg: 84 },
    { date: "2026-11-13", weightKg: 83 },
    { date: "2026-11-20", weightKg: 82 },
    { date: "2026-11-26", weightKg: 81 },
  ];
  const t = dailyTargets(p, fast, { trainingDay: true });
  assert.ok(t.why.some((w) => w.includes("+150 kcal")));
});

test("too little weight data gives no trend", () => {
  const p = profile();
  assert.equal(weightTrend(p, [{ date: "2026-11-26", weightKg: 79 }]).kgPerWeek, null);
  assert.equal(weightTrend(p, [{ date: "2026-11-26", weightKg: 79 }]).latestKg, 79);
});

test("pregnancy never gets a deficit", () => {
  const p = profile({ goal: "lose_fat", sex: "female", conditions: ["pregnancy"] });
  const t = dailyTargets(p, [], { trainingDay: true, pregnancy: true });
  assert.ok(t.why.includes("No calorie deficit during pregnancy."));
});

test("the constraint check catches gluten but allows gluten-free swaps", () => {
  const p = profile({ constraints: ["gluten_free"] });
  const problems = checkMeals(p, [
    meal("Lunch", "Turkey wrap", ["1 whole wheat tortilla", "100 g turkey"]),
    meal("Dinner", "Stir fry", ["2 tbsp soy sauce", "150 g tofu"]),
    meal("Breakfast", "Pancakes", ["gluten-free pancake mix"]),
    meal("Snack", "Noodles", ["rice noodles", "tamari", "corn tortilla"]),
  ]);
  assert.deepEqual(problems, [
    "Lunch: 'Turkey wrap' (gluten)",
    "Lunch: '1 whole wheat tortilla' (gluten)",
    "Dinner: '2 tbsp soy sauce' (gluten)",
    "Breakfast: 'Pancakes' (gluten)",
    "Snack: 'Noodles' (gluten)",
  ]);
});

test("dairy, nut, vegan, allergy and dislike rules", () => {
  const p = profile({
    constraints: ["dairy_free", "nut_free"],
    dietStyle: "vegan",
    allergies: "sesame",
    dislikes: "olives",
  });
  const problems = checkMeals(p, [
    meal("Breakfast", "Oats", ["oat milk", "1 tbsp peanut butter", "coconut flakes"]),
    meal("Lunch", "Salad", ["feta", "olives", "sesame seeds", "walnuts", "vegan sausage"]),
    meal("Dinner", "Curry", ["chicken thigh", "coconut cream", "honey"]),
  ]);
  assert.deepEqual(problems, [
    "Lunch: 'feta' (dairy, not vegan)",
    "Lunch: 'olives' (dislike: olives)",
    "Lunch: 'sesame seeds' (allergy: sesame)",
    "Lunch: 'walnuts' (tree nuts)",
    "Dinner: 'chicken thigh' (not vegan)",
    "Dinner: 'honey' (not vegan)",
  ]);
});

const TARGETS: Targets = { calories: 1500, proteinG: 90, carbsG: 150, fatG: 45, why: [] };
const LIMITS: MealLimits = {
  dailyBudget: 12,
  budgetNote: "84.00 weekly ÷ 7 days",
  cookingMinutes: 45,
  eatingMinutes: 25,
  maxDrinks: 0,
  drinkingNote: "No alcohol: you don't drink.",
};

/** Three meals that fit TARGETS and LIMITS; `changes` edits meal i. */
function day(changes: Partial<Meal>[] = []): Meal[] {
  const times = ["07:30", "12:30", "18:30"];
  return ["Breakfast", "Lunch", "Dinner"].map((slot, i) =>
    meal(slot, `${slot} bowl`, ["1 cup cooked rice", "100 g black beans"], {
      suggestedTime: times[i] ?? "12:00",
      estimatedCost: 3.5,
      ...changes[i],
    }),
  );
}

test("the food budget becomes a daily amount", () => {
  assert.deepEqual(dailyFoodBudget({ foodBudgetAmount: null, foodBudgetPeriod: "weekly" }), {
    amount: null,
    note: "",
  });
  assert.equal(dailyFoodBudget({ foodBudgetAmount: 84, foodBudgetPeriod: "weekly" }).amount, 12);
  assert.equal(dailyFoodBudget({ foodBudgetAmount: 15, foodBudgetPeriod: "daily" }).amount, 15);
  assert.equal(dailyFoodBudget({ foodBudgetAmount: 365, foodBudgetPeriod: "monthly" }).amount, 12);
  const limits = mealLimits(
    profile({ foodBudgetAmount: 70, foodBudgetPeriod: "weekly", cookingMinutes: 30 }),
  );
  assert.equal(limits.dailyBudget, 10);
  assert.match(limits.budgetNote, /70\.00 weekly/);
  assert.equal(limits.cookingMinutes, 30);
  assert.equal(limits.eatingMinutes, 30);
});

test("the drinking allowance follows the preference, the week so far and pregnancy", () => {
  assert.equal(drinkingAllowance(profile({ drinkingLevel: "none" })).maxDrinks, 0);
  assert.equal(drinkingAllowance(profile({ drinkingLevel: "moderate" })).maxDrinks, 2);
  const woman = profile({ sex: "female", drinkingLevel: "regular", drinksPerWeek: 10 });
  assert.equal(drinkingAllowance(woman).maxDrinks, 1, "1 a day for women");
  assert.equal(drinkingAllowance(woman, { pregnancy: true }).maxDrinks, 0);
  assert.match(drinkingAllowance(woman, { pregnancy: true }).note, /pregnancy/);
  const occasional = profile({ drinkingLevel: "occasional", drinksPerWeek: 2 });
  assert.equal(drinkingAllowance(occasional, { recentDrinks: 1 }).maxDrinks, 1);
  assert.equal(drinkingAllowance(occasional, { recentDrinks: 2 }).maxDrinks, 0);
  assert.match(drinkingAllowance(occasional, { recentDrinks: 2 }).note, /already planned/);
});

test("alcohol is found in drinks and ingredients but not in alcohol-free swaps", () => {
  for (const text of ["1 glass red wine", "beer-battered cod", "2 tbsp mirin", "Gin and tonic"]) {
    assert.ok(mentionsAlcohol(text), text);
  }
  for (const text of [
    "red wine vinegar",
    "alcohol-free beer",
    "ginger ale",
    "Sparkling water, no alcohol",
    "non-alcoholic sparkling wine",
  ]) {
    assert.ok(!mentionsAlcohol(text), text);
  }
});

test("a plan inside the targets and limits has no problems", () => {
  assert.deepEqual(checkMealLimits(profile(), day(), TARGETS, LIMITS), []);
  const guidance = mealGuidance(day(), LIMITS);
  assert.equal(guidance.estimatedCost, 10.5);
  assert.equal(guidance.totalPrepMinutes, 30);
  assert.equal(guidance.drinks, 0);
  assert.equal(guidance.dailyBudget, 12);
});

test("calorie and macro misses are caught", () => {
  const problems = checkMealLimits(
    profile(),
    day([{ calories: 900, proteinG: 10, carbsG: 120, fatG: 40 }]),
    TARGETS,
    LIMITS,
  );
  assert.ok(problems.includes("meals add up to 1900 kcal but the target is 1500 kcal"));
  assert.ok(problems.includes("meals have 70 g protein but the target is 90 g"));
  assert.ok(problems.includes("meals have 220 g carbs but the target is 150 g"));
  assert.ok(problems.includes("meals have 70 g fat but the target is 45 g"));
});

test("going over the food budget, or leaving out a cost, is a problem", () => {
  assert.deepEqual(checkMealLimits(profile(), day([{ estimatedCost: 8 }]), TARGETS, LIMITS), [
    "meals cost about 15.00 but the food budget is 12.00 a day",
  ]);
  assert.deepEqual(
    checkMealLimits(profile(), day([{}, { estimatedCost: null }]), TARGETS, LIMITS),
    ["Lunch: estimatedCost is missing; estimate the ingredients' cost"],
  );
  const noBudget = { ...LIMITS, dailyBudget: null };
  assert.deepEqual(
    checkMealLimits(profile(), day([{ estimatedCost: null }]), TARGETS, noBudget),
    [],
    "no budget set, no cost needed",
  );
});

test("cooking and eating time limits are enforced", () => {
  const problems = checkMealLimits(
    profile(),
    day([{ prepMinutes: 5 }, { prepMinutes: 20 }, { prepMinutes: 30, eatingMinutes: 40 }]),
    TARGETS,
    LIMITS,
  );
  assert.deepEqual(problems, [
    "meals take 55 min to prepare but the cooking limit is 45 min a day",
    "Dinner: takes 40 min to eat but the limit is 25 min a meal",
  ]);
});

test("every meal needs a valid eating time, without overlapping the one before", () => {
  const problems = checkMealLimits(
    profile(),
    day([
      { suggestedTime: "breakfast time" },
      { suggestedTime: "12:30" },
      { suggestedTime: "12:40" },
    ]),
    TARGETS,
    LIMITS,
  );
  assert.deepEqual(problems, [
    `Breakfast: suggestedTime 'breakfast time' must be a 24-hour time like "07:30"`,
    "Lunch at 12:30 and Dinner at 12:40 overlap; space them at least 20 minutes apart",
  ]);
  assert.match(
    checkMealLimits(profile(), day([{ suggestedTime: "" }]), TARGETS, LIMITS)[0] ?? "",
    /Breakfast: suggestedTime must be/,
  );
});

test("meals that take real preparation need a step-by-step recipe", () => {
  const problems = checkMealLimits(
    profile(),
    day([
      { prepMinutes: 2, recipe: [] },
      { prepMinutes: 20, recipe: ["Cook it."] },
    ]),
    TARGETS,
    LIMITS,
  );
  assert.deepEqual(problems, [
    "Lunch: 'Lunch bowl' takes 20 min to make but has no step-by-step recipe; add the steps",
  ]);
});

test("non-drinkers get no alcohol, and drinkers stay inside today's allowance", () => {
  const boozy = day([
    { ingredients: ["150 g chicken", "50 ml white wine"] },
    {},
    { drink: "1 glass red wine (150 ml)", alcoholDrinks: 1 },
  ]);
  assert.deepEqual(checkMealLimits(profile(), boozy, TARGETS, LIMITS), [
    "Breakfast: '50 ml white wine' has alcohol. No alcohol: you don't drink.",
    "Dinner: '1 glass red wine (150 ml)' has alcohol. No alcohol: you don't drink.",
  ]);
  const drinker = { ...LIMITS, maxDrinks: 1, drinkingNote: "Up to 1 standard drink today." };
  assert.deepEqual(checkMealLimits(profile(), boozy, TARGETS, drinker), [], "cooking wine is fine");
  const twoBeers = day([{ drink: "1 lager" }, {}, { drink: "1 IPA", alcoholDrinks: 1 }]);
  assert.deepEqual(checkMealLimits(profile(), twoBeers, TARGETS, drinker), [
    "meals have 2 alcoholic drinks but the limit today is 1",
  ]);
  assert.equal(mealGuidance(twoBeers, drinker).drinks, 2);
});
