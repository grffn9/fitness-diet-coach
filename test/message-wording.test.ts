import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/app.ts";
import { dailyTargets, weightTrend } from "../src/nutrition.ts";
import { Planner } from "../src/planner.ts";
import { parseCheckIn, parseProfile, ValidationError } from "../src/profile.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { chooseSplit } from "../src/training.ts";
import { profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { openPage } from "./page-harness.ts";

/** The reasons for today's target after four weekly weigh-ins, the last at 80 kg. */
function reasons(goal: string, kgPerWeek: number): string[] {
  const user = profile({ goal, activityLevel: "moderate" });
  const checkIns = ["2026-11-05", "2026-11-12", "2026-11-19", "2026-11-26"].map((date, i) => ({
    date,
    weightKg: 80 + (i - 3) * kgPerWeek,
  }));
  assert.equal(weightTrend(user, checkIns).kgPerWeek, kgPerWeek);
  return dailyTargets(user, checkIns, { trainingDay: true }).why;
}

test("weight going up on a cut is called rising, and only a level one flat", () => {
  for (const [rate, word] of [
    [1, "rising"],
    [0.05, "rising"],
    [0, "flat"],
    [-0.05, "flat"],
  ] as const) {
    const line = `Weight is ${word} (${rate} kg/week) over recent weeks: −150 kcal.`;
    assert.ok(reasons("lose_fat", rate).includes(line), line);
  }
  assert.ok(!reasons("lose_fat", -0.5).some((why) => /flat|rising/.test(why)));
});

test("a bulk that is hardly gaining isn't told its weight isn't rising", () => {
  for (const goal of ["build_muscle", "strength"]) {
    assert.ok(reasons(goal, 0.03).includes("Weight is barely rising (0.03 kg/week): +150 kcal."));
    assert.ok(reasons(goal, 0).includes("Weight isn't rising (0 kg/week): +150 kcal."));
    assert.ok(reasons(goal, -0.2).includes("Weight isn't rising (-0.2 kg/week): +150 kcal."));
  }
});

test("one training day a week is singular and trains each muscle once", () => {
  const why = (trainingDays: number[]) => chooseSplit(profile({ trainingDays })).why;
  assert.equal(
    why([1]),
    "1 training day a week: a full-body session hits each muscle once a week.",
  );
  for (const days of [
    [1, 4],
    [1, 3, 5],
  ]) {
    assert.equal(
      why(days),
      `${days.length} training days a week: full-body sessions hit each muscle 2-3 times a week.`,
    );
  }
});

function problemsOf(run: () => unknown): string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof ValidationError) return error.problems;
    throw error;
  }
  return [];
}

const METRIC_LIMITS = [
  "Height (cm) must be a number from 100 to 250",
  "Weight (kg) must be a number from 30 to 350",
  "Target weight (kg) must be a number from 30 to 350",
];
const IMPERIAL_LIMITS = [
  "Height (in) must be a number from 39.4 to 98.4",
  "Weight (lb) must be a number from 66.2 to 771.6",
  "Target weight (lb) must be a number from 66.2 to 771.6",
];

test("height and weight limits are given in the profile's own units", () => {
  const small = { heightCm: 99, weightKg: 27.22, targetWeightKg: 27.22 };
  const large = { heightCm: 251, weightKg: 351, targetWeightKg: 351 };
  const base = profile();
  for (const sizes of [small, large]) {
    const problems = (units?: string) =>
      problemsOf(() => parseProfile({ ...base, ...sizes, units }));
    assert.deepEqual(problems("imperial"), IMPERIAL_LIMITS);
    assert.deepEqual(problems("metric"), METRIC_LIMITS);
    assert.deepEqual(problems(), METRIC_LIMITS);
  }
  const missing = problemsOf(() => parseProfile({ ...base, units: "imperial", weightKg: "" }));
  assert.deepEqual(missing, IMPERIAL_LIMITS.slice(1, 2));
  const blankTarget = parseProfile({ ...base, units: "imperial", targetWeightKg: "" });
  assert.equal(blankTarget.targetWeightKg, null);

  const weighIn = { date: "2026-12-21", weightKg: 27.22 };
  assert.deepEqual(
    problemsOf(() => parseCheckIn(weighIn, "imperial")),
    [IMPERIAL_LIMITS[1]],
  );
  assert.deepEqual(
    problemsOf(() => parseCheckIn(weighIn)),
    [METRIC_LIMITS[1]],
  );
});

test("the imperial forms name limits they accept, on the profile and the check-in", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile({ units: "imperial", trainingDaysMode: "coach" }));
  const { asker } = scriptedAsker(() => WORKOUT);
  const server = createServer({
    app: { status: async () => [] },
    store,
    planner: new Planner(asker, store),
    publicDir: path.join(ROOT, "public"),
    log: () => {},
    now: () => new Date("2026-12-21T09:00:00"),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const page = await openPage(`http://localhost:${(server.address() as AddressInfo).port}`);
    await page.type("weight", "60");
    await page.save();
    assert.ok(page.message().includes("Weight (lb) must be a number from 66.2 to 771.6"));
    for (const pounds of [66.2, 771.6]) {
      await page.type("weight", String(pounds));
      await page.save();
      assert.match(page.message(), /^Saved/);
    }

    await page.run(() => page.eval("openProfile()"));
    const form = page.$("#profile-form");
    const save = async (inches: number, pounds: number) => {
      form.height!.value = String(inches);
      form.weight!.value = String(pounds);
      form.targetWeight!.value = String(pounds);
      await page.fire(form, "submit");
      return page.$("#profile-errors").textContent;
    };
    for (const [inches, pounds] of [
      [39.3, 66.1],
      [98.5, 771.7],
    ] as const) {
      const errors = await save(inches, pounds);
      for (const limit of IMPERIAL_LIMITS) assert.ok(errors.includes(limit), errors);
    }
    await save(39.4, 66.2);
    assert.equal(store.profile?.weightKg, 30.03);
    await page.run(() => page.eval("openProfile()"));
    await save(98.4, 771.6);
    assert.equal(store.profile?.heightCm, 249.94);
  } finally {
    server.close();
  }
});
