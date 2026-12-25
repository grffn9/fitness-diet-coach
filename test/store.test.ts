import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { DayPlan } from "../src/types.ts";
import { Store } from "../src/store.ts";
import { profile } from "./helpers.ts";

const dir = mkdtempSync(path.join(os.tmpdir(), "coach-store-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("two stores on one folder see each other's writes", () => {
  const server = new Store(dir);
  const cli = new Store(dir);
  server.saveProfile(profile());
  cli.saveCheckIn({ date: "2026-11-26", weightKg: 80 });
  server.saveCheckIn({ date: "2026-11-26", rpe: 7 });
  assert.equal(cli.profile?.name, "Sam");
  assert.deepEqual(cli.checkIn("2026-11-26"), { date: "2026-11-26", weightKg: 80, rpe: 7 });
});

test("a broken data file fails with a clear message", () => {
  const bad = mkdtempSync(path.join(dir, "bad-"));
  writeFileSync(path.join(bad, "coach.json"), "{not json");
  assert.throws(() => new Store(bad), /is not valid JSON/);
});

test("expanded profile fields persist and legacy profiles get defaults", () => {
  const expandedDir = mkdtempSync(path.join(dir, "expanded-"));
  const store = new Store(expandedDir);
  store.saveProfile(
    profile({
      trainingLocation: "both",
      homeEquipment: "adjustable dumbbells, pull-up bar",
      gymEquipment: "squat rack, cables",
      eatingMinutes: 25,
      foodBudgetAmount: 140,
      foodBudgetPeriod: "weekly",
      foodBudgetNotes: "bulk staples",
      drinkingLevel: "occasional",
      drinksPerWeek: 2,
      drinkingNotes: "black coffee, sparkling water",
      therapies: [
        {
          kind: "pt",
          condition: "rotator cuff tendinopathy",
          recommendedExercises: "band external rotations 3x15",
          clinicianRestrictions: "no overhead pressing",
        },
        {
          kind: "ot",
          active: false,
          condition: "carpal tunnel",
          recommendedExercises: "nerve glides",
          clinicianRestrictions: "",
        },
      ],
    }),
  );
  const reloaded = new Store(expandedDir);
  assert.equal(reloaded.profile?.trainingLocation, "both");
  assert.equal(reloaded.profile?.homeEquipment, "adjustable dumbbells, pull-up bar");
  assert.equal(reloaded.profile?.gymEquipment, "squat rack, cables");
  assert.equal(reloaded.profile?.eatingMinutes, 25);
  assert.equal(reloaded.profile?.foodBudgetAmount, 140);
  assert.equal(reloaded.profile?.foodBudgetPeriod, "weekly");
  assert.equal(reloaded.profile?.foodBudgetNotes, "bulk staples");
  assert.equal(reloaded.profile?.drinkingLevel, "occasional");
  assert.equal(reloaded.profile?.drinksPerWeek, 2);
  assert.equal(reloaded.profile?.drinkingNotes, "black coffee, sparkling water");
  assert.deepEqual(reloaded.profile?.therapies, [
    {
      kind: "pt",
      active: true,
      condition: "rotator cuff tendinopathy",
      recommendedExercises: "band external rotations 3x15",
      clinicianRestrictions: "no overhead pressing",
    },
    {
      kind: "ot",
      active: false,
      condition: "carpal tunnel",
      recommendedExercises: "nerve glides",
      clinicianRestrictions: "",
    },
  ]);

  const legacyDir = mkdtempSync(path.join(dir, "legacy-"));
  writeFileSync(
    path.join(legacyDir, "coach.json"),
    JSON.stringify({
      version: 1,
      profile: {
        name: "Legacy",
        age: 35,
        sex: "female",
        heightCm: 165,
        weightKg: 62,
        units: "metric",
        goal: "general_health",
        targetWeightKg: null,
        goalNotes: "",
        experience: "beginner",
        trainingDays: [1, 3, 5],
        sessionMinutes: 45,
        equipment: "dumbbells",
        preferredSplit: "auto",
        activityLevel: "light",
        conditions: [],
        injuries: "",
        medications: "",
        medicalNotes: "",
        doctorCleared: false,
        dietStyle: "omnivore",
        constraints: [],
        allergies: "",
        dislikes: "",
        favoriteMeals: "",
        mealsPerDay: 3,
        cookingMinutes: 30,
        dietNotes: "",
        planMode: "evening",
        planTime: "20:00",
        historyDays: 21,
      },
      plans: {},
      checkIns: {},
    }),
  );
  const legacyStore = new Store(legacyDir);
  assert.equal(legacyStore.profile?.trainingLocation, "gym");
  assert.equal(legacyStore.profile?.eatingMinutes, 30);
  assert.equal(legacyStore.profile?.foodBudgetPeriod, "weekly");
  assert.equal(legacyStore.profile?.drinkingLevel, "none");
  assert.deepEqual(legacyStore.profile?.therapies, []);
  assert.equal(legacyStore.profile && "otPt" in legacyStore.profile, false);
});

test("history returns the main meals and workouts of the days before a date", async () => {
  const { meals: mealsHelper, profile, WORKOUT } = await import("./helpers.ts");
  const { dailyTargets } = await import("../src/nutrition.ts");
  const store = new Store(":memory:");
  const targets = dailyTargets(profile(), [], { trainingDay: true });
  const food = mealsHelper(targets.calories, targets.proteinG);
  food.meals.push({ ...food.meals[0]!, slot: "Snack", title: "Apple" });
  const plan = (date: string, rest: boolean) => ({
    date,
    createdAt: "",
    split: { id: "ppl", label: "", rotation: [], why: "" },
    flags: [],
    workout: { ...WORKOUT, rest, exercises: rest ? [] : WORKOUT.exercises },
    meals: { ...food, targets, warnings: [] },
    models: { exercise: "x", diet: "y" },
  });
  for (const [d, r] of [
    ["2026-11-20", false],
    ["2026-11-27", false],
    ["2026-11-28", true],
  ] as const)
    store.savePlan(plan(d, r) as unknown as DayPlan);
  const history = store.history("2026-11-30", 3);
  assert.deepEqual(
    history.map((h) => h.date),
    ["2026-11-27", "2026-11-28"],
  );
  assert.deepEqual(history[0]?.mainMeals, ["Breakfast bowl", "Lunch bowl", "Dinner bowl"]);
  assert.equal(history[0]?.workout?.exercises[0], "Bench press");
  assert.equal(history[1]?.workout, null);
});

for (const kind of ["file", "memory"] as const) {
  const open = () => new Store(kind === "file" ? mkdtempSync(path.join(dir, "view-")) : ":memory:");

  test(`what a snapshot returns can't be changed (${kind})`, () => {
    const store = open();
    store.saveProfile(profile({ allergies: "peanut" }));
    store.saveCheckIn({ date: "2026-11-26", weightKg: 80 });
    const snapshot = store.snapshot("2026-11-26");
    assert.throws(() => (snapshot.profile!.allergies = ""), TypeError);
    assert.throws(() => snapshot.profile!.trainingDays.push(6), TypeError);
    assert.throws(() => (snapshot.checkIn("2026-11-26")!.weightKg = 90), TypeError);
    assert.equal(store.profile?.allergies, "peanut");
    assert.equal(snapshot.checkIn("2026-11-26")?.weightKg, 80);
  });

  test(`a snapshot stays as it was when the store is saved to (${kind})`, () => {
    const store = open();
    store.saveCheckIn({ date: "2026-11-26", weightKg: 80 });
    const snapshot = store.snapshot("2026-11-26");
    store.saveCheckIn({ date: "2026-11-26", weightKg: 79 });
    assert.equal(snapshot.checkIn("2026-11-26")?.weightKg, 80);
    assert.equal(store.checkIn("2026-11-26")?.weightKg, 79);
  });
}

test("a store in memory keeps its own copy of what it's given", () => {
  const store = new Store(":memory:");
  const saved = profile({ allergies: "peanut" });
  store.saveProfile(saved);
  saved.allergies = "";
  assert.equal(store.profile?.allergies, "peanut");
});
