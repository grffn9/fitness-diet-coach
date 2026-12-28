import assert from "node:assert/strict";
import { test } from "node:test";
import { checkWorkoutSafety, type RecentDay, workoutGuardrails } from "../src/training.ts";
import type { DayPlan, WorkoutPlan } from "../src/types.ts";
import { profile, WORKOUT } from "./helpers.ts";

const raise = (intensity: string): WorkoutPlan => ({
  ...WORKOUT,
  exercises: [{ name: "Lateral raise", sets: 3, reps: "12", rest: "60 s", intensity, notes: "" }],
});

/** What the check says about `next` after sessions at `loads`, oldest first. */
function problems(loads: string[], next: string, hold = false): string[] {
  const recent = loads.map((load, i): RecentDay => {
    const date = `2026-11-${String(10 + i)}`;
    const plan = { date, workout: raise(load) } as unknown as DayPlan;
    return { date, plan, checkIn: { date, workout: "done" } };
  });
  return checkWorkoutSafety(profile(), raise(next), {
    trainingDay: true,
    flags: hold ? ["adherence: skipped sessions"] : [],
    recent,
  });
}

test("a light load can't jump by a step that is large for it", () => {
  for (const [last, next] of [
    ["10 lb", "20 lb"],
    ["10 lb", "17.5 lb"],
    ["5 lb", "10 lb"],
    ["2 kg", "4 kg"],
    ["2.5 kg", "5 kg"],
    ["5 kg", "10 kg"],
    ["20 kg", "25 kg"],
    // The same in the other unit.
    ["10 lb", "9 kg"],
    ["10 lb", "7.5 kg"],
    ["5 kg", "20 lb"],
    ["2 kg", "7.5 lb"],
    ["1 kg", "5 lb"],
  ] as const) {
    const found = problems([last], next);
    assert.equal(found.length, 1, `${last} to ${next}`);
    assert.match(found[0] ?? "", /exceeds progression bound/);
  }
});

test("one smallest step is allowed when 10% is less than that", () => {
  for (const [last, next] of [
    ["10 lb", "12.5 lb"],
    ["10 lb", "15 lb"],
    ["5 lb", "7.5 lb"],
    ["1 kg", "2 kg"],
    ["2 kg", "3 kg"],
    ["4 kg", "6 kg"],
    ["5 kg", "7.5 kg"],
    ["20 kg", "22.5 kg"],
    ["45 lb", "50 lb"],
    ["10 lb", "6 kg"],
    ["5 kg", "15 lb"],
    ["20 kg", "50 lb"],
  ] as const) {
    assert.deepEqual(problems([last], next), [], `${last} to ${next}`);
  }
});

test("a heavy load may still rise by 10%, and no more", () => {
  for (const [last, next, over] of [
    ["60 kg", "66 kg", "67 kg"],
    ["70 kg", "77 kg", "77.5 kg"],
    ["100 kg", "110 kg", "112.5 kg"],
    ["200 lb", "220 lb", "225 lb"],
  ] as const) {
    assert.deepEqual(problems([last], next), [], `${last} to ${next}`);
    assert.equal(problems([last], over).length, 1, `${last} to ${over}`);
  }
});

test("alternating kg and lb during a hold can't climb", () => {
  // From the issue: each of these used to pass after the one before it.
  assert.deepEqual(problems(["2 kg"], "5 lb", true), []);
  assert.deepEqual(problems(["2 kg", "5 lb"], "2.5 kg", true), [
    '"Lateral raise" load (2.5 kg) increases over recent (2 kg) during hold/deload',
  ]);

  // Take the heaviest load the check accepts each time, in alternating units.
  for (const [start, limitKg] of [
    [2, 2.3],
    [12.5, 13.7],
    [60, 60.2],
  ] as const) {
    const loads = [`${String(start)} kg`];
    for (let i = 0; i < 10; i++) {
      const unit = i % 2 ? "kg" : "lb";
      const from = (unit === "kg" ? start : start * 2.20462) * 1.5;
      let next = Math.ceil(from * 2) / 2;
      while (next > 0 && problems(loads, `${String(next)} ${unit}`, true).length) next -= 0.5;
      assert.ok(next > 0);
      const kg = unit === "kg" ? next : next / 2.20462;
      assert.ok(kg <= limitKg, `${loads.join(", ")}, ${String(next)} ${unit}`);
      loads.push(`${String(next)} ${unit}`);
    }
  }
});

test("a hold still allows the last load again, in either unit", () => {
  assert.deepEqual(problems(["2 kg", "5 lb"], "5 lb", true), []);
  assert.deepEqual(problems(["2 kg", "5 lb"], "2 kg", true), []);
  assert.deepEqual(problems(["60 kg", "132.5 lb"], "60 kg", true), []);
  // Loads reached before the hold don't have to be undone.
  assert.deepEqual(problems(["2 kg", "5 lb", "2.5 kg"], "2.5 kg", true), []);
  // An older, clearly lighter load isn't the same load.
  assert.deepEqual(problems(["50 kg", "135 lb"], "61 kg", true), []);
});

test("the coach is told the step the check allows", () => {
  const rules = workoutGuardrails(profile(), [], []).rules.join("\n");
  assert.match(rules, /at most 10%/);
  assert.match(rules, /2\.5 kg \/ 5 lb/);
  assert.doesNotMatch(rules, /or 5 kg \/ 10 lb/);
});
