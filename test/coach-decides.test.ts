import assert from "node:assert/strict";
import { test } from "node:test";
import { checkMealPlan, checkWorkout, DIET_INSTRUCTIONS } from "../src/agents.ts";
import { mealGuidanceLines } from "../src/app.ts";
import { dailyTargets, mealGuidance, mealLimits } from "../src/nutrition.ts";
import { Planner } from "../src/planner.ts";
import { ValidationError } from "../src/profile.ts";
import { Store } from "../src/store.ts";
import { workoutGuardrails } from "../src/training.ts";
import { parseTrip, travelProfile } from "../src/travel.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

// 2026-11-30 is a Monday, a training day for the default profile (Mon/Wed/Fri).
const MONDAY = "2026-11-30";

const COACH_DECIDES = {
  mealsPerDay: "auto",
  sessionMinutes: "auto",
  cookingMinutes: "auto",
  eatingMinutes: "auto",
};

async function planWith(overrides: Record<string, unknown>) {
  const store = new Store(":memory:");
  const p = profile(overrides);
  store.saveProfile(p);
  const targets = dailyTargets(p, [], { trainingDay: true });
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise"
      ? { ...WORKOUT, durationMinutes: 40 }
      : meals(targets.calories, targets.proteinG),
  );
  const plan = await new Planner(asker, store).plan(MONDAY);
  const prompt = (agent: string) =>
    JSON.parse(calls.find((c) => c.agent === agent)?.messages[0]?.content ?? "");
  return { p, plan, targets, exercise: prompt("exercise"), diet: prompt("diet") };
}

test("the profile can leave meals, workout time, cooking and eating time to the coach", () => {
  const p = profile(COACH_DECIDES);
  assert.equal(p.mealsPerDay, "auto");
  assert.equal(p.sessionMinutes, "auto");
  assert.equal(p.cookingMinutes, "auto");
  assert.equal(p.eatingMinutes, "auto");
  // Numbers still work, and anything else is still refused.
  assert.equal(profile({ mealsPerDay: 4 }).mealsPerDay, 4);
  assert.throws(() => profile({ mealsPerDay: "lots" }), /Meals per day/);
  assert.throws(() => profile({ sessionMinutes: 500 }), ValidationError);
  assert.throws(() => profile({ cookingMinutes: "whatever" }), /Cooking time/);
});

test("left to the coach, the workout time is picked from experience and still enforced", async () => {
  const minutes = (experience: string) =>
    workoutGuardrails(profile({ sessionMinutes: "auto", experience }), [], []).rules.join(" ");
  assert.match(minutes("beginner"), /fit within 45 minutes/);
  assert.match(minutes("intermediate"), /fit within 60 minutes/);
  assert.match(minutes("advanced"), /fit within 75 minutes/);

  const beginner = profile({ sessionMinutes: "auto", experience: "beginner" });
  const tooLong = checkWorkout(
    { ...WORKOUT, durationMinutes: 60 },
    { trainingDay: true, profile: beginner, flags: [], recent: [] },
  );
  assert.ok(
    tooLong.problems.some((p) => /exceeds available workout time \(45 min\)/.test(p)),
    tooLong.problems.join("; "),
  );

  const { exercise } = await planWith({ sessionMinutes: "auto", experience: "beginner" });
  assert.equal(exercise.athlete.sessionMinutes, 45);
  assert.match(exercise.athlete.sessionLength, /coach/i);
});

test("left to the coach, the diet agent picks how many meals, from 2 to 6", async () => {
  const { diet, targets, p } = await planWith({ mealsPerDay: "auto" });
  assert.match(diet.task, /you choose how many/i);
  assert.match(diet.task, /2 to 6/);

  const day = meals(targets.calories, targets.proteinG);
  const seven = { ...day, meals: [...day.meals, ...day.meals, day.meals[0]] };
  const problems = checkMealPlan(seven, p, targets).problems;
  assert.ok(
    problems.some((x) => /2 to 6/.test(x)),
    problems.join("; "),
  );
  // A number the user chose is still what the agent is asked for.
  const fixed = await planWith({ mealsPerDay: 4 });
  assert.match(fixed.diet.task, /^Plan 4 meals and snacks/);
});

test("left to the coach, cooking and eating time set no limit", async () => {
  const p = profile({ cookingMinutes: "auto", eatingMinutes: "auto" });
  const limits = mealLimits(p);
  assert.equal(limits.cookingMinutes, null);
  assert.equal(limits.eatingMinutes, null);

  const targets = dailyTargets(p, [], { trainingDay: true });
  const slow = meals(targets.calories, targets.proteinG, undefined, {
    prepMinutes: 90,
    eatingMinutes: 60,
  });
  assert.deepEqual(checkMealPlan(slow, p, targets, limits).problems, []);
  const strict = profile({ cookingMinutes: 45, eatingMinutes: 20 });
  assert.equal(checkMealPlan(slow, strict, targets).problems.length, 4, "numbers still limit");

  const { diet, plan } = await planWith({ cookingMinutes: "auto", eatingMinutes: "auto" });
  assert.equal(diet.limits.cookingMinutesPerDay, null);
  assert.equal(diet.limits.eatingMinutesPerMeal, null);
  assert.match(DIET_INSTRUCTIONS, /null/);
  assert.deepEqual(plan.meals.issues, []);

  const lines = mealGuidanceLines(mealGuidance(plan.meals.meals, limits)).join("\n");
  assert.match(lines, /Cooking: 45 min today, left to the coach/);
  assert.match(lines, /Eating: left to the coach/);
});

test("a trip still caps cooking time the user left to the coach", () => {
  const home = profile({ cookingMinutes: "auto" });
  const trip = (primaryFoodSource: string) =>
    parseTrip(
      {
        location: "Tokyo",
        durationDays: 5,
        equipment: "bands",
        equipmentNotes: "",
        primaryFoodSource,
        foodNotes: "",
      },
      MONDAY,
    );
  assert.equal(travelProfile(home, trip("restaurants_and_convenience")).cookingMinutes, 5);
  assert.equal(travelProfile(home, trip("full_kitchen")).cookingMinutes, "auto");
});
