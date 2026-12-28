import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/app.ts";
import { Planner, withCurrentWarnings } from "../src/planner.ts";
import { ValidationError } from "../src/profile.ts";
import { createServer, type ServerDeps } from "../src/server.ts";
import { aggregateIngredients } from "../src/shopping.ts";
import { Store } from "../src/store.ts";
import {
  acceptPantryMeal,
  ANY_MEAL_INSTRUCTIONS,
  checkPantryMeal,
  PANTRY_INSTRUCTIONS,
  pantryDay,
  pantryPrompt,
  parseOwnMeal,
  parsePantryRequest,
  proposePantryMeal,
  swapOwnMeal,
  undoSwap,
} from "../src/swap.ts";
import type { DayPlan, LoggedMeal, Macros, MealRef, PantryMealProposal } from "../src/types.ts";
import { profile } from "./helpers.ts";
import { estimateAsker, logged, planFor, TODAY } from "./meal-fixtures.ts";

/** 13:00 local time on TODAY. */
const NOW = new Date(2026, 11, 20, 13, 0);
const YESTERDAY = "2026-12-19";
const TOMORROW = "2026-12-21";
const LUNCH = { index: 1, title: "Lunch bowl" };

/** What a diet model might write from chicken, spinach, rice and feta, sized to the lunch bowl. */
function pantryAnswer(meal: Record<string, unknown> = {}, rest: Record<string, unknown> = {}) {
  return {
    meal: {
      slot: "Dinner",
      suggestedTime: "20:00",
      title: "Spinach and feta chicken rice",
      ingredients: [
        "150 g chicken thighs",
        "1 cup cooked rice",
        "2 handfuls spinach",
        "30 g feta",
        "1 tbsp olive oil",
      ],
      instructions: "Pan-fry the chicken, wilt the spinach and serve over rice with feta.",
      recipe: [
        "Season and pan-fry the chicken for 12 minutes.",
        "Wilt the spinach in the pan for 1 minute.",
        "Serve over the rice with the feta crumbled on top.",
      ],
      prepMinutes: 15,
      eatingMinutes: 20,
      estimatedCost: 1.2,
      drink: "Water",
      alcoholDrinks: 0,
      calories: 700,
      proteinG: 50,
      carbsG: 76,
      fatG: 22,
      ...meal,
    },
    alsoNeeds: ["1 lemon"],
    notes: "Uses the chicken, spinach and rice you have.",
    ...rest,
  };
}

function storeWith(plan: DayPlan = planFor(TODAY), overrides: Record<string, unknown> = {}) {
  const store = new Store(":memory:");
  store.saveProfile(profile(overrides));
  store.savePlan(plan);
  return store;
}

const HAVE = "- chicken thighs\nspinach, rice\nFeta; spinach\n\n";

test("a pantry request lists the ingredients once each, and needs at least one", () => {
  const req = parsePantryRequest({ date: TODAY, replaces: LUNCH, ingredients: HAVE });
  assert.deepEqual(req.have, ["chicken thighs", "spinach", "rice", "Feta"]);
  assert.deepEqual(req.replaces, LUNCH);
  assert.equal(parsePantryRequest({ date: TODAY, ingredients: ["eggs"] }).replaces, null);

  assert.throws(
    () => parsePantryRequest({ date: TODAY, ingredients: " ,\n" }),
    (e: unknown) => e instanceof ValidationError && /List the ingredients/.test(e.message),
  );
  assert.throws(
    () => parsePantryRequest({ date: "today", replaces: { index: 1 }, ingredients: "eggs" }),
    (e: unknown) =>
      e instanceof ValidationError &&
      e.problems.some((p) => /date/.test(p)) &&
      e.problems.some((p) => /title/.test(p)),
  );
  assert.throws(() => parsePantryRequest({ date: TODAY, ingredients: "x".repeat(2001) }));
});

test("the person's own meal needs a name and calories; its macros default to zero", () => {
  const own = parseOwnMeal({
    date: TODAY,
    replaces: LUNCH,
    title: " Leftover lasagne ",
    calories: "640",
    proteinG: 32,
    carbsG: "",
    ingredients: "lasagne, side salad",
  });
  assert.equal(own.title, "Leftover lasagne");
  assert.deepEqual(own.macros, { calories: 640, proteinG: 32, carbsG: 0, fatG: 0 });
  assert.deepEqual(own.ingredients, ["lasagne", "side salad"]);
  assert.throws(
    () => parseOwnMeal({ date: TODAY, title: "", proteinG: -1 }),
    (e: unknown) =>
      e instanceof ValidationError &&
      e.problems.some((p) => /name/.test(p)) &&
      e.problems.some((p) => /calories/.test(p)) &&
      e.problems.some((p) => /protein/.test(p)),
  );
});

test("a pantry meal is aimed at the meal it replaces, keeps its slot and time, and uses what they have", () => {
  const store = storeWith();
  const planner = new Planner(estimateAsker(() => ({})).asker, store, () => NOW);
  const req = parsePantryRequest({ date: TODAY, replaces: LUNCH, ingredients: HAVE });
  const day = pantryDay(planner, store, req, NOW);
  const lunch = planFor(TODAY).meals.meals[1]!;
  assert.deepEqual(day.aim, {
    calories: lunch.calories,
    proteinG: lunch.proteinG,
    carbsG: lunch.carbsG,
    fatG: lunch.fatG,
  });
  assert.equal(day.limits.maxDrinks, 0);
  const prompt = JSON.parse(pantryPrompt(day)) as {
    meal: { haveIngredients: string[]; slot: string; suggestedTime: string };
  };
  assert.deepEqual(prompt.meal.haveIngredients, req.have);
  assert.equal(prompt.meal.slot, "Lunch");
  assert.equal(prompt.meal.suggestedTime, "12:30");

  const good = checkPantryMeal(pantryAnswer(), day);
  assert.deepEqual(good.problems, []);
  assert.equal(good.value?.meal.slot, "Lunch", "the planned meal's slot is kept");
  assert.equal(good.value?.meal.suggestedTime, "12:30", "and its time");
  assert.deepEqual(good.value?.alsoNeeds, ["1 lemon"]);

  const unrelated = checkPantryMeal(
    pantryAnswer({ ingredients: ["2 slices bread", "1 tbsp jam"] }),
    day,
  );
  assert.ok(unrelated.problems.some((p) => /uses none of the user's ingredients/.test(p)));
  const boozy = checkPantryMeal(pantryAnswer({ alcoholDrinks: 1 }), day);
  assert.ok(boozy.problems.some((p) => /no alcohol/i.test(p)));
});

test("both kinds of meal request carry the medical notes, and what kidney disease means", () => {
  for (const [medicalNotes, kidney] of [
    ["Dr. Example: keep protein to 48 g/day, CKD 4", true],
    ["warfarin: same amount of greens every day", false],
  ] as const) {
    const store = storeWith(planFor(TODAY), { medicalNotes });
    const planner = new Planner(estimateAsker(() => ({})).asker, store, () => NOW);
    for (const kind of ["pantry", "coach"] as const) {
      const req = parsePantryRequest({ date: TODAY, replaces: LUNCH, ingredients: HAVE });
      const day = pantryDay(planner, store, { ...req, kind }, NOW);
      const { hardRules } = JSON.parse(pantryPrompt(day)) as { hardRules: Record<string, unknown> };
      assert.equal(hardRules.medicalNotes, medicalNotes, kind);
      assert.equal("kidneyDisease" in hardRules, kidney, kind);
    }
  }
  for (const text of [PANTRY_INSTRUCTIONS, ANY_MEAL_INSTRUCTIONS]) {
    assert.match(text, /hardRules\.medicalNotes.*in any form\. Infer from it what you can/);
  }
});

test("a pantry meal that breaks an allergy is sent back to the model", () => {
  const store = storeWith(planFor(TODAY), { allergies: "feta" });
  const planner = new Planner(estimateAsker(() => ({})).asker, store, () => NOW);
  const req = parsePantryRequest({ date: TODAY, replaces: LUNCH, ingredients: HAVE });
  const checked = checkPantryMeal(pantryAnswer(), pantryDay(planner, store, req, NOW));
  assert.ok(checked.problems.some((p) => /breaks the user's rules/.test(p) && /feta/.test(p)));
});

test("a pantry meal is checked against food-group allergies", () => {
  const store = storeWith(planFor(TODAY), { allergies: "eggs and dairy" });
  const planner = new Planner(estimateAsker(() => ({})).asker, store, () => NOW);
  const req = parsePantryRequest({ date: TODAY, replaces: LUNCH, ingredients: HAVE });
  const checked = checkPantryMeal(pantryAnswer(), pantryDay(planner, store, req, NOW));
  assert.ok(checked.problems.some((p) => /feta/.test(p) && /allergy: dairy/.test(p)));
});

test("a pantry meal is checked against an allergy written with extra words", () => {
  const store = storeWith(planFor(TODAY), { allergies: "allergic to peanuts or feta" });
  const planner = new Planner(estimateAsker(() => ({})).asker, store, () => NOW);
  const req = parsePantryRequest({ date: TODAY, replaces: LUNCH, ingredients: HAVE });
  const checked = checkPantryMeal(pantryAnswer(), pantryDay(planner, store, req, NOW));
  assert.ok(checked.problems.some((p) => /breaks the user's rules/.test(p) && /feta/.test(p)));
});

/** A meal with no dairy or nuts in it, so only what it also needs can break a rule. */
const PLAIN = {
  title: "Chicken and spinach rice",
  ingredients: ["150 g chicken thighs", "1 cup cooked rice", "2 handfuls spinach"],
  instructions: "Pan-fry the chicken, wilt the spinach and serve over the rice.",
  recipe: ["Pan-fry the chicken for 12 minutes.", "Wilt the spinach and serve over the rice."],
};

test("what a pantry meal also needs is checked against allergies, constraints and diet style", () => {
  const cases: [Record<string, unknown>, item: string, label: string][] = [
    [{ allergies: "peanuts" }, "2 tbsp peanut butter", "allergy: peanuts"],
    [{ constraints: ["dairy_free"] }, "50 g parmesan cheese", "dairy"],
    [{ dietStyle: "pescatarian" }, "50 g bacon", "not pescatarian"],
  ];
  for (const [rules, item, label] of cases) {
    const store = storeWith(planFor(TODAY), rules);
    const planner = new Planner(estimateAsker(() => ({})).asker, store, () => NOW);
    const req = parsePantryRequest({ date: TODAY, replaces: LUNCH, ingredients: HAVE });
    const day = pantryDay(planner, store, req, NOW);
    const about = (alsoNeeds: string[]) =>
      checkPantryMeal(pantryAnswer(PLAIN, { alsoNeeds }), day).problems.filter((p) =>
        p.includes("alsoNeeds"),
      );
    assert.deepEqual(about(["1 lemon", item]), [
      `breaks the user's rules: Lunch: '${item}' (${label}). Replace it in alsoNeeds.`,
    ]);
    assert.deepEqual(about(["1 lemon"]), []);
  }
});

test("a rule break left in what a pantry meal needs is a warning on the proposal and the day", async () => {
  const store = storeWith(planFor(TODAY), { constraints: ["dairy_free"] });
  const { asker, calls } = estimateAsker(() =>
    pantryAnswer(PLAIN, { alsoNeeds: ["50 g parmesan cheese", "1 lemon"] }),
  );
  const planner = new Planner(asker, store, () => NOW);
  const req = parsePantryRequest({ date: TODAY, replaces: LUNCH, ingredients: HAVE });
  const proposal = await proposePantryMeal(planner, store, req, NOW);
  const warning = "Lunch: '50 g parmesan cheese' (dairy)";
  assert.equal(calls.length, 2);
  assert.match(String(calls[1]!.messages.at(-1)!.content), /parmesan cheese' \(dairy\)/);
  assert.deepEqual(proposal.warnings, [warning]);
  assert.deepEqual(proposal.issues, [], "it isn't repeated under the time limits");

  const added = acceptPantryMeal(planner, store, proposal.id, NOW);
  assert.deepEqual(added.meals.warnings, [warning]);
  const allergic = profile({ allergies: "lemon" });
  assert.deepEqual(
    withCurrentWarnings(added, allergic, TODAY)?.meals.warnings,
    ["Lunch: '1 lemon' (allergy: lemon)"],
    "a saved day follows the profile as it is now",
  );
  const undone = undoSwap(planner, store, TODAY, { index: 1, title: PLAIN.title }, NOW);
  assert.deepEqual(undone.meals.warnings, []);
});

test("swapping a meal keeps the warnings about the day's grocery list", () => {
  const day = planFor(TODAY);
  const groceryList = ["rice", "peanut butter"];
  const store = storeWith(
    { ...day, meals: { ...day.meals, groceryList } },
    { allergies: "peanut" },
  );
  const planner = new Planner(estimateAsker(() => ({})).asker, store, () => NOW);
  const own = parseOwnMeal({ date: TODAY, replaces: LUNCH, title: "Soup", calories: 400 });
  assert.deepEqual(swapOwnMeal(planner, store, own, NOW).meals.warnings, [
    "Grocery list: 'peanut butter' (allergy: peanut)",
  ]);
});

test("a pantry meal with an allergen or alcohol never beats a safe one with more problems", async () => {
  const safe = pantryAnswer({ ingredients: ["2 slices bread"], recipe: [], instructions: "" });
  for (const unsafe of [
    pantryAnswer({ ingredients: ["150 g chicken thighs", "peanut sauce"] }),
    pantryAnswer({ alcoholDrinks: 1 }),
    pantryAnswer({}, { alsoNeeds: ["2 tbsp peanut butter"] }),
  ]) {
    const store = storeWith(planFor(TODAY), { allergies: "peanut" });
    const { asker, calls } = estimateAsker((attempt) => (attempt === 1 ? unsafe : safe));
    const planner = new Planner(asker, store, () => NOW);
    const req = parsePantryRequest({ date: TODAY, replaces: LUNCH, ingredients: HAVE });
    const proposal = await proposePantryMeal(planner, store, req, NOW);
    assert.equal(calls.length, 2);
    assert.deepEqual(proposal.meal.ingredients, ["2 slices bread"]);
    assert.deepEqual(proposal.warnings, []);
  }
});

test("an extra pantry meal on a full day is aimed at a small snack and says so", () => {
  const store = storeWith();
  const planner = new Planner(estimateAsker(() => ({})).asker, store, () => NOW);
  const req = parsePantryRequest({ date: TODAY, ingredients: "apple, peanut butter" });
  const day = pantryDay(planner, store, req, NOW);
  assert.equal(day.target, null);
  assert.equal(day.aim.calories, 200);
  assert.equal(
    day.note,
    "The day's meals already reach 2100 of its 2100 kcal, so this extra is aimed at a 200 kcal snack and puts the day over its target.",
  );
});

/** Protein, carbs and fat come to the calories, give or take rounding to whole grams. */
function assertMacrosFit(aim: Macros) {
  const energy = 4 * aim.proteinG + 4 * aim.carbsG + 9 * aim.fatG;
  assert.ok(
    Math.abs(energy - aim.calories) <= 9,
    `${energy} kcal of macros in ${aim.calories} kcal`,
  );
}

/** Today as an extra pantry meal sees it: `target` kcal, three 700 kcal meals, and `logs`. */
function extraDay(
  target: number,
  logs: Record<string, unknown>[],
  proteinG = 150,
  overrides: Record<string, unknown> = {},
) {
  const plan = planFor(TODAY);
  plan.meals.targets = { ...plan.meals.targets, calories: target, proteinG };
  const store = storeWith(plan, overrides);
  for (const log of logs) store.saveMealLog(logged(log));
  const planner = new Planner(estimateAsker(() => ({})).asker, store, () => NOW);
  const req = parsePantryRequest({ date: TODAY, ingredients: "apple, peanut butter" });
  return pantryDay(planner, store, req, NOW);
}

test("an extra pantry meal is aimed at what logged and still-planned meals leave", () => {
  const soup = { title: "Soup", calories: 100, proteinG: 5, carbsG: 12, fatG: 3 };
  const day = extraDay(2100, [{ ...soup, replaces: { slot: "Lunch", title: "Lunch bowl" } }]);
  const { targets, meals } = day.plan.meals;
  const left = (key: "calories" | "proteinG" | "carbsG" | "fatG") =>
    targets[key] - soup[key] - meals[0]![key] - meals[2]![key];
  assert.equal(day.aim.calories, 600);
  assert.equal(day.aim.proteinG, left("proteinG"));
  // What's left adds up to 606 kcal, so carbs and fat may move a gram to fit the 600.
  assert.ok(Math.abs(day.aim.carbsG - left("carbsG")) <= 1);
  assert.ok(Math.abs(day.aim.fatG - left("fatG")) <= 1);
  assertMacrosFit(day.aim);
  assert.equal(day.note, "", "the day isn't full");

  const unlogged = extraDay(2800, []);
  assert.equal(unlogged.aim.calories, 700, "with nothing logged, the planned meals count");
  assert.equal(unlogged.note, "");
});

test("an extra pantry meal after logging past the target is a small snack, with the day's real numbers", () => {
  // A 200 kcal snack with as much protein as fits beside its least carbs and fat.
  const snack = { calories: 200, proteinG: 19, carbsG: 15, fatG: 7 };
  // 900 kcal on top of the 2100 planned, with little protein: 200 kcal can't hold what's missing.
  const over = extraDay(2800, [{ calories: 900, proteinG: 0, carbsG: 0, fatG: 0 }], 250);
  assert.deepEqual(over.aim, snack);
  assert.match(over.note, /3000 of the day's 2800 kcal/);
  assert.match(over.note, /200 kcal snack and puts the day further over its target/);

  const lunch = { slot: "Lunch", title: "Lunch bowl" };
  const nearly = extraDay(2100, [{ calories: 600, replaces: lunch }]);
  assert.equal(nearly.aim.calories, 200);
  assert.match(nearly.note, /2000 of the day's 2100 kcal/);
  assert.match(nearly.note, /puts the day over its target/);
  const prompt = JSON.parse(pantryPrompt(nearly)) as { meal: { aim: unknown; note: string } };
  assert.deepEqual(prompt.meal.aim, nearly.aim);
  assert.equal(prompt.meal.note, nearly.note);
});

test("an extra pantry meal's macros add up to its calories on a day with logged meals", () => {
  const lunch = { slot: "Lunch", title: "Lunch bowl" };
  const burger = { title: "Burger", calories: 500, proteinG: 25, carbsG: 30, fatG: 30 };
  const greasy = extraDay(2100, [{ ...burger, replaces: lunch }]);
  assert.equal(greasy.aim.calories, 200);
  assertMacrosFit(greasy.aim);

  // Plenty of calories left, but every macro already eaten.
  const heavy = { calories: 900, proteinG: 150, carbsG: 200, fatG: 60 };
  const roomy = extraDay(3500, [heavy]);
  assert.equal(roomy.aim.calories, 500);
  assertMacrosFit(roomy.aim);

  const past = extraDay(2100, [{ calories: 800 }]);
  assert.equal(past.aim.calories, 200);
  assertMacrosFit(past.aim);
});

test("an extra pantry meal on keto gets no more carbs than the day has left", () => {
  const day = extraDay(2800, [{ calories: 300, proteinG: 20, carbsG: 78, fatG: 10 }], 180, {
    dietStyle: "keto",
  });
  const { targets, meals } = day.plan.meals;
  const carbsLeft = targets.carbsG - 78 - meals.reduce((sum, meal) => sum + meal.carbsG, 0);
  assert.ok(carbsLeft < 15, "less than a usual snack's carbs");
  assert.ok(day.aim.carbsG <= Math.max(0, carbsLeft));
  // The plan's targets aren't keto ones, so the day uses the profile's own.
  assert.equal(day.aim.calories, targets.calories - 300 - 3 * 700);
  assertMacrosFit(day.aim);
});

test("an extra pantry meal during pregnancy isn't held to keto", () => {
  const day = extraDay(2800, [{ calories: 300, proteinG: 20, carbsG: 78, fatG: 10 }], 180, {
    dietStyle: "keto",
    conditions: ["pregnancy"],
  });
  assert.ok(day.aim.carbsG >= 15, "a usual snack's carbs");
  assertMacrosFit(day.aim);
  const { hardRules } = JSON.parse(pantryPrompt(day)) as { hardRules: Record<string, unknown> };
  assert.equal(hardRules.dietStyle, "omnivore");
  assert.ok("ketoOff" in hardRules);
  assert.match(String(hardRules.pregnancyFoodSafety), /deli and luncheon meats/);
});

test("a planned meal replaced by a logged one leaves its cooking time to an extra pantry meal", () => {
  const store = storeWith(
    planFor(TODAY, () => ({ prepMinutes: 20 })),
    { cookingMinutes: 60 },
  );
  const planner = new Planner(estimateAsker(() => ({})).asker, store, () => NOW);
  const req = parsePantryRequest({ date: TODAY, ingredients: "apple, peanut butter" });
  const cooking = () => pantryDay(planner, store, req, NOW).limits.cookingMinutes;
  assert.equal(cooking(), 10, "three 20 minute meals use it all, so the extra gets the minimum");
  store.saveMealLog(logged({ title: "Pretzel" }));
  assert.equal(cooking(), 10, "a logged extra replaces nothing");
  store.saveMealLog(logged({ replaces: { slot: "Lunch", title: "Lunch bowl" } }));
  assert.equal(cooking(), 20, "lunch was never cooked");
});

test("a planned meal replaced by a logged one leaves its cooking time to a pantry meal replacing another", () => {
  const store = storeWith(
    planFor(TODAY, () => ({ prepMinutes: 20 })),
    { cookingMinutes: 60 },
  );
  const planner = new Planner(estimateAsker(() => ({})).asker, store, () => NOW);
  const req = parsePantryRequest({
    date: TODAY,
    replaces: { index: 2, title: "Dinner bowl" },
    ingredients: HAVE,
  });
  const cooking = () => pantryDay(planner, store, req, NOW).limits.cookingMinutes;
  assert.equal(cooking(), 20, "with nothing logged, breakfast and lunch are still cooked");
  store.saveMealLog(logged({ title: "Pretzel" }));
  assert.equal(cooking(), 20, "a logged extra replaces nothing");
  store.saveMealLog(logged({ replaces: { slot: "Lunch", title: "Lunch bowl" } }));
  assert.equal(cooking(), 40, "lunch was never cooked");
});

test("a pantry meal's shopping list is only what it also needs", () => {
  const plan = planFor(TODAY);
  plan.meals.meals[1] = {
    ...plan.meals.meals[1]!,
    ingredients: ["150 g chicken thighs", "1 cup cooked rice"],
    swap: {
      kind: "pantry",
      at: NOW.toISOString(),
      original: null,
      model: "Diet model",
      have: ["chicken thighs", "rice"],
      alsoNeeds: ["1 lemon"],
    },
  };
  const names = aggregateIngredients([plan]).map((item) => item.name);
  assert.ok(names.includes("lemon"));
  assert.ok(!names.includes("chicken thigh"), "what they have isn't bought again");
});

// ---------- Through the API ----------

async function serve(deps: Omit<ServerDeps, "publicDir" | "app">) {
  const server = createServer({
    app: { status: async () => [] },
    publicDir: path.join(ROOT, "public"),
    now: () => NOW,
    log: () => {},
    ...deps,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, url: string, body?: unknown) => {
    const res = await fetch(base + url, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { call, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const todayOf = (body: Record<string, unknown>, date = TODAY) =>
  (body.plans as Record<string, DayPlan>)[date]!;

test("the person's own meal takes the planned meal's place, counts in the day, and can be undone", async () => {
  const plan = planFor(TODAY);
  const store = storeWith(plan);
  const { asker, calls } = estimateAsker(() => ({}));
  const { call, close } = await serve({ store, planner: new Planner(asker, store, () => NOW) });
  try {
    const swapped = await call("POST", "/api/meals/swap", {
      date: TODAY,
      replaces: LUNCH,
      title: "Leftover lasagne",
      calories: 900,
      proteinG: 40,
      carbsG: 90,
      fatG: 40,
      ingredients: "lasagne",
    });
    assert.equal(swapped.status, 200);
    assert.equal(calls.length, 0, "no model is asked");
    const lunch = todayOf(swapped.body).meals.meals[1]!;
    assert.equal(lunch.title, "Leftover lasagne");
    assert.equal(lunch.slot, "Lunch");
    assert.equal(lunch.suggestedTime, "12:30");
    assert.equal(lunch.swap?.kind, "own");
    assert.deepEqual(lunch.swap?.original, plan.meals.meals[1]);
    const intake = (swapped.body.intake as Record<string, { totals: { calories: number } }>)[
      TODAY
    ]!;
    assert.equal(intake.totals.calories, 700 + 900 + 700);

    // Swapping again keeps the coach's meal to go back to.
    const again = await call("POST", "/api/meals/swap", {
      date: TODAY,
      replaces: { index: 1, title: "Leftover lasagne" },
      title: "Tuna sandwich",
      calories: 450,
    });
    assert.deepEqual(todayOf(again.body).meals.meals[1]!.swap?.original, plan.meals.meals[1]);

    const undone = await call(
      "DELETE",
      `/api/meals/swap?date=${TODAY}&index=1&title=${encodeURIComponent("Tuna sandwich")}`,
    );
    assert.equal(undone.status, 200);
    assert.deepEqual(todayOf(undone.body).meals.meals, plan.meals.meals);
    assert.deepEqual(store.plan(TODAY)?.meals.meals, plan.meals.meals);
  } finally {
    await close();
  }
});

test("an extra meal of the person's own is added to the day and removed by undoing it", async () => {
  const store = storeWith();
  const { asker } = estimateAsker(() => ({}));
  const { call, close } = await serve({ store, planner: new Planner(asker, store, () => NOW) });
  try {
    const added = await call("POST", "/api/meals/swap", {
      date: TODAY,
      title: "Protein shake",
      calories: 200,
      proteinG: 30,
    });
    assert.equal(added.status, 200);
    const meals = todayOf(added.body).meals.meals;
    assert.equal(meals.length, 4);
    const shake = meals.findIndex((meal) => meal.title === "Protein shake");
    assert.equal(meals[shake]!.slot, "Extra");
    assert.equal(meals[shake]!.swap?.original, null);
    const removed = await call(
      "DELETE",
      `/api/meals/swap?date=${TODAY}&index=${shake}&title=Protein%20shake`,
    );
    assert.equal(todayOf(removed.body).meals.meals.length, 3);
  } finally {
    await close();
  }
});

test("a swap is refused for a past day, a stale meal, a meal already logged over, or the coach's own meal", async () => {
  const store = storeWith();
  store.savePlan(planFor(YESTERDAY));
  const { asker } = estimateAsker(() => ({}));
  const { call, close } = await serve({ store, planner: new Planner(asker, store, () => NOW) });
  const own = { title: "Toast", calories: 300 };
  try {
    const past = await call("POST", "/api/meals/swap", {
      ...own,
      date: YESTERDAY,
      replaces: LUNCH,
    });
    assert.equal(past.status, 409);
    assert.match(String(past.body.error), /today's and later/);

    const noPlan = await call("POST", "/api/meals/swap", { ...own, date: TOMORROW });
    assert.equal(noPlan.status, 409);
    assert.match(String(noPlan.body.error), /no plan/);

    const stale = await call("POST", "/api/meals/swap", {
      ...own,
      date: TODAY,
      replaces: { index: 1, title: "Something else" },
    });
    assert.equal(stale.status, 409);
    assert.match(String(stale.body.error), /changed/);

    const noCalories = await call("POST", "/api/meals/swap", { title: "Toast", date: TODAY });
    assert.equal(noCalories.status, 400);

    const notSwapped = await call(
      "DELETE",
      `/api/meals/swap?date=${TODAY}&index=1&title=Lunch%20bowl`,
    );
    assert.equal(notSwapped.status, 409);
    assert.match(String(notSwapped.body.error), /nothing to undo/);

    await call("POST", "/api/meal-log", {
      date: TODAY,
      title: "Pizza",
      calories: 900,
      proteinG: 35,
      carbsG: 100,
      fatG: 40,
      replaces: { slot: "Lunch", title: "Lunch bowl" },
      source: "description",
      model: "Fake",
    });
    const loggedOver = await call("POST", "/api/meals/swap", {
      ...own,
      date: TODAY,
      replaces: LUNCH,
    });
    assert.equal(loggedOver.status, 409);
    assert.match(String(loggedOver.body.error), /logged what you ate instead of Lunch bowl/);
  } finally {
    await close();
  }
});

test("a pantry meal is previewed, saved only when added, and refused once the day has changed", async () => {
  const plan = planFor(TODAY);
  const store = storeWith(plan);
  const { asker, calls } = estimateAsker(() => pantryAnswer());
  const { call, close } = await serve({ store, planner: new Planner(asker, store, () => NOW) });
  try {
    const previewed = await call("POST", "/api/meals/pantry", {
      date: TODAY,
      replaces: LUNCH,
      ingredients: HAVE,
    });
    assert.equal(previewed.status, 200);
    const proposal = previewed.body as unknown as PantryMealProposal;
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.options.task, "diet-pantry");
    assert.match(String(calls[0]!.messages[0]!.content), /chicken thighs/);
    assert.equal(proposal.meal.title, "Spinach and feta chicken rice");
    assert.equal(proposal.meal.slot, "Lunch");
    assert.deepEqual(proposal.replaces, { ...LUNCH, slot: "Lunch" });
    assert.deepEqual(proposal.alsoNeeds, ["1 lemon"]);
    assert.deepEqual(store.plan(TODAY), plan, "a preview saves nothing");

    assert.equal((await call("POST", "/api/meals/pantry/accept", { id: "nope" })).status, 409);
    const added = await call("POST", "/api/meals/pantry/accept", { id: proposal.id });
    assert.equal(added.status, 200);
    const lunch = todayOf(added.body).meals.meals[1]!;
    assert.equal(lunch.title, "Spinach and feta chicken rice");
    assert.equal(lunch.swap?.kind, "pantry");
    assert.equal(lunch.swap?.model, "Vision model");
    assert.deepEqual(lunch.swap?.have, ["chicken thighs", "spinach", "rice", "Feta"]);
    assert.deepEqual(lunch.swap?.original, plan.meals.meals[1]);

    // A second meal for dinner, then the day changes before it's added.
    const dinner = await call("POST", "/api/meals/pantry", {
      date: TODAY,
      replaces: { index: 2, title: "Dinner bowl" },
      ingredients: "chicken, rice, spinach",
    });
    const { id } = dinner.body as { id: string };
    await call("POST", "/api/meals/swap", { date: TODAY, title: "Snack bar", calories: 200 });
    const stale = await call("POST", "/api/meals/pantry/accept", { id });
    assert.equal(stale.status, 409);
    assert.match(String(stale.body.error), /changed/);

    const discarded = await call("DELETE", `/api/meals/pantry?id=${id}`);
    assert.deepEqual(discarded.body, { discarded: false }, "a refused meal is already gone");
  } finally {
    await close();
  }
});

/**
 * Today with a logged soup and a pantry meal asked for. `during` runs while the model is writing
 * it, and `accept` adds it to the day.
 */
async function pantryWithSoup(replaces: MealRef | null, during: (store: Store) => void = () => {}) {
  const store = storeWith();
  const soup = store.saveMealLog(logged({ title: "Soup", calories: 300 }));
  const correct = (changes: Partial<LoggedMeal>) =>
    assert.ok(store.replaceMealLog({ ...soup, ...changes }));
  const { asker } = estimateAsker(() => {
    during(store);
    return pantryAnswer();
  });
  const planner = new Planner(asker, store, () => NOW);
  const req = parsePantryRequest({ date: TODAY, replaces, ingredients: HAVE });
  const { id } = await proposePantryMeal(planner, store, req, NOW);
  return { store, correct, accept: () => acceptPantryMeal(planner, store, id, NOW) };
}

const correctSoup = (store: Store) => {
  const soup = store.mealLogs(TODAY)[0]!;
  assert.ok(store.replaceMealLog({ ...soup, calories: 900 }));
};
const REFUSED = { name: "SwapError", message: /changed.*corrected/ };

test("an extra pantry meal is refused once a logged meal's numbers were corrected", async () => {
  for (const changes of [{ calories: 900 }, { proteinG: 5 }, { carbsG: 5 }, { fatG: 40 }]) {
    const { store, correct, accept } = await pantryWithSoup(null);
    correct(changes);
    assert.throws(accept, REFUSED, JSON.stringify(changes));
    assert.equal(store.plan(TODAY)!.meals.meals.length, 3, "nothing was added");
  }
});

test("an extra pantry meal is refused when a logged meal was corrected while it was being written", async () => {
  const { accept } = await pantryWithSoup(null, correctSoup);
  assert.throws(accept, REFUSED);
});

test("a pantry meal is refused when a meal was logged while it was being written", async () => {
  for (const replaces of [null, LUNCH]) {
    const { accept } = await pantryWithSoup(replaces, (store) =>
      store.saveMealLog(logged({ title: "Pretzel" })),
    );
    assert.throws(accept, REFUSED);
  }
});

test("an extra pantry meal is still added after a logged meal is only renamed", async () => {
  const { correct, accept } = await pantryWithSoup(null);
  correct({ title: "Tomato soup" });
  assert.equal(accept().meals.meals.length, 4);
});

test("a pantry meal replacing a planned one is still added after a logged meal's numbers change", async () => {
  const before = await pantryWithSoup(LUNCH);
  before.correct({ calories: 900, proteinG: 5 });
  assert.equal(before.accept().meals.meals[1]!.swap?.kind, "pantry");

  const during = await pantryWithSoup(LUNCH, correctSoup);
  assert.equal(during.accept().meals.meals[1]!.swap?.kind, "pantry");
});
