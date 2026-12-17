import assert from "node:assert/strict";
import { test } from "node:test";
import { dailyTargets } from "../src/nutrition.ts";
import { Planner } from "../src/planner.ts";
import { parseCheckIn, ValidationError } from "../src/profile.ts";
import { assessReadiness } from "../src/readiness.ts";
import { readinessState } from "../src/server.ts";
import { Store } from "../src/store.ts";
import type { CheckIn, ExternalWorkout } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

const MONDAY = "2026-11-30";
const TUESDAY = "2026-12-01";
const WEDNESDAY = "2026-12-02";
const SOCCER: ExternalWorkout = { type: "Soccer", durationMinutes: 60, intensity: "high" };

test("a check-in validates the day and each external workout", () => {
  const log = [SOCCER, { type: "  Walking ", durationMinutes: 20, intensity: "low" }];
  assert.deepEqual(parseCheckIn({ date: MONDAY, sleepHours: 0, externalWorkouts: log }), {
    date: MONDAY,
    sleepHours: 0,
    externalWorkouts: [SOCCER, { type: "Walking", durationMinutes: 20, intensity: "low" }],
  });
  for (const externalWorkouts of [
    null,
    [null],
    [{ ...SOCCER, type: " " }],
    [{ ...SOCCER, durationMinutes: 0 }],
    [{ ...SOCCER, intensity: "maximum" }],
    [{ ...SOCCER, durationMinutes: 1400 }, SOCCER],
  ]) {
    assert.throws(() => parseCheckIn({ date: MONDAY, externalWorkouts }), ValidationError);
  }
  assert.throws(() => parseCheckIn({ date: "2026-02-30" }), ValidationError);
});

test("readiness accounts for sleep, the duration and intensity of activity, and the time since it happened", () => {
  const slept: CheckIn = { date: MONDAY, sleepHours: 8 };
  assert.equal(assessReadiness(MONDAY, []).status, "unlogged");
  assert.equal(assessReadiness(MONDAY, [slept]).status, "ready");
  assert.equal(assessReadiness(MONDAY, [{ ...slept, sleepHours: 6 }]).status, "reduced");
  const sleepless = assessReadiness(MONDAY, [{ ...slept, sleepHours: 0 }]);
  assert.equal(sleepless.status, "recovery");
  assert.equal(sleepless.latestSleep?.hours, 0);

  const easy = { ...slept, externalWorkouts: [{ ...SOCCER, intensity: "low" as const }] };
  const hard = { ...slept, externalWorkouts: [SOCCER] };
  assert.equal(assessReadiness(MONDAY, [easy]).externalLoad, 30);
  assert.equal(assessReadiness(MONDAY, [hard]).status, "recovery");
  assert.equal(assessReadiness(TUESDAY, [hard]).status, "reduced");
  assert.equal(
    assessReadiness(TUESDAY, [hard, { date: TUESDAY, sleepHours: 6 }]).status,
    "recovery",
  );
  assert.equal(assessReadiness(WEDNESDAY, [hard]).status, "ready");
  assert.equal(assessReadiness("2026-12-03", [hard]).status, "unlogged");
  assert.equal(assessReadiness(MONDAY, [{ ...hard, date: TUESDAY }]).externalLoad, 0);
});

test("logged external expenditure increases daily calories and macros with a dated refuelling share", () => {
  const user = profile();
  const logs = [{ date: MONDAY, externalWorkouts: [SOCCER] }];
  const rest = { trainingDay: false };
  const baseline = dailyTargets(user, [], rest);
  const today = dailyTargets(user, logs, { ...rest, date: MONDAY });
  const tomorrow = dailyTargets(user, logs, { ...rest, date: TUESDAY });
  assert.equal(today.calories, baseline.calories + 360);
  assert.equal(tomorrow.calories, baseline.calories + 120);
  assert.equal(today.proteinG, baseline.proteinG);
  assert.ok(today.carbsG > tomorrow.carbsG && tomorrow.carbsG > baseline.carbsG);
  assert.ok(today.fatG > baseline.fatG);
  assert.match(today.why.join(" "), /estimated extra energy/);
  assert.deepEqual(dailyTargets(user, logs, { ...rest, date: WEDNESDAY }), baseline);
  assert.deepEqual(dailyTargets(user, logs, { ...rest, date: "2026-11-29" }), baseline);
  const keto = profile({ dietStyle: "keto" });
  const ketoBaseline = dailyTargets(keto, [], rest);
  const ketoActive = dailyTargets(keto, logs, { ...rest, date: MONDAY });
  assert.equal(ketoActive.carbsG, ketoBaseline.carbsG);
  assert.ok(ketoActive.fatG > ketoBaseline.fatG);

  const store = new Store(":memory:");
  const scheduledUser = profile({ trainingDays: [1, 2, 4, 5], weightKg: 64 });
  store.saveProfile(scheduledUser);
  const before = readinessState(store, TUESDAY);
  assert.ok(before);

  store.saveCheckIn({ date: MONDAY, sleepHours: 4.5 });
  const sleepOnly = readinessState(store, TUESDAY);
  assert.ok(sleepOnly);
  assert.equal(sleepOnly.readiness.status, "recovery");
  assert.equal(
    sleepOnly.targets.calories,
    dailyTargets(scheduledUser, [], { trainingDay: false }).calories,
  );

  store.saveCheckIn({
    date: MONDAY,
    sleepHours: 4.5,
    externalWorkouts: [{ type: "Basketball", durationMinutes: 90, intensity: "high" }],
  });
  const after = readinessState(store, TUESDAY);
  assert.ok(after);
  assert.equal(after.readiness.status, "recovery");
  assert.ok(after.targets.calories > before.targets.calories);
  assert.ok(after.targets.carbsG > before.targets.carbsG);
  assert.ok(after.targets.fatG > before.targets.fatG);

  const restDayReport = readinessState(store, WEDNESDAY);
  assert.ok(restDayReport);
  assert.equal(
    restDayReport.targets.calories,
    dailyTargets(scheduledUser, [], { trainingDay: false }).calories,
  );
});

test("planning defers an overlapping session, then resumes rotation with readiness and OT/PT guardrails", async () => {
  const store = new Store(":memory:");
  const user = profile({
    preferredSplit: "upper_lower",
    trainingDays: [1, 2, 3],
    injuries: "Recovering from a knee injury. Avoid jumping.",
    otPt: {
      enrolled: true,
      condition: "Shoulder rehab",
      recommendedExercises: "Band external rotations",
      clinicianRestrictions: "No overhead pressing",
    },
  });
  store.saveProfile(user);

  const rehab = { ...WORKOUT, warmup: ["Band external rotations"] };
  const { asker, calls } = scriptedAsker((agent, attempt, messages) => {
    const { targets } = JSON.parse(messages[0]?.content ?? "{}");
    if (agent === "diet") {
      return meals(targets.calories, targets.proteinG, ["rice"], (i) => ({
        title: `Meal ${attempt}-${i}`,
      }));
    }
    if (attempt === 1) return rehab;
    if (attempt === 2) return { ...rehab, exercises: [] };
    const exercise = WORKOUT.exercises[0];
    return {
      ...rehab,
      exercises: [
        attempt === 3
          ? { ...exercise, name: "Barbell overhead pressing", intensity: "RPE 6–8" }
          : { ...exercise, name: "Glute bridge", intensity: "RPE 5", sets: 2 },
      ],
      ...(attempt === 3 ? { cooldown: ["Box jumps"] } : {}),
    };
  });
  const planner = new Planner(asker, store);
  const first = await planner.plan(MONDAY);
  assert.equal(first.workout.sessionType, "upper");

  store.saveCheckIn({
    date: MONDAY,
    sleepHours: 8,
    externalWorkouts: [{ ...SOCCER, durationMinutes: 40 }],
  });
  const recovery = await planner.plan(TUESDAY);
  assert.equal(recovery.workout.rest, true);
  assert.equal(recovery.workout.sessionType, "rest");
  assert.match(recovery.flags.join(" "), /loaded the same muscles.*Resume lower/);
  assert.ok(
    recovery.meals.targets.calories > dailyTargets(user, [], { trainingDay: false }).calories,
  );
  assert.ok(recovery.workout.warmup.includes("Band external rotations"));

  store.saveCheckIn({ date: WEDNESDAY, sleepHours: 6.5 });
  const resumed = await planner.plan(WEDNESDAY);
  assert.equal(resumed.workout.sessionType, "lower");
  assert.equal(resumed.workout.exercises[0]?.name, "Glute bridge");
  assert.deepEqual(resumed.workout.cautions, []);

  const exerciseCalls = calls.filter((call) => call.agent === "exercise");
  assert.equal(exerciseCalls.length, 4);
  const restPrompt = JSON.parse(exerciseCalls[1]?.messages[0]?.content ?? "{}");
  assert.equal(restPrompt.readiness.latestSleep.hours, 8);
  assert.equal(restPrompt.readiness.externalWorkouts[0].type, "Soccer");
  assert.equal(restPrompt.guardrails.maxRpe, 4);
  const prompt = JSON.parse(exerciseCalls[2]?.messages[0]?.content ?? "{}");
  assert.equal(prompt.readiness.latestSleep.hours, 6.5);
  assert.equal(prompt.guardrails.maxRpe, 6);
  assert.equal(prompt.guardrails.holdOrReduce, true);
  const retry = exerciseCalls[3]?.messages.at(-1)?.content ?? "";
  assert.match(retry, /exceeds readiness limit/);
  assert.match(retry, /breaks clinician\/injury restriction/);
  assert.match(retry, /Box jumps/);
});
