import assert from "node:assert/strict";
import { test } from "node:test";
import { exercisePrompt } from "../src/agents.ts";
import { Planner, trainingForDay } from "../src/planner.ts";
import { parseProfile, ValidationError, withProfileDefaults } from "../src/profile.ts";
import { Store } from "../src/store.ts";
import { addDays, chooseSplit, sessionsPerWeek } from "../src/training.ts";
import type { CheckIn, DayPlan, Profile } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

const MONDAY = "2026-11-30";

const coach = (overrides: Record<string, unknown> = {}) =>
  profile({ trainingDaysMode: "coach", trainingDays: [], ...overrides });

/** A saved plan for `date`: a session when `train`, else a rest day. */
function planFor(date: string, train: boolean): DayPlan {
  return {
    date,
    createdAt: `${date}T06:00:00Z`,
    split: { id: "upper_lower", label: "Upper / Lower", rotation: ["upper", "lower"], why: "" },
    flags: [],
    workout: { ...WORKOUT, rest: !train, sessionType: train ? "upper" : "rest" },
    meals: { targets: { calories: 0, proteinG: 0, carbsG: 0, fatG: 0, why: [] }, meals: [] },
    models: { exercise: "fake", diet: "fake" },
  } as unknown as DayPlan;
}

/** Plans `days` days from `start` the way the planner would, and returns which days trained. */
function simulate(p: Profile, start: string, days: number, plans: DayPlan[] = []) {
  const checkIns: CheckIn[] = [];
  const pattern: boolean[] = [];
  const split = chooseSplit(p);
  for (let i = 0; i < days; i++) {
    const date = addDays(start, i);
    const { trainingDay } = trainingForDay(p, date, split, checkIns, plans);
    pattern.push(trainingDay);
    plans.push(planFor(date, trainingDay));
  }
  return pattern;
}

function longestRun(pattern: boolean[], value: boolean): number {
  let best = 0;
  let run = 0;
  for (const day of pattern) {
    run = day === value ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best;
}

test("the profile can leave training days to the coach", () => {
  const p = coach();
  assert.equal(p.trainingDaysMode, "coach");
  assert.deepEqual(p.trainingDays, []);
  // Picking days yourself still needs at least one.
  assert.throws(
    () => profile({ trainingDays: [] }),
    (e: unknown) => e instanceof ValidationError && /at least one training day/.test(e.message),
  );
  assert.throws(() => profile({ trainingDaysMode: "whenever" }), ValidationError);
  // The days picked before are kept, so switching back restores them.
  assert.deepEqual(coach({ trainingDays: [2, 4] }).trainingDays, [2, 4]);
  // Profiles saved before this option pick their own days.
  assert.equal(profile().trainingDaysMode, "fixed");
  const old: Partial<Profile> = profile();
  delete old.trainingDaysMode;
  assert.equal(withProfileDefaults({ ...old, age: 30 }).trainingDaysMode, "fixed");
  assert.equal(parseProfile(old).trainingDaysMode, "fixed");
});

test("the coach sets how many days a week from experience, split and medical flags", () => {
  assert.equal(sessionsPerWeek(profile({ trainingDays: [1, 3] })), 2);
  assert.equal(sessionsPerWeek(coach({ experience: "beginner" })), 3);
  assert.equal(sessionsPerWeek(coach({ experience: "intermediate" })), 4);
  assert.equal(sessionsPerWeek(coach({ experience: "advanced" })), 5);
  // A split the user chose sets the number of days it needs.
  assert.equal(sessionsPerWeek(coach({ preferredSplit: "ppl_x2" })), 6);
  assert.equal(sessionsPerWeek(coach({ preferredSplit: "full_body" })), 3);
  // A clearance hold or an older adult keeps it to three.
  assert.equal(sessionsPerWeek(coach({ experience: "advanced", conditions: ["pregnancy"] })), 3);
  assert.equal(sessionsPerWeek(coach({ experience: "advanced", age: 70 })), 3);
  // The split follows the number the coach chose.
  assert.equal(chooseSplit(coach({ experience: "intermediate" })).id, "upper_lower");
  assert.equal(chooseSplit(coach({ experience: "advanced" })).id, "ppl_upper_lower");
});

test("the coach spreads the week's sessions with rest between them", () => {
  for (const [experience, perWeek, maxInARow] of [
    ["beginner", 3, 1],
    ["intermediate", 4, 2],
    ["advanced", 5, 3],
  ] as const) {
    const pattern = simulate(coach({ experience }), MONDAY, 28);
    for (let i = 0; i + 7 <= pattern.length; i++) {
      const week = pattern.slice(i, i + 7).filter(Boolean).length;
      assert.ok(week <= perWeek, `${experience}: ${week} sessions in days ${i}-${i + 6}`);
    }
    assert.equal(pattern.slice(7).filter(Boolean).length, perWeek * 3, experience);
    assert.ok(
      longestRun(pattern, true) <= maxInARow,
      `${experience} trains too many days in a row`,
    );
    assert.ok(longestRun(pattern, false) <= 2, `${experience} rests more than 2 days in a row`);
  }
});

test("a skipped session moves to the next day instead of being lost", () => {
  const p = coach({ experience: "beginner" });
  const plans = [planFor("2026-11-28", true), planFor("2026-11-29", false)];
  const split = chooseSplit(p);
  // Trained two days ago and rested yesterday: today is a session.
  assert.equal(trainingForDay(p, MONDAY, split, [], plans).trainingDay, true);
  plans.push(planFor(MONDAY, true));
  const tuesday = addDays(MONDAY, 1);
  // Done today means rest tomorrow; skipped today means train tomorrow.
  assert.equal(trainingForDay(p, tuesday, split, [], plans).trainingDay, false);
  const skipped: CheckIn[] = [{ date: MONDAY, workout: "skipped" }];
  assert.equal(trainingForDay(p, tuesday, split, skipped, plans).trainingDay, true);
  // A session done on a day the plan said to rest counts too.
  const extra: CheckIn[] = [{ date: "2026-11-29", workout: "done" }];
  assert.equal(trainingForDay(p, MONDAY, split, extra, plans.slice(0, 2)).trainingDay, false);
});

test("after training every day, the coach adds rest without stopping for a week", () => {
  const p = coach({ experience: "intermediate" });
  const before = Array.from({ length: 7 }, (_, i) => planFor(addDays(MONDAY, i - 7), true));
  const pattern = simulate(p, MONDAY, 7, before);
  assert.deepEqual(pattern.slice(0, 2), [false, false]);
  assert.equal(pattern[2], true, "back after two rest days");
  assert.ok(longestRun(pattern, false) <= 2);
});

test("days picked on the profile still decide when the coach doesn't", () => {
  const p = profile({ trainingDays: [1, 3, 5] });
  const pattern = simulate(p, MONDAY, 7);
  assert.deepEqual(pattern, [true, false, true, false, true, false, false]);
});

test("the planner and exercise agent use the coach's days", async () => {
  const store = new Store(":memory:");
  const p = coach({ experience: "intermediate" });
  store.saveProfile(p);
  // Trained the last two days, so today is a rest day.
  store.savePlan(planFor(addDays(MONDAY, -2), true));
  store.savePlan(planFor(addDays(MONDAY, -1), true));
  const { asker, calls } = scriptedAsker((agent, _attempt, messages) => {
    if (agent === "exercise") return { ...WORKOUT, exercises: [] };
    const { targets } = JSON.parse(messages[0]?.content ?? "{}");
    return meals(targets.calories, targets.proteinG);
  });
  const plan = await new Planner(asker, store).plan(MONDAY);
  assert.equal(plan.workout.rest, true);
  const prompt = JSON.parse(calls.find((c) => c.agent === "exercise")?.messages[0]?.content ?? "");
  assert.equal(prompt.athlete.trainingDaysPerWeek, 4);
  assert.match(prompt.athlete.trainingDays, /coach/);
  const fixed = JSON.parse(
    exercisePrompt(profile({ trainingDays: [1, 3, 5] }), {
      date: MONDAY,
      weekday: "Monday",
      trainingDay: true,
      split: chooseSplit(p),
      sessionType: "upper",
      flags: [],
      recent: [],
    }),
  );
  assert.equal(fixed.athlete.trainingDaysPerWeek, 3);
  assert.equal(fixed.athlete.trainingDays, "Monday, Wednesday, Friday");
});
