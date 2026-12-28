import assert from "node:assert/strict";
import { test } from "node:test";
import { CONSTRAINT_TEXT } from "../src/agents.ts";
import { checkDiningRecommendations } from "../src/dining.ts";
import { brokenRules, dietRules } from "../src/nutrition.ts";
import type { Constraint } from "../src/types.ts";
import { profile } from "./helpers.ts";

/** The foods the constraint reports. */
const caught = (constraint: Constraint, foods: string[]) => {
  const rules = dietRules(profile({ constraints: [constraint] }));
  return foods.filter((food) => brokenRules(rules, food).length > 0);
};

test("low sodium reports foods that are salty as sold", () => {
  const foods = [
    "canned soup",
    "1 can of chicken noodle soup",
    "canned cream of mushroom soup",
    "tomato soup (canned)",
    "instant soup",
    "1 tbsp fish sauce",
    "oyster sauce",
    "soy sauce",
    "tamari",
    "pork sausage",
    "2 sausages",
    "hot dog",
    "beef jerky",
    "cold cuts",
    "deli turkey",
    "smoked salmon",
    "miso",
    "miso soup",
    "cheddar cheese",
    "parmesan",
    "blue cheese",
    "cottage cheese",
    "ramen noodles",
    "instant noodles",
    "10 olives",
    "kalamata olives",
    "sauerkraut",
    "ham",
    "pickles",
  ];
  assert.deepEqual(caught("low_sodium", foods), foods);
});

test("low sodium passes low-sodium versions and ordinary foods", () => {
  const foods = [
    "low-sodium canned soup",
    "low sodium canned chicken noodle soup",
    "Reduced-Sodium Soy Sauce",
    "50% less sodium soy sauce",
    "lower-sodium thick cut smoked turkey bacon",
    "no-salt-added cottage cheese",
    "no added salt canned tomato soup",
    "soy sauce (low sodium)",
    "canned lentil soup, no salt added",
    "unsalted canned tomato soup",
    "salt-free miso",
    "low-sodium cheddar",
    "sodium-free bouillon",
    "unsalted butter",
    "unsalted almonds",
    "no-salt-added canned beans",
    "canned tomatoes",
    "1 can tomatoes for soup",
    "homemade vegetable soup",
    "olive oil",
    "extra virgin olive or avocado oil",
    "Swiss cheese",
    "fresh mozzarella",
    "ricotta",
    "whole wheat bread",
    "turkey breast",
    "salmon fillet",
    "hamburger bun",
    "hot dog bun",
    "rice noodles",
    "tamarind paste",
    "salad, no olives",
    "burger without pickles",
  ];
  assert.deepEqual(caught("low_sodium", foods), []);
});

test("a low-sodium label covers only the food it's on", () => {
  const foods = [
    "low-sodium broth with bacon",
    "reduced-sodium soy sauce and fish sauce",
    "unsalted butter, ham",
    "no-salt-added beans and sausage",
    "olives, low-sodium broth",
    "ham and olives (low sodium)",
    "lightly salted olives",
  ];
  assert.deepEqual(caught("low_sodium", foods), foods);
});

test("low FODMAP reports wheat, rye, barley, lactose and the fruit and vegetables on the list", () => {
  const foods = [
    "wheat bread",
    "whole wheat bread",
    "bread",
    "rye bread",
    "wheat-free rye bread",
    "rye sourdough",
    "sourdough bread",
    "spelt bread",
    "whole wheat spelt sourdough",
    "pearl barley",
    "spaghetti",
    "couscous",
    "flour tortilla",
    "chickpea pasta",
    "milk",
    "whole milk",
    "goat milk",
    "yogurt",
    "plain Greek yoghurt",
    "ice cream",
    "custard",
    "latte",
    "peaches",
    "1 peach",
    "asparagus",
    "leeks",
    "artichoke hearts",
    "nectarines",
    "plums",
    "cherries",
    "dried fruit",
    "garlic",
    "onion",
    "black beans",
  ];
  assert.deepEqual(caught("low_fodmap", foods), foods);
});

test("low FODMAP passes lactose-free, gluten-free and other ordinary foods", () => {
  const foods = [
    "lactose-free milk",
    "lactose free whole milk",
    "lactose-free yogurt",
    "lactose-free plain Greek yogurt",
    "milk (lactose-free)",
    "Greek yogurt, lactose-free",
    "latte with lactose-free milk",
    "coconut milk",
    "light coconut milk",
    "unsweetened almond milk",
    "almond milk latte",
    "almond milk yogurt",
    "coconut milk ice cream",
    "coconut yogurt",
    "dairy-free ice cream",
    "spelt sourdough",
    "2 slices spelt sourdough bread",
    "spelt-sourdough bread",
    "sourdough spelt bread",
    "spelt sourdough toast",
    "sourdough bread (spelt)",
    "gluten-free bread",
    "GF pasta",
    "bread (gluten-free)",
    "penne, gluten-free",
    "wheat-free bread",
    "rice noodles",
    "rice vermicelli noodles",
    "brown rice spaghetti",
    "quinoa pasta",
    "corn tortillas",
    "rice cakes",
    "rice paper wraps",
    "lettuce wraps",
    "buckwheat pancakes",
    "almond flour",
    "almond flour pancakes",
    "egg muffins",
    "oats",
    "polenta",
    "soy sauce",
    "tamari",
    "cheddar",
    "feta",
    "brie",
    "butter",
    "peanut butter",
    "garlic-infused oil",
    "garlic-infused olive oil",
    "garlic infused extra-virgin olive oil",
    "green beans",
    "green onion tops",
    "leek greens",
    "chives",
    "cherry tomatoes",
    "plum tomatoes",
    "plum (Roma) tomatoes",
    "blueberries",
    "firm tofu",
    "chicken stir-fry, no garlic",
  ];
  assert.deepEqual(caught("low_fodmap", foods), []);
});

test("a gluten-free or lactose-free label doesn't hide another high-FODMAP food", () => {
  const foods = [
    "gluten-free garlic bread",
    "gluten-free onion crackers",
    "lactose-free mango yogurt",
    "dairy-free peach ice cream",
    "gluten-free toast with milk",
    "lactose-free milk and wheat bread",
    "coconut milk and yogurt",
    "garlic-infused oil and garlic",
    "garlic-infused chicken in oil",
    "bread, gluten-free pasta",
  ];
  assert.deepEqual(caught("low_fodmap", foods), foods);
});

test("each diet reports only its own foods", () => {
  assert.deepEqual(caught("low_sodium", ["milk", "wheat bread", "peaches"]), []);
  assert.deepEqual(caught("low_fodmap", ["olives", "fish sauce", "cheddar cheese"]), []);
  assert.deepEqual(caught("dairy_free", ["bread", "peaches"]), []);
});

test("restaurant dishes are checked for both diets", () => {
  const warnings = (constraint: Constraint, name: string, modifications: string[] = []) => {
    const pick = { rank: 1, name, description: "", modifications, ingredients: [], why: "" };
    const person = profile({ constraints: [constraint] });
    return checkDiningRecommendations({ meals: [pick] }, person, 2, "").value?.warnings;
  };
  assert.deepEqual(warnings("low_sodium", "Chicken ramen"), ["high sodium"]);
  assert.deepEqual(warnings("low_sodium", "Greek salad with olives", ["no olives"]), [
    "high sodium",
  ]);
  assert.deepEqual(warnings("low_sodium", "Garden salad", ["hold the olives"]), []);
  assert.deepEqual(warnings("low_fodmap", "Grilled asparagus on rye"), ["high FODMAP"]);
});

test("the model is told which foods each diet means", () => {
  assert.match(CONSTRAINT_TEXT.low_sodium ?? "", /canned soup.*olives/);
  assert.match(CONSTRAINT_TEXT.low_fodmap ?? "", /wheat.*lactose-free/);
});
