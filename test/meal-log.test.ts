import assert from "node:assert/strict";
import { test } from "node:test";
import type { ChatMessage, RunEvent } from "model-backends";
import type { Asker } from "../src/agents.ts";
import { ImageBackendUnavailableError, type AskOptions } from "../src/app.ts";
import {
  checkMealEstimate,
  dayIntake,
  estimateMeal,
  MAX_MEAL_LOGS_PER_DAY,
  MealTextRequiredError,
  parseLoggedMeal,
  parseMealEstimateRequest,
} from "../src/meal-log.ts";
import { ValidationError } from "../src/profile.ts";
import { emptyCoachData, loadCoachData, Store } from "../src/store.ts";
import type { DayPlan, LoggedMeal } from "../src/types.ts";
import { meals, profile, WORKOUT } from "./helpers.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const TODAY = "2026-12-20";
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const PHOTO = { name: "lunch.png", mime: "image/png", data: TINY_PNG_BASE64 };

/** What a vision model might say about a photo of a burrito bowl. */
export function burritoEstimate(overrides: Record<string, unknown> = {}) {
  return {
    title: "Chicken burrito bowl",
    items: [
      { name: "grilled chicken", portion: "150 g", calories: 250 },
      { name: "white rice", portion: "1 cup", calories: 205 },
      { name: "black beans", portion: "1/2 cup", calories: 115 },
      { name: "guacamole", portion: "2 tbsp", calories: 50 },
    ],
    calories: 620,
    proteinG: 50,
    carbsG: 70,
    fatG: 14,
    fiberG: 11,
    sugarG: 3,
    sodiumMg: 900,
    alcoholDrinks: 0,
    confidence: "medium",
    notes: "Portions judged against the bowl's size.",
    ...overrides,
  };
}

/** A stand-in model that answers every call with `answer(attempt)` and records each call. */
export function estimateAsker(answer: (attempt: number) => unknown) {
  const calls: { messages: ChatMessage[]; options: AskOptions }[] = [];
  const asker: Asker = {
    async *ask(prompt: string | ChatMessage[], options: AskOptions = {}): AsyncGenerator<RunEvent> {
      const messages =
        typeof prompt === "string" ? [{ role: "user" as const, content: prompt }] : prompt;
      calls.push({ messages: [...messages], options });
      const value = answer(calls.length);
      if (value instanceof Error) throw value;
      yield { type: "attempt", backend: "fake", label: "Vision model" };
      yield { type: "text", text: "```json\n" + JSON.stringify(value) + "\n```" };
      yield {
        type: "done",
        backend: "fake",
        label: "Vision model",
        inputTokens: 1,
        outputTokens: 1,
        usd: 0,
        latencyMs: 1,
      };
    },
  };
  return { asker, calls };
}

function problemsOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof ValidationError, `expected ValidationError, got ${String(error)}`);
    return error.problems;
  }
  assert.fail("expected a ValidationError");
}

test("an estimate request takes a photo or a description, for today or an earlier day", () => {
  const req = parseMealEstimateRequest(
    { photo: PHOTO, replaces: { slot: "Lunch", title: "Turkey wrap" } },
    TODAY,
  );
  assert.equal(req.date, TODAY);
  assert.equal(req.photo?.mime, "image/png");
  assert.equal(req.description, "");
  assert.deepEqual(req.replaces, { slot: "Lunch", title: "Turkey wrap" });

  const described = parseMealEstimateRequest(
    { date: "2026-12-19", description: "Two slices of pepperoni pizza" },
    TODAY,
  );
  assert.equal(described.photo, null);
  assert.equal(described.date, "2026-12-19");
  assert.equal(described.replaces, null);

  assert.deepEqual(problemsOf(() => parseMealEstimateRequest({}, TODAY)), [
    "Take a photo of the meal or describe it",
  ]);
  assert.match(
    problemsOf(() => parseMealEstimateRequest({ description: "soup", date: "2026-12-21" }, TODAY))[0]!,
    /future/,
  );
  assert.match(
    problemsOf(() =>
      parseMealEstimateRequest({ photo: { mime: "application/pdf", data: "AAAA" } }, TODAY),
    )[0]!,
    /Meal photo must be JPEG, PNG, GIF, or WebP/,
  );
  assert.match(
    problemsOf(() => parseMealEstimateRequest({ description: "soup", replaces: "Lunch" }, TODAY))[0]!,
    /replaces/,
  );
});

test("the model's estimate is read, its totals filled from the items, and rule breaks flagged", () => {
  const nutAllergy = profile({ allergies: "peanut", constraints: ["gluten_free"] });
  const full = checkMealEstimate(burritoEstimate(), nutAllergy);
  assert.ok(full.value);
  assert.deepEqual(full.problems, []);
  assert.equal(full.value.title, "Chicken burrito bowl");
  assert.equal(full.value.items.length, 4);
  assert.equal(full.value.confidence, "medium");
  assert.deepEqual(full.value.warnings, []);

  // No total calories: the items' calories add up instead.
  const partial = checkMealEstimate(
    burritoEstimate({ calories: undefined, confidence: "sure", fiberG: -4 }),
    nutAllergy,
  );
  assert.equal(partial.value?.calories, 620);
  assert.equal(partial.value?.confidence, "low", "an unknown confidence is read as low");
  assert.equal(partial.value?.fiberG, 0, "negative numbers become 0");

  const flagged = checkMealEstimate(
    burritoEstimate({
      title: "Pad thai",
      items: [
        { name: "rice noodles", portion: "2 cups", calories: 400 },
        { name: "crushed peanuts", portion: "2 tbsp", calories: 110 },
        { name: "soy sauce", portion: "1 tbsp", calories: 10 },
      ],
      calories: 520,
    }),
    nutAllergy,
  );
  assert.ok(flagged.value);
  assert.deepEqual(flagged.problems, [], "eaten food is reported, not sent back to the model");
  assert.ok(flagged.value.warnings.some((w) => /peanut/.test(w)));
  assert.ok(flagged.value.warnings.some((w) => /gluten/.test(w)));

  const empty = checkMealEstimate({ title: "", items: [], calories: 0 }, nutAllergy);
  assert.ok(empty.problems.some((p) => /no food/i.test(p)));

  const offBalance = checkMealEstimate(burritoEstimate({ calories: 1500 }), nutAllergy);
  assert.ok(
    offBalance.problems.some((p) => /add up/.test(p)),
    "calories far from 4/4/9 of the macros are sent back",
  );
});

test("estimateMeal sends the photo to the model and saves nothing", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile({ allergies: "shellfish" }));
  const { asker, calls } = estimateAsker(() => burritoEstimate());
  const estimate = await estimateMeal(
    asker,
    store,
    parseMealEstimateRequest(
      { photo: PHOTO, description: "no sour cream", replaces: { slot: "Lunch", title: "Wrap" } },
      TODAY,
    ),
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.options.task, "meal-estimate");
  assert.equal(calls[0]!.options.attachments?.length, 1);
  assert.equal(calls[0]!.options.attachments?.[0]?.data, TINY_PNG_BASE64);
  const prompt = String(calls[0]!.messages[0]!.content);
  assert.match(prompt, /no sour cream/);
  assert.match(prompt, /shellfish/, "the prompt names the user's allergies");

  assert.equal(estimate.date, TODAY);
  assert.equal(estimate.source, "photo");
  assert.equal(estimate.model, "Vision model");
  assert.deepEqual(estimate.replaces, { slot: "Lunch", title: "Wrap" });
  assert.equal(estimate.calories, 620);
  assert.deepEqual(store.mealLogs(TODAY), [], "nothing is logged before approval");
});

test("estimateMeal asks for a description when no model can read photos", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const { asker } = estimateAsker(() => new ImageBackendUnavailableError());
  await assert.rejects(
    estimateMeal(asker, store, parseMealEstimateRequest({ photo: PHOTO }, TODAY)),
    (error) => {
      assert.ok(error instanceof MealTextRequiredError);
      assert.equal(error.status, 422);
      assert.match(error.message, /describe/i);
      return true;
    },
  );

  // A description alone goes with no attachment.
  const words = estimateAsker(() => burritoEstimate());
  const estimate = await estimateMeal(
    words.asker,
    store,
    parseMealEstimateRequest({ description: "Burrito bowl with chicken" }, TODAY),
  );
  assert.equal(words.calls[0]!.options.attachments, undefined);
  assert.equal(estimate.source, "description");
});

test("estimateMeal says so when the model finds no food after a retry", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const { asker, calls } = estimateAsker(() => ({ title: "", items: [], calories: 0 }));
  await assert.rejects(
    estimateMeal(asker, store, parseMealEstimateRequest({ photo: PHOTO }, TODAY)),
    /couldn't find a meal/i,
  );
  assert.equal(calls.length, 2, "asks once more with the problem listed");
});

const NOW = new Date(`${TODAY}T13:00:00Z`);

/** A plan whose three meals are 700 kcal, 50 g protein each, from the shared test helper. */
export function planFor(date: string, overrides: (i: number) => Record<string, unknown> = () => ({})): DayPlan {
  const m = meals(2100, 150, ["rice"], overrides);
  return {
    date,
    createdAt: `${date}T06:00:00Z`,
    split: { id: "full_body", label: "Full body", rotation: ["full_body"], why: "" },
    flags: [],
    workout: WORKOUT,
    meals: {
      ...m,
      targets: { calories: 2100, proteinG: 150, carbsG: 230, fatG: 65, why: [] },
      warnings: [],
    },
    models: { exercise: "Fake", diet: "Fake" },
  };
}

/** An approved log, as parseLoggedMeal makes it. */
export function logged(overrides: Record<string, unknown> = {}): LoggedMeal {
  return parseLoggedMeal(
    {
      date: TODAY,
      title: "Chicken burrito bowl",
      calories: 620,
      proteinG: 50,
      carbsG: 70,
      fatG: 14,
      source: "photo",
      model: "Vision model",
      ...overrides,
    },
    TODAY,
    NOW,
  );
}

test("an approved meal keeps the user's numbers, edited or not, and drops anything unknown", () => {
  const meal = parseLoggedMeal(
    {
      ...burritoEstimate(),
      date: TODAY,
      replaces: { slot: "Lunch", title: "Lunch bowl" },
      source: "photo",
      model: "Vision model",
      edited: true,
      calories: "700",
      photo: { mime: "image/png", data: TINY_PNG_BASE64 },
      warnings: ["ignored"],
    },
    TODAY,
    NOW,
  );
  assert.match(meal.id, /^[0-9a-f-]{36}$/);
  assert.equal(meal.createdAt, NOW.toISOString());
  assert.equal(meal.calories, 700, "a number typed into a field is read as a number");
  assert.equal(meal.edited, true);
  assert.equal(meal.items.length, 4);
  assert.deepEqual(meal.replaces, { slot: "Lunch", title: "Lunch bowl" });
  assert.equal("photo" in meal, false, "the photo is never kept");
  assert.equal("warnings" in meal, false);

  assert.match(
    problemsOf(() => parseLoggedMeal({ title: "", calories: 20000 }, TODAY, NOW)).join("; "),
    /title.*calories/is,
  );
  assert.match(
    problemsOf(() => parseLoggedMeal({ title: "Toast", calories: 100, source: "camera" }, TODAY, NOW))[0]!,
    /source/,
  );
});

test("the store keeps each day's logged meals, removes one by id and caps a day", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fdc-meal-log-"));
  try {
    writeFileSync(path.join(dir, "coach.json"), JSON.stringify({ ...emptyCoachData(), mealLogs: undefined }));
    assert.deepEqual(loadCoachData(path.join(dir, "coach.json")).mealLogs, {}, "older files load");
    const store = new Store(dir);
    const first = store.saveMealLog(logged());
    const second = store.saveMealLog(logged({ title: "Latte", calories: 190 }));
    store.saveMealLog(logged({ date: "2026-12-19", title: "Pizza", calories: 900 }));
    assert.deepEqual(
      store.mealLogs(TODAY).map((m) => m.title),
      ["Chicken burrito bowl", "Latte"],
    );
    assert.deepEqual(
      store.mealLogsBetween("2026-12-19", TODAY).map((m) => m.title),
      ["Pizza", "Chicken burrito bowl", "Latte"],
    );
    assert.equal(store.deleteMealLog(TODAY, first.id), true);
    assert.equal(store.deleteMealLog(TODAY, first.id), false);
    assert.deepEqual(store.mealLogs(TODAY).map((m) => m.id), [second.id]);

    for (let i = 1; i < MAX_MEAL_LOGS_PER_DAY; i++) store.saveMealLog(logged({ title: `Snack ${i}` }));
    assert.throws(() => store.saveMealLog(logged({ title: "One too many" })), /at most/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a logged meal stands in for the planned meal it replaced, and extras add on", () => {
  const plan = planFor(TODAY);
  const none = dayIntake(TODAY, plan, []);
  assert.equal(none.totals.calories, 2100);
  assert.ok(none.planned.every((m) => m.replacedBy === null));

  const lunch = logged({ replaces: { slot: "Lunch", title: "Lunch bowl" } });
  const latte = logged({ title: "Latte", calories: 190, proteinG: 10, carbsG: 18, fatG: 7 });
  const day = dayIntake(TODAY, plan, [lunch, latte]);
  assert.deepEqual(
    day.planned.map((m) => [m.slot, m.replacedBy]),
    [
      ["Breakfast", null],
      ["Lunch", lunch.id],
      ["Dinner", null],
    ],
  );
  assert.equal(day.totals.calories, 700 + 700 + 620 + 190);
  assert.equal(day.totals.proteinG, 50 + 50 + 50 + 10);
  assert.equal(day.loggedTotals.calories, 810);
  assert.equal(day.loggedTotals.fiberG, 0);

  // Matched by title first, so a rebuilt plan's renamed slot still finds it; then by slot.
  const bySlot = logged({ replaces: { slot: "dinner", title: "Something renamed" } });
  assert.equal(dayIntake(TODAY, plan, [bySlot]).planned[2]!.replacedBy, bySlot.id);
  // Two logs for the same planned meal: the second is an extra.
  const again = logged({ replaces: { slot: "Lunch", title: "Lunch bowl" } });
  const twice = dayIntake(TODAY, plan, [lunch, again]);
  assert.equal(twice.planned.filter((m) => m.replacedBy).length, 1);
  assert.equal(twice.totals.calories, 1400 + 620 + 620);

  // No plan: the logged meals are the day.
  assert.equal(dayIntake(TODAY, null, [lunch]).totals.calories, 620);
});
