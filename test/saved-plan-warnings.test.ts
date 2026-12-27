import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ROOT } from "../src/app.ts";
import { mealGuidance, mealLimits } from "../src/nutrition.ts";
import { Planner } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { addDays, isoDate } from "../src/training.ts";
import type { DayPlan } from "../src/types.ts";
import { runCli } from "./cli-harness.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { planFor } from "./meal-fixtures.ts";

const YESTERDAY = "2026-11-29";
const TODAY = "2026-11-30";
const TOMORROW = "2026-12-01";
const LATER = "2026-12-03";

const PEANUT = "Breakfast: '2 tbsp peanut butter' (allergy: peanut)";
const SALMON = "Dinner: '150 g salmon' (fish)";

/** A plan with peanut butter at breakfast and salmon at dinner, and the warnings it was saved with. */
function plan(date: string, warnings: string[] = []): DayPlan {
  const ingredients = [["2 tbsp peanut butter", "toast"], ["rice"], ["150 g salmon", "rice"]];
  const day = planFor(date, (i) => ({ ingredients: ingredients[i] }));
  return { ...day, meals: { ...day.meals, warnings } };
}

/** A dashboard with a plan for yesterday, today, tomorrow and a later day. */
async function dashboard(t: TestContext, before: Record<string, unknown>, warnings: string[] = []) {
  const store = new Store(":memory:");
  store.saveProfile(profile(before), TODAY);
  for (const date of [YESTERDAY, TODAY, TOMORROW, LATER]) store.savePlan(plan(date, warnings));
  const { asker } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2700, 150)));
  const now = () => new Date(`${TODAY}T10:00:00`);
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
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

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
    store,
    api,
    /** Saves the profile as the page does, and gives the state it answers with. */
    saveProfile: (after: Record<string, unknown>) => api("PUT", "/api/profile", profile(after)),
    dayWarnings: async (date: string): Promise<string[]> =>
      (await api("GET", `/api/day?date=${date}`)).plan.meals.warnings,
  };
}

test("an allergy and a constraint added later warn on today's plan and every later one", async (t) => {
  const { api, saveProfile, dayWarnings } = await dashboard(t, {});
  const before = await api("GET", "/api/state");
  assert.deepEqual(before.plans[TOMORROW].meals.warnings, []);

  const saved = await saveProfile({ allergies: "peanut", constraints: ["fish_free"] });
  for (const state of [saved, await api("GET", "/api/state")]) {
    for (const date of [TODAY, TOMORROW]) {
      assert.deepEqual(state.plans[date].meals.warnings, [PEANUT, SALMON], date);
    }
  }
  assert.deepEqual(await dayWarnings(LATER), [PEANUT, SALMON]);
});

test("a removed allergy's warnings go away, and the ones that still apply stay", async (t) => {
  const { store, saveProfile, dayWarnings } = await dashboard(
    t,
    { allergies: "peanut", dislikes: "salmon" },
    [PEANUT, "Dinner: '150 g salmon' (dislike: salmon)"],
  );
  const state = await saveProfile({ dislikes: "salmon" });
  for (const date of [TODAY, TOMORROW]) {
    assert.deepEqual(state.plans[date].meals.warnings, [
      "Dinner: '150 g salmon' (dislike: salmon)",
    ]);
  }
  assert.equal((await dayWarnings(LATER)).length, 1);
  assert.equal(store.plan(TODAY)?.meals.warnings.length, 2, "the saved plan isn't changed");
});

test("past days keep the warnings they were saved with", async (t) => {
  const added = await dashboard(t, {});
  await added.saveProfile({ allergies: "peanut" });
  assert.deepEqual(await added.dayWarnings(YESTERDAY), []);

  const removed = await dashboard(t, { allergies: "peanut" }, [PEANUT]);
  await removed.saveProfile({});
  assert.deepEqual(await removed.dayWarnings(YESTERDAY), [PEANUT]);
});

test("a saved grocery list follows the restrictions as they are now", async (t) => {
  const { store, saveProfile, dayWarnings } = await dashboard(t, {});
  for (const date of [YESTERDAY, TODAY]) {
    const day = plan(date);
    const groceryList = ["peanut butter", "roasted peanuts", "rice"];
    store.savePlan({ ...day, meals: { ...day.meals, groceryList } });
  }
  assert.deepEqual(await dayWarnings(TODAY), []);
  await saveProfile({ allergies: "peanut" });
  // The breakfast already warns about the peanut butter.
  assert.deepEqual(await dayWarnings(TODAY), [
    PEANUT,
    "Grocery list: 'roasted peanuts' (allergy: peanut)",
  ]);
  assert.deepEqual(await dayWarnings(YESTERDAY), [], "a past day keeps what it had");
  await saveProfile({});
  assert.deepEqual(await dayWarnings(TODAY), []);
});

test("rebuilding a day with new warnings plans it again without them", async (t) => {
  const { api, saveProfile } = await dashboard(t, {});
  await saveProfile({ allergies: "peanut" });
  await api("POST", "/api/plan", { date: TODAY });
  const state = await api("GET", "/api/state");
  assert.deepEqual(state.plans[TODAY].meals.warnings, []);
  assert.doesNotMatch(JSON.stringify(state.plans[TODAY].meals.meals), /peanut/);
  assert.deepEqual(state.plans[TOMORROW].meals.warnings, [PEANUT], "only that day is rebuilt");
});

test("a plan saved with an alcohol allowance shows none once the age is under 21", async (t) => {
  const { store, api, saveProfile } = await dashboard(t, { drinkingLevel: "moderate" });
  const allowed = { maxDrinks: 2, drinkingNote: "Up to 2 standard drinks today." };
  for (const date of [YESTERDAY, TODAY]) {
    const day = plan(date);
    const guidance = mealGuidance(day.meals.meals, { ...mealLimits(profile()), ...allowed });
    store.savePlan({ ...day, meals: { ...day.meals, guidance } });
  }
  const shown = async (date: string) =>
    (await api("GET", `/api/day?date=${date}`)).plan.meals.guidance;

  await saveProfile({ drinkingLevel: "moderate", age: 21 });
  assert.equal((await shown(TODAY)).maxDrinks, 2);

  const state = await saveProfile({ drinkingLevel: "moderate", age: 20 });
  for (const guidance of [state.plans[TODAY].meals.guidance, await shown(TODAY)]) {
    assert.equal(guidance.maxDrinks, 0);
    assert.match(guidance.drinkingNote, /under 21/);
  }
  assert.equal((await shown(YESTERDAY)).maxDrinks, 2, "a past day keeps what it had");
  assert.equal(store.plan(TODAY)?.meals.guidance?.maxDrinks, 2, "the saved plan isn't changed");
});

test("npm run plan prints a saved plan with the warnings that apply now", async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fdc-saved-plan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new Store(dir);
  store.saveProfile(profile({ allergies: "peanut" }));
  // Tomorrow, so the day is still to come if this runs over midnight.
  const date = addDays(isoDate(new Date()), 1);
  store.savePlan(plan(date));
  const { stdout } = await runCli(["plan", "--date", date], dir);
  assert.ok(stdout.includes(`! check: ${PEANUT}`), stdout);
});
