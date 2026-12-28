import assert from "node:assert/strict";
import { test } from "node:test";
import { dietPrompt } from "../src/agents.ts";
import {
  brokenRules,
  checkMeals,
  cookingRules,
  dailyTargets,
  dietRules,
} from "../src/nutrition.ts";
import { dietPlacePrompt } from "../src/places.ts";
import { dietTravelPrompt, FOOD_SOURCE_INFO, parseTrip } from "../src/travel.ts";
import type { FoodSource, Meal, Profile } from "../src/types.ts";
import { profile } from "./helpers.ts";

const pregnant = profile({ sex: "female", conditions: ["pregnancy"] });
const other = profile({ sex: "female" });

function meal(title: string, ingredients: string[] = [], overrides: Partial<Meal> = {}): Meal {
  return {
    slot: "Lunch",
    title,
    suggestedTime: "12:30",
    ingredients,
    instructions: "",
    recipe: [],
    prepMinutes: 5,
    eatingMinutes: 20,
    estimatedCost: 5,
    drink: "Water",
    alcoholDrinks: 0,
    calories: 500,
    proteinG: 35,
    carbsG: 50,
    fatG: 15,
    ...overrides,
  };
}

const recipe = (...steps: string[]) => ({ recipe: steps });

const UNSAFE: [Meal, RegExp][] = [
  [meal("Turkey wrap", ["100 g deli turkey", "1 wrap"]), /deli meat/],
  [meal("Ham and cheese sandwich", ["2 slices bread", "cheddar"]), /deli meat/],
  [meal("Chef salad", ["60 g sliced turkey breast", "lettuce"]), /deli meat/],
  [meal("Italian sub", ["50 g salami", "provolone", "1 roll"]), /deli meat/],
  [meal("Tomato soup and ham sandwich", ["80 g ham"]), /deli meat/],
  [meal("Turkey on toasted rye", ["80 g deli turkey", "2 slices toasted rye"]), /deli meat/],
  [meal("Snack plate", ["40 g cold cuts", "crackers"]), /deli meat/],
  [
    meal("Turkey wrap", ["100 g turkey"], recipe("Warm the wrap.", "Lay the deli turkey in it.")),
    /deli meat/,
  ],
  [
    meal("Egg plate", ["2 eggs", "50 g ham"], recipe("Fry the eggs, then add the ham.")),
    /deli meat/,
  ],
  [meal("Sub", ["ham (not heated)"]), /deli meat/],
  [meal("Bagel", ["60 g smoked salmon", "cream cheese"]), /smoked seafood/],
  [meal("Toasted bagel with lox", ["1 bagel", "lox"]), /smoked seafood/],
  [meal("Snack plate", ["60 g smoked oysters", "bread"]), /smoked seafood/],
  [meal("Oysters", ["6 raw oysters"]), /raw fish/],
  [meal("Tuna poke bowl", ["tuna", "grilled oyster mushrooms"]), /raw fish/],
  [
    meal("Tuna poke bowl", ["tuna", "oyster mushrooms"], recipe("Grill the oyster mushrooms.")),
    /raw fish/,
  ],
  [meal("Tacos", ["30 g queso fresco"]), /queso fresco/],
  [meal("Salad", ["40 g unpasteurised feta"]), /unpasteurized/],
  [meal("Cheese plate", ["raw milk cheddar"]), /unpasteurized/],
  [meal("Cheese plate", ["brie (unpasteurized)"]), /unpasteurized/],
  [meal("Oats", ["oats"], { drink: "1 cup raw milk" }), /unpasteurized/],
  [meal("Grilled swordfish", ["150 g swordfish"]), /high-mercury/],
  [meal("King mackerel tacos", ["150 g king mackerel"]), /high-mercury/],
  [meal("Seared bigeye tuna", ["150 g tuna"]), /high-mercury/],
  [meal("Fish dinner", ["150 g fish"], recipe("Grill the shark steak.")), /high-mercury/],
  [meal("Salmon sashimi", ["100 g salmon"]), /raw fish/],
  [meal("Shrimp ceviche", ["100 g shrimp"]), /raw fish/],
  [meal("Steak tartare", ["150 g beef"]), /raw fish or meat/],
  [meal("Tuna poke bowl", ["120 g sushi-grade tuna", "cooked rice"]), /raw fish/],
  [meal("Avocado toast", ["2 soft-boiled eggs", "toast"]), /undercooked eggs/],
  [meal("Eggs", ["2 eggs"], recipe("Fry until set, leaving runny yolks.")), /undercooked eggs/],
  [meal("Steak", ["200 g sirloin"], recipe("Cook to medium-rare.")), /undercooked meat/],
  [
    meal(
      "Chef salad",
      ["60 g deli turkey", "chicken"],
      recipe("Grill the chicken and slice the ham."),
    ),
    /deli meat/,
  ],
  [meal("Crackers and pâté", ["40 g chicken liver pâté"]), /pâté/],
];

const SAFE: Meal[] = [
  meal("Turkey wrap", ["100 g deli turkey, heated until steaming", "1 wrap"]),
  meal("Ham and cheese sandwich", ["80 g deli ham, reheated to 165°F", "cheddar"]),
  meal("Turkey sandwich", ["turkey heated until steaming"]),
  meal("Grilled ham and cheese sandwich", ["80 g ham", "cheddar"]),
  meal("Turkey panini", ["80 g deli turkey"]),
  meal("Toasted turkey sandwich", ["80 g deli turkey"]),
  meal("Ham and pea soup", ["80 g ham"]),
  meal("Pepperoni pizza", ["30 g pepperoni"]),
  meal(
    "Turkey sandwich",
    ["80 g deli turkey"],
    recipe("Microwave the turkey until steaming.", "Build the sandwich."),
  ),
  meal("Pasta", ["60 g ham"], recipe("Add the ham and cook for 3 minutes.")),
  meal(
    "Stuffed chicken",
    ["30 g ham", "chicken breast"],
    recipe("Fill the chicken with ham.", "Bake for 30 minutes."),
  ),
  meal("Chicken salad", ["chicken"], recipe("Avoid deli meat and smoked salmon in pregnancy.")),
  meal("Roast turkey dinner", ["150 g roast turkey breast", "potatoes"]),
  meal("Turkey sandwich", ["100 g sliced roast turkey"]),
  meal("Turkey burger", ["150 g ground turkey"]),
  meal("Hamburger", ["150 g beef patty, well done"]),
  meal("Rotisserie chicken plate", ["150 g deli rotisserie chicken"]),
  meal("Vegan ham sandwich", ["60 g vegan ham slices"]),
  meal("Greek salad", ["40 g pasteurized feta"]),
  meal("Greek salad", ["40 g feta"]),
  meal("Baked brie", ["40 g pasteurised brie", "crackers"]),
  meal("Cheese and crackers", ["40 g cheddar", "parmesan"]),
  meal("Quesadilla", ["40 g queso fresco"]),
  meal("Miso soup", ["1 tbsp unpasteurized miso", "tofu"]),
  meal("Salad", ["1 tbsp unpasteurized apple cider vinegar"]),
  meal("Tuna salad", ["1 can canned light tuna", "celery"]),
  meal("Spanish mackerel", ["150 g Spanish mackerel"]),
  meal("Baked salmon", ["150 g raw salmon fillet"], recipe("Bake the salmon for 12 minutes.")),
  meal("Smoked paprika salmon", ["150 g salmon, smoked paprika"]),
  meal("Smoked salmon frittata", ["60 g smoked salmon", "3 eggs"]),
  meal("Trout toast", ["1 tin canned smoked trout"]),
  meal("California sushi rolls", ["cooked crab", "rice", "nori"]),
  meal("Shrimp tempura sushi roll", ["cooked shrimp", "rice"]),
  meal("Poke bowl", ["120 g cooked salmon", "rice"]),
  meal("Eel nigiri", ["cooked eel"]),
  meal("Beet carpaccio", ["beets"]),
  meal("Fish and chips", ["150 g cod", "tartare sauce"]),
  meal("Boiled eggs", ["2 hard-boiled eggs"]),
  meal("Eggs", ["2 eggs"], recipe("Fry until the yolks are firm, not runny yolks.")),
  meal("Steak", ["200 g sirloin"], recipe("Cook it well done, not medium-rare.")),
  meal("Mushroom noodles", ["150 g raw oyster mushrooms", "noodles"]),
  meal("Mushroom toast", ["smoked king oyster mushrooms", "smoked oyster mushrooms", "toast"]),
  meal("Mushroom pâté on toast", ["40 g mushroom pâté"]),
  meal("Stir-fry", ["150 g raw chicken breast", "rice"], recipe("Cook the chicken through.")),
];

test("a meal with a food to avoid in pregnancy is reported, and only in pregnancy", () => {
  for (const [bad, reason] of UNSAFE) {
    const said = JSON.stringify([bad.title, bad.ingredients, bad.recipe]);
    const problems = checkMeals(pregnant, [bad]);
    assert.match(problems.join("\n"), reason, said);
    assert.match(problems.join("\n"), /check with your clinician/, said);
    assert.deepEqual(checkMeals(other, [bad]), [], said);
  }
});

test("foods that are safe in pregnancy, or made so, aren't reported", () => {
  for (const good of SAFE) {
    const said = JSON.stringify([good.title, good.ingredients, good.recipe]);
    assert.deepEqual(checkMeals(pregnant, [good]), [], said);
  }
});

test("one heated deli meat doesn't excuse another", () => {
  const sub = meal("Sub", ["ham, heated until steaming", "50 g salami"]);
  assert.match(checkMeals(pregnant, [sub]).join(), /salami/);
});

test("shopping for a meal doesn't ask how its deli meat is cooked", () => {
  const sandwich = meal("Turkey sandwich", ["80 g deli turkey", "150 g swordfish"]);
  const problems = checkMeals(pregnant, [sandwich], { toBuy: true });
  assert.match(problems.join(), /swordfish/);
  assert.doesNotMatch(problems.join(), /deli/);
  assert.deepEqual(brokenRules(dietRules(pregnant), "80 g deli turkey"), []);
});

test("a change to a menu dish can make it safe", () => {
  const burger = { dish: ["Burger", "Served medium-rare"], ingredients: ["beef"] };
  const left = (steps: string[]) =>
    cookingRules(pregnant, { ...burger, steps }).filter(
      (rule) => brokenRules([rule], "Served medium-rare").length,
    ).length;
  assert.equal(left([]), 1);
  assert.equal(left(["cooked well done"]), 0);
  assert.deepEqual(cookingRules(other, { ...burger, steps: [] }), []);
});

const prompt = (p: Profile, source?: FoodSource) =>
  dietPrompt(p, {
    date: "2026-12-27",
    weekday: "Sunday",
    trainingDay: false,
    sessionType: "rest",
    targets: dailyTargets(p, [], { trainingDay: false }),
    weightKgPerWeek: null,
    recent: [],
    ...(source ? { trip: trip(source) } : {}),
  });

const trip = (primaryFoodSource: FoodSource) =>
  parseTrip(
    { location: "Lisbon", durationDays: 3, equipment: "bodyweight", primaryFoodSource },
    "2026-12-27",
  );

test("the diet prompt names the foods to avoid when pregnancy is ticked or typed", () => {
  const typed = profile({ sex: "female", medicalNotes: "20 weeks pregnant" });
  for (const p of [pregnant, typed]) {
    const text = JSON.parse(prompt(p)).hardRules.pregnancyFoodSafety;
    for (const food of [
      /deli and luncheon meats/,
      /unpasteurized \(raw\) milk/,
      /refrigerated smoked seafood/,
      /raw or undercooked fish/,
      /swordfish/,
      /check with their clinician/,
    ]) {
      assert.match(text, food);
    }
  }
});

test("without a pregnancy the diet prompt has nothing about these foods", () => {
  const { hardRules } = JSON.parse(prompt(other, "grocery_no_kitchen"));
  assert.deepEqual(Object.keys(hardRules), [
    "dietStyle",
    "constraints",
    "allergies",
    "medicalConditions",
    "medications",
    "medicalNotes",
  ]);
});

test("travel and place prompts don't suggest unheated deli meat in pregnancy", () => {
  for (const source of Object.keys(FOOD_SOURCE_INFO) as FoodSource[]) {
    const { guidance } = dietTravelPrompt(trip(source), pregnant);
    assert.doesNotMatch(guidance.replace(/(?:without|Leave out) deli meats?/, ""), /deli/);
    // Everyone else's guidance is as it was.
    assert.equal(dietTravelPrompt(trip(source), other).guidance, FOOD_SOURCE_INFO[source].guidance);
  }
  const place = {
    id: "work",
    name: "Work",
    foodSource: "grocery_no_kitchen",
  } as unknown as Profile["otherPlaces"][number];
  const at = (p: Profile) => dietPlacePrompt({ ...p, otherPlaces: [place] }, "work")?.guidance;
  assert.match(at(pregnant) ?? "", /Leave out deli meats/);
  assert.equal(at(other), FOOD_SOURCE_INFO.grocery_no_kitchen.guidance);
});
