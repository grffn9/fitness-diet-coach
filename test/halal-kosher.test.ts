import assert from "node:assert/strict";
import { test } from "node:test";
import { CONSTRAINT_TEXT } from "../src/agents.ts";
import { checkDiningRecommendations } from "../src/dining.ts";
import { brokenRules, checkMeals, dietRules } from "../src/nutrition.ts";
import type { Constraint, Meal } from "../src/types.ts";
import { meals, profile } from "./helpers.ts";

/** The foods that break one constraint on their own. */
function caught(constraint: Constraint, foods: string[]): string[] {
  const rules = dietRules(profile({ constraints: [constraint] }));
  return foods.filter((food) => brokenRules(rules, food).length > 0);
}

/** What is reported for one lunch. */
function lunch(constraint: Constraint, ingredients: string[], more: Partial<Meal> = {}): string[] {
  const [meal] = meals(2000, 100).meals;
  assert.ok(meal);
  const plain = { slot: "Lunch", title: "Lunch bowl", instructions: "", recipe: [] };
  return checkMeals(profile({ constraints: [constraint] }), [
    { ...meal, ...plain, ingredients, ...more } as Meal,
  ]);
}

const PORK = [
  "chorizo",
  "2 chorizos",
  "bacon",
  "50 g pepperoni",
  "salami",
  "smoked ham",
  "pork chops",
  "lard",
  "beef and pork meatballs",
  "vegan cheese and ham toastie",
  "chicken bacon ranch wrap",
  "chicken chorizo paella",
  "turkey bacon club",
  "turkey and bacon sandwich",
];
const NOT_PORK = [
  "turkey bacon",
  "2 slices beef bacon",
  "turkey-bacon wrap",
  "beef pepperoni pizza",
  "beef chorizo",
  "150 g chicken chorizo",
  "chicken bacon, diced",
  "turkey salami",
  "chicken sausages",
  "vegan smoked ham",
  "plant-based chorizo",
  "soy chorizo",
  "impossible pork",
  "pork-free pepperoni",
  "burger without bacon",
];

test("halal reports pork and alcohol, singular and plural", () => {
  const foods = [
    ...PORK,
    "vodka",
    "vodka sauce",
    "2 vodkas",
    "whisky",
    "whiskies",
    "30 ml whiskey",
    "brandy",
    "brandies",
    "champagne",
    "champagnes",
    "beer",
    "beer-battered cod",
    "100 ml white wine",
    "1 tbsp mirin",
    "sake",
    "rum",
    "bourbon glaze",
    "Kahlúa",
    "rosé",
    "Alcohol-free beer and a shot of vodka",
    "gelatin",
    "gelatine leaves",
  ];
  assert.deepEqual(caught("halal", foods), foods);
});

test("halal passes other meats, alcohol-free drinks, vinegar and what's labelled halal", () => {
  const foods = [
    ...NOT_PORK,
    "halal beef pepperoni",
    "halal-certified smoked beef pepperoni slices",
    "halal chorizo",
    "pepperoni (halal)",
    "chorizo, halal certified",
    "halal gelatin",
    "fish gelatin",
    "halal mirin",
    "mirin (halal)",
    "alcohol-free beer",
    "non-alcoholic red wine",
    "beer 0.0",
    "virgin mojito",
    "ginger beer",
    "root beer",
    "red wine vinegar",
    "apple cider vinegar",
    "beef stew, no wine",
    "beef stew without red wine",
    "no beer or wine",
    "vanilla extract",
    "grilled chicken",
    "hamburger",
    "shrimp",
  ];
  assert.deepEqual(caught("halal", foods), []);
});

test("a halal or kosher label covers only the food it's on", () => {
  const halal = [
    "halal chicken and bacon",
    "halal chicken with pepperoni",
    "halal beef in white wine",
    "halal chicken, ham",
    "bacon, halal chicken",
    "halal pork",
    "non-halal chorizo",
  ];
  assert.deepEqual(caught("halal", halal), halal);
  const kosher = [
    "shrimp, kosher salt",
    "kosher salt and shrimp",
    "kosher salt shrimp",
    "kosher sea salt shrimp",
    "kosher-style bacon",
    "kosher chicken with crab",
    "kosher pork",
    "not kosher shrimp",
  ];
  assert.deepEqual(caught("kosher", kosher), kosher);
});

test("kosher reports pork, shellfish and other animals that are never kosher", () => {
  const foods = [
    ...PORK,
    "squid",
    "calamari",
    "octopus",
    "lobster",
    "2 lobsters",
    "crab",
    "crabs",
    "crab cakes",
    "shrimps",
    "prawns",
    "mussels",
    "oyster sauce",
    "catfish",
    "eel",
    "eels",
    "unagi",
    "swordfish",
    "rabbit",
    "rabbit stew",
    "rabbits",
  ];
  assert.deepEqual(caught("kosher", foods), foods);
});

test("kosher passes fish with scales, plant versions and what's labelled kosher", () => {
  const foods = [
    ...NOT_PORK,
    "salmon",
    "tuna",
    "cod",
    "beef brisket",
    "red wine",
    "kosher beef pepperoni",
    "salami (kosher)",
    "kosher salt",
    "vegan shrimp",
    "plant-based crab cakes",
    "vegetarian oyster sauce",
    "oyster mushrooms",
    "crab apple jelly",
    "stew, no shellfish",
  ];
  assert.deepEqual(caught("kosher", foods), []);
});

test("meat with dairy in one meal is reported for kosher only", () => {
  assert.deepEqual(lunch("kosher", ["beef cheeseburger with cheddar"]), [
    "Lunch: 'beef cheeseburger with cheddar' (not kosher: meat with dairy)",
  ]);
  assert.deepEqual(lunch("kosher", ["150 g chicken breast", "rice", "2 tbsp butter"]), [
    "Lunch: '150 g chicken breast' with '2 tbsp butter' (not kosher: meat with dairy)",
  ]);
  for (const foods of [
    ["cheeseburger"],
    ["Philly cheesesteak"],
    ["turkey bacon", "mozzarella"],
    ["beef bacon", "cream cheese"],
    ["lamb chops", "Greek yogurt"],
    ["chicken stock", "double cream"],
    ["kosher beef", "kosher cheddar"],
    ["beef mince", "lactose-free milk"],
    ["mushroom chicken", "sour cream"],
    ["steaks", "butter"],
    ["vegan sausage", "beef", "feta"],
    ["goat curry", "ghee"],
    ["meat and cheese platter"],
    ["hot dog", "cheddar"],
  ]) {
    assert.equal(lunch("kosher", foods).length, 1, foods.join(", "));
    assert.deepEqual(lunch("halal", foods), [], foods.join(", "));
  }
  assert.equal(lunch("kosher", ["beef"], { drink: "Glass of milk" }).length, 1);
  assert.equal(lunch("kosher", ["feta"], { title: "Lamb salad" }).length, 1);
});

test("kosher passes meat or dairy on its own, and swaps for either", () => {
  for (const foods of [
    ["beef burger", "vegan cheese"],
    ["beef burger", "vegan cheddar slices", "dairy-free mayo"],
    ["chicken thighs", "coconut milk", "peanut butter"],
    ["chicken", "almond milk", "non-dairy creamer"],
    ["beef", "pareve cream cheese"],
    ["chicken", "butter beans", "butternut squash"],
    ["beef burger, no cheese"],
    ["vegan cheeseburger", "beef broth"],
    ["veggie burger", "cheddar"],
    ["Beyond burger", "cheddar"],
    ["impossible ground beef", "sour cream"],
    ["vegan sausages", "feta"],
    ["black bean burger", "gouda"],
    ["coconut bacon", "cream cheese"],
    ["cauliflower steak", "butter"],
    ["chicken-style seitan", "cheddar"],
    ["coconut meat", "yogurt"],
    ["tuna steak", "butter"],
    ["salmon", "cream cheese"],
    ["goat cheese", "eggs"],
    ["kosher gelatin", "yogurt"],
  ]) {
    assert.deepEqual(lunch("kosher", foods), [], foods.join(", "));
  }
  // The rule is about one meal, not the day.
  const [first, second] = meals(2000, 100).meals;
  const day = [
    { ...first, title: "Beef bowl", ingredients: ["beef"], recipe: [], instructions: "" },
    { ...second, title: "Yogurt bowl", ingredients: ["yogurt"], recipe: [], instructions: "" },
  ] as Meal[];
  assert.deepEqual(checkMeals(profile({ constraints: ["kosher"] }), day), []);
});

test("restaurant picks are checked the same way", () => {
  const warnings = (constraint: Constraint, name: string, modifications: string[] = []) => {
    const pick = { rank: 1, name, description: "", modifications, ingredients: [], why: "" };
    const person = profile({ constraints: [constraint] });
    return checkDiningRecommendations({ meals: [pick] }, person, 2, "").value?.warnings;
  };
  const mixed = ["not kosher: meat with dairy"];
  assert.deepEqual(warnings("kosher", "Beef burger with cheddar"), mixed);
  assert.deepEqual(warnings("kosher", "Beef burger", ["add cheddar"]), mixed);
  assert.deepEqual(warnings("kosher", "Beef burger", ["hold the cheddar"]), []);
  assert.deepEqual(warnings("halal", "Lamb shank", ["skip the glass of red wine"]), []);
  assert.deepEqual(warnings("halal", "Lamb shank", ["swap the water for champagne"]), [
    "not halal",
  ]);
});

test("the prompt says what halal and kosher rule out", () => {
  assert.match(CONSTRAINT_TEXT.halal ?? "", /no pork.*no alcohol.*cooking/);
  assert.match(CONSTRAINT_TEXT.kosher ?? "", /shellfish.*catfish.*meat or poultry with dairy/);
});
