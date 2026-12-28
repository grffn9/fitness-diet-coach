import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aggregateIngredients,
  buildShoppingList,
  formatAmount,
  parseIngredient,
} from "../src/shopping.ts";
import type { ShoppingItem } from "../src/types.ts";
import { profile } from "./helpers.ts";
import { planFor } from "./meal-fixtures.ts";

// How the shopping list reads fractions and unit spellings, and how it shows the amounts.

const DATE = "2026-12-20";

const plan = (ingredients: string[]) =>
  planFor(DATE, (i) => ({ ingredients: i === 0 ? ingredients : [] }));

/** The lines of a list for these ingredients, such as "2.5 kg rice". */
const lines = (...ingredients: string[]) =>
  aggregateIngredients([plan(ingredients)]).map((i) => `${i.amount} ${i.name}`);

const LB = 453.592;

test("fractions and mixed numbers are read, also in ranges and right before a unit", () => {
  for (const [text, quantity, unit, name] of [
    ["1 1/2lb ground beef", 1.5 * LB, "g", "ground beef"],
    ["1/2lb ground beef", 0.5 * LB, "g", "ground beef"],
    ["1½lb ground beef", 1.5 * LB, "g", "ground beef"],
    ["½lb ground beef", 0.5 * LB, "g", "ground beef"],
    ["1-1/2 cups rice", 1.5, "cup", "rice"],
    ["1-½ cups rice", 1.5, "cup", "rice"],
    ["1/2-1 cup rice", 1, "cup", "rice"],
    ["1 to 1 1/2 cups rice", 1.5, "cup", "rice"],
    ["1-1 1/2 cups rice", 1.5, "cup", "rice"],
    ["1 – 1½ cups rice", 1.5, "cup", "rice"],
    ["1 1/2 to 2 cups rice", 2, "cup", "rice"],
    ["1 1/4-1 1/2 cups rice", 1.5, "cup", "rice"],
    ["1/2 to 3/4 cup rice", 0.75, "cup", "rice"],
    ["1/2-3/4cup rice", 0.75, "cup", "rice"],
    ["⅛ tsp salt", 0.125, "tsp", "salt"],
    ["1/2 avocado", 0.5, "", "avocado"],
  ] as const) {
    assert.deepEqual(parseIngredient(text), { name, unit, quantity }, text);
  }
});

test("whole numbers, plain ranges and what only looks like a fraction still read right", () => {
  for (const [text, quantity, name] of [
    ["2 eggs", 2, "eggs"],
    ["2-3 cloves garlic", 3, "cloves garlic"],
    ["2 to 3 bananas", 3, "bananas"],
    ["1.5-2.5 bananas", 2.5, "bananas"],
    ["2 1/2-inch pieces ginger", 2, "1/2-inch pieces ginger"],
    ["2% milk", null, "2% milk"],
    ["1/0 egg", null, "1/0 egg"],
    ["2 tomatoes", 2, "tomatoes"],
  ] as const) {
    assert.deepEqual(parseIngredient(text), { name, unit: "", quantity }, text);
  }
});

test("an amount written with a fraction adds to the food's line", () => {
  assert.deepEqual(lines("1 lb ground beef", "1 1/2lb ground beef"), ["1.1 kg ground beef"]);
});

test("unit spellings merge with their usual form", () => {
  assert.deepEqual(lines("2 kgs rice", "500 g rice"), ["2.5 kg rice"]);
  assert.deepEqual(lines("2 tbs olive oil", "1 tbsps olive oil", "1 tbsp olive oil"), [
    "4 tbsp olive oil",
  ]);
  assert.deepEqual(lines("2 tsps salt", "1 tsp salt"), ["3 tsp salt"]);
  assert.deepEqual(lines("200 mls milk", "100 ml milk"), ["300 ml milk"]);
  // US pints and quarts, as fluid ounces are.
  assert.deepEqual(lines("1 pint milk", "2 pints of milk", "16 fl oz milk"), ["1.9 l milk"]);
  assert.deepEqual(lines("1 quart milk", "2 quarts milk"), ["2.8 l milk"]);
});

test("quarters and eighths show exactly, and no amount shows as 0", () => {
  for (const [quantity, unit, shown] of [
    [1 / 4, "cup", "0.25 cup"],
    [2.75, "cup", "2.75 cup"],
    [1 / 8, "tsp", "0.125 tsp"],
    [0.1 + 0.2 - 0.05, "tsp", "0.25 tsp"],
    [1250, "g", "1.25 kg"],
    [0.04, "tsp", "0.04 tsp"],
    [0.04, "g", "0.04 g"],
    [0.0123, "", "0.01"],
    [1 / 3, "cup", "0.3 cup"],
    [3.5, "cup", "3.5 cup"],
    [336.588, "ml", "336.6 ml"],
    [0, "g", "0 g"],
    [null, "", "as needed"],
  ] as const) {
    assert.equal(formatAmount(quantity, unit), shown);
  }
});

test("ticks on a list saved with the old names carry over", () => {
  const plans = [plan(["2 kgs rice", "1/2lb ground beef", "1 pint milk", "1 quart stock"])];
  const saved = buildShoppingList(profile(), plans, DATE, 1);
  const old = (name: string, quantity: number | null, checked: boolean): ShoppingItem => ({
    ...{ key: `${name}|`, name, unit: "", quantity, amount: "", uses: 1, flags: [], checked },
  });
  saved.items = [
    old("kgs rice", 2, true),
    old("1/2lb ground beef", null, true),
    old("pint milk", 1, true),
    old("quart stock", 1, false),
  ];
  const next = buildShoppingList(profile(), plans, DATE, 1, saved);
  assert.deepEqual(
    next.items.map((i) => [i.name, i.checked]),
    [
      ["ground beef", true],
      ["milk", true],
      ["rice", true],
      ["stock", false],
    ],
  );
});
