import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMealPlan, num } from "../src/agents.ts";
import { checkDiningRecommendations } from "../src/dining.ts";
import {
  checkMealEstimate,
  estimateMeal,
  parseLoggedMeal,
  parseMealEstimateRequest,
} from "../src/meal-log.ts";
import { dailyTargets } from "../src/nutrition.ts";
import { ValidationError } from "../src/profile.ts";
import { Store } from "../src/store.ts";
import { meals, profile } from "./helpers.ts";
import { burritoEstimate, estimateAsker, NOW, TODAY } from "./meal-fixtures.ts";

test("num reads thousands commas and decimal commas, and everything else as before", () => {
  const cases: [unknown, number][] = [
    ["1,850", 1850],
    ["1,250 kcal", 1250],
    [" 12,500", 12_500],
    ["1,234,567", 1_234_567],
    ["1,250.5", 1250.5],
    ["-1,250", -1250],
    ["1,250-1,400", 1250],
    ["12,5", 12.5],
    ["0,5", 0.5],
    ["0,125", 0.125],
    ["12,50 g", 12.5],
    ["1.250,5", 1250.5],
    ["1,2,3", 1],
    ["3, then 4", 3],
    ["12.5", 12.5],
    ["1.850", 1.85],
    ["1850 mg", 1850],
    ["3-4", 3],
    ["1e3", 1000],
    [".5", 0.5],
    [620, 620],
    ["", 7],
    ["about 5", 7],
    [null, 7],
    [Number.NaN, 7],
  ];
  for (const [input, expected] of cases) assert.equal(num(input, 7), expected, String(input));
});

test("commas are read in meal estimates, planned meals and menu picks", () => {
  const estimate = checkMealEstimate(
    burritoEstimate({
      items: [{ name: "burrito", portion: "1", calories: "1,240" }],
      calories: "1,240",
      proteinG: "100",
      carbsG: "140,0",
      fatG: "28,4",
      sodiumMg: "1,850",
      alcoholDrinks: "0,5",
    }),
    profile(),
  );
  assert.deepEqual(estimate.problems, []);
  assert.ok(estimate.value);
  assert.equal(estimate.value.calories, 1240);
  assert.equal(estimate.value.items[0]?.calories, 1240);
  assert.equal(estimate.value.fatG, 28);
  assert.equal(estimate.value.sodiumMg, 1850);
  assert.equal(estimate.value.alcoholDrinks, 0.5);

  const p = profile();
  const plan = checkMealPlan(
    meals(2100, 150, ["rice"], () => ({ calories: "1,250", carbsG: "62,5" })),
    p,
    dailyTargets(p, [], { trainingDay: true }),
  );
  const planned = plan.value?.meals[0];
  assert.ok(planned);
  assert.deepEqual([planned.calories, planned.carbsG], [1250, 63]);

  // Half a drink written with a comma still counts against a day with no alcohol.
  const menu = checkDiningRecommendations(
    {
      meals: [{ name: "Beef stew", calories: "1,250", alcoholDrinks: "0,5" }],
      drinks: [],
    },
    p,
    0,
    "No alcohol today.",
  );
  assert.ok(menu.value);
  assert.equal(menu.value.meals[0]?.calories, 1250);
  assert.ok(menu.value.warnings.includes("no alcohol allowed"));
});

test("a total far from the sum of its foods is a problem", () => {
  // Macros that fit the total, so only the foods disagree with it.
  const macros = { proteinG: 25, carbsG: 30, fatG: 9 };
  const foods = (...calories: unknown[]) =>
    calories.map((c, i) => ({ name: `food ${i}`, portion: "1 cup", calories: c }));
  const problems = (overrides: Record<string, unknown>) =>
    checkMealEstimate(burritoEstimate({ ...macros, ...overrides }), profile()).problems;

  assert.match(problems({ calories: 300, items: foods(500, 400) }).join(), /300.*900 kcal/);
  assert.match(
    problems({ calories: 0, proteinG: 0, carbsG: 0, fatG: 0, items: foods(900) }).join(),
    /foods add up to/,
  );
  assert.match(problems({ calories: 300, items: foods(100, 50) }).join(), /foods add up to/);

  // Close enough, no foods listed, or a food whose calories the model left out.
  assert.deepEqual(problems({ calories: 300, items: foods(200, 60) }), []);
  assert.deepEqual(problems({ calories: 300, items: [] }), []);
  assert.deepEqual(problems({ calories: 300, items: foods(100, undefined) }), []);
  // Water counts as a food with 0 kcal.
  assert.deepEqual(problems({ calories: 300, items: foods(300, 0) }), []);
});

test("a number too big to log is a problem at the estimate", () => {
  const limits = {
    calories: 10_000,
    proteinG: 1000,
    carbsG: 2000,
    fatG: 1000,
    fiberG: 500,
    sugarG: 2000,
    sodiumMg: 50_000,
    alcoholDrinks: 20,
  };
  const tooBig = (overrides: Record<string, unknown>) =>
    checkMealEstimate(burritoEstimate(overrides), profile()).problems.filter((p) =>
      /can't be right/.test(p),
    );
  for (const [key, max] of Object.entries(limits)) {
    assert.deepEqual(tooBig({ [key]: max }), [], key);
    assert.equal(tooBig({ [key]: max + 1 }).length, 1, key);
    // The same limits as when the meal is logged.
    const log = { date: TODAY, title: "Bowl", calories: 620 };
    assert.doesNotThrow(() => parseLoggedMeal({ ...log, [key]: max }, TODAY, NOW), key);
    assert.throws(
      () => parseLoggedMeal({ ...log, [key]: max + 1 }, TODAY, NOW),
      ValidationError,
      key,
    );
  }
});

test("an estimate that still fails its check warns and drops to low confidence", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const req = parseMealEstimateRequest({ description: "Burrito bowl" }, TODAY);
  const wrong = burritoEstimate({ calories: 5000, confidence: "high" });

  const stuck = estimateAsker(() => wrong);
  const estimate = await estimateMeal(stuck.asker, store, req);
  assert.equal(stuck.calls.length, 2, "the model gets one chance to fix it");
  assert.equal(estimate.calories, 5000, "the model's number is shown, not a made-up one");
  assert.equal(estimate.confidence, "low");
  assert.equal(estimate.numberWarnings.length, 2);
  assert.match(estimate.numberWarnings[0]!, /5000.*don't add up with the macros/);
  assert.match(estimate.numberWarnings[1]!, /5000.*foods add up to \(620 kcal\)/);
  assert.doesNotMatch(estimate.numberWarnings.join(" "), /Fix/, "no instructions to the model");
  assert.deepEqual(estimate.warnings, [], "number doubts aren't food-rule warnings");

  const fixed = estimateAsker((n) => (n === 1 ? wrong : burritoEstimate({ confidence: "high" })));
  const good = await estimateMeal(fixed.asker, store, req);
  assert.equal(good.confidence, "high");
  assert.deepEqual(good.numberWarnings, []);
});
