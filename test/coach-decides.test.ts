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

type Day = ReturnType<typeof meals>;

async function planWith(
  overrides: Record<string, unknown>,
  dietAnswer: (day: Day, attempt: number) => unknown = (day) => day,
) {
  const store = new Store(":memory:");
  const p = profile(overrides);
  store.saveProfile(p);
  const targets = dailyTargets(p, [], { trainingDay: true });
  const { asker, calls } = scriptedAsker((agent, attempt) =>
    agent === "exercise"
      ? { ...WORKOUT, durationMinutes: 40 }
      : dietAnswer(meals(targets.calories, targets.proteinG), attempt),
  );
  const plan = await new Planner(asker, store).plan(MONDAY);
  const prompt = (agent: string) =>
    JSON.parse(calls.find((c) => c.agent === agent)?.messages[0]?.content ?? "");
  const dietCalls = calls.filter((c) => c.agent === "diet");
  return { p, plan, targets, dietCalls, exercise: prompt("exercise"), diet: prompt("diet") };
}

/** The day plus a no-calorie, no-cooking afternoon snack, so the macros and cooking time still fit. */
const withSnack = (day: Day): Day => ({
  ...day,
  meals: [
    ...day.meals,
    {
      ...day.meals[0]!,
      slot: "Snack",
      title: "Herbal tea",
      suggestedTime: "15:30",
      prepMinutes: 0,
      calories: 0,
      proteinG: 0,
      carbsG: 0,
      fatG: 0,
    },
  ],
});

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
  // Fewer than 7 is the coach's choice.
  const count = (x: unknown) =>
    checkMealPlan(x, p, targets).problems.filter((m) => /entries/.test(m));
  assert.deepEqual(count(withSnack(day)), []);
  // A number the user chose is still what the agent is asked for.
  const fixed = await planWith({ mealsPerDay: 4 }, withSnack);
  assert.match(fixed.diet.task, /^Plan 4 meals and snacks/);
});

test("a number of meals the user chose is checked, and a count left unfixed stays an issue", async () => {
  const three = profile({ mealsPerDay: 3 });
  const targets = dailyTargets(three, [], { trainingDay: true });
  const day = meals(targets.calories, targets.proteinG);
  const five = { ...day, meals: [...day.meals, ...day.meals.slice(0, 2)] };
  const count = (x: unknown, options?: { travel?: boolean }) =>
    checkMealPlan(x, three, targets, undefined, undefined, options).problems.filter((m) =>
      /entries/.test(m),
    );
  assert.deepEqual(count(five), ["meals has 5 entries; plan 3 meals and snacks"]);
  assert.deepEqual(count(day), []);
  // Travel-mode meal counts are not checked against the home number.
  assert.deepEqual(count(five, { travel: true }), []);

  // The agent is asked to fix the count, and a fixed count leaves no issue.
  const fixed = await planWith({ mealsPerDay: 4 }, (day, attempt) =>
    attempt === 1 ? day : withSnack(day),
  );
  assert.equal(fixed.dietCalls.length, 2);
  assert.match(
    fixed.dietCalls[1]!.messages.at(-1)!.content,
    /meals has 3 entries; plan 4 meals and snacks/,
  );
  assert.equal(fixed.plan.meals.meals.length, 4);
  assert.deepEqual(fixed.plan.meals.issues, []);

  // A count the model never fixes stays on the plan, like other unfixed limits.
  const unfixed = await planWith({ mealsPerDay: 4 });
  assert.equal(unfixed.dietCalls.length, 2);
  assert.deepEqual(unfixed.plan.meals.issues, ["meals has 3 entries; plan 4 meals and snacks"]);
});

test("travel-mode plans are not held to the home number of meals", async () => {
  const store = new Store(":memory:");
  const p = profile({ mealsPerDay: 4 });
  store.saveProfile(p);
  const trip = {
    location: "Tokyo",
    durationDays: 5,
    equipment: "bands",
    equipmentNotes: "",
    primaryFoodSource: "full_kitchen",
    foodNotes: "",
  };
  store.startTrip(parseTrip(trip, MONDAY), MONDAY);
  const targets = dailyTargets(p, [], { trainingDay: true });
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise"
      ? { ...WORKOUT, durationMinutes: 40 }
      : meals(targets.calories, targets.proteinG),
  );
  const plan = await new Planner(asker, store, () => new Date(`${MONDAY}T08:00:00`)).plan(MONDAY);
  assert.ok(plan.travel, "planned for the trip");
  assert.equal(calls.filter((c) => c.agent === "diet").length, 1);
  assert.deepEqual(plan.meals.issues, []);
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
