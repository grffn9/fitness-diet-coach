import assert from "node:assert/strict";
import { test } from "node:test";
import { exercisePrompt } from "../src/agents.ts";
import { addDays, checkWorkoutSafety, type RecentDay } from "../src/training.ts";
import type { CheckIn, DayPlan, WorkoutPlan } from "../src/types.ts";
import { profile, WORKOUT } from "./helpers.ts";

// Whether an exercise keeps its load and set history when its name is written differently.

const TODAY = "2026-12-21";
const ago = (days: number) => addDays(TODAY, -days);

const workout = (name: string, intensity: string, sets = 3, reps = "8"): WorkoutPlan => ({
  ...WORKOUT,
  exercises: [{ name, sets, reps, rest: "", intensity, notes: "" }],
});

function day(
  date: string,
  plan: WorkoutPlan,
  report: CheckIn["workout"] = "done",
  flags: string[] = [],
): RecentDay {
  return {
    date,
    plan: { date, flags, workout: plan } as unknown as DayPlan,
    checkIn: { date, workout: report },
  };
}

const HOLD = ["adherence: skipped sessions"];
const check = (next: WorkoutPlan, days: RecentDay[], flags: string[] = []) =>
  checkWorkoutSafety(profile(), next, {
    trainingDay: true,
    flags,
    recent: days.filter((d) => d.date >= ago(21)),
    past: { date: TODAY, days },
  });

/** Whether 150 kg under the name `next` is held to the 60 kg done as `last`. */
const limited = (last: string, next: string): boolean => {
  const found = check(workout(next, "150 kg"), [day(ago(2), workout(last, "60 kg"))]);
  return found.some((p) => p.endsWith("exceeds progression bound from 60 kg"));
};

test("small changes of a name keep the load limit", () => {
  for (const [last, next] of [
    ["Barbell row", "Barbell rows"],
    ["Barbell bench press", "Bench press (barbell)"],
    ["Push-up", "Pushup"],
    ["Push-ups", "push up"],
    ["Pull-ups", "Pullup"],
    ["Lat pulldown", "Lat pull-downs"],
    ["Bent-over row", "Bentover rows"],
    ["Deadlift", "Dead lifts"],
    ["Incline bench press", "Bench press, incline"],
    ["Incline bench press", "Bench press - incline"],
    ["Incline dumbbell bench press", "Dumbbell incline bench press"],
    ["Dumbbell row", "Row with dumbbells"],
    ["DB bench press", "Dumbbell bench presses"],
    ["Romanian deadlift", "RDL"],
    ["Single-arm row", "One-arm row"],
    ["Single-arm row", "1-arm rows"],
    ["Close-grip bench press", "Bench press (close grip)"],
    ["Bench press", "Flat bench press"],
    ["Back squat (barbell)", "Barbell back squat"],
    ["Squat (barbell back)", "Barbell back squat"],
    ["Farmer's carry", "Farmers carries"],
    ["Farmer’s carry", "Farmer carry"],
    ["Dumbbell flyes", "Dumbbell fly"],
    ["Seated cable row", "Cable row (seated)"],
    ["Bulgarian split squat", "Bulgarian split-squats"],
    ["Développé couché", "Developpe couche"],
    ["ＢＥＮＣＨ press", "Bench press"],
  ] as const) {
    assert.ok(limited(last, next), `${last} to ${next}`);
    assert.ok(limited(next, last), `${next} to ${last}`);
  }
});

test("different lifts keep separate histories", () => {
  for (const [last, next] of [
    ["Bench press", "Incline bench press"],
    ["Flat bench press", "Incline bench press"],
    ["Incline bench press", "Decline bench press"],
    ["Bench press", "Close-grip bench press"],
    ["Close-grip bench press", "Wide-grip bench press"],
    ["Dumbbell bench press", "Barbell bench press"],
    ["Bench press (dumbbell)", "Bench press (barbell)"],
    ["Row", "Single-arm row"],
    ["Barbell row", "Seated cable row"],
    ["Split squat", "Squat"],
    ["Front squat", "Back squat"],
    ["Split squat", "Front squat"],
    ["Deadlift", "Romanian deadlift"],
    ["Single-leg press", "Leg press"],
    ["Leg curl", "Leg extension"],
    ["Leg press", "Bench press"],
    ["Push-up", "Pull-up"],
    ["Push press", "Overhead press"],
    ["A-skip", "B-skip"],
    ["Lateral raise", "Front raise"],
    ["Жим лёжа", "Жим стоя"],
    ["スクワット", "デッドリフト"],
  ] as const) {
    assert.ok(!limited(last, next), `${last} to ${next}`);
    assert.ok(!limited(next, last), `${next} to ${last}`);
  }
});

test("names in any script are limited like any other", () => {
  for (const name of [
    "Жим лёжа",
    "スクワット",
    "卧推",
    "벤치프레스",
    "تمرين الضغط",
    "बेंच प्रेस",
    "🏋️",
  ]) {
    assert.ok(limited(name, name), name);
    assert.ok(limited(name, name.normalize("NFD")), `${name}, decomposed`);
  }
  assert.ok(limited("Жим лёжа (штанга)", "ЖИМ ЛЁЖА (штанга)"));
});

test("a hold keeps the load and sets of a renamed exercise", () => {
  const history = [day(ago(2), workout("Barbell row", "60 kg"))];
  assert.deepEqual(check(workout("Barbell rows", "61 kg"), history, HOLD), [
    '"Barbell rows" load (61 kg) increases over recent (60 kg) during hold/deload',
  ]);
  assert.deepEqual(check(workout("Barbell rows", "132.5 lb"), history, HOLD), []);
  // Alternating units under changing names doesn't climb either.
  const mixed = [
    day(ago(6), workout("Lateral raise", "2 kg")),
    day(ago(4), workout("Lateral raises", "5 lb")),
  ];
  assert.equal(check(workout("Lateral raise", "2.5 kg"), mixed, HOLD).length, 1);
});

test("exercises without a load can't add sets during a hold, or more than two otherwise", () => {
  for (const [name, intensity, reps] of [
    ["Push-ups", "RPE 7", "8"],
    ["Push-ups", "bodyweight, RPE 7", "8"],
    ["Plank", "RPE 6", "30 s"],
    ["Bike intervals", "RPE 7", "2 min"],
    ["Bench press", "RPE 7", "8"],
  ] as const) {
    const history = [day(ago(2), workout(name, intensity, 3, reps))];
    const sets = (count: number, flags: string[]) =>
      check(workout(name, intensity, count, reps), history, flags);
    assert.deepEqual(sets(6, HOLD), [
      `"${name}" sets (6) increases over recent (3) during hold/deload`,
    ]);
    assert.equal(sets(4, HOLD).length, 1, name);
    assert.deepEqual(sets(3, HOLD), [], name);
    assert.deepEqual(sets(2, HOLD), [], name);
    assert.deepEqual(sets(5, []), [], name);
    assert.deepEqual(sets(6, []), [`"${name}" sets (6) exceeds progression bound from 3 sets`]);
  }
  // Nothing to measure from.
  assert.deepEqual(check(workout("Plank", "RPE 6", 6), [], HOLD), []);
});

test("sets are measured from the last normal session done, with a load or without", () => {
  const history = [
    day(ago(8), workout("Bench press", "60 kg", 5)),
    day(ago(6), workout("Bench press", "RPE 7", 3)),
    day(ago(4), workout("Bench press", "RPE 7", 6), "skipped"),
    day(ago(2), workout("Bench press", "RPE 6", 1), "done", ["readiness: Short sleep recently."]),
  ];
  assert.deepEqual(check(workout("Bench press", "60 kg", 3), history, HOLD), []);
  assert.deepEqual(check(workout("Bench press", "60 kg", 4), history, HOLD), [
    '"Bench press" sets (4) increases over recent (3) during hold/deload',
  ]);
});

test("an exercise in both the workout and an extra session can be repeated during a hold", () => {
  const both = (main: number, evening: number): WorkoutPlan => ({
    ...workout("Plank", "RPE 4", main, "30 s"),
    extraSessions: [
      {
        title: "Evening",
        timing: "evening",
        durationMinutes: 10,
        exercises: workout("Planks", "RPE 4", evening, "30 s").exercises,
        notes: "",
      },
    ],
  });
  const history = [day(ago(2), both(2, 3))];
  assert.deepEqual(check(both(2, 3), history, HOLD), []);
  assert.equal(check(both(2, 4), history, HOLD).length, 1);
  assert.equal(check(both(4, 3), history, HOLD).length, 1);
});

test("the load limits hold together: light, skipped, renamed, in pounds, and weeks ago", () => {
  const history = [
    day(ago(60), workout("Barbell bench press", "100 kg", 4)),
    day(ago(20), workout("Bench press (barbell)", "60 kg", 2), "done", ["readiness: Low."]),
    day(ago(10), workout("Barbell bench presses", "105 kg", 6), "skipped"),
  ];
  const next = (load: string, sets = 4) => workout("Bench press (barbell)", load, sets);
  // Since the last training was 20 days ago, even without a hold no load goes above 100 kg.
  const trainedSince = { date: ago(1), checkIn: { date: ago(1), workout: "done" as const } };
  for (const [days, flags] of [
    [history, []],
    [history, HOLD],
    [[...history, trainedSince], HOLD],
  ] as [RecentDay[], string[]][]) {
    assert.deepEqual(check(next("100 kg"), days, flags), []);
    assert.deepEqual(check(next("220 lb"), days, flags), []);
    assert.equal(check(next("101 kg"), days, flags).length, 1);
    assert.equal(check(next("225 lb"), days, flags).length, 1);
  }
  // Training again without a hold allows one step from the last normal load.
  assert.deepEqual(check(next("110 kg", 6), [...history, trainedSince]), []);
  assert.equal(check(next("111 kg"), [...history, trainedSince]).length, 1);
});

test("a skipped or light day in the other unit doesn't lower the load during a hold", () => {
  const normal = day(ago(6), workout("Bench press", "60 kg"));
  const lighter = workout("Bench press", "130 lb");
  const readiness = ["readiness: Short sleep recently."];
  for (const between of [
    day(ago(4), lighter, "skipped"),
    day(ago(4), lighter, "done", readiness),
    day(ago(4), lighter, "done", ["deload: two or more of the last three sessions at RPE 9+"]),
  ]) {
    assert.deepEqual(check(workout("Bench press", "132 lb"), [normal, between], HOLD), []);
    assert.equal(check(workout("Bench press", "135 lb"), [normal, between], HOLD).length, 1);
    // The same with the normal session before the history window.
    const before = { ...normal, date: ago(30) };
    assert.deepEqual(check(workout("Bench press", "132 lb"), [before, between], HOLD), []);
  }
  // With only light days, changing units still can't climb.
  const light = [
    day(ago(6), workout("Lateral raise", "2 kg"), "done", readiness),
    day(ago(4), workout("Lateral raise", "5 lb"), "done", readiness),
  ];
  assert.equal(check(workout("Lateral raise", "2.5 kg"), light, HOLD).length, 1);
});

test("the agent sees the last sets of exercises without a load", () => {
  const prompt = exercisePrompt(profile(), {
    date: TODAY,
    weekday: "Monday",
    split: "Full body",
    trainingDay: true,
    flags: [],
    recent: [
      day(ago(2), workout("Push-ups", "RPE 7", 4)),
      day(ago(4), workout("Bench press (barbell)", "60 kg")),
    ],
  } as unknown as Parameters<typeof exercisePrompt>[1]);
  assert.deepEqual(JSON.parse(prompt).guardrails.lastLoads, [
    "pushup: 4 sets",
    "barbell bench press: 60 kg, 3 sets",
  ]);
});
