// Days that ask what the person wants for each meal, instead of starting with the coach's meals.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { mealPlanLines, ROOT } from "../src/app.ts";
import { openSlots } from "../src/meal-slots.ts";
import { Planner } from "../src/planner.ts";
import { ValidationError } from "../src/profile.ts";
import { rebalanceOffer } from "../src/rebalance.ts";
import { createServer, startScheduler } from "../src/server.ts";
import { buildShoppingList } from "../src/shopping.ts";
import { Store } from "../src/store.ts";
import {
  acceptPantryMeal,
  checkPantryMeal,
  pantryDay,
  pantryPrompt,
  parseOwnMeal,
  parsePantryRequest,
  proposePantryMeal,
  swapOwnMeal,
  undoSwap,
} from "../src/swap.ts";
import { parseTrip } from "../src/travel.ts";
import type { DayPlan } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { estimateAsker, logged, planFor, TODAY } from "./meal-fixtures.ts";

/** 06:00 local time on TODAY, before any meal. */
const NOW = new Date(2026, 11, 20, 6, 0);
const SLOTS = ["Breakfast", "Lunch", "Dinner"];

function answer(meal: Record<string, unknown> = {}) {
  return {
    meal: {
      slot: "Snack",
      suggestedTime: "22:00",
      title: "Chicken rice bowl",
      ingredients: ["150 g chicken breast", "1 cup cooked rice"],
      instructions: "Cook and serve.",
      recipe: ["Sear the chicken for 12 minutes.", "Serve over the rice."],
      prepMinutes: 15,
      eatingMinutes: 20,
      estimatedCost: 3,
      drink: "Water",
      alcoholDrinks: 0,
      calories: 600,
      proteinG: 45,
      carbsG: 65,
      fatG: 17,
      ...meal,
    },
    alsoNeeds: [],
    notes: "",
  };
}

/** A day with nothing chosen yet. */
function askDay(overrides: Record<string, unknown> = {}) {
  const store = new Store(":memory:");
  store.saveProfile(profile(overrides));
  const plan = planFor(TODAY);
  store.savePlan({
    ...plan,
    meals: { ...plan.meals, meals: [], open: openSlots(store.profile!) },
  });
  const { asker, calls } = estimateAsker(() => answer());
  const planner = new Planner(asker, store, () => NOW);
  const own = (slot: string, calories = 500) =>
    swapOwnMeal(
      planner,
      store,
      parseOwnMeal({ date: TODAY, slot, title: `My ${slot}`, calories, proteinG: 30 }),
      NOW,
    );
  return { store, planner, calls, own };
}

const openOf = (plan: DayPlan | null) => plan?.meals.open?.map((s) => s.slot);

/** Exercise and diet answers for a planner build. */
const builder = () =>
  scriptedAsker((agent) => (agent === "diet" ? meals(2800, 150) : structuredClone(WORKOUT)));

test("the slots to choose follow the profile's number of meals, in eating order", () => {
  for (const n of [2, 3, 4, 5, 6]) {
    const slots = openSlots(profile({ mealsPerDay: n }));
    assert.equal(slots.length, n);
    assert.equal(new Set(slots.map((s) => s.slot)).size, n);
    const times = slots.map((s) => s.suggestedTime);
    assert.deepEqual(times, [...times].sort());
  }
  assert.deepEqual(
    openSlots(profile({ mealsPerDay: "auto" })).map((s) => s.slot),
    ["Breakfast", "Lunch", "Afternoon snack", "Dinner"],
  );
});

test("an ask build plans the workout and leaves every meal open, without the diet agent", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const { asker, calls } = builder();
  const plan = await new Planner(asker, store, () => NOW).plan(TODAY, undefined, { ask: true });
  assert.deepEqual(plan.meals.meals, []);
  assert.deepEqual(openOf(plan), SLOTS);
  assert.ok(plan.meals.targets.calories > 0);
  assert.deepEqual([...new Set(calls.map((c) => c.agent))], ["exercise"]);
});

test("a rebuild keeps the meals already chosen, until the diet rules change", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const planner = new Planner(builder().asker, store, () => NOW);
  await planner.plan(TODAY, undefined, { ask: true });
  swapOwnMeal(
    planner,
    store,
    parseOwnMeal({ date: TODAY, slot: "Lunch", title: "Soup", calories: 400 }),
    NOW,
  );
  const again = await planner.plan(TODAY, undefined, { ask: true });
  assert.deepEqual(
    again.meals.meals.map((m) => m.title),
    ["Soup"],
  );
  assert.deepEqual(openOf(again), ["Breakfast", "Dinner"]);

  store.saveProfile(profile({ allergies: "sesame" }));
  const reset = await planner.plan(TODAY, undefined, { ask: true });
  assert.deepEqual(reset.meals.meals, []);
  assert.deepEqual(openOf(reset), SLOTS);
});

test("an ask rebuild of a day the coach wrote asks for its meals", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  store.savePlan(planFor(TODAY));
  const planner = new Planner(builder().asker, store, () => NOW);
  assert.deepEqual(openOf(await planner.plan(TODAY, undefined, { ask: true })), SLOTS);
});

test("the person's own meal fills its slot, and undoing it asks again", () => {
  const { store, planner, own } = askDay();
  const plan = own("Lunch");
  const [lunch] = plan.meals.meals;
  assert.equal(lunch?.slot, "Lunch");
  assert.equal(lunch?.suggestedTime, "12:30");
  assert.deepEqual(openOf(plan), ["Breakfast", "Dinner"]);
  assert.throws(() => own("Lunch"), /already chosen/);
  assert.throws(() => own("Brunch"), /already chosen|isn't/);

  undoSwap(planner, store, TODAY, { index: 0, title: "My Lunch" }, NOW);
  assert.deepEqual(store.plan(TODAY)?.meals.meals, []);
  assert.deepEqual(openOf(store.plan(TODAY)), SLOTS);
});

test("changing a chosen meal keeps its slot, so undoing still asks again", () => {
  const { store, planner, own } = askDay();
  own("Lunch");
  const replaces = { index: 0, title: "My Lunch" };
  swapOwnMeal(
    planner,
    store,
    parseOwnMeal({ date: TODAY, replaces, title: "Wrap", calories: 450 }),
    NOW,
  );
  assert.deepEqual(openOf(store.plan(TODAY)), ["Breakfast", "Dinner"]);
  undoSwap(planner, store, TODAY, { index: 0, title: "Wrap" }, NOW);
  assert.deepEqual(openOf(store.plan(TODAY)), SLOTS);
});

test("a request names a slot or a planned meal, not both", () => {
  const replaces = { index: 0, title: "Soup" };
  assert.throws(
    () => parsePantryRequest({ date: TODAY, slot: "Lunch", replaces, ingredients: "eggs" }),
    ValidationError,
  );
  assert.throws(() => parseOwnMeal({ date: TODAY, slot: 3, title: "x", calories: 1 }), /slot/);
  // Any meal needs no ingredients; a meal from ingredients still does.
  assert.deepEqual(parsePantryRequest({ date: TODAY, slot: "Lunch", any: true }).have, []);
  assert.throws(() => parsePantryRequest({ date: TODAY, slot: "Lunch" }), /List the ingredients/);
});

test("each meal is sized to its share of what the day has left", () => {
  const { store, planner, own } = askDay();
  const aim = (slot: string, now = NOW) =>
    pantryDay(planner, store, parsePantryRequest({ date: TODAY, slot, any: true }), now).aim;
  const total = SLOTS.reduce((sum, slot) => sum + aim(slot).calories, 0);
  assert.ok(Math.abs(total - 2100) <= 3, `the shares add up to the day, not ${total}`);

  const before = aim("Dinner").calories;
  own("Breakfast", 1000);
  assert.ok(aim("Dinner").calories < before, "a big breakfast leaves less for dinner");
  own("Lunch", 600);
  assert.equal(aim("Dinner").calories, 500, "the last meal gets all that's left");
});

test("a slot whose time has passed gives its share to the meals still to come", () => {
  const { store, planner } = askDay();
  const evening = new Date(2026, 11, 20, 17, 0);
  const req = parsePantryRequest({ date: TODAY, slot: "Dinner", any: true });
  assert.equal(pantryDay(planner, store, req, evening).aim.calories, 2100);
});

test("a meal is never sized under a sensible minimum, and says why", () => {
  const { store, planner, own } = askDay();
  own("Breakfast", 2500);
  const day = pantryDay(
    planner,
    store,
    parsePantryRequest({ date: TODAY, slot: "Dinner", any: true }),
    NOW,
  );
  assert.equal(day.aim.calories, 300);
  assert.match(day.note, /over/);
});

test("an extra leaves room for the meals not chosen yet", () => {
  const { store, planner } = askDay();
  const req = parsePantryRequest({ date: TODAY, any: true });
  assert.ok(pantryDay(planner, store, req, NOW).aim.calories < 500);
});

test("any meal is written for its slot, previewed, then added", async () => {
  const { store, planner, calls } = askDay({ allergies: "sesame" });
  const req = parsePantryRequest({ date: TODAY, slot: "Dinner", any: true });
  const proposal = await proposePantryMeal(planner, store, req, NOW);
  assert.equal(proposal.kind, "coach");
  assert.equal(proposal.slot, "Dinner");
  assert.equal(proposal.meal.slot, "Dinner");
  assert.equal(proposal.meal.suggestedTime, "18:30");
  assert.deepEqual(openOf(store.plan(TODAY)), SLOTS, "a preview changes nothing");
  assert.match(JSON.stringify(calls[0]!.messages), /sesame/);

  const plan = acceptPantryMeal(planner, store, proposal.id, NOW);
  assert.equal(plan.meals.meals[0]?.swap?.kind, "coach");
  assert.deepEqual(openOf(plan), ["Breakfast", "Lunch"]);
});

test("asking for another meal tells the model which one was turned down", async () => {
  const { store, planner, calls } = askDay();
  const req = parsePantryRequest({ date: TODAY, slot: "Dinner", any: true });
  await proposePantryMeal(planner, store, req, NOW);
  await proposePantryMeal(planner, store, req, NOW);
  assert.doesNotMatch(JSON.stringify(calls[0]!.messages), /Chicken rice bowl/);
  assert.match(JSON.stringify(calls[1]!.messages), /Chicken rice bowl/);
});

test("any meal avoids recent main meals and follows the trip's food source", () => {
  const { store, planner } = askDay();
  store.savePlan(planFor("2026-12-19"));
  const req = parsePantryRequest({ date: TODAY, slot: "Lunch", any: true });
  const day = pantryDay(planner, store, req, NOW);
  assert.match(pantryPrompt(day), /Dinner bowl/);
  assert.ok(checkPantryMeal(answer({ title: "Dinner bowl" }), day).problems.length > 0);
  assert.deepEqual(checkPantryMeal(answer({ ...day.aim }), day).problems, []);
  assert.equal(checkPantryMeal(answer({ alcoholDrinks: 1 }), day).unsafe, true);

  const trip = { location: "Tokyo", durationDays: 3, primaryFoodSource: "convenience_store" };
  store.startTrip(parseTrip({ ...trip, equipment: "bands" }, TODAY, NOW), TODAY);
  store.savePlan({
    ...planFor(TODAY),
    meals: { ...planFor(TODAY).meals, meals: [], open: openSlots(store.profile!) },
  });
  assert.match(pantryPrompt(pantryDay(planner, store, req, NOW)), /Tokyo/);
});

test("a preview is refused once another meal was chosen, because its size came from the day", async () => {
  const { store, planner, own } = askDay();
  const req = parsePantryRequest({ date: TODAY, slot: "Dinner", any: true });
  const proposal = await proposePantryMeal(planner, store, req, NOW);
  own("Breakfast");
  assert.throws(() => acceptPantryMeal(planner, store, proposal.id, NOW), /has changed/);
});

test("a day that asks isn't offered a rebalance: its open meals already follow what's logged", () => {
  const { store, own } = askDay();
  own("Dinner");
  store.saveMealLog(logged());
  assert.equal(rebalanceOffer(store, NOW), null);
});

test("the shopping list buys an any-meal's food and says which days still have meals to choose", async () => {
  const { store, planner } = askDay();
  const req = parsePantryRequest({ date: TODAY, slot: "Dinner", any: true });
  acceptPantryMeal(planner, store, (await proposePantryMeal(planner, store, req, NOW)).id, NOW);
  const list = buildShoppingList(store.profile!, [store.plan(TODAY)!], TODAY, 1);
  assert.ok(list.items.some((i) => /chicken/.test(i.name)));
  assert.ok(list.warnings.some((w) => /2 meals.*not chosen/.test(w)));
});

test("the plan as text lists the meals not chosen yet", () => {
  const { store } = askDay();
  assert.ok(mealPlanLines(store.plan(TODAY)!.meals).includes("- 12:30 Lunch: not chosen yet"));
});

test("the API asks when told to, writes the meals otherwise, and fills a slot", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const { asker } = builder();
  const server = createServer({
    app: { status: async () => [] },
    asker,
    store,
    planner: new Planner(asker, store, () => NOW),
    publicDir: path.join(ROOT, "public"),
    now: () => NOW,
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (url: string, body: unknown) => {
    const res = await fetch(base + url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as unknown };
  };
  try {
    const written = (await post("/api/plan", { date: TODAY })).body as DayPlan;
    assert.equal(written.meals.meals.length, 3);
    assert.equal((await post("/api/plan", { date: TODAY, meals: "maybe" })).status, 400);
    const asked = (await post("/api/plan", { date: TODAY, meals: "ask" })).body as DayPlan;
    assert.deepEqual(openOf(asked), SLOTS);
    const own = { date: TODAY, slot: "Lunch", title: "Soup", calories: 400 };
    const state = (await post("/api/meals/swap", own)).body as { plans: Record<string, DayPlan> };
    assert.deepEqual(openOf(state.plans[TODAY]!), ["Breakfast", "Dinner"]);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("the scheduler's plan asks for the meals", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile({ planMode: "morning", planTime: "05:00" }));
  const { asker } = builder();
  const planner = new Planner(asker, store, () => NOW);
  const stop = startScheduler({ store, planner, now: () => NOW, log: () => {} } as never, 10);
  try {
    for (let i = 0; i < 200 && !store.plan(TODAY); i++) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(openOf(store.plan(TODAY)), SLOTS);
  } finally {
    stop();
  }
});
