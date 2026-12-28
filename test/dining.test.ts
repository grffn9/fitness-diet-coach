import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import vm from "node:vm";
import {
  BackendError,
  CLI_ADAPTERS,
  type Adapter,
  type Backend,
  type ChatMessage,
  type GenerateInput,
  type RunEvent,
} from "model-backends";
import type { Asker } from "../src/agents.ts";
import {
  App,
  backendAcceptsImages,
  ImageBackendUnavailableError,
  isInvalidImageError,
  isTextOnlyRejection,
  ROOT,
  type AskOptions,
} from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import {
  checkDiningRecommendations,
  computeDiningContext,
  DINING_INSTRUCTIONS,
  diningPrompt,
  parseDiningRequest,
  recommendDining,
  TripRequiredError,
} from "../src/dining.ts";
import { dailyTargets } from "../src/nutrition.ts";
import { ValidationError } from "../src/profile.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { parseTrip } from "../src/travel.ts";
import type { DayPlan, DiningRecord } from "../src/types.ts";
import { meals, profile, WORKOUT } from "./helpers.ts";

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "fdc-dining-test-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const TODAY = "2026-12-01";
const NOW = new Date(`${TODAY}T18:00:00Z`);
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

function writeTempConfig(yaml: string): string {
  const file = path.join(tempRoot, `cfg-${Math.random().toString(36).slice(2)}.yaml`);
  writeFileSync(file, yaml);
  return file;
}

function goodDiningResponse(overrides: Record<string, unknown> = {}) {
  return {
    meals: [
      {
        rank: 1,
        name: "Grilled Salmon & Greens",
        description: "Wild salmon fillet with steamed broccoli and quinoa",
        modifications: ["Ask for lemon on the side, no butter"],
        ingredients: ["200 g salmon", "150 g broccoli", "1 cup quinoa"],
        calories: 560,
        proteinG: 46,
        carbsG: 38,
        fatG: 22,
        why: "High protein and fits your remaining daily macros.",
      },
      {
        rank: 2,
        name: "Herb Chicken Salad",
        description: "Grilled chicken breast over mixed greens",
        modifications: ["Dressing on the side, no croutons"],
        ingredients: ["180 g chicken breast", "mixed greens", "olive oil"],
        calories: 420,
        proteinG: 42,
        carbsG: 14,
        fatG: 20,
        why: "Lean protein option with light carbs.",
      },
    ],
    drinks: [
      {
        rank: 1,
        name: "Sparkling water with lime",
        description: "Zero-calorie sparkling mineral water",
        modifications: [],
        ingredients: ["sparkling water", "lime"],
        calories: 0,
        proteinG: 0,
        carbsG: 0,
        fatG: 0,
        alcoholDrinks: 0,
        why: "Fits your zero-alcohol preference and saves calories for your meal.",
      },
    ],
    notes: "Confirm salmon is cooked on a clean grill away from allergens.",
    ...overrides,
  };
}

function diningAsker(
  responder: (attempt: number, messages: ChatMessage[], options: AskOptions) => unknown,
) {
  const calls: { messages: ChatMessage[]; options: AskOptions }[] = [];
  const asker: Asker = {
    async *ask(prompt: string | ChatMessage[], options: AskOptions = {}): AsyncGenerator<RunEvent> {
      const messages =
        typeof prompt === "string" ? [{ role: "user" as const, content: prompt }] : prompt;
      calls.push({ messages: [...messages], options });
      const value = responder(calls.length, messages, options);
      yield { type: "attempt", backend: "fake", label: "Fake model" };
      yield {
        type: "text",
        text: typeof value === "string" ? value : JSON.stringify(value),
      };
      yield {
        type: "done",
        backend: "fake",
        label: "Fake model",
        inputTokens: 10,
        outputTokens: 10,
        usd: 0,
        latencyMs: 1,
      };
    },
  };
  return { asker, calls };
}

test("parseDiningRequest validates menu text, image uploads, and macros", () => {
  const textOnly = parseDiningRequest(
    { venue: "Bistro Verde", menuText: "Grilled chicken $18\nSparkling water $4" },
    TODAY,
  );
  assert.equal(textOnly.venue, "Bistro Verde");
  assert.equal(textOnly.date, TODAY);
  assert.equal(textOnly.menuImage, null);

  const withDataUrl = parseDiningRequest(
    {
      menuImage: {
        name: "menu.jpg",
        mime: "image/jpg",
        data: `data:image/jpeg;base64,${TINY_PNG_BASE64}`,
      },
    },
    TODAY,
  );
  assert.equal(withDataUrl.menuImage?.mime, "image/png", "a PNG renamed to .jpg is still a PNG");
  assert.equal(withDataUrl.menuImage?.data, TINY_PNG_BASE64);

  const withDataUrlString = parseDiningRequest(
    { menuImage: `data:image/png;base64,${TINY_PNG_BASE64}` },
    TODAY,
  );
  assert.equal(withDataUrlString.menuImage?.mime, "image/png");
  assert.equal(withDataUrlString.menuImage?.data, TINY_PNG_BASE64);

  assert.throws(
    () => parseDiningRequest({ venue: "Empty" }, TODAY),
    (e: unknown) => e instanceof ValidationError && /Paste menu text or upload/.test(e.message),
  );
  assert.throws(
    () =>
      parseDiningRequest(
        { menuImage: { name: "bad.pdf", mime: "application/pdf", data: btoa("%PDF-1.7") } },
        TODAY,
      ),
    ValidationError,
  );
  assert.throws(
    () =>
      parseDiningRequest(
        { menuImage: { name: "bad.png", mime: "image/png", data: "not!base64!" } },
        TODAY,
      ),
    ValidationError,
  );
  assert.throws(
    () =>
      parseDiningRequest(
        {
          menuImage: {
            name: "huge.png",
            mime: "image/png",
            data: Buffer.alloc(4 * 1024 * 1024 + 10, 1).toString("base64"),
          },
        },
        TODAY,
      ),
    ValidationError,
  );
  assert.throws(
    () => parseDiningRequest({ menuText: "Soup", date: "today" }, TODAY),
    ValidationError,
  );
});

test("computeDiningContext subtracts eaten meals and enforces drinking allowance", () => {
  const store = new Store(":memory:");
  const p = profile({
    sex: "female",
    drinkingLevel: "occasional",
    drinksPerWeek: 2,
  });
  store.saveProfile(p);
  const targets = dailyTargets(p, [], { trainingDay: false });
  const planMeals = meals(targets.calories, targets.proteinG, ["rice"], (i) => ({
    slot: ["Breakfast", "Lunch", "Dinner"][i] ?? "Meal",
    alcoholDrinks: i === 1 ? 1 : 0,
    drink: i === 1 ? "1 glass red wine" : "Water",
  }));
  store.savePlan({
    date: TODAY,
    createdAt: NOW.toISOString(),
    split: { id: "full_body", label: "Full body", rotation: ["a"], why: "" },
    flags: [],
    workout: WORKOUT,
    meals: { ...planMeals, targets, warnings: [] },
    models: { exercise: "fake", diet: "fake" },
  } as unknown as DayPlan);

  const ctx = computeDiningContext(p, store, {
    date: TODAY,
    consumedSlots: ["Breakfast", "Lunch"],
    eaten: { calories: 100, proteinG: 5, carbsG: 10, fatG: 2, drinks: 0 },
    remainingMacros: null,
  });
  const eatenFromSlots = planMeals.meals[0]!.calories + planMeals.meals[1]!.calories;
  assert.equal(ctx.remainingMacros.calories, Math.max(0, targets.calories - eatenFromSlots - 100));
  assert.equal(ctx.drinksUsedToday, 1);
  // Female daily cap is 1 and 1 drink was already had in Lunch -> 0 left today.
  assert.equal(ctx.maxDrinksToday, 0);

  const nonDrinker = profile({ drinkingLevel: "none" });
  const zeroCtx = computeDiningContext(nonDrinker, store, {
    date: TODAY,
    consumedSlots: [],
    eaten: {},
    remainingMacros: null,
  });
  assert.equal(zeroCtx.maxDrinksToday, 0);
});

test("going out to eat allows no alcohol under 21, and keeps the allowance at 21", () => {
  const dining = (age: number, drinks: number) => {
    const store = new Store(":memory:");
    const p = profile({ age, drinkingLevel: "regular" });
    store.saveProfile(p);
    const ctx = computeDiningContext(p, store, {
      date: TODAY,
      consumedSlots: [],
      eaten: { drinks },
      remainingMacros: null,
    });
    const req = { date: TODAY, venue: "", menuText: "Red wine", menuImage: null };
    const { drinking } = JSON.parse(diningPrompt(p, req, ctx, null));
    const wine = { drinks: [{ rank: 1, name: "Red wine", alcoholDrinks: 1 }] };
    const { problems } = checkDiningRecommendations(
      wine,
      p,
      ctx.maxDrinksToday,
      ctx.drinkingNote,
      "Red wine",
    );
    return { ctx, drinking, problems };
  };
  for (const age of [13, 20]) {
    for (const had of [0, 1]) {
      const { ctx, drinking, problems } = dining(age, had);
      assert.equal(ctx.maxDrinksToday, 0);
      assert.match(ctx.drinkingNote, /under 21/);
      assert.equal(drinking.maxAlcoholicDrinksToday, 0);
      assert.match(drinking.rule, /under 21/);
      assert.ok(problems.some((p) => /contains alcohol.*under 21/.test(p)));
    }
  }
  assert.equal(dining(21, 0).ctx.maxDrinksToday, 2);
  assert.equal(dining(21, 1).ctx.maxDrinksToday, 1);
  assert.deepEqual(dining(21, 0).problems, []);
});

test("the dining prompt carries the medical notes, and what kidney disease means", () => {
  const store = new Store(":memory:");
  const hardRules = (medicalNotes: string): Record<string, unknown> => {
    const p = profile({ medicalNotes });
    store.saveProfile(p);
    const req = { date: TODAY, venue: "", menuText: "Grilled salmon", menuImage: null };
    const ctx = computeDiningContext(p, store, {
      date: TODAY,
      consumedSlots: [],
      eaten: {},
      remainingMacros: null,
    });
    const prompt = JSON.parse(diningPrompt(p, req, ctx, null)) as {
      dailyTargets: { proteinG: number };
      hardRules: Record<string, unknown>;
    };
    return { ...prompt.hardRules, proteinG: prompt.dailyTargets.proteinG };
  };
  const ckd = hardRules("CKD 4, protein max 48 g/day");
  assert.equal(ckd.proteinG, 64);
  assert.equal(ckd.medicalNotes, "CKD 4, protein max 48 g/day");
  assert.ok("kidneyDisease" in ckd);
  assert.ok(!("kidneyDisease" in hardRules("reflux: nothing spicy")));
  assert.match(DINING_INSTRUCTIONS, /hardRules\.medicalNotes.*in any form\. Infer from it/);
});

test("dining in pregnancy sends back foods to avoid, and only then", () => {
  const dish = (overrides: Record<string, unknown>) => ({
    ...goodDiningResponse().meals[0],
    name: "Turkey club",
    description: "",
    ingredients: ["deli turkey", "bread"],
    modifications: [],
    why: "Good protein.",
    ...overrides,
  });
  const check = (conditions: string[], overrides: Record<string, unknown> = {}) =>
    checkDiningRecommendations(
      { meals: [dish(overrides)], drinks: [] },
      profile({ sex: "female", conditions }),
      0,
      "",
    ).problems;
  assert.match(check(["pregnancy"]).join(), /deli meat.*check with your clinician/);
  assert.deepEqual(check([]), []);
  const heated = { modifications: ["ask for the turkey heated until steaming"] };
  assert.deepEqual(check(["pregnancy"], heated), []);
  const why = "Safer than the ham sandwich or the swordfish.";
  assert.deepEqual(check(["pregnancy"], { ingredients: ["grilled chicken"], why }), []);
  const ceviche = { name: "Ceviche", ingredients: ["sea bass", "lime"] };
  assert.match(check(["pregnancy"], ceviche).join(), /raw fish/);
});

test("the dining prompt drops keto during pregnancy and keeps it otherwise", () => {
  const store = new Store(":memory:");
  const prompt = (conditions: string[]) => {
    const p = profile({ sex: "female", dietStyle: "keto", conditions });
    store.saveProfile(p);
    const req = { date: TODAY, venue: "", menuText: "Grilled salmon", menuImage: null };
    const day = { date: TODAY, consumedSlots: [], eaten: {}, remainingMacros: null };
    return JSON.parse(diningPrompt(p, req, computeDiningContext(p, store, day), null)) as {
      dailyTargets: { carbsG: number };
      hardRules: Record<string, unknown>;
    };
  };
  const pregnant = prompt(["pregnancy"]);
  assert.ok(pregnant.dailyTargets.carbsG >= 175);
  assert.equal(pregnant.hardRules.dietStyle, "omnivore");
  assert.ok("ketoOff" in pregnant.hardRules);
  assert.match(String(pregnant.hardRules.pregnancyFoodSafety), /raw or undercooked fish/);
  const other = prompt([]);
  assert.equal(other.dailyTargets.carbsG, 25);
  assert.equal(other.hardRules.dietStyle, "keto");
  assert.ok(!("ketoOff" in other.hardRules));
  assert.ok(!("pregnancyFoodSafety" in other.hardRules));
});

test("menu picks are checked against food-group allergies", () => {
  const drink = { name: "House shake", ingredients: ["whole milk"], alcoholDrinks: 0 };
  const check = (allergies: string) =>
    checkDiningRecommendations(
      { ...goodDiningResponse(), drinks: [drink] },
      profile({ allergies }),
      0,
      "",
    ).value!;
  const flagged = check("seafood and dairy");
  assert.deepEqual(flagged.meals[0]?.warnings, ["allergy: seafood"]);
  assert.deepEqual(flagged.meals[1]?.warnings, []);
  assert.deepEqual(flagged.drinks[0]?.warnings, ["allergy: dairy"]);
  assert.deepEqual(check("tree nuts").warnings, []);
  const worded = check("kiwi allergy or allergic to salmon");
  assert.deepEqual(worded.meals[0]?.warnings, ["allergy: allergic to salmon"]);
  assert.deepEqual(worded.meals[1]?.warnings, []);
});

/** The warnings on a plain chicken dish with this description and these changes. */
function pickWarnings(dish: {
  description?: string;
  modifications?: string[];
  name?: string;
  why?: string;
}) {
  const value = checkDiningRecommendations(
    {
      ...goodDiningResponse(),
      meals: [{ name: "Chicken plate", ingredients: ["chicken breast"], ...dish }],
      drinks: [],
    },
    profile({ allergies: "peanuts, tree nuts", constraints: ["dairy_free"] }),
    0,
    "",
  ).value!;
  return value.meals[0]!.warnings;
}

test("a reason that puts an allergen in the dish is reported", () => {
  for (const why of [
    "Tossed in a rich peanut sauce",
    "High in protein, and the peanut sauce adds healthy fats.",
    "The noodles come in peanut sauce, so ask for extra lime.",
  ]) {
    assert.deepEqual(pickWarnings({ why }), ["allergy: peanuts"], why);
  }
});

test("a reason that says the allergen is left out isn't reported", () => {
  for (const why of [
    "No peanuts, and high in protein.",
    "Ask for it without peanuts.",
    "Hold the peanuts and it fits your day.",
    "Swapping the peanut sauce for salsa keeps it safe.",
    "Unlike the peanut noodles, this suits your allergy.",
    "Safe for a peanut allergy; confirm the sauce has no nuts.",
    "Dairy-free and lighter than the creamy pasta.",
  ]) {
    assert.deepEqual(pickWarnings({ why }), [], why);
  }
});

test("a dish whose reason names an allergen is excluded, and allergy reminders in notes pass", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile({ allergies: "peanuts" }));
  const pick = (name: string, why: string) => ({ name, ingredients: ["noodles"], why });
  const answer = {
    meals: [
      pick("House noodles", "Tossed in a rich peanut sauce"),
      pick("Garlic noodles", "Ask for it without peanuts."),
    ],
    drinks: [],
    notes: "Tell the kitchen about your peanut allergy and ask if the sauces contain peanuts.",
  };
  const { asker } = diningAsker(() => answer);
  const req = parseDiningRequest({ menuText: "House noodles\nGarlic noodles" }, TODAY);
  const { recommendations } = await recommendDining(asker, store, req, { now: () => NOW });
  assert.deepEqual(
    recommendations.meals.map((item) => item.name),
    ["Garlic noodles"],
  );
  assert.deepEqual(recommendations.warnings, ['Excluded meal "House noodles" (allergy: peanuts)']);
  assert.equal(recommendations.notes, answer.notes);
});

test("a change that adds an allergen or breaks a diet rule is reported", () => {
  for (const [change, label] of [
    ["Swap fries for mac and cheese", "dairy"],
    ["Add peanut sauce", "allergy: peanuts"],
    ["Peanut sauce on the side", "allergy: peanuts"],
    ["Swap the salsa for peanut sauce", "allergy: peanuts"],
    ["Swap in peanut sauce for the salsa", "allergy: peanuts"],
    ["Swap peanut sauce in for the salsa", "allergy: peanuts"],
    ["Swap the dairy-free dressing for cheese", "dairy"],
    ["Replace the fries with mac and cheese", "dairy"],
    ["Substitute peanut sauce for the salsa", "allergy: peanuts"],
    ["Leave the peanut sauce on and the cilantro off", "allergy: peanuts"],
    ["Instead of fries get mac and cheese", "dairy"],
    ["Hold the cilantro and add peanut sauce", "allergy: peanuts"],
    ["Skip the bread and peanut sauce", "allergy: peanuts"],
    ["Swap the fries and get peanut sauce for free", "allergy: peanuts"],
    ["No extra cheese", "dairy"],
    ["No need to skip the peanut sauce", "allergy: peanuts"],
    ["Don't hold the cheese", "dairy"],
    ["No cilantro, crushed peanuts on top", "allergy: peanuts"],
    ["No cilantro, peanuts or salsa on top", "allergy: peanuts"],
    ["No dressing, peanut or sesame sauce", "allergy: peanuts"],
    ["No cilantro, toasted peanuts or salsa", "allergy: peanuts"],
    ["No cilantro, peanuts", "allergy: peanuts"],
    ["No cilantro peanuts or salsa", "allergy: peanuts"],
    ["Don't leave the cheese out", "dairy"],
    ["Leave the cheese out on the side", "dairy"],
    ["Leave half the cheese out", "dairy"],
    ["Leave the cheese and take the onions out", "dairy"],
    ["Leave the bacon or cheese out", "dairy"],
    ["Put it on the side rather than leave the cheese out", "dairy"],
    ["Cheese rather than salsa", "dairy"],
    ["Don't use salsa rather than cheese", "dairy"],
    ["Grated rather than melted cheese", "dairy"],
    ["Pepperoni rather than cheese pizza", "dairy"],
    ["Rather than cheese on top, serve it on the side", "dairy"],
  ] as const) {
    assert.deepEqual(pickWarnings({ modifications: [change] }), [label], change);
  }
});

test("a change that removes an allergen isn't reported", () => {
  for (const change of [
    "No cheese",
    "Ask for no shredded parmesan cheese",
    "Swap the peanut sauce for salsa",
    "Swap out the mac and cheese for steamed vegetables",
    "Replace the creamy peanut dressing with oil and vinegar",
    "Hold the cheese",
    "Skip the bread and butter",
    "Skip the garlic butter",
    "Leave off the crushed peanuts",
    "Don’t add cheese",
    "Avocado instead of cheese",
    "No croutons or cheese",
    "Remove the cheese, dressing on the side",
    "Swap the milk for oat milk",
    "Swap the buttermilk cream dressing for oil",
    "Dairy-free cheese instead of regular cheese",
    "Leave the cheese out",
    "Leave the crushed peanuts off, please",
    "Leave the peanut sauce out.",
    "Salsa rather than cheese",
    "Salsa rather than the cheese, please",
    "No croutons, cheese or peanuts",
    "No cheese, sour cream, or peanuts",
  ]) {
    assert.deepEqual(pickWarnings({ modifications: [change] }), [], change);
  }
});

/** What's wrong with a cola ordered with this change, with `maxDrinks` left today. */
function colaCheck(change: string, maxDrinks = 0) {
  const { value, problems } = checkDiningRecommendations(
    { meals: [], drinks: [{ name: "Cola", modifications: [change] }] },
    profile(),
    maxDrinks,
    "No alcohol: you don't drink.",
  );
  return { warnings: value!.drinks[0]!.warnings, problems };
}

test("a pick that names alcohol after an alcohol-free drink is reported when none is allowed", () => {
  const warnings = (text: string) =>
    [{ name: text }, { description: text }, { ingredients: [text] }].map(
      (part) =>
        checkDiningRecommendations(
          { meals: [], drinks: [{ name: "House drink", ...part }] },
          profile(),
          0,
          "No alcohol: you don't drink.",
        ).value!.drinks[0]!.warnings,
    );
  const reported = ["no alcohol allowed"];
  for (const text of [
    "Non-alcoholic beer and a negroni",
    "Alcohol-free beer with a shot of vodka",
  ]) {
    assert.deepEqual(warnings(text), [reported, reported, reported], text);
  }
  for (const text of ["Non-alcoholic sparkling wine", "Non-alcoholic gin and tonic"]) {
    assert.deepEqual(warnings(text), [[], [], []], text);
  }
});

test("a change that adds alcohol is reported when none is allowed", () => {
  for (const change of [
    "Add a shot of rum",
    "Swap the cola for a beer",
    "Swap the wine for a glass of prosecco",
    "Swap the sparkling water for red wine",
    "Swap the alcohol-free beer for a lager",
    "Use alcohol-free beer and add a shot of vodka",
    "Make it an alcohol-free beer or a lager",
    "Swap in a beer for the cola",
    "Hold the ice and add rum",
    "Skip the wine and add a beer",
    "Don't skip the rum",
    "No extra shot of rum",
    "Rum on the side",
    "Make it a mojito",
    "Swap the virgin mojito for a mojito",
    "Make it a virgin mojito and add rum",
    "Add a splash of Baileys",
    "Add a glass of rosé",
    "Don't leave the rum out",
    "Leave the rum in and the ice out",
    "Rum rather than cola",
    "Red rather than white wine",
    "Gold rather than dark rum",
    "A glass of white rather than a glass of red wine",
    "No cola, beer or wine instead",
    "No cola, a glass of wine",
    "No cola, a beer or cider",
    "No cola, glass of red wine or cider",
  ]) {
    const { warnings, problems } = colaCheck(change);
    assert.deepEqual(warnings, ["no alcohol allowed"], change);
    assert.deepEqual(
      problems,
      [`'${change}' adds alcohol to Cola. No alcohol: you don't drink.`],
      change,
    );
  }
});

test("a change that takes alcohol out isn't reported", () => {
  for (const change of [
    "Swap the wine for sparkling water",
    "Swap the glass of red wine for sparkling water",
    "Swap the beer for an alcohol-free beer",
    "Replace the rum and cola with a plain cola",
    "Hold the rum",
    "Skip the shot of rum",
    "Don't add a splash of brandy",
    "No alcohol",
    "No beer or wine",
    "No red wine or brandy",
    "Leave out the white wine",
    "Sparkling water instead of wine",
    "Ask for the rum-free version",
    "Swap the cola for ginger beer",
    "Red wine vinegar on the side",
    "Swap the mojito for a virgin mojito",
    "Make it a virgin gin and tonic",
    "Skip the splash of triple sec",
    "Swap the rosé for sparkling water",
    "Hold the Kahlúa",
    "Leave the rum out",
    "Leave the shot of rum out",
    "Leave the red wine off",
    "Sparkling water rather than wine",
    "Cola rather than a glass of wine",
    "No beer, wine or spirits",
    "No beer, wine, or spirits",
  ]) {
    assert.deepEqual(colaCheck(change), { warnings: [], problems: [] }, change);
  }
});

test("a change that adds alcohol is left alone when a drink is allowed", () => {
  assert.deepEqual(colaCheck("Add a shot of rum", 1), { warnings: [], problems: [] });
});

test("a pick whose changes add alcohol is sent back, then dropped before saving", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const { asker, calls } = diningAsker(() =>
    goodDiningResponse({
      drinks: [{ name: "Sparkling water", modifications: ["Add a shot of rum"] }],
    }),
  );
  const record = await recommendDining(
    asker,
    store,
    parseDiningRequest({ menuText: "Grilled Salmon, Herb Chicken Salad, Sparkling Water" }, TODAY),
    { now: () => NOW },
  );
  assert.equal(calls.length, 2);
  assert.match(calls[1]!.messages.at(-1)!.content, /'Add a shot of rum' adds alcohol/);
  assert.deepEqual(record.recommendations.drinks, []);
  assert.match(record.recommendations.warnings.join(), /^Excluded drink .*\(no alcohol allowed\)$/);
});

test("wheat buns, tortillas and noodles can be swapped out or skipped, but not swapped in", () => {
  const warnings = (change: string) =>
    checkDiningRecommendations(
      { meals: [{ name: "Chicken plate", modifications: [change] }] },
      profile({ constraints: ["gluten_free"] }),
      0,
      "",
    ).value!.warnings;
  for (const change of [
    "Swap the brioche bun for a gluten-free bun",
    "Swap the noodles for zucchini noodles",
    "Leave the brioche bun out",
    "Skip the flour tortilla",
    "No garlic bread",
  ]) {
    assert.deepEqual(warnings(change), [], change);
  }
  for (const change of [
    "Swap the gluten-free bun for a brioche bun",
    "Swap the zucchini noodles for egg noodles",
    "Swap the salad and add garlic bread for a treat",
    "Multigrain rather than wheat bread",
  ]) {
    assert.deepEqual(warnings(change), ["gluten"], change);
  }
});

test("an allergen named after something else is left out is still reported", () => {
  for (const [description, label] of [
    ["No cilantro but crushed peanuts on top", "allergy: peanuts"],
    ["Made without dairy and finished in a peanut sauce", "allergy: peanuts"],
    ["No cilantro, crushed peanuts on top", "allergy: peanuts"],
    ["No dairy peanut sauce", "allergy: peanuts"],
    ["No garlic peanut sauce", "allergy: peanuts"],
    ["No-bake peanut bar", "allergy: peanuts"],
    ["Free of dairy and peanut-crusted", "allergy: peanuts"],
    ["Served with or without peanuts", "allergy: peanuts"],
    ["Cannot be made without peanuts", "allergy: peanuts"],
    ["Not suitable for people with a peanut allergy", "allergy: peanuts"],
    ["No nuts except cashews", "allergy: tree nuts"],
  ] as const) {
    assert.deepEqual(pickWarnings({ description }), [label], description);
  }
  assert.deepEqual(pickWarnings({ name: "Chicken with or without peanuts" }), ["allergy: peanuts"]);
});

test("a description that says a dish has no nuts isn't reported", () => {
  for (const description of [
    "No nuts",
    "Contains no peanuts or tree nuts",
    "Made without any nuts, topped with herbs",
    "Free from peanuts",
    "Free of nuts or dairy",
    "Nut-free and peanut-free",
    "Does not contain nuts",
    "Not spicy with no nuts",
    "Zero nuts",
  ]) {
    assert.deepEqual(pickWarnings({ description }), [], description);
  }
});

test("a pick whose changes add an allergen is sent back, then dropped before saving", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile({ allergies: "peanuts" }));
  const { asker, calls } = diningAsker(() => {
    const answer = goodDiningResponse();
    answer.meals[0]!.modifications = ["Add peanut sauce"];
    return answer;
  });
  const record = await recommendDining(
    asker,
    store,
    parseDiningRequest({ menuText: "Grilled Salmon, Herb Chicken Salad, Sparkling Water" }, TODAY),
    { now: () => NOW },
  );
  assert.equal(calls.length, 2);
  assert.match(calls[1]!.messages.at(-1)!.content, /'Add peanut sauce' \(allergy: peanuts\)/);
  assert.deepEqual(
    record.recommendations.meals.map((m) => m.name),
    ["Herb Chicken Salad"],
  );
  assert.deepEqual(record.recommendations.warnings, [
    'Excluded meal "Grilled Salmon & Greens" (allergy: peanuts)',
  ]);
});

test("recommendDining checks allergies, constraints, and alcohol limits and retries violations", async () => {
  const store = new Store(":memory:");
  store.saveProfile(
    profile({
      allergies: "peanuts",
      constraints: ["gluten_free"],
      drinkingLevel: "none",
      drinkingNotes: "Sparkling water or herbal tea",
    }),
  );

  const { asker, calls } = diningAsker((attempt) =>
    attempt === 1
      ? goodDiningResponse({
          meals: [
            {
              rank: 1,
              name: "Peanut Pad Thai",
              description: "Noodles with peanut sauce",
              modifications: [],
              ingredients: ["wheat noodles", "peanuts"],
              calories: 650,
              proteinG: 25,
              carbsG: 70,
              fatG: 28,
              why: "Popular dish.",
            },
          ],
          drinks: [
            {
              rank: 1,
              name: "Craft IPA",
              description: "Hoppy beer",
              modifications: [],
              ingredients: ["beer"],
              calories: 210,
              proteinG: 2,
              carbsG: 18,
              fatG: 0,
              alcoholDrinks: 1,
              why: "House favorite.",
            },
          ],
        })
      : goodDiningResponse(),
  );

  const record = await recommendDining(
    asker,
    store,
    parseDiningRequest(
      {
        venue: "River Thai",
        menuText: "Pad Thai, Grilled Salmon, Herb Chicken Salad, Sparkling Water, Craft IPA",
      },
      TODAY,
    ),
    { now: () => NOW },
  );

  assert.equal(calls.length, 2);
  const prompt = JSON.parse(calls[0]!.messages[0]!.content);
  assert.equal(prompt.hardRules.allergies, "peanuts");
  assert.equal(prompt.drinking.maxAlcoholicDrinksToday, 0);
  assert.ok(prompt.remainingDailyMacros.calories > 1000);
  const retryFeedback = calls[1]!.messages.at(-1)!.content;
  assert.match(retryFeedback, /allergy: peanuts/i);
  assert.match(retryFeedback, /alcohol/i);

  assert.equal(record.sourceType, "text");
  assert.equal(record.venue, "River Thai");
  assert.equal(record.recommendations.meals[0]?.rank, 1);
  assert.equal(record.recommendations.meals[0]?.name, "Grilled Salmon & Greens");
  assert.equal(record.recommendations.drinks[0]?.name, "Sparkling water with lime");
  assert.deepEqual(record.recommendations.warnings, []);
  assert.equal(store.diningRecords.length, 1);

  // Unresolved hard-rule violations (allergies, dietary constraints, alcohol limits) are excluded
  // from the returned ranking after retry, keeping only safe items re-ranked sequentially.
  const stubbornMixed = diningAsker(() => ({
    meals: [
      {
        rank: 1,
        name: "Peanut Noodles",
        description: "Noodles with peanuts",
        modifications: [],
        ingredients: ["peanuts", "wheat noodles"],
        calories: 500,
        proteinG: 20,
        carbsG: 60,
        fatG: 18,
        why: "Quick.",
      },
      {
        rank: 2,
        name: "Grilled Salmon & Greens",
        description: "Wild salmon fillet with broccoli",
        modifications: ["No butter"],
        ingredients: ["200 g salmon", "150 g broccoli"],
        calories: 520,
        proteinG: 45,
        carbsG: 14,
        fatG: 28,
        why: "Safe and high protein.",
      },
    ],
    drinks: [
      {
        rank: 1,
        name: "Craft IPA",
        description: "Beer",
        modifications: [],
        ingredients: ["beer"],
        calories: 210,
        proteinG: 2,
        carbsG: 18,
        fatG: 0,
        alcoholDrinks: 1,
        why: "House favorite.",
      },
      {
        rank: 2,
        name: "Sparkling water with lime",
        description: "Zero-proof",
        modifications: [],
        ingredients: ["sparkling water", "lime"],
        calories: 0,
        proteinG: 0,
        carbsG: 0,
        fatG: 0,
        alcoholDrinks: 0,
        why: "Zero alcohol.",
      },
    ],
    notes: "Ask kitchen to use a clean pan.",
  }));
  const filtered = await recommendDining(
    stubbornMixed.asker,
    store,
    parseDiningRequest(
      { menuText: "Peanut Noodles, Grilled Salmon, Craft IPA, Sparkling water" },
      TODAY,
    ),
    { now: () => NOW },
  );
  assert.deepEqual(
    filtered.recommendations.meals.map((m) => ({ rank: m.rank, name: m.name })),
    [{ rank: 1, name: "Grilled Salmon & Greens" }],
  );
  assert.deepEqual(
    filtered.recommendations.drinks.map((d) => ({ rank: d.rank, name: d.name })),
    [{ rank: 1, name: "Sparkling water with lime" }],
  );
  assert.ok(
    filtered.recommendations.warnings.some((w) => /Excluded meal "Peanut Noodles"/i.test(w)),
  );
  assert.ok(filtered.recommendations.warnings.some((w) => /Excluded drink "Craft IPA"/i.test(w)));

  // When every meal returned breaks a hard rule, meals ends up empty rather than recommending unsafe dishes.
  const allUnsafe = diningAsker(() =>
    goodDiningResponse({
      meals: [
        {
          rank: 1,
          name: "Peanut Noodles",
          description: "Noodles with peanuts",
          modifications: [],
          ingredients: ["peanuts", "wheat noodles"],
          calories: 500,
          proteinG: 20,
          carbsG: 60,
          fatG: 18,
          why: "Quick.",
        },
      ],
    }),
  );
  const noneSafe = await recommendDining(
    allUnsafe.asker,
    store,
    parseDiningRequest({ menuText: "Peanut Noodles" }, TODAY),
    { now: () => NOW },
  );
  assert.deepEqual(noneSafe.recommendations.meals, []);
  assert.ok(
    noneSafe.recommendations.warnings.some((w) => /Excluded meal "Peanut Noodles"/i.test(w)),
  );

  // Allergens stated only in the dish description (e.g. "served with crushed peanuts") are caught
  // and excluded, while negated phrasing ("without peanuts") does not trigger a false exclusion.
  const hiddenInDescription = diningAsker(() => ({
    meals: [
      {
        rank: 1,
        name: "House Salad",
        description: "Mixed greens served with crushed peanuts",
        modifications: [],
        ingredients: ["greens"],
        calories: 320,
        proteinG: 8,
        carbsG: 18,
        fatG: 24,
        why: "Light starter.",
      },
      {
        rank: 2,
        name: "Chicken Greens Bowl",
        description: "Mixed greens without peanuts, topped with grilled chicken",
        modifications: ["No dressing"],
        ingredients: ["greens", "chicken breast"],
        calories: 440,
        proteinG: 44,
        carbsG: 16,
        fatG: 18,
        why: "High protein and safe.",
      },
    ],
    drinks: [],
    notes: "Confirm salad prep surface.",
  }));
  const descChecked = await recommendDining(
    hiddenInDescription.asker,
    store,
    parseDiningRequest({ menuText: "House Salad, Chicken Greens Bowl" }, TODAY),
    { now: () => NOW },
  );
  assert.deepEqual(
    descChecked.recommendations.meals.map((m) => ({ rank: m.rank, name: m.name })),
    [{ rank: 1, name: "Chicken Greens Bowl" }],
  );
  assert.ok(
    descChecked.recommendations.warnings.some((w) => /Excluded meal "House Salad"/i.test(w)),
  );

  // Dishes absent from pasted menu text are rejected on retry and excluded if still returned.
  const ungrounded = diningAsker(() => goodDiningResponse());
  const groundedRecord = await recommendDining(
    ungrounded.asker,
    store,
    parseDiningRequest({ menuText: "Grilled salmon $20\nSparkling water $3" }, TODAY),
    { now: () => NOW },
  );
  assert.equal(ungrounded.calls.length, 2);
  assert.match(ungrounded.calls[1]!.messages.at(-1)!.content, /not on the submitted menu/i);
  assert.deepEqual(
    groundedRecord.recommendations.meals.map((m) => m.name),
    ["Grilled Salmon & Greens"],
  );
  assert.deepEqual(
    groundedRecord.recommendations.drinks.map((d) => d.name),
    ["Sparkling water with lime"],
  );
  assert.ok(
    groundedRecord.recommendations.warnings.some((w) =>
      /Excluded meal "Herb Chicken Salad".*not on submitted menu/i.test(w),
    ),
  );
});

test("POST /api/dining accepts menu image when non-CLI image-capable backend is available", async () => {
  const mixedConfig = writeTempConfig(`
accounts:
  sub: { label: Copilot CLI, kind: subscription }
  gem: { label: Gemini API, kind: free }
backends:
  - { id: copilot-cli, account: sub, adapter: copilot, model: m }
  - { id: gemini-vision, account: gem, adapter: gemini, model: gemini-3.8-flash, apiKeyEnv: GEM_KEY }
`);
  const seen: { backendId: string; attachments: number }[] = [];
  const app = new App({
    configFile: mixedConfig,
    dataDir: ":memory:",
    env: { GEM_KEY: "test-key" },
    adapters: {
      copilot: async function* (backend, input) {
        seen.push({ backendId: backend.id, attachments: input.attachments.length });
        yield { type: "text", text: JSON.stringify(goodDiningResponse()) };
      },
      gemini: async function* (backend, input) {
        seen.push({ backendId: backend.id, attachments: input.attachments.length });
        yield { type: "text", text: JSON.stringify(goodDiningResponse()) };
        yield { type: "usage", inputTokens: 12, outputTokens: 20 };
      },
    },
    hasCommand: () => true,
  });
  const auth = new AuthStore(":memory:");
  const server = createServer({
    app,
    auth,
    asker: app,
    publicDir: path.join(ROOT, "public"),
    now: () => NOW,
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const reg = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "photo_user", password: "photo-password-123" }),
    });
    const { token } = (await reg.json()) as { token: string };
    await fetch(`${base}/api/profile`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        name: "Photo",
        age: 31,
        sex: "male",
        heightCm: 178,
        weightKg: 76,
        goal: "recomposition",
        experience: "intermediate",
        trainingDays: [1, 3, 5],
        equipment: "full_gym",
      }),
    });

    const res = await fetch(`${base}/api/dining`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        venue: "Harbor Grill",
        menuImage: { name: "dinner.png", mime: "image/png", data: TINY_PNG_BASE64 },
      }),
    });
    assert.equal(res.status, 200);
    const record = (await res.json()) as DiningRecord;
    assert.equal(record.sourceType, "image");
    assert.equal(record.imageName, "dinner.png");
    assert.equal(record.recommendations.meals[0]?.name, "Grilled Salmon & Greens");
    assert.deepEqual(seen, [{ backendId: "gemini-vision", attachments: 1 }]);
  } finally {
    app.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("App skips CLI backends for menu images and routes images directly through model-backends", async () => {
  const cfg = writeTempConfig(`
accounts:
  sub: { label: Copilot CLI, kind: subscription }
  claude: { label: Claude CLI, kind: subscription }
  gem: { label: Gemini API, kind: free }
backends:
  - { id: copilot-cli, account: sub, adapter: copilot, model: m }
  - { id: claude-cli, account: claude, adapter: claude-cli, model: m }
  - { id: gemini-vision, account: gem, adapter: gemini, model: gemini-3.8-flash, apiKeyEnv: GEM_KEY }
`);

  const invoked: {
    backendId: string;
    adapter: string;
    attachments: GenerateInput["attachments"];
  }[] = [];
  const makeAdapter = (name: string): Adapter =>
    async function* (backend, input) {
      invoked.push({
        backendId: backend.id,
        adapter: name,
        attachments: input.attachments,
      });
      yield { type: "text", text: JSON.stringify(goodDiningResponse()) };
      yield { type: "usage", inputTokens: 10, outputTokens: 10 };
    };

  const app = new App({
    configFile: cfg,
    dataDir: ":memory:",
    env: { GEM_KEY: "test-key" },
    adapters: {
      copilot: makeAdapter("copilot"),
      "claude-cli": makeAdapter("claude-cli"),
      gemini: makeAdapter("gemini"),
    },
    hasCommand: () => true,
  });

  try {
    assert.equal(app.hasImageBackend(), true);
    const imgAttachment = { name: "photo.png", mime: "image/png", data: TINY_PNG_BASE64 };
    assert.deepEqual(
      app.candidates({ attachments: [imgAttachment] }).map((b) => b.id),
      ["gemini-vision"],
    );

    const store = new Store(":memory:");
    store.saveProfile(profile());

    // Text request uses the first backend (copilot CLI).
    await recommendDining(
      app,
      store,
      parseDiningRequest(
        { menuText: "Grilled salmon $22\nHerb chicken salad $16\nSparkling water $3" },
        TODAY,
      ),
      { now: () => NOW },
    );
    assert.equal(invoked[0]?.backendId, "copilot-cli");
    assert.equal(invoked[0]?.attachments.length, 0);

    // Image request skips CLI backends and delivers the image attachment to Gemini.
    const imgRecord = await recommendDining(
      app,
      store,
      parseDiningRequest({ menuImage: imgAttachment }, TODAY),
      { now: () => NOW },
    );
    assert.equal(invoked[1]?.backendId, "gemini-vision");
    assert.equal(invoked[1]?.attachments.length, 1);
    assert.equal(invoked[1]?.attachments[0]?.mime, "image/png");
    assert.equal(invoked[1]?.attachments[0]?.data, TINY_PNG_BASE64);
    assert.equal(imgRecord.sourceType, "image");
    assert.equal(imgRecord.imageName, "photo.png");
  } finally {
    app.close();
  }
});

test("prompts to paste menu text when only CLI backends are available", async () => {
  const cliOnlyConfig = writeTempConfig(`
accounts:
  sub: { label: Copilot CLI, kind: subscription }
backends:
  - { id: copilot-cli, account: sub, adapter: copilot, model: m }
`);
  const mixedNoApiKeysConfig = writeTempConfig(`
accounts:
  sub: { label: Copilot CLI, kind: subscription }
  gem: { label: Gemini API, kind: free }
backends:
  - { id: copilot-cli, account: sub, adapter: copilot, model: m }
  - { id: gemini-vision, account: gem, adapter: gemini, model: gemini-3.8-flash, apiKeyEnv: GEM_KEY }
`);

  for (const configFile of [cliOnlyConfig, mixedNoApiKeysConfig]) {
    let cliCalled = false;
    const cliAdapter: Adapter = async function* () {
      cliCalled = true;
      yield { type: "text", text: "{}" };
    };
    const app = new App({
      configFile,
      dataDir: ":memory:",
      env: {}, // No API keys set -> only CLI backend is available
      adapters: { copilot: cliAdapter, gemini: cliAdapter },
      hasCommand: () => true,
    });

    try {
      assert.equal(app.hasImageBackend(), false);
      const store = new Store(":memory:");
      store.saveProfile(profile());

      await assert.rejects(
        recommendDining(
          app,
          store,
          parseDiningRequest(
            { menuImage: { name: "menu.png", mime: "image/png", data: TINY_PNG_BASE64 } },
            TODAY,
          ),
          { now: () => NOW },
        ),
        (err: unknown) =>
          err instanceof ImageBackendUnavailableError && /paste.*menu text/i.test(err.message),
      );
      assert.equal(cliCalled, false, "CLI adapter must never be called for an image request");
    } finally {
      app.close();
    }
  }
});

test("recommendDining includes active trip context when linked from Travel mode", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const { asker, calls } = diningAsker(() => goodDiningResponse());

  // Requesting linkTravel: true without an active trip fails with 409 TripRequiredError.
  await assert.rejects(
    recommendDining(
      asker,
      store,
      parseDiningRequest({ menuText: "Ramen", linkTravel: true }, TODAY),
      { now: () => NOW },
    ),
    TripRequiredError,
  );

  const trip = parseTrip(
    {
      location: "Tokyo",
      durationDays: 5,
      equipment: "bands",
      equipmentNotes: "",
      primaryFoodSource: "restaurants_and_convenience",
      foodNotes: "ramen shops and izakayas",
    },
    TODAY,
    NOW,
  );
  store.startTrip(trip, TODAY);

  const linked = await recommendDining(
    asker,
    store,
    parseDiningRequest(
      {
        venue: "Izakaya",
        menuText: "Yakitori, Grilled Salmon, Herb Chicken Salad, Edamame, Sparkling Water",
        linkTravel: true,
      },
      TODAY,
    ),
    { now: () => NOW },
  );
  const linkedPrompt = JSON.parse(calls[0]!.messages[0]!.content);
  assert.equal(linkedPrompt.travel.location, "Tokyo");
  assert.equal(linkedPrompt.travel.primaryFoodSource, "restaurants_and_convenience");
  assert.equal(linked.travel?.location, "Tokyo");
  assert.equal(linked.travel?.tripId, trip.id);

  // Explicit linkTravel: false runs standalone without attaching the trip.
  const standalone = await recommendDining(
    asker,
    store,
    parseDiningRequest(
      { menuText: "Herb Chicken Salad, Grilled Salmon, Sparkling Water", linkTravel: false },
      TODAY,
    ),
    { now: () => NOW },
  );
  const standalonePrompt = JSON.parse(calls[1]!.messages[0]!.content);
  assert.equal(standalonePrompt.travel, undefined);
  assert.equal(standalone.travel, undefined);
});

test("dining API requires session auth, handles CLI-only image fallback, and isolates users in dataDir", async () => {
  const dir = mkdtempSync(path.join(tempRoot, "srv-users-"));
  const auth = new AuthStore(dir);
  const cliOnlyConfig = writeTempConfig(`
accounts:
  sub: { label: Copilot CLI, kind: subscription }
backends:
  - { id: copilot-cli, account: sub, adapter: copilot, model: m }
`);
  const cliApp = new App({
    configFile: cliOnlyConfig,
    dataDir: ":memory:",
    env: {},
    adapters: {
      copilot: async function* () {
        yield { type: "text", text: JSON.stringify(goodDiningResponse()) };
        yield { type: "usage", inputTokens: 1, outputTokens: 1 };
      },
    },
    hasCommand: () => true,
  });

  const server = createServer({
    app: cliApp,
    auth,
    asker: cliApp,
    publicDir: path.join(ROOT, "public"),
    now: () => NOW,
    log: () => {},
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
    return async (method: string, url: string, body?: unknown) => {
      const r = await fetch(base + url, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, data: await r.json() };
    };
  };

  try {
    // Unauthenticated dining requests fail with 401.
    assert.equal((await fetch(`${base}/api/dining`)).status, 401);
    assert.equal(
      (
        await fetch(`${base}/api/dining`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ menuText: "Salad" }),
        })
      ).status,
      401,
    );

    const alice = await signUp("alice");
    const bob = await signUp("bob");
    const baseProfile = {
      name: "User",
      age: 30,
      sex: "female",
      heightCm: 168,
      weightKg: 64,
      goal: "recomposition",
      experience: "intermediate",
      trainingDays: [1, 3, 5],
      equipment: "full_gym",
    };
    assert.equal(
      (await alice("PUT", "/api/profile", { ...baseProfile, allergies: "peanuts" })).status,
      200,
    );
    assert.equal((await bob("PUT", "/api/profile", baseProfile)).status, 200);

    // Alice starts a trip and requests a text dining recommendation linked to it.
    assert.equal(
      (
        await alice("POST", "/api/travel", {
          location: "Kyoto",
          durationDays: 3,
          equipment: "bodyweight",
          primaryFoodSource: "restaurants",
        })
      ).status,
      201,
    );
    const aliceRes = await alice("POST", "/api/dining", {
      venue: "Pontocho Grill",
      menuText: "Grilled salmon $20\nSparkling water $3",
      linkTravel: true,
    });
    assert.equal(aliceRes.status, 200);
    const aliceRecord = aliceRes.data as DiningRecord;
    assert.equal(aliceRecord.venue, "Pontocho Grill");
    assert.equal(aliceRecord.travel?.location, "Kyoto");
    // Only dishes grounded in the submitted menu text remain ranked; invented dishes are excluded.
    assert.deepEqual(
      aliceRecord.recommendations.meals.map((m) => m.name),
      ["Grilled Salmon & Greens"],
    );
    assert.ok(
      aliceRecord.recommendations.warnings.some((w) =>
        /Excluded meal "Herb Chicken Salad"/i.test(w),
      ),
    );

    // Image submission with only CLI backends prompts user to paste menu text (HTTP 422).
    const imgRes = await alice("POST", "/api/dining", {
      menuImage: { name: "menu.png", mime: "image/png", data: TINY_PNG_BASE64 },
    });
    assert.equal(imgRes.status, 422);
    const imgErr = imgRes.data as { error: string; requiresMenuText: boolean; code: string };
    assert.equal(imgErr.requiresMenuText, true);
    assert.equal(imgErr.code, "MENU_TEXT_REQUIRED");
    assert.match(imgErr.error, /paste.*menu text/i);

    // Alice's dining record is persisted in her isolated user folder; Bob sees nothing.
    const aliceState = (await alice("GET", "/api/dining")).data as {
      records: DiningRecord[];
      imageCapable: boolean | null;
    };
    assert.equal(aliceState.imageCapable, false);
    assert.equal(aliceState.records.length, 1);
    assert.equal(aliceState.records[0]?.venue, "Pontocho Grill");

    const bobState = (await bob("GET", "/api/dining")).data as { records: DiningRecord[] };
    assert.equal(bobState.records.length, 0);

    // Bob cannot link a trip when he has none active.
    assert.equal(
      (await bob("POST", "/api/dining", { menuText: "Burger", linkTravel: true })).status,
      409,
    );

    const aliceUser = auth.findUser("alice")!;
    const aliceFile = path.join(dir, "users", aliceUser.id, "coach.json");
    assert.ok(existsSync(aliceFile));
    const saved = JSON.parse(readFileSync(aliceFile, "utf8")) as { diningRecords: DiningRecord[] };
    assert.equal(saved.diningRecords[0]?.venue, "Pontocho Grill");
    assert.equal(new AuthStore(dir).storeFor(aliceUser.id).diningRecords.length, 1);
  } finally {
    cliApp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("Going Out to Eat UI has standalone controls, Travel link, and no innerHTML or inline styles", () => {
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const js = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");

  for (const id of [
    "dining-card",
    "dining-form",
    "dining-menu-text",
    "dining-image",
    "dining-image-clear",
    "dining-link-travel",
    "dining-prompt",
    "dining-status",
    "dining-results",
    "dining-history",
    "travel-dining-link",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing #${id}`);
    assert.ok(js.includes(`#${id}`), `app.js missing #${id}`);
  }
  assert.match(html, /Going out to eat/);
  assert.match(js, /"\/api\/dining"/);
  assert.match(js, /requiresMenuText/);
  assert.doesNotMatch(js, /innerHTML/);
  assert.equal(/\sstyle=/.test(html), false);
});

test("skips text-only API models and turns attachment rejection into paste-text prompt", async () => {
  // Only CLI backends are skipped upfront. A text-only API model (DeepSeek) is tried and its
  // rejection of the image becomes the paste-menu-text prompt; the CLI backend never gets the image.
  const deepseekConfig = writeTempConfig(`
accounts:
  sub: { label: Copilot CLI, kind: subscription }
  ds: { label: DeepSeek, kind: api }
backends:
  - { id: copilot-cli, account: sub, adapter: copilot, model: m }
  - { id: deepseek-flash, account: ds, adapter: openai, baseUrl: https://api.deepseek.com, apiKeyEnv: DS_KEY, model: deepseek-flash }
`);
  let cliCalled = false;
  let deepseekImageCalls = 0;
  const dsApp = new App({
    configFile: deepseekConfig,
    dataDir: ":memory:",
    env: { DS_KEY: "test-key" },
    adapters: {
      copilot: async function* () {
        cliCalled = true;
        yield { type: "text", text: "{}" };
      },
      openai: async function* (_backend, input) {
        if (input.attachments.length) {
          deepseekImageCalls++;
          throw new BackendError(
            "bad_request",
            "Failed to deserialize the JSON body into the target type: messages[0]: unknown variant `image_url`, expected `text`",
          );
        }
        yield { type: "text", text: "{}" };
      },
    },
    hasCommand: () => true,
  });
  try {
    assert.equal(dsApp.hasImageBackend(), true, "a non-CLI backend is not judged by its name");
    const store = new Store(":memory:");
    store.saveProfile(profile());
    await assert.rejects(
      recommendDining(
        dsApp,
        store,
        parseDiningRequest({ menuImage: `data:image/png;base64,${TINY_PNG_BASE64}` }, TODAY),
        { now: () => NOW },
      ),
      ImageBackendUnavailableError,
    );
    assert.equal(cliCalled, false, "CLI backends must never be sent image attachments");
    assert.equal(deepseekImageCalls, 1);
    assert.equal(store.diningRecords.length, 0);
  } finally {
    dsApp.close();
  }

  // Custom OpenAI-compatible text-only model rejecting image_url returns 422 paste-text prompt.
  const customTextOnlyConfig = writeTempConfig(`
accounts:
  local: { label: Local OpenAI, kind: api }
backends:
  - { id: local-llm, account: local, adapter: openai, baseUrl: https://local.test/v1, apiKeyEnv: LOCAL_KEY, model: custom-text-model }
`);
  const textOnlyApp = new App({
    configFile: customTextOnlyConfig,
    dataDir: ":memory:",
    env: { LOCAL_KEY: "test-key" },
    adapters: {
      openai: async function* (_backend, input) {
        if (input.attachments.length) {
          throw new BackendError("bad_request", "This model does not support image_url inputs");
        }
        yield { type: "text", text: JSON.stringify(goodDiningResponse()) };
        yield { type: "usage", inputTokens: 1, outputTokens: 1 };
      },
    },
    hasCommand: () => true,
  });
  const auth = new AuthStore(":memory:");
  const server = createServer({
    app: textOnlyApp,
    auth,
    asker: textOnlyApp,
    publicDir: path.join(ROOT, "public"),
    now: () => NOW,
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const reg = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "textonly", password: "textonly-password-123" }),
    });
    const { token } = (await reg.json()) as { token: string };
    await fetch(`${base}/api/profile`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        name: "T",
        age: 29,
        sex: "male",
        heightCm: 176,
        weightKg: 75,
        goal: "general_health",
        experience: "beginner",
        trainingDays: [1, 3],
        equipment: "bodyweight",
      }),
    });
    const res = await fetch(`${base}/api/dining`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ menuImage: `data:image/png;base64,${TINY_PNG_BASE64}` }),
    });
    assert.equal(res.status, 422);
    const body = (await res.json()) as { requiresMenuText: boolean; error: string };
    assert.equal(body.requiresMenuText, true);
    assert.match(body.error, /paste.*menu text/i);
  } finally {
    textOnlyApp.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  // OpenAI-compatible Llama 3.2 Vision model name is NOT blocked, and unrelated bad_request errors
  // (such as prompt length errors) are returned as HTTP 400 rather than 422 MENU_TEXT_REQUIRED.
  const llamaVisionConfig = writeTempConfig(`
accounts:
  local: { label: Local Vision, kind: api }
backends:
  - { id: llama-vision, account: local, adapter: openai, baseUrl: https://local.test/v1, apiKeyEnv: LOCAL_KEY, model: llama-3.2-11b }
`);
  let failPromptTooLong = false;
  const llamaApp = new App({
    configFile: llamaVisionConfig,
    dataDir: ":memory:",
    env: { LOCAL_KEY: "test-key" },
    adapters: {
      openai: async function* (_backend, input) {
        if (failPromptTooLong) {
          throw new BackendError("bad_request", "Prompt exceeds maximum context length");
        }
        assert.equal(input.attachments.length, 1);
        yield { type: "text", text: JSON.stringify(goodDiningResponse()) };
        yield { type: "usage", inputTokens: 1, outputTokens: 1 };
      },
    },
    hasCommand: () => true,
  });
  const llamaServer = createServer({
    app: llamaApp,
    auth: new AuthStore(":memory:"),
    asker: llamaApp,
    publicDir: path.join(ROOT, "public"),
    now: () => NOW,
    log: () => {},
  });
  await new Promise<void>((resolve) => llamaServer.listen(0, "127.0.0.1", resolve));
  const llamaBase = `http://127.0.0.1:${(llamaServer.address() as AddressInfo).port}`;
  try {
    assert.equal(llamaApp.hasImageBackend(), true);
    const reg = await fetch(`${llamaBase}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "llamauser", password: "llama-password-123" }),
    });
    const { token } = (await reg.json()) as { token: string };
    await fetch(`${llamaBase}/api/profile`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        name: "L",
        age: 30,
        sex: "female",
        heightCm: 165,
        weightKg: 60,
        goal: "general_health",
        experience: "intermediate",
        trainingDays: [1, 3, 5],
        equipment: "full_gym",
      }),
    });

    const okRes = await fetch(`${llamaBase}/api/dining`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        menuImage: { name: "vision.png", mime: "image/png", data: TINY_PNG_BASE64 },
      }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(((await okRes.json()) as DiningRecord).sourceType, "image");

    failPromptTooLong = true;
    const errRes = await fetch(`${llamaBase}/api/dining`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        menuImage: { name: "vision.png", mime: "image/png", data: TINY_PNG_BASE64 },
      }),
    });
    assert.equal(errRes.status, 400);
    const errBody = (await errRes.json()) as { error: string; requiresMenuText?: boolean };
    assert.equal(errBody.requiresMenuText, undefined);
    assert.match(errBody.error, /context length/i);
  } finally {
    llamaApp.close();
    await new Promise<void>((resolve) => llamaServer.close(() => resolve()));
  }
});

interface MockNode {
  tagName?: string;
  className: string;
  hidden: boolean;
  disabled: boolean;
  checked: boolean;
  value: string;
  textContent: string;
  dataset: Record<string, string>;
  style: Record<string, string>;
  attrs: Record<string, string>;
  childNodes: MockNode[];
  files?: Array<{ name: string; type: string; size: number }>;
  focused?: boolean;
  focus(): void;
  reset(): void;
  setAttribute(k: string, v: string): void;
  addEventListener(): void;
  append(...children: unknown[]): void;
  replaceChildren(...children: unknown[]): void;
  querySelectorAll(): MockNode[];
  classList: { toggle(): void };
}

function makeMockNode(extra: Partial<MockNode> = {}): MockNode {
  const node: MockNode = {
    className: "",
    hidden: false,
    disabled: false,
    checked: false,
    value: "",
    textContent: "",
    dataset: {},
    style: {},
    attrs: {},
    childNodes: [],
    focus() {
      this.focused = true;
    },
    reset() {
      this.value = "";
    },
    setAttribute(k: string, v: string) {
      this.attrs[k] = v;
      if (k === "hidden") this.hidden = true;
      if (k === "value") this.value = v;
      if (k === "checked") this.checked = true;
    },
    addEventListener() {},
    append(...children: unknown[]) {
      for (const c of children) {
        if (typeof c === "string") {
          this.childNodes.push(makeMockNode({ textContent: c }));
        } else if (c && typeof c === "object") {
          this.childNodes.push(c as MockNode);
        }
      }
    },
    replaceChildren(...children: unknown[]) {
      this.childNodes = [];
      this.append(...children);
    },
    querySelectorAll() {
      return [];
    },
    classList: { toggle() {} },
    ...extra,
  };
  return node;
}

function nodeText(node: MockNode): string {
  return [node.textContent, ...node.childNodes.map(nodeText)].filter(Boolean).join(" ");
}

function createUiHarness(
  fetcher: (url: string, options: RequestInit) => Promise<{ status: number; body: unknown }>,
) {
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  const diningVenue = makeMockNode();
  const diningMenuText = makeMockNode();
  const diningForm = makeMockNode({
    reset() {
      diningVenue.value = "";
      diningMenuText.value = "";
    },
  }) as MockNode & {
    venue: MockNode;
    menuText: MockNode;
  };
  diningForm.venue = diningVenue;
  diningForm.menuText = diningMenuText;

  const elements = new Map<string, MockNode>([
    ["#loading", makeMockNode()],
    ["#auth-view", makeMockNode({ hidden: true })],
    ["#profile-view", makeMockNode({ hidden: true })],
    ["#dashboard-view", makeMockNode({ hidden: true })],
    ['[data-view="dashboard"]', makeMockNode()],
    ['[data-view="profile"]', makeMockNode()],
    ["#sign-out", makeMockNode()],
    ["#user-badge", makeMockNode()],
    ["#auth-title", makeMockNode()],
    ["#auth-submit", makeMockNode()],
    ["#auth-error", makeMockNode({ hidden: true })],
    [
      "#auth-form",
      Object.assign(makeMockNode(), {
        username: makeMockNode(),
        password: Object.assign(makeMockNode(), { setAttribute() {} }),
      }),
    ],
    ["#profile-form", Object.assign(makeMockNode(), { units: makeMockNode({ value: "metric" }) })],
    ["#checkin-form", makeMockNode()],
    ["#profile-errors", makeMockNode({ hidden: true })],
    ["#checkin-msg", makeMockNode()],
    ["#models-line", makeMockNode()],
    ["#workout-card", makeMockNode()],
    ["#workout-view", makeMockNode()],
    ["#workout-player", makeMockNode()],
    ["#player-status", makeMockNode()],
    ["#checkin-finished", makeMockNode()],
    ["#meals-card", makeMockNode()],
    ["#weight-chart", makeMockNode()],
    ["#history", makeMockNode()],
    ["#shopping-items", makeMockNode()],
    ["#shopping-summary", makeMockNode()],
    ["#shopping-status", makeMockNode()],
    ["#shopping-range", makeMockNode()],
    ["#build-shopping", makeMockNode()],
    ["#retry-shopping", makeMockNode()],
    ["#update-shopping", makeMockNode()],
    ["#travel-form", makeMockNode()],
    ["#travel-active", makeMockNode({ hidden: true })],
    ["#travel-msg", makeMockNode()],
    ["#travel-summary", makeMockNode()],
    ["#travel-banner", makeMockNode({ hidden: true })],
    ["#travel-plan", makeMockNode()],
    ["#place-bar", makeMockNode({ hidden: true })],
    ["#past-checkin", makeMockNode()],
    ["#checkin-card", makeMockNode()],
    ["#calendar", makeMockNode({ hidden: true })],
    ["#calendar-toggle", makeMockNode()],
    ["#place-day", makeMockNode()],
    ["#place-select", makeMockNode()],
    ["#place-msg", makeMockNode()],
    ["#place-stale", makeMockNode({ hidden: true })],
    ["#place-pick", makeMockNode()],
    ["#training-select", makeMockNode()],
    ["#training-day", makeMockNode()],
    ["#training-stale", makeMockNode({ hidden: true })],
    ["#places-intro", makeMockNode()],
    ["#places-edit", makeMockNode()],
    ["#exercise-link", makeMockNode()],
    ["#diet-link", makeMockNode()],
    ["#stay-list", makeMockNode()],
    ["#stay-form", makeMockNode()],
    ["#stay-msg", makeMockNode()],
    ["#other-places", makeMockNode()],
    ["#greeting", makeMockNode()],
    ["#split-line", makeMockNode()],
    ["#clearance", makeMockNode({ hidden: true })],
    ["#plan-status", makeMockNode()],
    ["#build-plan", makeMockNode()],
    ["#checkin-date", makeMockNode()],
    ["#dining-form", diningForm],
    ["#dining-menu-text", diningMenuText],
    ["#dining-image", makeMockNode()],
    ["#dining-image-name", makeMockNode()],
    ["#dining-image-meta", makeMockNode({ hidden: true })],
    ["#dining-status", makeMockNode()],
    ["#dining-prompt", makeMockNode({ hidden: true })],
    ["#dining-image-note", makeMockNode({ hidden: true })],
    ["#dining-trip-pill", makeMockNode({ hidden: true })],
    ["#dining-travel-toggle", makeMockNode({ hidden: true })],
    ["#dining-link-travel", makeMockNode()],
    ["#dining-link-travel-label", makeMockNode()],
    ["#dining-macros", makeMockNode()],
    ["#dining-eaten-slots", makeMockNode({ hidden: true })],
    ["#dining-results", makeMockNode()],
    ["#dining-history", makeMockNode()],
    ["#dining-submit", makeMockNode()],
  ]);

  const NodeCtor = class {};
  const readers: MockFileReader[] = [];
  let deferredReads = false;
  class MockFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    file?: { name: string; type: string; size: number };
    readAsDataURL(file: { name: string; type: string; size: number }) {
      this.file = file;
      readers.push(this);
      this.result = `data:${file.type};base64,${Buffer.from(file.name).toString("base64")}`;
      if (!deferredReads) this.onload?.();
    }
  }

  const context = vm.createContext({
    URL,
    Node: NodeCtor,
    FileReader: MockFileReader,
    window: {
      location: { protocol: "http:" },
      scrollTo() {},
    },
    document: {
      querySelector: (selector: string) => elements.get(selector) ?? null,
      querySelectorAll: () => [],
      createElement: (tag: string) => {
        const el = makeMockNode({ tagName: tag.toUpperCase() });
        Object.setPrototypeOf(el, NodeCtor.prototype);
        return el;
      },
      createTextNode: (text: string) => {
        const el = makeMockNode({ textContent: text });
        Object.setPrototypeOf(el, NodeCtor.prototype);
        return el;
      },
    },
    localStorage: {
      getItem: () => null,
      setItem() {},
      removeItem() {},
    },
    setInterval: () => 1,
    clearInterval() {},
    fetch: async (url: string, options: RequestInit = {}) => {
      const res = await fetcher(url, options);
      return new Response(JSON.stringify(res.body), {
        status: res.status,
        headers: { "content-type": "application/json" },
      });
    },
  });

  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  // Skip rendering unrelated workout/meal/checkin/weight/shopping widgets during dining tests.
  vm.runInContext(
    "renderWorkout = () => {}; renderMeals = () => {}; renderCheckIn = () => {}; renderWeight = () => {}; renderHistory = () => {}; renderShopping = () => {}; renderTravel = () => {};",
    context,
  );
  return {
    elements,
    diningForm,
    diningMenuText,
    readers,
    setDeferredReads: (flag: boolean) => {
      deferredReads = flag;
    },
    ctx: context as {
      loadInitialView: () => Promise<void>;
      signOutUser: () => Promise<void>;
      readDiningImage: (event: {
        target: { files: Array<{ name: string; type: string; size: number }> };
      }) => void;
      submitDining: (event: { preventDefault(): void }) => Promise<void>;
      loadDining: () => Promise<void>;
    },
  };
}

test("UI clears rejected photo on paste-text fallback and succeeds on text resubmit", async () => {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const harness = createUiHarness(async (url, options) => {
    const body = options.body ? (JSON.parse(String(options.body)) as Record<string, unknown>) : {};
    if (url === "/api/dining" && options.method === "POST") {
      requests.push({ url, body });
      if (body.menuImage) {
        return {
          status: 422,
          body: {
            error: "No image-capable backend. Paste the menu text instead.",
            code: "MENU_TEXT_REQUIRED",
            requiresMenuText: true,
          },
        };
      }
      return {
        status: 200,
        body: {
          id: "rec-1",
          date: TODAY,
          createdAt: NOW.toISOString(),
          venue: "Harbor Grill",
          sourceType: "text",
          menuSummary: "Grilled salmon",
          remainingMacros: { calories: 1800, proteinG: 140, carbsG: 180, fatG: 60 },
          maxDrinksToday: 0,
          drinkingNote: "No alcohol",
          recommendations: goodDiningResponse(),
          model: "Copilot",
        },
      };
    }
    if (url === "/api/dining") {
      return {
        status: 200,
        body: {
          records: [],
          trip: null,
          imageCapable: false,
          targets: { calories: 2200, proteinG: 150, carbsG: 220, fatG: 70 },
          maxDrinksToday: 0,
          drinkingNote: "No alcohol",
          todayPlanMeals: [],
        },
      };
    }
    if (url === "/api/state") {
      return {
        status: 200,
        body: {
          profile: profile(),
          today: TODAY,
          tomorrow: "2026-12-02",
          next: TODAY,
          plans: {},
          planning: [],
          split: { label: "Full body", why: "" },
          needsClearance: false,
          targets: { calories: 2200, proteinG: 150, carbsG: 220, fatG: 70, why: [] },
          trend: { points: [], kgPerWeek: null },
          checkIns: [],
          history: [],
        },
      };
    }
    return { status: 200, body: [] };
  });

  await harness.ctx.loadInitialView();
  harness.ctx.readDiningImage({
    target: { files: [{ name: "menu.png", type: "image/png", size: 128 }] },
  });
  assert.equal(harness.elements.get("#dining-image-meta")?.hidden, false);

  await harness.ctx.submitDining({ preventDefault() {} });
  assert.equal(requests.length, 1);
  assert.ok(requests[0]?.body.menuImage);
  assert.equal(harness.elements.get("#dining-prompt")?.hidden, false);
  assert.match(harness.elements.get("#dining-prompt")?.textContent ?? "", /paste/i);
  assert.equal(harness.diningMenuText.focused, true);
  assert.equal(harness.elements.get("#dining-image-meta")?.hidden, true);
  assert.equal(harness.elements.get("#dining-image")?.value, "");

  // Pasting text and resubmitting sends text only (no menuImage) and succeeds.
  harness.diningMenuText.value = "Grilled Salmon $22";
  await harness.ctx.submitDining({ preventDefault() {} });
  assert.equal(requests.length, 2);
  assert.equal(requests[1]?.body.menuImage, undefined);
  assert.equal(requests[1]?.body.menuText, "Grilled Salmon $22");
  assert.match(nodeText(harness.elements.get("#dining-results")!), /Grilled Salmon & Greens/);
});

test("UI discards delayed dining responses from an earlier user session after sign-out", async () => {
  const aliceSubmit = Promise.withResolvers<{ status: number; body: unknown }>();
  const aliceReload = Promise.withResolvers<{ status: number; body: unknown }>();
  let currentAccount = "alice";

  const harness = createUiHarness(async (url, options) => {
    if (url === "/api/auth/logout") return { status: 200, body: { ok: true } };
    if (url === "/api/state") {
      return {
        status: 200,
        body: {
          user: { id: currentAccount, username: currentAccount },
          profile: profile({ name: currentAccount }),
          today: TODAY,
          tomorrow: "2026-12-02",
          next: TODAY,
          plans: {},
          planning: [],
          split: { label: "Full body", why: "" },
          needsClearance: false,
          targets: { calories: 2200, proteinG: 150, carbsG: 220, fatG: 70, why: [] },
          trend: { points: [], kgPerWeek: null },
          checkIns: [],
          history: [],
        },
      };
    }
    if (url === "/api/dining" && options.method === "POST") {
      return aliceSubmit.promise;
    }
    if (url === "/api/dining") {
      if (currentAccount === "alice") return aliceReload.promise;
      return {
        status: 200,
        body: {
          records: [],
          trip: null,
          imageCapable: true,
          targets: { calories: 2000, proteinG: 140, carbsG: 200, fatG: 65 },
          maxDrinksToday: 1,
          drinkingNote: "Up to 1 drink",
          todayPlanMeals: [],
        },
      };
    }
    return { status: 200, body: [] };
  });

  await harness.ctx.loadInitialView();
  harness.diningMenuText.value = "Alice Secret Menu";
  const pendingAliceSubmit = harness.ctx.submitDining({ preventDefault() {} });
  const pendingAliceLoad = harness.ctx.loadDining();

  // Alice signs out and Bob signs in before Alice's dining responses arrive.
  await harness.ctx.signOutUser();
  currentAccount = "bob";
  await harness.ctx.loadInitialView();
  await new Promise((resolve) => setTimeout(resolve, 10));

  aliceSubmit.resolve({
    status: 200,
    body: {
      id: "alice-rec",
      date: TODAY,
      createdAt: NOW.toISOString(),
      venue: "Alice Secret Bistro",
      sourceType: "text",
      menuSummary: "Alice Secret Menu",
      remainingMacros: { calories: 2200, proteinG: 150, carbsG: 220, fatG: 70 },
      maxDrinksToday: 0,
      drinkingNote: "No alcohol",
      recommendations: goodDiningResponse(),
      model: "Fake",
    },
  });
  aliceReload.resolve({
    status: 200,
    body: {
      records: [
        {
          id: "alice-rec",
          date: TODAY,
          createdAt: NOW.toISOString(),
          venue: "Alice Secret Bistro",
          sourceType: "text",
          menuSummary: "Alice Secret Menu",
          remainingMacros: { calories: 2200, proteinG: 150, carbsG: 220, fatG: 70 },
          maxDrinksToday: 0,
          drinkingNote: "No alcohol",
          recommendations: goodDiningResponse(),
          model: "Fake",
        },
      ],
      trip: null,
      imageCapable: true,
      targets: { calories: 2200, proteinG: 150, carbsG: 220, fatG: 70 },
      maxDrinksToday: 0,
      drinkingNote: "No alcohol",
      todayPlanMeals: [],
    },
  });

  await pendingAliceSubmit;
  await pendingAliceLoad;

  assert.equal(harness.elements.get("#dining-submit")?.disabled, false);
  assert.doesNotMatch(nodeText(harness.elements.get("#dining-results")!), /Alice Secret Bistro/);
  assert.doesNotMatch(nodeText(harness.elements.get("#dining-history")!), /Alice Secret Bistro/);
  assert.equal(harness.elements.get("#dining-status")?.textContent, "");
});

test("UI clears prior photo immediately when selecting a replacement and ignores stale FileReader completions", async () => {
  const submittedImages: Array<{ name: string; data: string } | undefined> = [];
  const harness = createUiHarness(async (url, options) => {
    const body = options.body ? (JSON.parse(String(options.body)) as Record<string, unknown>) : {};
    if (url === "/api/dining" && options.method === "POST") {
      submittedImages.push(body.menuImage as { name: string; data: string } | undefined);
      return {
        status: 200,
        body: {
          id: "rec-photo",
          date: TODAY,
          createdAt: NOW.toISOString(),
          venue: "Harbor",
          sourceType: "image",
          imageName: (body.menuImage as { name?: string })?.name ?? "photo",
          menuSummary: "Menu photo",
          remainingMacros: { calories: 2200, proteinG: 150, carbsG: 220, fatG: 70 },
          maxDrinksToday: 0,
          drinkingNote: "No alcohol",
          recommendations: goodDiningResponse(),
          model: "Gemini",
        },
      };
    }
    if (url === "/api/dining") {
      return {
        status: 200,
        body: {
          records: [],
          trip: null,
          imageCapable: true,
          targets: { calories: 2200, proteinG: 150, carbsG: 220, fatG: 70 },
          maxDrinksToday: 0,
          drinkingNote: "No alcohol",
          todayPlanMeals: [],
        },
      };
    }
    if (url === "/api/state") {
      return {
        status: 200,
        body: {
          profile: profile(),
          today: TODAY,
          tomorrow: "2026-12-02",
          next: TODAY,
          plans: {},
          planning: [],
          split: { label: "Full body", why: "" },
          needsClearance: false,
          targets: { calories: 2200, proteinG: 150, carbsG: 220, fatG: 70, why: [] },
          trend: { points: [], kgPerWeek: null },
          checkIns: [],
          history: [],
        },
      };
    }
    return { status: 200, body: [] };
  });

  await harness.ctx.loadInitialView();

  // Select photo A (loaded immediately).
  harness.ctx.readDiningImage({
    target: { files: [{ name: "photoA.png", type: "image/png", size: 128 }] },
  });
  assert.match(harness.elements.get("#dining-image-name")?.textContent ?? "", /photoA\.png/);

  // Enable deferred FileReader reads and select photo B, then immediately submit before B finishes.
  harness.setDeferredReads(true);
  harness.ctx.readDiningImage({
    target: { files: [{ name: "photoB.png", type: "image/png", size: 256 }] },
  });
  const readerB = harness.readers.at(-1)!;
  await harness.ctx.submitDining({ preventDefault() {} });
  assert.equal(submittedImages.length, 0, "must not submit stale photo A while photo B loads");
  assert.match(harness.elements.get("#dining-status")?.textContent ?? "", /Still loading/i);

  // Select photo C (still deferred), finish photo B first (stale!) then finish photo C.
  harness.ctx.readDiningImage({
    target: { files: [{ name: "photoC.png", type: "image/png", size: 512 }] },
  });
  const readerC = harness.readers.at(-1)!;
  readerB.onload?.();
  await harness.ctx.submitDining({ preventDefault() {} });
  assert.equal(submittedImages.length, 0, "stale photo B completion must be ignored");

  readerC.onload?.();
  await harness.ctx.submitDining({ preventDefault() {} });
  assert.equal(submittedImages.length, 1);
  assert.equal(submittedImages[0]?.name, "photoC.png");
});

test("backendAcceptsImages skips only CLI backends and never judges a model by a text-* name", () => {
  const base = { account: "a", label: "x", price: { input: 0, output: 0 } };
  assert.equal(
    backendAcceptsImages({
      ...base,
      id: "v",
      adapter: "openai",
      model: "text-vision-1",
    } as Backend),
    true,
  );
  assert.equal(
    backendAcceptsImages({
      ...base,
      id: "t",
      adapter: "openai",
      model: "text-davinci-003",
    } as Backend),
    true,
  );
  assert.equal(
    backendAcceptsImages({
      ...base,
      id: "d",
      adapter: "openai",
      model: "deepseek-chat",
    } as Backend),
    true,
  );
  for (const adapter of CLI_ADAPTERS) {
    assert.equal(
      backendAcceptsImages({ ...base, id: adapter, adapter, model: "m" } as Backend),
      false,
      `${adapter} is a CLI adapter and must be skipped upfront`,
    );
  }
});

test("text-only rejections and corrupt-image errors are told apart", () => {
  for (const message of [
    "This model only accepts text",
    "This model does not support image_url inputs",
    "Image inputs are not supported by this model",
    "messages[0]: unknown variant `image_url`, expected `text`",
    "llama3 is not a vision model",
    "Copilot CLI cannot read attachments",
  ]) {
    assert.equal(isTextOnlyRejection(message), true, message);
    assert.equal(isInvalidImageError(message), false, message);
  }
  for (const message of [
    "Invalid image_url: corrupt image",
    "Could not process image: the data is malformed",
    "Invalid base64 image data",
    "Failed to decode image",
    "Provided image is not valid.",
    "Unable to process input image. Please retry or report in troubleshooting",
  ]) {
    assert.equal(isTextOnlyRejection(message), false, message);
    assert.equal(isInvalidImageError(message), true, message);
  }
  for (const message of ["Prompt exceeds maximum context length", "Rate limit reached"]) {
    assert.equal(isTextOnlyRejection(message), false, message);
    assert.equal(isInvalidImageError(message), false, message);
  }
});

async function startDiningServer(
  yaml: string,
  adapters: Record<string, Adapter>,
  env: Record<string, string> = { LOCAL_KEY: "test-key" },
) {
  const app = new App({
    configFile: writeTempConfig(yaml),
    dataDir: ":memory:",
    env,
    adapters,
    hasCommand: () => true,
  });
  const server = createServer({
    app,
    auth: new AuthStore(":memory:"),
    asker: app,
    publicDir: path.join(ROOT, "public"),
    now: () => NOW,
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const reg = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "diner", password: "diner-password-123" }),
  });
  const { token } = (await reg.json()) as { token: string };
  const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
  const put = await fetch(`${base}/api/profile`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      name: "D",
      age: 33,
      sex: "female",
      heightCm: 168,
      weightKg: 64,
      goal: "general_health",
      experience: "intermediate",
      trainingDays: [1, 3, 5],
      equipment: "full_gym",
    }),
  });
  assert.equal(put.status, 200);
  return {
    app,
    postImage: () =>
      fetch(`${base}/api/dining`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          menuImage: { name: "menu.png", mime: "image/png", data: TINY_PNG_BASE64 },
        }),
      }),
    close: async () => {
      app.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("a text-* named vision backend gets the photo; text-only refusals are 422 and corrupt images 400", async () => {
  let mode: "ok" | "text-only" | "corrupt" = "ok";
  const sent: number[] = [];
  const srv = await startDiningServer(
    `
accounts:
  local: { label: Local Vision, kind: api }
backends:
  - { id: text-vision, account: local, adapter: openai, baseUrl: https://local.test/v1, apiKeyEnv: LOCAL_KEY, model: text-vision-alias }
`,
    {
      openai: async function* (_backend, input) {
        sent.push(input.attachments.length);
        if (mode === "text-only")
          throw new BackendError("bad_request", "This model only accepts text");
        if (mode === "corrupt") {
          throw new BackendError("bad_request", "Invalid image_url: corrupt image");
        }
        yield { type: "text", text: JSON.stringify(goodDiningResponse()) };
        yield { type: "usage", inputTokens: 1, outputTokens: 1 };
      },
    },
  );
  try {
    assert.equal(srv.app.hasImageBackend(), true);
    const ok = await srv.postImage();
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as DiningRecord).sourceType, "image");
    assert.deepEqual(sent, [1], "the text-* named backend must receive the photo");

    mode = "text-only";
    const textOnly = await srv.postImage();
    assert.equal(textOnly.status, 422);
    const textOnlyBody = (await textOnly.json()) as {
      code: string;
      requiresMenuText: boolean;
      error: string;
    };
    assert.equal(textOnlyBody.code, "MENU_TEXT_REQUIRED");
    assert.equal(textOnlyBody.requiresMenuText, true);
    assert.match(textOnlyBody.error, /paste.*menu text/i);

    mode = "corrupt";
    const corrupt = await srv.postImage();
    assert.equal(corrupt.status, 400);
    const corruptBody = (await corrupt.json()) as {
      code?: string;
      requiresMenuText?: boolean;
      error: string;
    };
    assert.notEqual(corruptBody.code, "MENU_TEXT_REQUIRED");
    assert.equal(corruptBody.requiresMenuText, undefined);
    assert.match(corruptBody.error, /corrupt image/i);
  } finally {
    await srv.close();
  }
});

test("a corrupt-image error outranks a later backend's text-only refusal", async () => {
  const srv = await startDiningServer(
    `
accounts:
  local: { label: Local, kind: api }
  other: { label: Other, kind: api }
backends:
  - { id: vision, account: local, adapter: vision, baseUrl: https://local.test/v1, apiKeyEnv: LOCAL_KEY, model: v }
  - { id: text, account: other, adapter: text, baseUrl: https://other.test/v1, apiKeyEnv: LOCAL_KEY, model: t }
`,
    {
      vision: async function* () {
        yield* [];
        throw new BackendError("bad_request", "Invalid image_url: corrupt image");
      },
      text: async function* () {
        yield* [];
        throw new BackendError("bad_request", "This model only accepts text");
      },
    },
  );
  try {
    const res = await srv.postImage();
    assert.equal(res.status, 400);
    const body = (await res.json()) as { requiresMenuText?: boolean; error: string };
    assert.equal(body.requiresMenuText, undefined);
    assert.match(body.error, /corrupt image/i);
  } finally {
    await srv.close();
  }
});

function uiStateBody() {
  return {
    profile: profile(),
    today: TODAY,
    tomorrow: "2026-12-02",
    next: TODAY,
    plans: {},
    planning: [],
    split: { label: "Full body", why: "" },
    needsClearance: false,
    targets: { calories: 2200, proteinG: 150, carbsG: 220, fatG: 70, why: [] },
    trend: { points: [], kgPerWeek: null },
    checkIns: [],
    history: [],
  };
}

function uiDiningBody(records: unknown[] = []) {
  return {
    records,
    trip: null,
    imageCapable: true,
    targets: { calories: 2200, proteinG: 150, carbsG: 220, fatG: 70 },
    maxDrinksToday: 0,
    drinkingNote: "No alcohol",
    todayPlanMeals: [],
  };
}

function uiRecord(id: string, venue: string) {
  return {
    id,
    date: TODAY,
    createdAt: NOW.toISOString(),
    venue,
    sourceType: "text",
    menuSummary: "Grilled salmon",
    remainingMacros: { calories: 2200, proteinG: 150, carbsG: 220, fatG: 70 },
    maxDrinksToday: 0,
    drinkingNote: "No alcohol",
    recommendations: goodDiningResponse(),
    model: "Fake",
  };
}

test("UI shows a saved recommendation even when the history refresh after POST fails", async () => {
  let posted = false;
  const harness = createUiHarness(async (url, options) => {
    if (url === "/api/state") return { status: 200, body: uiStateBody() };
    if (url === "/api/dining" && options.method === "POST") {
      posted = true;
      return { status: 200, body: uiRecord("rec-saved", "Saved Bistro") };
    }
    if (url === "/api/dining") {
      if (posted) return { status: 503, body: { error: "History is temporarily unavailable" } };
      return { status: 200, body: uiDiningBody() };
    }
    return { status: 200, body: [] };
  });

  await harness.ctx.loadInitialView();
  harness.diningMenuText.value = "Grilled Salmon $22";
  await harness.ctx.submitDining({ preventDefault() {} });

  assert.equal(posted, true);
  const status = harness.elements.get("#dining-status")!;
  assert.equal(status.textContent, "Recommendations ready.");
  assert.doesNotMatch(status.textContent, /Couldn't get recommendations/);
  assert.match(nodeText(harness.elements.get("#dining-results")!), /Grilled Salmon & Greens/);
  assert.match(nodeText(harness.elements.get("#dining-history")!), /Saved Bistro/);
  assert.equal(harness.elements.get("#dining-submit")?.disabled, false);
});

test("UI keeps a photo selected after submission when the earlier photo gets 422 MENU_TEXT_REQUIRED", async () => {
  const pendingPost = Promise.withResolvers<{ status: number; body: unknown }>();
  let postResponse = pendingPost.promise;
  const submitted: Array<{ name: string } | undefined> = [];
  const harness = createUiHarness(async (url, options) => {
    const body = options.body ? (JSON.parse(String(options.body)) as Record<string, unknown>) : {};
    if (url === "/api/state") return { status: 200, body: uiStateBody() };
    if (url === "/api/dining" && options.method === "POST") {
      submitted.push(body.menuImage as { name: string } | undefined);
      return postResponse;
    }
    if (url === "/api/dining") return { status: 200, body: uiDiningBody() };
    return { status: 200, body: [] };
  });

  await harness.ctx.loadInitialView();
  harness.ctx.readDiningImage({
    target: { files: [{ name: "photoA.png", type: "image/png", size: 128 }] },
  });
  const submitting = harness.ctx.submitDining({ preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(submitted[0]?.name, "photoA.png");

  // The user picks photo B while photo A's request is still running.
  harness.ctx.readDiningImage({
    target: { files: [{ name: "photoB.png", type: "image/png", size: 256 }] },
  });
  harness.elements.get("#dining-image")!.value = "C:\\fakepath\\photoB.png";
  pendingPost.resolve({
    status: 422,
    body: {
      error: "No image-capable model backend is available. Paste the menu text instead.",
      code: "MENU_TEXT_REQUIRED",
      requiresMenuText: true,
    },
  });
  await submitting;

  // Photo B stays selected; the paste-text prompt still shows and the text box gets focus.
  assert.equal(harness.elements.get("#dining-image")?.value, "C:\\fakepath\\photoB.png");
  assert.equal(harness.elements.get("#dining-image-meta")?.hidden, false);
  assert.match(harness.elements.get("#dining-image-name")?.textContent ?? "", /photoB\.png/);
  assert.equal(harness.elements.get("#dining-prompt")?.hidden, false);
  assert.equal(harness.diningMenuText.focused, true);

  // Submitting again sends photo B, not nothing.
  postResponse = Promise.resolve({
    status: 200,
    body: { ...uiRecord("rec-b", "Photo B Grill"), sourceType: "image" },
  });
  await harness.ctx.submitDining({ preventDefault() {} });
  assert.equal(submitted[1]?.name, "photoB.png");
  assert.match(nodeText(harness.elements.get("#dining-results")!), /Grilled Salmon & Greens/);
});

test("UI clears the submitted photo on 422 MENU_TEXT_REQUIRED when it is still the selected one", async () => {
  const harness = createUiHarness(async (url, options) => {
    if (url === "/api/state") return { status: 200, body: uiStateBody() };
    if (url === "/api/dining" && options.method === "POST") {
      return {
        status: 422,
        body: {
          error: "Paste the menu text instead.",
          code: "MENU_TEXT_REQUIRED",
          requiresMenuText: true,
        },
      };
    }
    if (url === "/api/dining") return { status: 200, body: uiDiningBody() };
    return { status: 200, body: [] };
  });
  await harness.ctx.loadInitialView();
  harness.ctx.readDiningImage({
    target: { files: [{ name: "photoA.png", type: "image/png", size: 128 }] },
  });
  harness.elements.get("#dining-image")!.value = "C:\\fakepath\\photoA.png";
  await harness.ctx.submitDining({ preventDefault() {} });
  assert.equal(harness.elements.get("#dining-image")?.value, "");
  assert.equal(harness.elements.get("#dining-image-meta")?.hidden, true);
  assert.equal(harness.diningMenuText.focused, true);
});
