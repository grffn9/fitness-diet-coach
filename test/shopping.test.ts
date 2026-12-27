import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { Planner } from "../src/planner.ts";
import {
  aggregateIngredients,
  buildShoppingList,
  checkGroceryList,
  parseIngredient,
  planWarnings,
} from "../src/shopping.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import type { DayPlan, Meal, ShoppingList } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

const START = "2026-12-20";
const LUNCH = ["200 g lentils", "2 eggs", "1/2 cup cooked rice"];

/** A day plan whose lunch has `lunch` for ingredients and whose other meals use the defaults. */
function dayPlan(date: string, lunch = LUNCH): DayPlan {
  const diet = meals(2500, 150, lunch);
  return {
    date,
    createdAt: `${date}T20:00:00Z`,
    split: { id: "ppl", label: "PPL", rotation: ["push"], why: "" },
    flags: [],
    workout: { ...WORKOUT },
    meals: {
      ...diet,
      targets: { calories: 2500, proteinG: 150, carbsG: 300, fatG: 70, why: [] },
      warnings: [],
    },
    models: { exercise: "fake", diet: "fake" },
  } as unknown as DayPlan;
}

const week = (lunch?: string[]) =>
  Array.from({ length: 7 }, (_, i) => dayPlan(`2026-12-${20 + i}`, lunch));

test("parseIngredient reads quantities, fractions and converts units", () => {
  assert.deepEqual(parseIngredient("80 g rolled oats"), {
    name: "rolled oats",
    unit: "g",
    quantity: 80,
  });
  assert.deepEqual(parseIngredient("1.5 kg Potatoes"), {
    name: "potatoes",
    unit: "g",
    quantity: 1500,
  });
  assert.deepEqual(parseIngredient("1 1/2 cups rice"), {
    name: "rice",
    unit: "cup",
    quantity: 1.5,
  });
  assert.deepEqual(parseIngredient("½ tsp salt"), { name: "salt", unit: "tsp", quantity: 0.5 });
  assert.deepEqual(parseIngredient("2 eggs"), { name: "eggs", unit: "", quantity: 2 });
  assert.deepEqual(parseIngredient("2-3 cloves garlic, minced"), {
    name: "cloves garlic",
    unit: "",
    quantity: 3,
  });
  assert.deepEqual(parseIngredient("200ml soy milk (unsweetened)"), {
    name: "soy milk",
    unit: "ml",
    quantity: 200,
  });
  assert.deepEqual(parseIngredient("black pepper to taste"), {
    name: "black pepper",
    unit: "",
    quantity: null,
  });
  assert.equal(parseIngredient("  "), null);
});

test("aggregation sums quantities across the week and merges plurals", () => {
  const items = aggregateIngredients(week());
  const find = (name: string, unit: string) =>
    items.find((i) => i.name === name && i.unit === unit);
  // 150 g in breakfast and dinner, every day.
  assert.equal(find("chicken breast", "g")?.quantity, 150 * 2 * 7);
  assert.equal(find("chicken breast", "g")?.amount, "2.1 kg");
  assert.equal(find("chicken breast", "g")?.uses, 14);
  assert.equal(find("lentil", "g")?.quantity, 200 * 7);
  assert.equal(find("egg", "")?.amount, "14");
  // "cooked rice" cups from breakfast/dinner (1 cup x 14) plus lunch (1/2 cup x 7).
  assert.equal(find("cooked rice", "cup")?.quantity, 14 + 3.5);
  // Same name in a different unit stays on its own line.
  const mixed = aggregateIngredients([dayPlan(START, ["100 g oats", "1 cup oats"])]);
  assert.equal(mixed.filter((i) => i.name === "oat").length, 2);
});

test("parseIngredient keeps a food's name when its description has commas", () => {
  const name = (text: string) => parseIngredient(text)?.name;
  assert.deepEqual(parseIngredient("150 g boneless, skinless chicken breast"), {
    name: "boneless skinless chicken breast",
    unit: "g",
    quantity: 150,
  });
  assert.deepEqual(parseIngredient("1 large, ripe avocado"), {
    name: "large ripe avocado",
    unit: "",
    quantity: 1,
  });
  assert.equal(name("200 g peeled, deveined shrimp"), "peeled deveined shrimp");
  assert.equal(name("1 cup low-fat, sugar-free, plain yogurt"), "low-fat sugar-free plain yogurt");
  assert.equal(name("1 cup low fat, sugar free yogurt"), "low fat sugar free yogurt");
  assert.equal(name("1 large (about 200 g), ripe mango, diced"), "large ripe mango");
});

test("parseIngredient leaves out preparation notes after the food", () => {
  const name = (text: string) => parseIngredient(text)?.name;
  assert.equal(name("1 clove garlic, minced"), "clove garlic");
  assert.equal(name("150 g chicken breast, boneless, skinless"), "chicken breast");
  assert.equal(
    name("150 g boneless, skinless chicken breast, sliced"),
    name("boneless skinless chicken breast"),
  );
  assert.equal(name("1 tbsp flaxseed, ground"), "flaxseed");
  assert.equal(name("salt, to taste"), "salt");
  // Words that can describe a food but are the food here.
  assert.equal(name("50 g brown sugar, packed"), "brown sugar");
  assert.equal(name("1 medium orange, peeled"), "medium orange");
});

test("parseIngredient reads thousands separators and fluid ounces", () => {
  assert.deepEqual(parseIngredient("1,000 g rice"), { name: "rice", unit: "g", quantity: 1000 });
  assert.equal(parseIngredient("1,000g rice")?.quantity, 1000);
  assert.equal(parseIngredient("1,000-1,200 g potatoes")?.quantity, 1200);
  for (const text of ["8 fl oz milk", "8 fl. oz. milk", "8 fluid ounces of milk"]) {
    const milk = parseIngredient(text);
    assert.deepEqual([milk?.name, milk?.unit], ["milk", "ml"], text);
    assert.equal(Math.round(milk?.quantity ?? 0), 237, text);
  }
  const [milk] = aggregateIngredients([dayPlan(START, ["8 fl oz milk", "100 ml milk"])]).filter(
    (i) => i.name === "milk",
  );
  assert.equal(milk?.amount, "336.6 ml");
});

test("singular and plural names share a line", () => {
  for (const [one, many] of [
    ["tomato", "tomatoes"],
    ["strawberry", "strawberries"],
    ["peach", "peaches"],
    ["radish", "radishes"],
    ["bay leaf", "bay leaves"],
    ["cookie", "cookies"],
    ["olive", "olives"],
    ["quiche", "quiches"],
  ] as const) {
    const items = aggregateIngredients([dayPlan(START, [`1 ${one}`, `2 ${many}`])]);
    assert.deepEqual(
      items.filter((i) => i.unit === "").map((i) => [i.name, i.amount]),
      [[one, "3"]],
    );
  }
});

test("a list only covers the requested days and notes days without a plan", () => {
  const list = buildShoppingList(profile(), week().slice(0, 5), START, 7);
  assert.deepEqual(
    list.plannedDates,
    week()
      .slice(0, 5)
      .map((p) => p.date),
  );
  assert.ok(list.warnings.some((w) => /2 of 7 days have no plan/.test(w)));
  const outside = buildShoppingList(profile(), week(), "2027-01-10", 7);
  assert.equal(outside.items.length, 0);
});

test("budget is compared with the profile's food budget over the days", () => {
  const within = buildShoppingList(
    profile({ foodBudgetAmount: 100, foodBudgetPeriod: "weekly" }),
    week(),
    START,
  );
  assert.equal(within.estimatedCost, 3.5 * 3 * 7);
  assert.equal(within.budget, 100);
  assert.equal(within.withinBudget, true);
  assert.deepEqual(within.warnings, []);

  const over = buildShoppingList(
    profile({ foodBudgetAmount: 10, foodBudgetPeriod: "daily" }),
    week(),
    START,
  );
  assert.equal(over.budget, 70);
  assert.equal(over.withinBudget, false);
  assert.ok(over.warnings.some((w) => /over your food budget/.test(w)));

  const none = buildShoppingList(profile(), week(), START);
  assert.equal(none.budget, null);
  assert.equal(none.withinBudget, null);

  const unknownCost = week();
  unknownCost[0]!.meals.meals[0]!.estimatedCost = null;
  const noEstimate = buildShoppingList(
    profile({ foodBudgetAmount: 100, foodBudgetPeriod: "weekly" }),
    unknownCost,
    START,
  );
  assert.equal(noEstimate.estimatedCost, null);
  assert.equal(noEstimate.withinBudget, null);
});

test("ingredients that break the user's diet are flagged", () => {
  const vegan = profile({ dietStyle: "vegan", constraints: ["gluten_free"], allergies: "lentil" });
  const list = buildShoppingList(vegan, week(["200 g lentils", "100 g whole wheat bread"]), START);
  const flagged = (name: string) => list.items.find((i) => i.name === name)?.flags ?? [];
  assert.ok(flagged("chicken breast").length > 0);
  assert.ok(flagged("whole wheat bread").some((f) => /gluten/.test(f)));
  assert.ok(flagged("lentil").some((f) => /allergy: lentil/.test(f)));
  assert.deepEqual(flagged("cooked rice"), []);
  assert.ok(list.warnings.length > 0);

  const nuts = buildShoppingList(profile({ allergies: "nuts" }), week(["30 g almonds"]), START);
  assert.deepEqual(nuts.items.find((i) => /almond/.test(i.name))?.flags, ["allergy: nuts"]);

  const omnivore = buildShoppingList(profile(), week(), START);
  assert.ok(omnivore.items.every((i) => i.flags.length === 0));
});

test("items are flagged from the ingredient as the plan wrote it", () => {
  const flags = (overrides: Record<string, unknown>, lunch: string[]) =>
    buildShoppingList(profile(overrides), [dayPlan(START, lunch)], START, 1)
      .items.filter((i) => i.flags.length)
      .map((i) => [i.name, i.flags]);
  assert.deepEqual(flags({ allergies: "nuts" }, ["30 g mixed nuts"]), [
    ["mixed nut", ["allergy: nuts"]],
  ]);
  assert.deepEqual(flags({ allergies: "nuts" }, ["1 energy bar (contains almonds)"]), [
    ["energy bar", ["allergy: nuts"]],
  ]);
  assert.deepEqual(
    flags({ constraints: ["gluten_free"] }, ["80 g noodles", "20 g breadcrumbs", "5 crackers"]),
    [
      ["breadcrumb", ["gluten"]],
      ["cracker", ["gluten"]],
      ["noodle", ["gluten"]],
    ],
  );
  assert.deepEqual(flags({ constraints: ["low_fodmap"] }, ["100 g black beans"]), [
    ["black bean", ["high FODMAP"]],
  ]);
  // One line for both, flagged once for each rule that either breaks.
  const bars = ["1 energy bar", "1 energy bar (contains almonds)", "1 energy bar (almonds, milk)"];
  assert.deepEqual(flags({ allergies: "nuts, milk" }, bars), [
    ["energy bar", ["allergy: nuts", "allergy: milk"]],
  ]);
  assert.deepEqual(flags({ allergies: "nuts" }, ["1 energy bar (no nuts)"]), []);
});

test("regenerating keeps ticks for items that are still on the list", () => {
  const first = buildShoppingList(profile(), week(), START);
  first.items.find((i) => i.name === "chicken breast")!.checked = true;
  first.items.find((i) => i.name === "lentil")!.checked = true;
  const again = buildShoppingList(profile(), week(["200 g tofu"]), START, 7, first);
  assert.equal(again.items.find((i) => i.name === "chicken breast")?.checked, true);
  assert.equal(again.items.find((i) => i.name === "tofu")?.checked, false);
  assert.equal(
    again.items.find((i) => i.name === "lentil"),
    undefined,
  );
});

test("a list keeps ticks from an overlapping one unless its added days need the item too", () => {
  const first = buildShoppingList(profile(), week(["200 g lentils", "2 eggs"]), START);
  for (const item of first.items) item.checked = true;
  // Two days on: the last two days are new. They use eggs again but no lentils.
  const later = [
    ...week(["200 g lentils", "2 eggs"]).slice(2),
    dayPlan("2026-12-27", ["2 eggs"]),
    dayPlan("2026-12-28", ["2 eggs"]),
  ];
  const next = buildShoppingList(profile(), later, "2026-12-22", 7, first);
  const ticked = (name: string) => next.items.find((i) => i.name === name)?.checked;
  assert.equal(ticked("lentil"), true, "all of it was on the first list");
  assert.equal(ticked("egg"), false, "the first list had no eggs for the last two days");

  // A day the first list had no plan for counts as added.
  const gap = buildShoppingList(profile(), week().slice(0, 6), START);
  for (const item of gap.items) item.checked = true;
  const filled = buildShoppingList(profile(), week(), START, 7, gap);
  assert.equal(filled.items.find((i) => i.name === "lentil")?.checked, false);
});

test("a list saved under the old item names still loads, and its ticks carry over", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "coach-shopping-"));
  try {
    const plans = week(["2 tomatoes", "8 fl oz milk", "80 g blueberries", "1 peach", "2 peaches"]);
    const saved = buildShoppingList(profile(), plans, START);
    const old = (name: string, unit: string, quantity: number, checked: boolean) => ({
      ...{ key: `${name}|${unit}`, name, unit, quantity, amount: `${quantity} ${unit}`.trim() },
      ...{ uses: 7, flags: [], checked },
    });
    saved.items = [
      old("tomatoe", "", 14, false),
      old("fl oz milk", "", 56, true),
      old("blueberrie", "g", 560, true),
      old("peach", "", 7, true),
      old("peache", "", 14, false),
    ];
    new Store(dir).saveShoppingList(saved);

    const store = new Store(dir);
    assert.deepEqual(store.shoppingList(START), saved);
    const ticked = store.setShoppingItemChecked(START, "tomatoe|", true);
    assert.equal(ticked?.items[0]?.checked, true);

    const next = buildShoppingList(profile(), plans, START, 7, store.shoppingList(START));
    const checked = (name: string) => next.items.find((i) => i.name === name)?.checked;
    assert.equal(checked("tomato"), true);
    assert.equal(checked("milk"), true);
    assert.equal(checked("blueberry"), true);
    assert.equal(checked("peach"), false, "one of the two old lines wasn't bought");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the store finds the newest list that covers any of the days", () => {
  const store = new Store(":memory:");
  const save = (startDate: string, createdAt: string) =>
    store.saveShoppingList(
      buildShoppingList(profile(), [], startDate, 7, null, new Date(createdAt)),
    );
  save("2026-12-20", "2026-12-19T20:00:00Z");
  const found = (from: string, to: string) => store.newestShoppingList(from, to)?.startDate ?? null;
  assert.equal(found("2026-12-18", "2026-12-19"), null);
  assert.equal(found("2026-12-19", "2026-12-20"), "2026-12-20");
  assert.equal(found("2026-12-26", "2026-12-27"), "2026-12-20", "its last day");
  assert.equal(found("2026-12-27", "2026-12-28"), null, "its week has ended");

  save("2026-12-23", "2026-12-22T20:00:00Z");
  assert.equal(found("2026-12-23", "2026-12-24"), "2026-12-23");
  // Newest means made last, not starting last.
  save("2026-12-20", "2026-12-23T08:00:00Z");
  assert.equal(found("2026-12-23", "2026-12-24"), "2026-12-20");
});

test("Store keeps lists and ticks per start date, in files for on-disk stores", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "coach-shopping-"));
  try {
    const store = new Store(dir);
    const list = buildShoppingList(profile(), week(), START);
    store.saveShoppingList(list);
    const key = list.items[0]!.key;
    assert.equal(store.setShoppingItemChecked(START, key, true)?.items[0]?.checked, true);
    assert.equal(store.setShoppingItemChecked(START, "nope|", true), null);
    assert.equal(store.setShoppingItemChecked("2030-01-01", key, true), null);
    // A fresh Store on the same folder reads the tick back.
    const reread = new Store(dir).shoppingList(START);
    assert.equal(reread?.items[0]?.checked, true);
    assert.equal(new Store(dir).shoppingList("2030-01-01"), null);
    assert.equal(store.setShoppingItemChecked(START, key, false)?.items[0]?.checked, false);
    assert.equal(new Store(dir).shoppingList(START)?.items[0]?.checked, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Planner.planRange builds missing days only", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(2700, 150),
  );
  const planner = new Planner(asker, store);
  store.savePlan(dayPlan(START));
  const plans = await planner.planRange(START, 3);
  assert.deepEqual(
    plans.map((p) => p.date),
    [START, "2026-12-21", "2026-12-22"],
  );
  assert.ok(calls.filter((c) => c.agent === "diet").length >= 2);
  assert.equal(plans[0]?.createdAt, `${START}T20:00:00Z`);
  assert.ok(store.plan("2026-12-22"));
});

test("shopping list endpoints need a session and keep each user's list and ticks apart", async () => {
  const auth = new AuthStore(":memory:");
  let clock = new Date("2026-12-19T20:30:00");
  const { asker } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(2700, 150, LUNCH),
  );
  const server = createServer({
    app: { status: async () => [] },
    auth,
    asker,
    publicDir: path.join(ROOT, "public"),
    log: () => {},
    now: () => clock,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const signUp = async (username: string) => {
    const res = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: `${username}-password-123` }),
    });
    assert.equal(res.status, 201);
    const token = ((await res.json()) as { token: string }).token;
    return (method: string, url: string, body?: unknown) =>
      fetch(base + url, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
  };

  try {
    // No session, no list.
    for (const [method, url] of [
      ["GET", `/api/shopping-list?startDate=${START}`],
      ["GET", "/api/shopping-list/current"],
      ["POST", "/api/shopping-list"],
      ["PUT", "/api/shopping-list/check"],
    ] as const) {
      const res = await fetch(base + url, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "GET" ? undefined : "{}",
      });
      assert.equal(res.status, 401, `${method} ${url}`);
    }

    const alice = await signUp("alice");
    const bob = await signUp("bob");
    const profileBody = {
      name: "A",
      age: 30,
      sex: "male",
      heightCm: 180,
      weightKg: 80,
      goal: "build_muscle",
      experience: "intermediate",
      trainingDays: [1, 3, 5],
      equipment: "full_gym",
      foodBudgetAmount: 100,
      foodBudgetPeriod: "weekly",
    };
    assert.equal((await alice("PUT", "/api/profile", profileBody)).status, 200);
    assert.equal(
      (await bob("PUT", "/api/profile", { ...profileBody, foodBudgetAmount: 50 })).status,
      200,
    );

    // Needs a profile; validates its input.
    const carl = await signUp("carl");
    assert.equal((await carl("POST", "/api/shopping-list", { startDate: START })).status, 409);
    assert.equal((await carl("GET", "/api/shopping-list/current")).status, 409);
    assert.equal((await alice("POST", "/api/shopping-list", { startDate: "soon" })).status, 400);
    assert.equal(
      (await alice("POST", "/api/shopping-list", { startDate: START, days: 99 })).status,
      400,
    );
    assert.equal((await alice("GET", "/api/shopping-list")).status, 400);

    // Alice generates a list: it plans her seven days and sums the ingredients.
    const made = await alice("POST", "/api/shopping-list", { startDate: START, days: 7 });
    assert.equal(made.status, 200);
    const list = (await made.json()) as ShoppingList;
    assert.equal(list.startDate, START);
    assert.equal(list.endDate, "2026-12-26");
    assert.equal(list.plannedDates.length, 7);
    assert.equal(list.items.find((i) => i.name === "chicken breast")?.quantity, 2100);
    assert.equal(list.budget, 100);
    assert.equal(list.withinBudget, true);

    // Bob has no list, even for the same dates.
    assert.equal(await (await bob("GET", `/api/shopping-list?startDate=${START}`)).json(), null);

    // Alice ticks an item. It persists and is hers alone.
    const key = list.items.find((i) => i.name === "chicken breast")!.key;
    const ticked = await alice("PUT", "/api/shopping-list/check", {
      startDate: START,
      key,
      checked: true,
    });
    assert.equal(ticked.status, 200);
    const reread = (await (
      await alice("GET", `/api/shopping-list?startDate=${START}`)
    ).json()) as ShoppingList;
    assert.equal(reread.items.find((i) => i.key === key)?.checked, true);
    assert.equal(reread.items.filter((i) => i.checked).length, 1);

    // It stays her current list through its last day, and is never Bob's.
    const current = async (who: typeof alice) =>
      ((await (await who("GET", "/api/shopping-list/current")).json()) as ShoppingList | null)
        ?.startDate;
    for (const [now, start] of [
      ["2026-12-19T20:30:00", START],
      ["2026-12-26T23:59:00", START],
      ["2026-12-27T00:01:00", undefined],
    ] as const) {
      clock = new Date(now);
      assert.equal(await current(alice), start, now);
      assert.equal(await current(bob), undefined);
    }

    // Bob can't tick Alice's item: he has no such list.
    const bobTick = await bob("PUT", "/api/shopping-list/check", {
      startDate: START,
      key,
      checked: true,
    });
    assert.equal(bobTick.status, 404);
    const bobList = (await (
      await bob("POST", "/api/shopping-list", { startDate: START })
    ).json()) as ShoppingList;
    assert.equal(bobList.budget, 50);
    assert.equal(
      bobList.items.every((i) => !i.checked),
      true,
    );
    const aliceAgain = (await (
      await alice("GET", `/api/shopping-list?startDate=${START}`)
    ).json()) as ShoppingList;
    assert.equal(aliceAgain.items.find((i) => i.key === key)?.checked, true);

    // Regenerating Alice's list keeps her tick; bad tick bodies are rejected.
    const regen = (await (
      await alice("POST", "/api/shopping-list", { startDate: START })
    ).json()) as ShoppingList;
    assert.equal(regen.items.find((i) => i.key === key)?.checked, true);
    assert.equal(
      (await alice("PUT", "/api/shopping-list/check", { startDate: START, key, checked: "yes" }))
        .status,
      400,
    );
    assert.equal(
      (
        await alice("PUT", "/api/shopping-list/check", {
          startDate: START,
          key: "zzz|",
          checked: true,
        })
      ).status,
      404,
    );
    const unticked = await alice("PUT", "/api/shopping-list/check", {
      startDate: START,
      key,
      checked: false,
    });
    assert.equal(
      ((await unticked.json()) as ShoppingList).items.find((i) => i.key === key)?.checked,
      false,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("the page has a shopping list card and renders it without innerHTML", async () => {
  const { readFileSync } = await import("node:fs");
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const js = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  assert.match(html, /id="shopping-items"/);
  assert.match(html, /Weekly shopping list/);
  assert.doesNotMatch(js, /innerHTML/);
  assert.match(js, /\/api\/shopping-list\/check/);
});

test("a plan's grocery list is held to the same rules as its ingredients", () => {
  const p = profile({
    allergies: "peanuts, milk",
    constraints: ["gluten_free"],
    dietStyle: "vegetarian",
    dislikes: "olives",
  });
  assert.deepEqual(
    checkGroceryList(p, ["peanut butter", "cheddar", "wheat bread", "bacon", "olives", "rice"]),
    [
      "Grocery list: 'peanut butter' (allergy: peanuts)",
      "Grocery list: 'cheddar' (allergy: milk)",
      "Grocery list: 'wheat bread' (gluten)",
      "Grocery list: 'bacon' (not vegetarian)",
      "Grocery list: 'olives' (dislike: olives)",
    ],
  );
  const safe = ["gluten-free pasta", "almond milk", "peanut-free granola", "rice", "eggs"];
  assert.deepEqual(checkGroceryList(p, safe), []);
});

test("a food a meal already warns about isn't warned about again for the grocery list", () => {
  const p = profile({ allergies: "peanuts, milk", dislikes: "butter" });
  const lunch = (ingredients: string[]) => [
    { ...meals(2000, 150, ingredients).meals[1], drink: "300 ml whole milk" } as Meal,
  ];
  const listed = (groceryList: string[], ingredients: string[]) =>
    planWarnings(p, { meals: lunch(ingredients), groceryList }).filter((w) =>
      w.startsWith("Grocery list"),
    );
  const same = ["Peanut butter", "1 jar of peanut butter", "500 g peanut butter", "whole milk"];
  assert.deepEqual(listed(same, ["2 tbsp smooth peanut butter"]), []);
  // Another food, or one that breaks a rule the meal's food doesn't, still is.
  assert.deepEqual(listed(["peanuts", "yogurt"], ["2 tbsp peanut butter"]), [
    "Grocery list: 'peanuts' (allergy: peanuts)",
    "Grocery list: 'yogurt' (allergy: milk)",
  ]);
  assert.deepEqual(listed(["butter"], ["2 tbsp peanut butter"]), [
    "Grocery list: 'butter' (allergy: milk, dislike: butter)",
  ]);
  // A safe food in the meal says nothing about the plain one on the list.
  assert.deepEqual(listed(["cream"], ["coconut cream"]), ["Grocery list: 'cream' (allergy: milk)"]);
});
