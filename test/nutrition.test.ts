import assert from "node:assert/strict";
import { test } from "node:test";
import { bmr, checkMeals, dailyTargets, weightTrend } from "../src/nutrition.ts";
import type { CheckIn, Meal } from "../src/types.ts";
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
