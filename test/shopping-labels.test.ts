import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { buildShoppingList } from "../src/shopping.ts";
import { Store } from "../src/store.ts";
import type { DayPlan, ShoppingItem, ShoppingList } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { planFor } from "./meal-fixtures.ts";
import { openPage } from "./page-harness.ts";

// A saved shopping list's labels and warnings after the profile changes.

const TODAY = "2026-12-01";
const START = "2026-12-02";
const LAST_DAY = "2026-12-04";
const AFTER = "2026-12-05";

const PEANUT = "Breakfast: '2 tbsp peanut butter' (allergy: peanut)";
const ALMOND = "Breakfast: '1 energy bar (contains almonds)' (allergy: almond)";
const NO_PLAN = "1 of 3 days have no plan, so their food isn't listed.";

function plan(date: string): DayPlan {
  const ingredients = [
    ["2 tbsp peanut butter", "1 energy bar (contains almonds)"],
    ["100 g rice"],
    ["150 g salmon"],
  ];
  return planFor(date, (i) => ({ ingredients: ingredients[i] ?? [] }));
}

/** A dashboard with a saved three-day list, of which two days have a plan. */
async function dashboard(
  t: TestContext,
  before: Record<string, unknown> = {},
  change: (list: ShoppingList) => void = () => {},
) {
  const store = new Store(":memory:");
  store.saveProfile(profile(before), TODAY);
  const plans = [plan(START), plan("2026-12-03")];
  for (const day of plans) store.savePlan(day);
  const list = buildShoppingList(profile(before), plans, START, 3);
  change(list);
  store.saveShoppingList(list);

  let today = TODAY;
  const { asker } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2700, 150)));
  const now = () => new Date(`${today}T20:30:00`);
  const server = createServer({
    app: { status: async () => [] },
    store,
    planner: new Planner(asker, store, now),
    publicDir: path.join(ROOT, "public"),
    now,
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const api = async (method: string, route: string, body?: unknown) => {
    const res = await fetch(base + route, {
      method,
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.equal(res.status, 200, route);
    return res.json();
  };
  return {
    base,
    store,
    api,
    setToday: (date: string) => (today = date),
    saveProfile: (after: Record<string, unknown>) => api("PUT", "/api/profile", profile(after)),
    list: (): Promise<ShoppingList> => api("GET", `/api/shopping-list?startDate=${START}`),
  };
}

const flagged = ({ items }: ShoppingList) =>
  Object.fromEntries(items.filter((i) => i.flags.length).map((i) => [i.name, i.flags]));
const withoutFlags = (items: ShoppingItem[]) => items.map((item) => ({ ...item, flags: [] }));
/** As lists were saved before they kept their meals. */
const older = (list: ShoppingList) => void delete list.meals;

test("an allergy added later labels a saved list's items, in the plan's wording", async (t) => {
  const { api, store, saveProfile, list } = await dashboard(t);
  await api("PUT", "/api/shopping-list/check", {
    ...{ startDate: START, key: "rice|g", checked: true },
  });
  const before = await list();
  assert.deepEqual(flagged(before), {});
  assert.deepEqual(before.warnings, [NO_PLAN]);

  await saveProfile({ allergies: "peanut, almond" });
  const ticked = await api("PUT", "/api/shopping-list/check", {
    ...{ startDate: START, key: "rice|g", checked: true },
  });
  for (const shown of [await list(), await api("GET", "/api/shopping-list/current"), ticked]) {
    assert.deepEqual(flagged(shown), {
      "peanut butter": ["allergy: peanut"],
      "energy bar": ["allergy: almond"],
    });
    assert.deepEqual(shown.warnings, [PEANUT, ALMOND, NO_PLAN]);
    assert.deepEqual(withoutFlags(shown.items), before.items, "only the labels change");
    assert.equal(shown.createdAt, before.createdAt);
    assert.equal("meals" in shown, false);
  }
  assert.deepEqual(flagged(store.shoppingList(START)!), {}, "the saved list isn't changed");
});

test("a removed allergy's labels go away, and the ones that still apply stay", async (t) => {
  for (const change of [undefined, older]) {
    const { saveProfile, list } = await dashboard(
      t,
      { allergies: "peanut, almond", foodBudgetAmount: 1, foodBudgetPeriod: "weekly" },
      change,
    );
    const budget = (await list()).warnings[0]!;
    assert.match(budget, /budget/);
    await saveProfile({ allergies: "almond" });
    const shown = await list();
    assert.deepEqual(flagged(shown), { "energy bar": ["allergy: almond"] });
    assert.deepEqual(shown.warnings, [budget, ALMOND, NO_PLAN]);
  }
});

test("a list is checked by its own meals after its days are planned again", async (t) => {
  const { store, saveProfile, list } = await dashboard(t);
  for (const date of [START, "2026-12-03"]) store.savePlan(planFor(date));
  await saveProfile({ allergies: "almond" });
  const shown = await list();
  assert.deepEqual(flagged(shown), { "energy bar": ["allergy: almond"] });
  assert.deepEqual(shown.warnings, [ALMOND, NO_PLAN]);
});

test("a list saved before lists kept their meals is checked by its plans", async (t) => {
  const { saveProfile, list } = await dashboard(t, {}, older);
  await saveProfile({ allergies: "peanut, almond" });
  const shown = await list();
  assert.deepEqual(shown.warnings, [PEANUT, ALMOND, NO_PLAN]);
  assert.equal(Object.keys(flagged(shown)).length, 2);
});

test("an allergen only a recipe step names is left to the plan, however old the list is", async (t) => {
  const p = profile({ allergies: "peanut" });
  const step = { ingredients: ["100 g rice"], recipe: ["Cook the rice.", "Add peanut sauce."] };
  assert.equal(buildShoppingList(p, [planFor(START, () => step)], START, 1).warnings.length, 0);
  const { store, saveProfile, list } = await dashboard(t, {}, older);
  for (const date of [START, "2026-12-03"]) store.savePlan(planFor(date, () => step));
  await saveProfile({ allergies: "sesame, peanut" });
  assert.ok((await list()).warnings.every((warning) => !warning.includes("Add peanut sauce")));
});

test("an older list whose plans have changed is checked by its items' names", async (t) => {
  const { store, saveProfile, list } = await dashboard(t, { allergies: "almond" }, older);
  for (const date of [START, "2026-12-03"]) {
    store.savePlan(planFor(date, () => ({ title: "Rice", ingredients: ["100 g rice"] })));
  }
  await saveProfile({ allergies: "peanut, almond" });
  const shown = await list();
  assert.deepEqual(flagged(shown), {
    "peanut butter": ["allergy: peanut"],
    "energy bar": ["allergy: almond"],
  });
  assert.deepEqual(shown.warnings, [
    "Shopping list: 'energy bar' (allergy: almond)",
    "Shopping list: 'peanut butter' (allergy: peanut)",
    NO_PLAN,
  ]);
  await saveProfile({});
  assert.deepEqual((await list()).warnings, [NO_PLAN]);
});

test("a list keeps its labels once its last day is over", async (t) => {
  const { setToday, saveProfile, list } = await dashboard(t);
  await saveProfile({ allergies: "peanut" });
  setToday(LAST_DAY);
  assert.deepEqual((await list()).warnings, [PEANUT, NO_PLAN]);
  setToday(AFTER);
  const shown = await list();
  assert.deepEqual(flagged(shown), {});
  assert.deepEqual(shown.warnings, [NO_PLAN]);
  assert.equal("meals" in shown, false);
});

test("the page shows the new labels on the list", async (t) => {
  const { base, saveProfile } = await dashboard(t);
  const page = await openPage(base);
  assert.doesNotMatch(page.$("#shopping-items").textContent, /May conflict/);
  await saveProfile({ allergies: "peanut" });
  await page.run(() => page.eval("loadShopping()"));
  assert.match(page.$("#shopping-items").textContent, /May conflict: allergy: peanut/);
});
