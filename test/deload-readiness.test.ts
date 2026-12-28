import assert from "node:assert/strict";
import { test } from "node:test";
import { checkWorkoutSafety, recoveryFlags, workoutGuardrails } from "../src/training.ts";
import type { CheckIn, ExerciseItem, ExtraSessionCheckIn } from "../src/types.ts";
import { profile, WORKOUT } from "./helpers.ts";

// Which sessions bring on a deload or a hold, and what a reduced day asks of extra sessions.

const TODAY = "2026-12-15";
const on = (day: number, answers: Partial<CheckIn> = {}): CheckIn => ({
  date: `2026-12-${String(day).padStart(2, "0")}`,
  ...answers,
});
const done = (day: number, rpe?: number): CheckIn =>
  on(day, { workout: "done", ...(rpe === undefined ? {} : { rpe }) });
const extra = (
  rpe?: number,
  status: ExtraSessionCheckIn["status"] = "done",
): ExtraSessionCheckIn => ({
  key: "evening-run",
  title: "Evening run",
  status,
  ...(rpe === undefined ? {} : { rpe }),
});

const flagged = (checkIns: CheckIn[], name: string, today = TODAY) =>
  recoveryFlags(checkIns, today).some((f) => f.startsWith(name));
const deloads = (checkIns: CheckIn[], today = TODAY) => flagged(checkIns, "deload", today);
const holds = (checkIns: CheckIn[]) =>
  workoutGuardrails(
    profile(),
    recoveryFlags(checkIns, TODAY),
    checkIns.map((checkIn) => ({ date: checkIn.date, checkIn })),
  ).holdOrReduce;

test("two hard sessions among the last three done bring on a deload", () => {
  assert.equal(deloads([done(11, 9), done(13, 9)]), true);
  assert.equal(deloads([done(10, 9), done(12), done(14, 9.5)]), true);
  assert.equal(deloads([on(12, { workout: "partial", rpe: 9 }), on(14, { rpe: 10 })]), true);
  assert.equal(deloads([done(12, 9), done(14, 8.5)]), false);
});

test("hard sessions with three newer ones since don't, rated or not", () => {
  const newer = [5, 7, 9, 11, 13].map((day) => done(day));
  assert.equal(deloads([done(1, 9), done(3, 9), ...newer]), false);
  assert.equal(deloads([done(8, 9), done(9, 9), done(10), done(12), done(14)]), false);
});

test("only the last 10 days count, so a gap ends the deload", () => {
  const hard = [done(1, 9), done(3, 9)];
  assert.equal(deloads(hard, "2026-12-11"), true, "10 days after the older one");
  assert.equal(deloads(hard, "2026-12-12"), false);
  assert.equal(deloads(hard, "2026-12-21"), false, "18 days on");
});

test("rest-day and skipped check-ins don't use up one of the three sessions", () => {
  const between = [7, 8, 9, 10, 11, 12, 13].map((day) =>
    on(day, { workout: day % 2 ? "rest" : "skipped", rpe: 2 }),
  );
  assert.equal(deloads([done(5, 9), done(6, 9), ...between]), true);
  assert.equal(deloads([on(13, { workout: "skipped", rpe: 9 }), done(14, 9)]), false);
});

test("old skips stop counting toward the adherence flag", () => {
  const skips = [1, 2, 3].map((day) => on(day, { workout: "skipped" }));
  assert.equal(flagged(skips, "adherence", "2026-12-04"), true);
  assert.equal(flagged(skips, "adherence", "2026-12-21"), false, "18 days on");
  const trained = [4, 5, 6].map((day) => done(day));
  assert.equal(flagged([...skips, ...trained], "adherence", "2026-12-07"), false);
  // Training now and then between skips doesn't clear it.
  const mixed = [skips[0]!, done(2), on(3, { workout: "skipped" }), done(4)];
  mixed.push(on(5, { workout: "skipped" }));
  assert.equal(flagged(mixed, "adherence", "2026-12-06"), true);
});

test("hard extra sessions bring on the deload and the hold", () => {
  const runs = [12, 13, 14].map((day) => on(day, { extraSessions: [extra(10)] }));
  assert.equal(deloads(runs), true);
  assert.equal(holds(runs), true);
  // On a day with a main session, they count beside it.
  const both = on(14, { workout: "done", rpe: 9, extraSessions: [extra(9)] });
  assert.equal(deloads([both]), true);
  const one = [on(14, { workout: "done", rpe: 7, extraSessions: [extra(9, "partial")] })];
  assert.equal(deloads(one), false);
  assert.equal(holds(one), true, "one hard extra session holds progression");
});

test("easy, unrated and skipped extra sessions change nothing", () => {
  for (const session of [extra(8), extra(), extra(10, "skipped")]) {
    const days = [12, 13, 14].map((day) =>
      on(day, { workout: "done", rpe: 7, extraSessions: [session] }),
    );
    assert.equal(deloads(days), false);
    assert.equal(holds(days), false);
  }
  // Nor does a nightly stretch hide hard main sessions.
  const stretch = [extra(2)];
  const hard = [done(9, 9), done(10, 9)];
  assert.equal(
    deloads([...hard, ...[11, 12, 13].map((d) => on(d, { extraSessions: stretch }))]),
    true,
  );
});

test("a hold for a hard extra session ends with the next main session", () => {
  assert.equal(holds([on(12, { extraSessions: [extra(10)] }), done(14, 7)]), false);
});

const item = (name: string, intensity: string, reps = "5"): ExerciseItem => ({
  name,
  sets: 2,
  reps,
  rest: "2 min",
  intensity,
  notes: "",
});
const reducedDay = (evening: ExerciseItem) =>
  checkWorkoutSafety(
    profile(),
    {
      ...WORKOUT,
      exercises: [{ ...item("Goblet squat", "RPE 5"), sets: 2 }],
      extraSessions: [
        {
          title: "Evening",
          timing: "Evening",
          durationMinutes: 15,
          exercises: [evening],
          notes: "",
        },
      ],
    },
    { trainingDay: true, flags: [], recent: [], recovery: "reduced" },
  );

test("a loaded extra exercise needs an RPE on a reduced-readiness day", () => {
  for (const [name, intensity, reps] of [
    ["Back squat", "140 kg"],
    ["Back squat 140 kg", "steady"],
    ["Back squat", "heavy"],
    ["Hip thrust", "smooth", "5 @ 100 kg"],
    ["Dumbbell press", "hard"],
    ["Leg press", "3 plates"],
    ["Goblet squat", "15 lb"],
  ] as const) {
    assert.deepEqual(
      reducedDay(item(name, intensity, reps)),
      [`"${name}" needs an RPE to check the readiness limit`],
      `${name}, ${intensity}`,
    );
  }
  assert.deepEqual(reducedDay(item("Back squat", "60 kg @ RPE 6")), []);
  assert.match(reducedDay(item("Back squat", "60 kg @ RPE 8")).join(), /exceeds readiness limit/);
});

test("stretches, therapy and light weights in an extra session need none", () => {
  for (const [name, intensity] of [
    ["Calf stretch", "easy"],
    ["Putty grip squeezes", "easy"],
    ["Band external rotation", "light band"],
    ["Dumbbell wrist curl", "1 kg"],
    ["Dumbbell wrist curl", "10 lb"],
    ["Easy run", "conversational pace"],
  ] as const) {
    assert.deepEqual(reducedDay(item(name, intensity)), [], `${name}, ${intensity}`);
  }
});

test("a deload's total-set limit is for the main session; extra sessions keep the other limits", () => {
  const flags = recoveryFlags([done(12, 9), done(14, 9)], TODAY);
  const evening = (sets: number, intensity: string) =>
    checkWorkoutSafety(
      profile(),
      {
        ...WORKOUT,
        exercises: ["Bench press", "Dip", "Push-up", "Cable fly"].map((name) => ({
          ...item(name, "RPE 6"),
          sets: 3,
        })),
        extraSessions: [
          {
            title: "Evening",
            timing: "Evening",
            durationMinutes: 15,
            exercises: [{ ...item("Putty grip squeezes", intensity), sets }],
            notes: "",
          },
        ],
      },
      { trainingDay: true, flags, recent: [] },
    );
  assert.deepEqual(evening(3, "RPE 3"), []);
  assert.match(evening(4, "RPE 3").join(), /sets \(4\) exceeds limit \(3 sets\)/);
  assert.match(evening(3, "RPE 8").join(), /exceeds deload/);
});
