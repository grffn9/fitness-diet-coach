import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkWorkoutSafety,
  medicalFlags,
  type RecentDay,
  workoutGuardrails,
} from "../src/training.ts";
import type { DayPlan, Profile, WorkoutPlan } from "../src/types.ts";
import { profile, WORKOUT } from "./helpers.ts";

const withIntensity = (intensity: string, name = "Bench press"): WorkoutPlan => ({
  ...WORKOUT,
  exercises: [{ name, sets: 3, reps: "8", rest: "90 s", intensity, notes: "" }],
});

const recentOf = (intensity: string): RecentDay[] => {
  const date = "2026-03-01";
  const plan = { date, workout: withIntensity(intensity) } as unknown as DayPlan;
  return [{ date, plan, checkIn: { date, workout: "done" } }];
};

/** The load problems of a bench press after one at `before`; `hold` allows no increase. */
const after = (before: string, now: string, hold = false): string[] =>
  checkWorkoutSafety(profile(), withIntensity(now), {
    flags: hold ? ["adherence: skipped sessions"] : [],
    recent: recentOf(before),
    trainingDay: true,
  });

const problemsFor = (p: Partial<Profile>, intensity: string, name?: string): string[] => {
  const person = profile(p);
  return checkWorkoutSafety(person, withIntensity(intensity, name), {
    flags: medicalFlags(person),
    recent: [],
    trainingDay: true,
  });
};

const loadOf = (intensity: string): string | null => {
  const load = workoutGuardrails(profile(), [], recentOf(intensity)).recentLoads.get("bench press");
  return load ? `${load.value} ${load.unit}` : null;
};

test("reads the heaviest load, with decimal and thousands commas", () => {
  for (const [text, load] of [
    ["60 kg", "60 kg"],
    ["60 kg x 5, 100 kg x 3", "100 kg"],
    ["100 kg x 3, then 60 kg x 10", "100 kg"],
    ["100-60 kg", "100 kg"],
    ["60–65 kg", "65 kg"],
    ["100/80/60 kg", "100 kg"],
    ["100, 80, 60 kg", "100 kg"],
    ["drop from 100 to 80 kg", "100 kg"],
    ["50 kg, then 200 lb", "200 lb"],
    ["102,5 kg", "102.5 kg"],
    ["2 x 22,5 kg", "22.5 kg"],
    ["1,300 lb", "1300 lb"],
    ["1,102.5 lb", "1102.5 lb"],
    ["5x5,100 kg", "100 kg"],
    ["3x12, 10 kg", "10 kg"],
    ["RPE 7, 5 kg", "5 kg"],
    ["60 kg (132 lb)", "60 kg"],
    ["60 kg (220 lb)", "220 lb"],
    ["60 kg (60% of 100 kg 1RM)", "60 kg"],
    ["70% of 100 kg", "70 kg"],
    ["60 kg, 1RM: 100 kg", "60 kg"],
    ["70% 1RM = 70 kg", "70 kg"],
    ["70% of 1RM 100 kg", "100 kg"],
    ["warm up 40 kg, then 60 kg", "60 kg"],
    ["lower 100 kg slowly", "100 kg"],
    ["work up to 100 kg", "100 kg"],
    ["increase to 65 kg", "65 kg"],
    ["bodyweight", null],
    ["RPE 7", null],
  ] as const) {
    assert.equal(loadOf(text), load, text);
  }
});

test("an amount to add or take off isn't the load", () => {
  for (const [text, load] of [
    ["add 2.5 kg to 60 kg", "62.5 kg"],
    ["add 2.5 kg (5 lb) to 60 kg (132 lb)", "62.5 kg"],
    ["60 kg + 2.5 kg", "62.5 kg"],
    ["60 kg, add 40 kg on the last set", "100 kg"],
    ["60 kg, add 2.5 kg next week", "60 kg"],
    ["60 kg, 5 kg lighter than last time", "60 kg"],
    ["add 2.5 kg", null],
    ["increase the load by 2.5 kg", null],
    ["2.5 kg more than last time", null],
    ["add a 5 kg plate", null],
    ["reduce by 10 kg", null],
    ["+10 kg", "10 kg"],
    ["bodyweight + 10 kg", "10 kg"],
    ["bodyweight, add 10 kg", "10 kg"],
  ] as const) {
    assert.equal(loadOf(text), load, text);
  }
});

test("load limits use the load that was read", () => {
  assert.match(after("60 kg", "60 kg x 5, 100 kg x 3")[0] ?? "", /100 kg.*progression bound/);
  assert.match(after("60 kg", "102,5 kg")[0] ?? "", /102\.5 kg.*progression bound/);
  assert.match(after("60 kg", "1,300 lb")[0] ?? "", /\(1300 lb\)/);
  assert.match(after("60 kg", "add 50 kg")[0] ?? "", /110 kg.*progression bound/);
  assert.match(after("60 kg", "add 2.5 kg", true)[0] ?? "", /62\.5 kg.*during hold/);
  assert.deepEqual(after("60 kg", "add 2.5 kg"), []);
  assert.deepEqual(after("add 2.5 kg to 60 kg", "62.5 kg"), []);
  assert.deepEqual(after("60 kg", "60 kg (132 lb)", true), []);
});

test("a stated RPE wins over a percentage of 1RM and 'not to failure'", () => {
  for (const intensity of [
    "70% 1RM, RPE 7",
    "RPE 7 (70-75% of your 1RM)",
    "RPE 7, not to failure",
    "RPE 7, don't go to failure",
    "RPE 7 without going to failure",
    "RPE 7, never all-out",
    "not to failure",
    "RPE 7,5",
  ]) {
    assert.deepEqual(problemsFor({}, intensity), [], intensity);
  }
  for (const intensity of [
    "1RM attempt",
    "RPE 7, then a 1RM attempt",
    "100% 1RM, RPE 7",
    "one-rep max",
    "to failure",
    "RPE 7, last set to failure",
    "RPE 7, not all sets to failure",
    "until failure",
    "not easy, to failure",
    "max effort",
    "maximal effort",
    "100% effort",
    "all-out",
    "70% 1RM",
    "RPE 9,8",
  ]) {
    assert.match(problemsFor({}, intensity)[0] ?? "", /exceeds safety guardrail/, intensity);
  }
});

test("a medical RPE cap needs an effort it can read", () => {
  const capped: Partial<Profile>[] = [
    { conditions: ["heart_condition"] },
    { conditions: ["heart_condition"], doctorCleared: true },
    { conditions: ["hypertension"] },
    { conditions: ["pregnancy"], sex: "female" },
    { medicalNotes: "Concussion last month" },
  ];
  for (const person of capped) {
    const label = JSON.stringify(person);
    for (const intensity of [
      "AMRAP",
      "hard",
      "60 kg",
      "bodyweight",
      "",
      "moderately hard",
      "not easy",
      "light, then heavy",
    ]) {
      const problems = problemsFor(person, intensity);
      assert.equal(problems.length, 1, `${label} ${intensity}`);
      assert.match(problems[0] ?? "", /needs an RPE to check the medical limit/);
    }
    assert.match(problemsFor(person, "100% effort")[0] ?? "", /exceeds/, label);
    assert.match(problemsFor(person, "RPE 7,5")[0] ?? "", /exceeds/, label);
    for (const intensity of ["RPE 6", "60 kg, RPE 5-6", "4 RIR", "easy", "light, not to failure"]) {
      assert.deepEqual(problemsFor(person, intensity), [], `${label} ${intensity}`);
    }
    assert.deepEqual(problemsFor(person, "", "Calf stretch"), []);
    assert.match(problemsFor(person, "hard", "Calf stretch")[0] ?? "", /needs an RPE/);
    const p = profile(person);
    assert.match(
      workoutGuardrails(p, medicalFlags(p), []).rules.join(" "),
      /every working exercise/,
    );
  }
  // No cap, no need for an RPE.
  for (const intensity of ["AMRAP", "hard", "60 kg", "bodyweight", ""]) {
    assert.deepEqual(problemsFor({}, intensity), [], intensity);
  }
  assert.doesNotMatch(workoutGuardrails(profile(), [], []).rules.join(" "), /Medical effort limit/);
});

test("the medical cap covers extra sessions", () => {
  const person = profile({ conditions: ["heart_condition"] });
  const plan = withIntensity("RPE 5");
  const extra = { title: "Evening", timing: "Evening", durationMinutes: 10, notes: "" };
  const problems = checkWorkoutSafety(
    person,
    { ...plan, extraSessions: [{ ...extra, exercises: withIntensity("hard", "Row").exercises }] },
    { flags: medicalFlags(person), recent: [], trainingDay: true },
  );
  assert.match(problems[0] ?? "", /"Row" \(hard\) needs an RPE/);
});

test("uncleared diabetes needs an RPE for work called hard, but not for a load", () => {
  const diabetes = { conditions: ["type2_diabetes"] };
  assert.match(problemsFor(diabetes, "hard")[0] ?? "", /needs an RPE .*diabetes/);
  assert.deepEqual(problemsFor(diabetes, "60 kg"), []);
});

test("one exercise is asked for its RPE once", () => {
  const person = profile({ conditions: ["type2_diabetes", "hypertension"] });
  for (const [plan, day] of [
    [withIntensity("hard", "Bike intervals"), { trainingDay: true }],
    [withIntensity("60 kg"), { trainingDay: false }],
    [withIntensity("60 kg"), { trainingDay: true, recovery: "reduced" as const }],
  ] as const) {
    const problems = checkWorkoutSafety(person, plan, {
      flags: medicalFlags(person),
      recent: [],
      ...day,
    });
    assert.equal(problems.filter((p) => p.includes("needs an RPE")).length, 1, problems.join("; "));
  }
});

test("a long intensity is read quickly, whatever it repeats", () => {
  const person: Partial<Profile> = { conditions: ["heart_condition"] };
  for (const text of ["1, ", "1,", "1-", "add the ", "not to ", "60 kg, ", "70% of ", "RPE 7 "]) {
    const start = performance.now();
    problemsFor(person, text.repeat(3000 / text.length));
    assert.ok(performance.now() - start < 1000, text);
  }
});
