import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { Adapter, ChatMessage, GenerateInput, RunEvent } from "model-backends";
import type { Asker } from "../src/agents.ts";
import { App, ImageBackendUnavailableError, ROOT, type AskOptions } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import {
  computeDiningContext,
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
  assert.equal(withDataUrl.menuImage?.mime, "image/jpeg");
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
        { menuImage: { name: "bad.pdf", mime: "application/pdf", data: TINY_PNG_BASE64 } },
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
      { venue: "River Thai", menuText: "Pad Thai, Grilled Salmon, Sparkling Water, Craft IPA" },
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

  // Unfixed rule breaks stay visible as warnings after retry.
  const stubborn = diningAsker(() =>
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
  const warned = await recommendDining(
    stubborn.asker,
    store,
    parseDiningRequest({ menuText: "Peanut Noodles" }, TODAY),
    { now: () => NOW },
  );
  assert.ok(warned.recommendations.warnings.some((w) => /peanuts/i.test(w)));
  assert.ok(warned.recommendations.meals[0]?.warnings.some((w) => /peanuts/i.test(w)));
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
      parseDiningRequest({ menuText: "Grilled salmon $22" }, TODAY),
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
      { venue: "Izakaya", menuText: "Yakitori, Edamame", linkTravel: true },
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
    parseDiningRequest({ menuText: "Salad bar", linkTravel: false }, TODAY),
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
    assert.equal(aliceRecord.recommendations.meals.length, 2);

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
