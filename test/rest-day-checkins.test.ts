import assert from "node:assert/strict";
import { test } from "node:test";
import { checkWorkoutSafety, recoveryFlags } from "../src/training.ts";
import type { CheckIn, DayPlan } from "../src/types.ts";
import { profile, WORKOUT } from "./helpers.ts";

// Pain, soreness and holds outlast days without training: only another session clears them.

const TODAY = "2026-12-14";
const PAIN: CheckIn = { date: "2026-12-07", workout: "done", rpe: 7, pain: "sharp knee pain" };
const rest = (day: number, extra: Partial<CheckIn> = {}): CheckIn => ({
  date: `2026-12-${String(day).padStart(2, "0")}`,
  workout: "rest",
  ...extra,
});

const squat = (intensity: string) => ({
  ...WORKOUT,
  title: "Leg day",
  sessionType: "legs",
  exercises: [{ name: "Back squat", sets: 4, reps: "6-8", rest: "3 min", intensity, notes: "" }],
});

/** The pain and soreness flags after 100 kg squats on Dec 7, and what stops the next squats. */
function after(checkIns: CheckIn[], next = "105 kg @ RPE 7") {
  const flags = recoveryFlags(checkIns, TODAY);
  const plan = (date: string) => ({ date, workout: squat("100 kg @ RPE 7") }) as unknown as DayPlan;
  const recent = [
    // The same squats a few days before, for when those on Dec 7 were skipped.
    { date: "2026-12-04", plan: plan("2026-12-04") },
    ...checkIns.map((checkIn) => ({
      date: checkIn.date,
      checkIn,
      ...(checkIn.date === PAIN.date ? { plan: plan(checkIn.date) } : {}),
    })),
  ];
  return {
    flags: flags.filter((f) => f.startsWith("reported_pain") || f === "severe_soreness"),
    problems: checkWorkoutSafety(profile(), squat(next), { trainingDay: true, flags, recent }),
  };
}

function assertHeld(checkIns: CheckIn[], flags: string[]) {
  const result = after(checkIns);
  assert.deepEqual(result.flags, flags);
  assert.match(result.problems.join("\n"), /increases over recent \(100 kg\)/);
  assert.deepEqual(after(checkIns, "100 kg @ RPE 7").problems, [], "the same load is fine");
}

function assertCleared(checkIns: CheckIn[]) {
  assert.deepEqual(after(checkIns), { flags: [], problems: [] });
}

test("pain still flags and holds after one or several rest-day check-ins", () => {
  const flags = ["reported_pain: sharp knee pain"];
  assertHeld([PAIN], flags);
  assertHeld([PAIN, rest(8)], flags);
  assertHeld([PAIN, rest(8), rest(9), rest(10)], flags);
  assert.match(
    after([PAIN, rest(8)], "110 kg @ RPE 9").problems.join("\n"),
    /increases over recent \(100 kg\)/,
  );
});

test("pain outlasts rest-day answers, an easy extra session and a skipped session", () => {
  const flags = ["reported_pain: sharp knee pain"];
  const extraSessions = [{ key: "wrist-ot", title: "Wrist OT", status: "done" as const, rpe: 2 }];
  assertHeld([PAIN, rest(8, { soreness: 0, rpe: 1, extraSessions })], flags);
  assertHeld([PAIN, { date: "2026-12-08", extraSessions }], flags);
  assertHeld([PAIN, { date: "2026-12-08", soreness: 0 }], flags);
  assertHeld([PAIN, { date: "2026-12-08", workout: "skipped" }, rest(9)], flags);
});

test("pain reported on a rest day flags, holds and adds to the pain before it", () => {
  const fine: CheckIn = { date: PAIN.date, workout: "done", rpe: 7 };
  assertHeld([fine, rest(8, { pain: "hip ache" }), rest(9)], ["reported_pain: hip ache"]);
  assertHeld(
    [PAIN, rest(8, { pain: "hip ache" }), rest(9, { pain: "hip ache" })],
    ["reported_pain: sharp knee pain; hip ache"],
  );
});

test("a rest-day note that the pain is gone doesn't lift the hold until the next session", () => {
  const gone = rest(8, { pain: "knee pain is gone" });
  assertHeld([PAIN, gone], ["reported_pain: sharp knee pain; knee pain is gone"]);
  assertCleared([PAIN, gone, { date: "2026-12-09", workout: "done", rpe: 7 }]);
});

test("holds after skipped, partial and RPE 9 sessions outlast rest days", () => {
  for (const answer of [
    { workout: "skipped" },
    { workout: "partial" },
    { workout: "done", rpe: 9 },
    { rpe: 9 },
  ] satisfies Partial<CheckIn>[]) {
    assertHeld([{ date: PAIN.date, ...answer }, rest(8), rest(9)], []);
  }
});

test("severe soreness lasts through bare rest days, until a newer answer", () => {
  const sore: CheckIn = { date: PAIN.date, workout: "done", rpe: 7, soreness: 3 };
  assertHeld([sore, rest(8)], ["severe_soreness"]);
  assertCleared([sore, rest(8, { soreness: 1 })]);
});

test("a later session with no pain clears the flag and the hold", () => {
  const done: CheckIn = { date: "2026-12-10", workout: "done", rpe: 7 };
  assertCleared([PAIN, done]);
  assertCleared([PAIN, rest(8), rest(9), done, rest(11)]);
  assertCleared([PAIN, rest(8, { pain: "hip ache" }), done]);
  assertCleared([{ date: PAIN.date, workout: "skipped" }, rest(8), done]);
  assertCleared([{ date: PAIN.date, workout: "done", rpe: 9 }, rest(8), done]);
  // A day saved with only an effort was trained too.
  assertCleared([PAIN, rest(8), { date: "2026-12-10", rpe: 7 }]);
});

test("rest days after a good session hold nothing", () => {
  assertCleared([{ date: PAIN.date, workout: "done", rpe: 7 }, rest(8), rest(9, { soreness: 1 })]);
});
