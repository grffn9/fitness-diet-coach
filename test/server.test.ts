import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { createServer, isAllowedRequest } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { meals, scriptedAsker, WORKOUT } from "./helpers.ts";

const store = new Store(":memory:");
const { asker } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2700, 150)));
const server = createServer({
  app: { status: async () => [] },
  store,
  planner: new Planner(asker, store),
  publicDir: path.join(ROOT, "public"),
  log: () => {},
});
let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const json = (method: string, url: string, body?: unknown) =>
  fetch(base + url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

test("only loopback hosts and same-origin requests are allowed", () => {
  assert.equal(isAllowedRequest("localhost:4317"), true);
  assert.equal(isAllowedRequest("127.0.0.1:4317", "http://127.0.0.1:4317"), true);
  assert.equal(isAllowedRequest("evil.example:4317"), false);
  assert.equal(isAllowedRequest("localhost:4317", "https://evil.example"), false);
});

test("serves the page with a strict CSP", async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  assert.match(await res.text(), /Set up your profile/);
});

test("never lets a browser keep the page, script or styles, so they can't come from two versions", async () => {
  for (const asset of ["/", "/app.js", "/styles.css"]) {
    const res = await fetch(base + asset);
    assert.equal(res.headers.get("cache-control"), "no-store", asset);
  }
});

test("serves the page's font from the app itself, with its licence in the repo", async () => {
  const page = await fetch(`${base}/`);
  assert.match(page.headers.get("content-security-policy") ?? "", /font-src 'self'(;|$)/);
  assert.equal(page.headers.get("cache-control"), "no-store");
  const css = await (await fetch(`${base}/styles.css`)).text();
  const url = css.match(/url\("([^"]+\.woff2)"\)/)?.[1];
  assert.ok(url, "styles.css names no font file");
  assert.ok((await page.text()).includes(`href="${url}"`), "index.html preloads another font");
  const font = await fetch(base + url);
  assert.equal(font.status, 200);
  assert.equal(font.headers.get("content-type"), "font/woff2");
  assert.match(font.headers.get("cache-control") ?? "", /immutable/);
  assert.equal(Buffer.from(await font.arrayBuffer()).toString("latin1", 0, 4), "wOF2");
  assert.match(
    readFileSync(path.join(ROOT, "public", "fonts", "OFL.txt"), "utf8"),
    /SIL Open Font License/i,
  );
});

test("profile, check-in and plan round trip", async () => {
  let state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.profile, null);

  const bad = await json("PUT", "/api/profile", { age: 5 });
  assert.equal(bad.status, 400);
  const { problems } = await bad.json();
  assert.ok(problems.includes("Age must be a number from 13 to 100"));
  assert.ok(problems.includes("Pick at least one training day"));

  const ok = await json("PUT", "/api/profile", {
    age: 34,
    sex: "female",
    heightCm: 168,
    weightKg: 64,
    goal: "strength",
    experience: "intermediate",
    trainingDays: [1, 2, 4, 5],
    equipment: "full_gym",
    constraints: ["gluten_free"],
  });
  assert.equal(ok.status, 200);
  state = await ok.json();
  assert.equal(state.split.id, "upper_lower");
  assert.ok(state.targets.calories > 1200);

  const checkIn = await json("POST", "/api/checkin", { date: state.today, weightKg: 63.8, rpe: 7 });
  assert.equal(checkIn.status, 200);

  const plan = await json("POST", "/api/plan", { date: state.tomorrow });
  assert.equal(plan.status, 200);
  assert.equal((await plan.json()).workout.title, "Push day");

  state = await (await fetch(`${base}/api/state`)).json();
  assert.ok(state.plans[state.tomorrow]);
  assert.equal(state.checkIns.at(-1).weightKg, 63.8);

  assert.equal((await json("POST", "/api/plan", { date: "tomorrow" })).status, 400);
});

test("expanded profile fields validate, save, and update over the API", async () => {
  const invalid = await json("PUT", "/api/profile", {
    age: 34,
    sex: "female",
    heightCm: 168,
    weightKg: 64,
    goal: "strength",
    experience: "intermediate",
    trainingDays: [1, 3, 5],
    equipment: "full_gym",
    trainingLocation: "mars",
    eatingMinutes: 2,
    foodBudgetAmount: -10,
    foodBudgetPeriod: "yearly",
    drinkingLevel: "always",
    drinksPerWeek: 200,
    otPt: "invalid",
  });
  assert.equal(invalid.status, 400);
  const { problems } = await invalid.json();
  assert.ok(problems.some((p: string) => p.includes("Training location")));
  assert.ok(problems.some((p: string) => p.includes("Eating time")));
  assert.ok(problems.some((p: string) => p.includes("Food budget must")));
  assert.ok(problems.some((p: string) => p.includes("Food budget period")));
  assert.ok(problems.some((p: string) => p.includes("Drinking preference")));
  assert.ok(problems.some((p: string) => p.includes("Drinks per week")));
  assert.ok(problems.some((p: string) => p.includes("OT/PT status")));

  const saved = await json("PUT", "/api/profile", {
    age: 34,
    sex: "female",
    heightCm: 168,
    weightKg: 64,
    targetWeightKg: 62,
    goal: "strength",
    goalNotes: "Bench 60 kg",
    experience: "intermediate",
    trainingDays: [1, 3, 5],
    sessionMinutes: 50,
    trainingLocation: "both",
    equipment: "full_gym",
    homeEquipment: "dumbbells, pull-up bar",
    gymEquipment: "squat rack, cables",
    injuries: "mild left knee soreness",
    therapies: [
      {
        kind: "pt",
        condition: "left knee patellar tendinopathy",
        recommendedExercises: "wall sits, Spanish squats",
        clinicianRestrictions: "no plyometrics",
      },
      {
        kind: "ot",
        condition: "right wrist fracture recovery",
        recommendedExercises: "putty grip squeezes",
        clinicianRestrictions: "no heavy gripping",
      },
    ],
    cookingMinutes: 40,
    eatingMinutes: 20.5,
    foodBudgetAmount: 125.5,
    foodBudgetPeriod: "weekly",
    foodBudgetNotes: "store brands, no takeout",
    drinkingLevel: "occasional",
    drinksPerWeek: 0.5,
    drinkingNotes: "black coffee, herbal tea",
  });
  assert.equal(saved.status, 200);
  const firstState = await saved.json();
  assert.equal(firstState.profile.trainingLocation, "both");
  assert.equal(firstState.profile.homeEquipment, "dumbbells, pull-up bar");
  assert.equal(firstState.profile.gymEquipment, "squat rack, cables");
  assert.equal(firstState.profile.eatingMinutes, 20.5);
  assert.equal(firstState.profile.foodBudgetAmount, 125.5);
  assert.equal(firstState.profile.foodBudgetPeriod, "weekly");
  assert.equal(firstState.profile.foodBudgetNotes, "store brands, no takeout");
  assert.equal(firstState.profile.drinkingLevel, "occasional");
  assert.equal(firstState.profile.drinksPerWeek, 0.5);
  assert.equal(firstState.profile.drinkingNotes, "black coffee, herbal tea");
  assert.deepEqual(firstState.profile.therapies, [
    {
      kind: "pt",
      active: true,
      condition: "left knee patellar tendinopathy",
      recommendedExercises: "wall sits, Spanish squats",
      clinicianRestrictions: "no plyometrics",
    },
    {
      kind: "ot",
      active: true,
      condition: "right wrist fracture recovery",
      recommendedExercises: "putty grip squeezes",
      clinicianRestrictions: "no heavy gripping",
    },
  ]);

  const fetched = await (await fetch(`${base}/api/state`)).json();
  assert.equal(fetched.profile.foodBudgetAmount, 125.5);
  assert.equal(fetched.profile.drinksPerWeek, 0.5);
  assert.equal(fetched.profile.therapies.length, 2);
});

test("profile UI renders expanded fields with CSP-safe DOM updates", () => {
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const js = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  for (const name of [
    "trainingLocation",
    "trainingPreference",
    "homeEquipment",
    "gymEquipment",
    "eatingMinutes",
    "foodBudgetAmount",
    "foodBudgetPeriod",
    "foodBudgetNotes",
    "drinkingLevel",
    "drinksPerWeek",
    "drinkingNotes",
    "therapyKind",
    "therapyActive",
    "therapyCondition",
    "therapyExercises",
    "therapyRestrictions",
  ]) {
    assert.ok(html.includes(`name="${name}"`), `index.html missing ${name}`);
    assert.ok(js.includes(name), `app.js missing ${name}`);
  }
  assert.equal(js.includes("innerHTML"), false);
  assert.equal(/\sstyle=/.test(html), false);
  assert.match(html, /name="eatingMinutes"[^>]*step="any"/);
  assert.match(html, /name="cookingMinutes"[^>]*step="any"/);
  assert.match(html, /name="foodBudgetAmount"[^>]*step="any"/);
  assert.match(html, /name="drinksPerWeek"[^>]*step="any"/);
  assert.match(html, /<textarea\b[^>]*name="foodBudgetNotes"/);
  for (const name of [
    "homeEquipment",
    "gymEquipment",
    "drinkingNotes",
    "therapyCondition",
    "therapyExercises",
    "therapyRestrictions",
  ]) {
    assert.match(html, new RegExp(`<textarea\\b[^>]*name="${name}"`));
  }
});

test("the readiness endpoint reflects logged sleep and external workouts", async () => {
  const state = await (await fetch(`${base}/api/state`)).json();
  const before = await (await fetch(`${base}/api/readiness?date=${state.tomorrow}`)).json();
  const saved = await json("POST", "/api/checkin", {
    date: state.today,
    sleepHours: 4.5,
    externalWorkouts: [{ type: "Basketball", durationMinutes: 90, intensity: "high" }],
  });
  assert.equal(saved.status, 200);
  const after = await (await fetch(`${base}/api/readiness?date=${state.tomorrow}`)).json();
  assert.equal(after.date, state.tomorrow);
  assert.equal(after.readiness.status, "recovery");
  assert.equal(after.readiness.latestSleep.hours, 4.5);
  assert.ok(after.readiness.externalLoad > before.readiness.externalLoad);
  assert.ok(after.targets.calories > before.targets.calories);
  assert.match(after.targets.why.join(" "), /external workouts/i);
  assert.equal((await fetch(`${base}/api/readiness?date=2026-1-1`)).status, 400);
});

test("the check-in card logs sleep and external workouts and shows readiness with safe DOM", () => {
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const js = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  for (const name of [
    "sleepHours",
    "externalWorkoutType",
    "externalWorkoutMinutes",
    "externalWorkoutIntensity",
  ]) {
    assert.ok(html.includes(`name="${name}"`), `index.html missing ${name}`);
  }
  for (const id of [
    "readiness",
    "external-workouts",
    "add-external-workout",
    "external-workout-row",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing #${id}`);
  }
  for (const intensity of ["low", "moderate", "high"]) {
    assert.match(html, new RegExp(`<option value="${intensity}"`));
  }
  assert.match(js, /function renderReadiness\(\)/);
  assert.match(js, /externalWorkouts:/);
  assert.equal(js.includes("innerHTML"), false);
  assert.equal(/\sstyle=/.test(html), false);
});
