import assert from "node:assert/strict";
import { test } from "node:test";
import {
  askChecked,
  DIET_INSTRUCTIONS,
  extractJson,
  normalizeTime,
  recipeSteps,
} from "../src/agents.ts";
import { mealPlanLines } from "../src/app.ts";
import { formatPlan } from "../src/main.ts";
import { dayTargets, nextScheduledPlan, planDue, Planner, targetDate } from "../src/planner.ts";
import { planFor } from "./meal-fixtures.ts";
import { dashboardState } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { dailyTargets } from "../src/nutrition.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

// 2026-11-30 is a Monday, a training day for the default profile (Mon/Wed/Fri).
const MONDAY = "2026-11-30";

function setup(overrides: Record<string, unknown> = {}) {
  const store = new Store(":memory:");
  const p = profile(overrides);
  store.saveProfile(p);
  const targets = dailyTargets(p, [], { trainingDay: true });
  return { store, p, targets };
}

test("extractJson reads fenced or bare JSON", () => {
  assert.deepEqual(extractJson('Here:\n```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(extractJson('{"a":{"b":2}} trailing'), { a: { b: 2 } });
  assert.throws(() => extractJson("no json here"), /no JSON object/);
});

test("a plan combines both agents and is saved", async () => {
  const { store, targets } = setup();
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(targets.calories, targets.proteinG),
  );
  const plan = await new Planner(asker, store).plan(MONDAY);
  assert.equal(plan.split.id, "full_body");
  assert.equal(plan.workout.sessionType, "full_body_a");
  assert.equal(plan.workout.exercises[0]?.name, "Bench press");
  assert.equal(plan.meals.meals.length, 3);
  assert.deepEqual(plan.meals.warnings, []);
  assert.equal(plan.models.diet, "Fake model");
  assert.deepEqual(store.plan(MONDAY), plan);
  assert.equal(calls.length, 2);
});

test("with kidney disease a low-protein day is taken as it is, and the diet agent sees the notes", async () => {
  const medicalNotes = "stage 4 chronic kidney disease, nephrologist limits protein to 48 g/day";
  const { store, targets } = setup({ goal: "lose_fat", medicalNotes });
  assert.equal(targets.proteinG, 64);
  const low = meals(targets.calories, targets.proteinG);
  for (const meal of low.meals) meal.proteinG = 16;
  const { asker, calls } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : low));
  const plan = await new Planner(asker, store).plan(MONDAY);
  assert.deepEqual(plan.meals.issues, []);
  const diet = calls.filter((c) => c.agent === "diet");
  assert.equal(diet.length, 1, "not sent back for more protein");
  const prompt = JSON.parse(diet[0]?.messages[0]?.content ?? "");
  assert.equal(prompt.hardRules.medicalNotes, medicalNotes);
  assert.match(prompt.hardRules.kidneyDisease, /never add protein/);
  assert.match(DIET_INSTRUCTIONS, /hardRules\.medicalNotes.*in any form\. Infer from it/);
});

test("a pregnant keto day is asked for the usual split and not sent back for its carbs", async () => {
  const { store } = setup({
    sex: "female",
    goal: "lose_fat",
    dietStyle: "keto",
    conditions: ["pregnancy"],
    dietNotes: "strict keto",
  });
  const { targets } = dayTargets(store, store.profile!, MONDAY);
  assert.ok(targets.carbsG >= 175);
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(targets.calories, targets.proteinG),
  );
  const plan = await new Planner(asker, store).plan(MONDAY);
  assert.deepEqual(plan.meals.issues, []);
  assert.deepEqual(plan.meals.warnings, [], "rice isn't a broken rule");
  assert.deepEqual(plan.meals.targets, targets);
  assert.match(formatPlan(plan), /^! Keto is off during pregnancy/m);
  const diet = calls.filter((c) => c.agent === "diet");
  assert.equal(diet.length, 1, "not sent back");
  const prompt = JSON.parse(diet[0]?.messages[0]?.content ?? "");
  assert.equal(prompt.targets.carbsG, targets.carbsG);
  assert.equal(prompt.hardRules.dietStyle, "omnivore");
  assert.match(prompt.hardRules.ketoOff, /keto is off during pregnancy/);
});

test("a plan with a food to avoid in pregnancy is sent back once, and fixed", async () => {
  for (const food of ["80 g deli turkey", "30 g raw milk cheese", "150 g swordfish"]) {
    const { store } = setup({ sex: "female", conditions: ["pregnancy"] });
    const { targets } = dayTargets(store, store.profile!, MONDAY);
    const { asker, calls } = scriptedAsker((agent, attempt) =>
      agent === "exercise"
        ? WORKOUT
        : meals(targets.calories, targets.proteinG, attempt === 1 ? [food] : ["rice"]),
    );
    const plan = await new Planner(asker, store).plan(MONDAY);
    const diet = calls.filter((c) => c.agent === "diet");
    assert.equal(diet.length, 2, food);
    assert.match(diet[1]?.messages.at(-1)?.content ?? "", new RegExp(`'${food}' \\(pregnancy`));
    assert.deepEqual(plan.meals.warnings, []);
  }
});

test("the exercise agent gets the body measurements with one decimal", async () => {
  // As stored for someone who typed 150 lb, a 140 lb target and 70.1 in.
  const { store, targets } = setup({ weightKg: 68.04, targetWeightKg: 63.5, heightCm: 178.05 });
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(targets.calories, targets.proteinG),
  );
  await new Planner(asker, store).plan(MONDAY);
  const prompt = JSON.parse(calls.find((c) => c.agent === "exercise")?.messages[0]?.content ?? "");
  assert.equal(prompt.athlete.weightKg, 68);
  assert.equal(prompt.athlete.targetWeightKg, 63.5);
  assert.equal(prompt.athlete.heightCm, 178.1);
});

test("the exercise agent gets medical rules and recent history", async () => {
  const { store, targets } = setup({ injuries: "torn meniscus, right knee" });
  store.saveCheckIn({ date: "2026-11-29", pain: "knee ache on stairs", rpe: 6 });
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(targets.calories, targets.proteinG),
  );
  const plan = await new Planner(asker, store).plan(MONDAY);
  assert.ok(plan.flags.includes("knee"));
  assert.ok(plan.flags.includes("reported_pain: knee ache on stairs"));
  const prompt = JSON.parse(calls.find((c) => c.agent === "exercise")?.messages[0]?.content ?? "");
  assert.match(prompt.medical.hardRules.join(" "), /no jumping or plyometrics/);
  assert.ok(prompt.medical.hardRules.includes("reported_pain: knee ache on stairs"));
  assert.equal(prompt.recentHistory[0].reported.pain, "knee ache on stairs");
});

test("the rotation continues from earlier plans", async () => {
  const { store, targets } = setup();
  const { asker } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(targets.calories, targets.proteinG),
  );
  const planner = new Planner(asker, store);
  const first = await planner.plan(MONDAY);
  const second = await planner.plan("2026-12-02");
  assert.equal(first.workout.sessionType, "full_body_a");
  assert.equal(second.workout.sessionType, "full_body_b");
});

test("rest days get a recovery plan", async () => {
  const { store, p } = setup();
  const rest = dailyTargets(p, [], { trainingDay: false });
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise"
      ? { ...WORKOUT, title: "Walk and mobility", exercises: [] }
      : meals(rest.calories, rest.proteinG),
  );
  const plan = await new Planner(asker, store).plan("2026-12-01");
  assert.equal(plan.workout.rest, true);
  assert.equal(plan.meals.targets.calories, rest.calories);
  assert.equal(calls.length, 2, "an empty exercise list is fine on a rest day");
});

test("a rest day answered with heavy lifting is sent back, by the limits in the prompt", async () => {
  const { store, p } = setup();
  const rest = dailyTargets(p, [], { trainingDay: false });
  const { asker, calls } = scriptedAsker((agent, attempt) => {
    if (agent === "diet") return meals(rest.calories, rest.proteinG);
    const lift = { ...WORKOUT.exercises[0], name: "Back squat", sets: 6, intensity: "RPE 9" };
    return attempt === 1
      ? { ...WORKOUT, exercises: [lift] }
      : { ...WORKOUT, title: "Walk and mobility", exercises: [] };
  });
  const plan = await new Planner(asker, store).plan("2026-12-01");
  const exercise = calls.filter((c) => c.agent === "exercise");
  assert.equal(exercise.length, 2);
  assert.equal(JSON.parse(exercise[0]?.messages[0]?.content ?? "{}").guardrails.maxRpe, 4);
  assert.match(exercise[1]?.messages.at(-1)?.content ?? "", /exceeds rest-day limit \(max RPE 4\)/);
  assert.equal(plan.workout.title, "Walk and mobility");
  assert.deepEqual(plan.workout.cautions, []);
});

test("the diet agent is asked again when a meal breaks a constraint", async () => {
  const { store, targets } = setup({ constraints: ["gluten_free"] });
  const { asker, calls } = scriptedAsker((agent, attempt) => {
    if (agent === "exercise") return WORKOUT;
    return attempt === 1
      ? meals(targets.calories, targets.proteinG, ["whole wheat pasta", "pesto"])
      : meals(targets.calories, targets.proteinG, ["gluten-free pasta", "tomato sauce"]);
  });
  const plan = await new Planner(asker, store).plan(MONDAY);
  const diet = calls.filter((c) => c.agent === "diet");
  assert.equal(diet.length, 2);
  assert.match(diet[1]?.messages.at(-1)?.content ?? "", /whole wheat pasta' \(gluten\)/);
  assert.deepEqual(plan.meals.warnings, []);
  assert.ok(plan.meals.meals[1]?.ingredients.includes("gluten-free pasta"));
});

test("a rule break the model doesn't fix stays on the plan as a warning", async () => {
  const { store, targets } = setup({ constraints: ["gluten_free"] });
  const { asker } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(targets.calories, targets.proteinG, ["sourdough bread"]),
  );
  const plan = await new Planner(asker, store).plan(MONDAY);
  assert.deepEqual(plan.meals.warnings, ["Lunch: 'sourdough bread' (gluten)"]);
});

/** The plan saved when the diet agent answers first `a`, then `b`, for the given profile. */
async function planFromMeals(
  overrides: Record<string, unknown>,
  answers: (targets: { calories: number; proteinG: number }) => [unknown, unknown],
) {
  const { store, targets } = setup(overrides);
  const [a, b] = answers(targets);
  const { asker, calls } = scriptedAsker((agent, attempt) =>
    agent === "exercise" ? WORKOUT : attempt === 1 ? a : b,
  );
  const plan = await new Planner(asker, store).plan(MONDAY);
  assert.equal(calls.filter((c) => c.agent === "diet").length, 2, "neither answer was clean");
  return plan.meals;
}

/** The workout saved when the exercise agent answers first `a`, then `b`. */
async function planFromWorkouts(overrides: Record<string, unknown>, a: unknown, b: unknown) {
  const { store, targets } = setup(overrides);
  const { asker, calls } = scriptedAsker((agent, attempt) =>
    agent === "diet" ? meals(targets.calories, targets.proteinG) : attempt === 1 ? a : b,
  );
  const plan = await new Planner(asker, store).plan(MONDAY);
  assert.equal(calls.filter((c) => c.agent === "exercise").length, 2, "neither answer was clean");
  return plan.workout;
}

test("a grocery that breaks a rule is sent back, and warned about if it stays", async () => {
  for (const fixed of [true, false]) {
    const { store, targets } = setup({ allergies: "peanut" });
    const answer = (groceryList: string[]) => ({
      ...meals(targets.calories, targets.proteinG),
      groceryList,
    });
    const { asker, calls } = scriptedAsker((agent, attempt) => {
      if (agent === "exercise") return WORKOUT;
      return answer(fixed && attempt === 2 ? ["rice"] : ["rice", "1 jar peanut butter"]);
    });
    const plan = await new Planner(asker, store).plan(MONDAY);
    const diet = calls.filter((c) => c.agent === "diet");
    assert.equal(diet.length, 2);
    assert.match(
      diet[1]?.messages.at(-1)?.content ?? "",
      /Grocery list: '1 jar peanut butter' \(allergy: peanut\)/,
    );
    assert.equal(plan.meals.meals.length, 3, "the plan appears either way");
    assert.deepEqual(
      plan.meals.warnings,
      fixed ? [] : ["Grocery list: '1 jar peanut butter' (allergy: peanut)"],
    );
    assert.deepEqual(plan.meals.issues, []);
  }
});

test("safe groceries don't cost another ask", async () => {
  const { store, targets } = setup({
    allergies: "peanuts, milk",
    constraints: ["gluten_free", "dairy_free"],
  });
  const groceryList = ["gluten-free pasta", "almond milk", "peanut-free granola", "chicken"];
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : { ...meals(targets.calories, targets.proteinG), groceryList },
  );
  const plan = await new Planner(asker, store).plan(MONDAY);
  assert.equal(calls.filter((c) => c.agent === "diet").length, 1);
  assert.deepEqual(plan.meals.warnings, []);
  assert.deepEqual(plan.meals.groceryList, groceryList);
});

/** Over on cooking time and budget: two problems, but nothing unsafe. */
const SLOW_AND_COSTLY = { prepMinutes: 40, estimatedCost: 20 };
const TIGHT = { cookingMinutes: 60, foodBudgetAmount: 15, foodBudgetPeriod: "daily" };

test("meals that break an allergy, diet or alcohol limit never beat meals that don't", async () => {
  const cases: [Record<string, unknown>, string[]][] = [
    [{ constraints: ["peanut_free"] }, ["rice", "peanut sauce"]],
    [{ allergies: "sesame" }, ["rice", "sesame oil"]],
    [{ allergies: "peanuts or kiwi (anaphylaxis)" }, ["rice", "1 kiwi"]],
    [{ dietStyle: "pescatarian" }, ["rice", "beef strips"]],
    [{ drinkingLevel: "none" }, ["rice", "50 ml white wine"]],
  ];
  for (const [overrides, unsafe] of cases) {
    const food = unsafe[1]!;
    // The other meals and the groceries must fit every profile above, so they have no meat.
    const groceryList = ["tofu", "rice"];
    const plain = (i: number) => (i === 1 ? {} : { ingredients: ["tofu", "rice"] });
    const answers = (t: { calories: number; proteinG: number }): [unknown, unknown] => [
      { ...meals(t.calories, t.proteinG, unsafe, plain), groceryList },
      {
        ...meals(t.calories, t.proteinG, ["rice"], (i) => ({ ...plain(i), ...SLOW_AND_COSTLY })),
        groceryList,
      },
    ];
    for (const order of ["first", "last"]) {
      const saved = await planFromMeals({ ...TIGHT, ...overrides }, (t) => {
        const [bad, safe] = answers(t);
        return order === "first" ? [bad, safe] : [safe, bad];
      });
      assert.deepEqual(saved.meals[1]?.ingredients, ["rice"], `${food}, unsafe answer ${order}`);
      assert.deepEqual(saved.warnings, []);
      assert.equal(saved.issues?.length, 2, "what the safe answer missed is still shown");
    }
  }
});

test("an unsafe grocery list loses to a safe answer, and beats unsafe meals", async () => {
  const profileOf = { ...TIGHT, allergies: "peanut" };
  type Aim = { calories: number; proteinG: number };
  const badMeal = (t: Aim) => meals(t.calories, t.proteinG, ["peanut sauce"]);
  const badList = (t: Aim, extra = {}) => ({
    ...meals(t.calories, t.proteinG, ["rice"], extra),
    groceryList: ["peanut butter"],
  });
  const safe = (t: Aim) => meals(t.calories, t.proteinG, ["rice"], SLOW_AND_COSTLY);
  const groceries = ["chicken", "rice"];
  for (const flip of [false, true]) {
    const order = (a: unknown, b: unknown): [unknown, unknown] => (flip ? [b, a] : [a, b]);
    const listLost = await planFromMeals(profileOf, (t) => order(badList(t), safe(t)));
    assert.deepEqual(listLost.groceryList, groceries);
    assert.deepEqual(listLost.warnings, []);

    const mealLost = await planFromMeals(profileOf, (t) =>
      order(badMeal(t), badList(t, SLOW_AND_COSTLY)),
    );
    assert.deepEqual(mealLost.meals[1]?.ingredients, ["rice"]);
    assert.deepEqual(mealLost.warnings, ["Grocery list: 'peanut butter' (allergy: peanut)"]);
  }
});

test("a disliked food isn't a safety limit, so fewer problems wins", async () => {
  const saved = await planFromMeals({ ...TIGHT, dislikes: "olives" }, (t) => [
    meals(t.calories, t.proteinG, ["rice", "olives"]),
    meals(t.calories, t.proteinG, ["rice"], SLOW_AND_COSTLY),
  ]);
  assert.deepEqual(saved.meals[1]?.ingredients, ["rice", "olives"]);
});

test("a retry with no meals or exercises doesn't pass as the safest answer", async () => {
  const saved = await planFromMeals({ constraints: ["peanut_free"] }, (t) => [
    meals(t.calories, t.proteinG, ["peanut sauce"]),
    { meals: [] },
  ]);
  assert.equal(saved.meals.length, 3);
  assert.equal(saved.warnings.length, 1, "the rule break stays visible");

  const squat = { ...WORKOUT, exercises: [{ ...WORKOUT.exercises[0], name: "Back squat" }] };
  const workout = await planFromWorkouts({ injuries: "No squats" }, squat, { exercises: [] });
  assert.equal(workout.exercises.length, 1);
});

test("a workout that breaks an injury, clinician or intensity limit never beats one that doesn't", async () => {
  const bench = WORKOUT.exercises[0]!;
  /** Too long and with too many sets: two problems, but nothing unsafe. */
  const long = { ...WORKOUT, durationMinutes: 90, exercises: [{ ...bench, sets: 30 }] };
  const therapy = (clinicianRestrictions: string) => ({
    therapies: [
      { kind: "pt", condition: "rehab", recommendedExercises: "", clinicianRestrictions },
    ],
  });
  const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
    ["injury", { injuries: "No squats" }, { name: "Back squat" }],
    ["clinician", therapy("No overhead pressing"), { name: "Overhead press" }],
    ["injury flag", { injuries: "torn meniscus, right knee" }, { name: "Box jumps" }],
    [
      "clearance hold",
      { conditions: ["heart_condition"], doctorCleared: false },
      { name: "Bench press", intensity: "RPE 9" },
    ],
    ["intensity", {}, { name: "Bench press", intensity: "RPE 10" }],
  ];
  for (const [label, overrides, exercise] of cases) {
    const safe = { ...long, exercises: [{ ...long.exercises[0], intensity: "RPE 5" }] };
    const unsafe = { ...WORKOUT, exercises: [{ ...bench, intensity: "RPE 5", ...exercise }] };
    for (const [a, b] of [
      [unsafe, safe],
      [safe, unsafe],
    ]) {
      const saved = await planFromWorkouts(overrides, a, b);
      assert.equal(saved.durationMinutes, 90, `${label}: the safe answer is saved`);
      assert.ok(saved.cautions.length >= 2, "what it missed is still shown");
    }
  }
});

test("equally safe answers are ranked by problems, and a tie keeps the earlier one", async () => {
  const pick = async (...answers: { problems: string[]; unsafe?: boolean }[]) => {
    const { asker } = scriptedAsker((_agent, attempt) => ({ attempt }));
    const { value } = await askChecked<number>(
      asker,
      "plan",
      {},
      (raw) => {
        const { attempt } = raw as { attempt: number };
        return { value: attempt, ...answers[attempt - 1]! };
      },
      () => {},
      answers.length,
    );
    return value;
  };
  for (const unsafe of [undefined, false, true]) {
    assert.equal(await pick({ problems: ["a", "b"], unsafe }, { problems: ["c"], unsafe }), 2);
    assert.equal(await pick({ problems: ["a"], unsafe }, { problems: ["b", "c"], unsafe }), 1);
    assert.equal(await pick({ problems: ["a"], unsafe }, { problems: ["b"], unsafe }), 1);
  }
  assert.equal(await pick({ problems: ["a"] }, { problems: ["b"], unsafe: false }), 1);
});

test("unusable answers fail with a clear error and save nothing", async () => {
  const { store } = setup();
  const { asker } = scriptedAsker(() => "Sorry, I can't help with that.");
  await assert.rejects(new Planner(asker, store).plan(MONDAY), /did not return a usable plan/);
  assert.equal(store.plan(MONDAY), null);
});

test("evening mode plans tomorrow after plan time; morning mode plans today", () => {
  const store = new Store(":memory:");
  const evening = profile({ planMode: "evening", planTime: "20:00" });
  const before = new Date(2026, 10, 30, 19, 59);
  const after = new Date(2026, 10, 30, 20, 1);
  assert.equal(targetDate(evening, after), "2026-12-01");
  assert.equal(planDue(evening, store, before), null);
  assert.equal(planDue(evening, store, after), "2026-12-01");

  const morning = profile({ planMode: "morning", planTime: "06:30" });
  assert.equal(planDue(morning, store, new Date(2026, 10, 30, 7, 0)), "2026-11-30");
});

test("a plan built by hand before plan time stops that evening's scheduled run", () => {
  const store = new Store(":memory:");
  const evening = profile({ planMode: "evening", planTime: "20:00" });
  const afternoon = new Date(2026, 11, 20, 15, 0);
  const evening805 = new Date(2026, 11, 20, 20, 5);
  assert.deepEqual(nextScheduledPlan(evening, store, afternoon), {
    day: "2026-12-20",
    date: "2026-12-21",
    due: false,
  });

  // Tomorrow is planned by hand at 15:00: tonight's run has nothing to do.
  store.savePlan(planFor("2026-12-21"));
  assert.equal(planDue(evening, store, evening805), null);
  assert.deepEqual(nextScheduledPlan(evening, store, afternoon), {
    day: "2026-12-21",
    date: "2026-12-22",
    due: false,
  });

  // Planned ahead further too: the next run that builds anything is later still.
  store.savePlan(planFor("2026-12-22"));
  assert.equal(nextScheduledPlan(evening, store, evening805)?.day, "2026-12-22");

  // A missed run with nothing built is due now (catch-up).
  const morning = profile({ planMode: "morning", planTime: "06:30" });
  assert.deepEqual(nextScheduledPlan(morning, store, new Date(2026, 11, 20, 7, 0)), {
    day: "2026-12-20",
    date: "2026-12-20",
    due: true,
  });
});

test("exercise agent receives every active PT and OT program, equipment, time, and guardrails and retries violations", async () => {
  const { store, targets } = setup({
    trainingLocation: "home",
    equipment: "dumbbells",
    homeEquipment: "adjustable dumbbells, resistance band",
    sessionMinutes: 35,
    therapies: [
      {
        kind: "pt",
        condition: "shoulder rehab",
        recommendedExercises: "band external rotations",
        clinicianRestrictions: "No overhead pressing",
      },
      {
        kind: "ot",
        condition: "thumb sprain",
        recommendedExercises: "putty pinches",
        clinicianRestrictions: "",
      },
      {
        kind: "ot",
        active: false,
        condition: "old elbow strain",
        recommendedExercises: "wrist curls",
        clinicianRestrictions: "",
      },
    ],
  });
  const { asker, calls } = scriptedAsker((agent, attempt) => {
    if (agent === "diet") return meals(targets.calories, targets.proteinG);
    return attempt === 1
      ? {
          ...WORKOUT,
          durationMinutes: 55,
          exercises: [
            {
              name: "Barbell overhead press",
              sets: 4,
              reps: "6",
              rest: "2 min",
              intensity: "RPE 8",
              notes: "",
            },
          ],
        }
      : {
          ...WORKOUT,
          durationMinutes: 30,
          warmup: ["5 min brisk walk", "Band external rotations", "Putty pinches"],
          exercises: [
            {
              name: "Dumbbell floor press",
              sets: 3,
              reps: "10",
              rest: "90s",
              intensity: "RPE 7",
              notes: "",
            },
          ],
        };
  });

  const plan = await new Planner(asker, store).plan(MONDAY);
  const exerciseCalls = calls.filter((c) => c.agent === "exercise");
  assert.equal(exerciseCalls.length, 2);
  const prompt = JSON.parse(exerciseCalls[0]?.messages[0]?.content ?? "");
  assert.equal(prompt.athlete.trainingLocation, "home");
  assert.equal(prompt.athlete.sessionMinutes, 35);
  // Only the programs the person attends now reach the model, each named by its type.
  assert.deepEqual(prompt.medical.therapies, [
    {
      type: "Physical therapy (PT)",
      condition: "shoulder rehab",
      recommendedExercises: "band external rotations",
      clinicianRestrictions: "No overhead pressing",
    },
    {
      type: "Occupational therapy (OT)",
      condition: "thumb sprain",
      recommendedExercises: "putty pinches",
      clinicianRestrictions: "",
    },
  ]);
  assert.equal(JSON.stringify(prompt).includes("wrist curls"), false);
  assert.ok(prompt.guardrails.rules.length >= 1);
  const retry = exerciseCalls[1]?.messages.at(-1)?.content ?? "";
  assert.match(retry, /clinician\/injury restriction/);
  // Which therapy exercises are due today is the model's call; the code check only enforces restrictions.
  assert.doesNotMatch(retry, /missing active/);
  assert.deepEqual(plan.workout.cautions, []);
  assert.equal(plan.workout.exercises[0]?.name, "Dumbbell floor press");
});

test("unfixed safety guardrail violations stay on the workout as cautions", async () => {
  const { store, targets } = setup({
    conditions: ["heart_condition"],
    doctorCleared: false,
  });
  store.saveCheckIn({ date: "2026-11-28", workout: "done", rpe: 9.5 });
  store.saveCheckIn({ date: "2026-11-29", workout: "done", rpe: 9.5 });

  const { asker, calls } = scriptedAsker((agent) =>
    agent === "diet"
      ? meals(targets.calories, targets.proteinG)
      : {
          ...WORKOUT,
          exercises: [
            {
              name: "Bench press",
              sets: 4,
              reps: "6",
              rest: "2 min",
              intensity: "RPE 9",
              notes: "",
            },
          ],
        },
  );

  const plan = await new Planner(asker, store).plan(MONDAY);
  const exerciseCalls = calls.filter((c) => c.agent === "exercise");
  assert.equal(exerciseCalls.length, 2);
  assert.ok(plan.flags.includes("needs_clearance"));
  assert.ok(plan.workout.cautions.some((c) => c.includes("clinician-clearance hold")));
});

test("a hard session for uncleared diabetes is sent back once with the reason, and the page asks for clearance", async () => {
  const session = (intensity: string) => ({
    ...WORKOUT,
    exercises: WORKOUT.exercises.map((e) => ({ ...e, intensity })),
  });
  const run = async (overrides: Record<string, unknown>) => {
    const { store, targets } = setup(overrides);
    const { asker, calls } = scriptedAsker((agent, attempt) =>
      agent === "diet"
        ? meals(targets.calories, targets.proteinG)
        : session(attempt === 1 ? "RPE 9" : "RPE 6"),
    );
    const planner = new Planner(asker, store);
    const plan = await planner.plan(MONDAY);
    const { needsClearance } = dashboardState({ store, planner });
    return { plan, needsClearance, asked: calls.filter((c) => c.agent === "exercise") };
  };
  const diabetes = { conditions: ["type1_diabetes"] };
  const held = await run(diabetes);
  assert.equal(held.asked.length, 2);
  assert.match(
    held.asked[1]?.messages.at(-1)?.content ?? "",
    /diabetes not cleared for vigorous exercise \(max RPE 6\)/,
  );
  assert.deepEqual(held.plan.workout.cautions, []);
  assert.equal(held.plan.flags.includes("needs_clearance"), false);
  assert.equal(held.needsClearance, true);

  const cleared = await run({ ...diabetes, doctorCleared: true });
  assert.equal(cleared.asked.length, 1);
  assert.equal(cleared.needsClearance, false);
  assert.equal((await run({ medicalNotes: "prediabetes" })).needsClearance, false);
});

test("eating times and recipe steps are read from loose model answers", () => {
  assert.equal(normalizeTime("7:30"), "07:30");
  assert.equal(normalizeTime("7:30 pm"), "19:30");
  assert.equal(normalizeTime("12pm"), "12:00");
  assert.equal(normalizeTime("12:15 am"), "00:15");
  assert.equal(normalizeTime("18.45"), "18:45");
  assert.equal(normalizeTime("lunchtime"), "lunchtime");
  assert.deepEqual(recipeSteps(["1. Boil water.", "Step 2: Add pasta."], ""), [
    "Boil water.",
    "Add pasta.",
  ]);
  assert.deepEqual(recipeSteps(undefined, "1. Sear tofu. 2. Steam broccoli. 3. Serve."), [
    "Sear tofu.",
    "Steam broccoli.",
    "Serve.",
  ]);
  assert.deepEqual(recipeSteps(undefined, "Slice and eat."), []);
});

test("the diet agent gets the budget, cooking and eating time, and drinking limits", async () => {
  const { store, targets } = setup({
    foodBudgetAmount: 84,
    foodBudgetPeriod: "weekly",
    foodBudgetNotes: "cheap staples",
    cookingMinutes: 45,
    eatingMinutes: 20,
    drinkingLevel: "none",
  });
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(targets.calories, targets.proteinG),
  );
  const plan = await new Planner(asker, store).plan(MONDAY);
  const diet = calls.find((c) => c.agent === "diet");
  const prompt = JSON.parse(diet?.messages[0]?.content ?? "");
  assert.equal(prompt.limits.foodBudgetPerDay, 12);
  assert.equal(prompt.limits.foodBudget.notes, "cheap staples");
  assert.equal(prompt.limits.cookingMinutesPerDay, 45);
  assert.equal(prompt.limits.eatingMinutesPerMeal, 20);
  assert.equal(prompt.limits.drinking.maxAlcoholicDrinksToday, 0);
  assert.equal(calls.filter((c) => c.agent === "diet").length, 1, "a plan that fits is kept");

  assert.deepEqual(
    plan.meals.meals.map((m) => m.suggestedTime),
    ["07:30", "12:30", "18:30"],
  );
  assert.equal(plan.meals.meals[0]?.recipe.length, 2);
  assert.deepEqual(plan.meals.issues, []);
  assert.equal(plan.meals.guidance?.dailyBudget, 12);
  assert.equal(plan.meals.guidance?.estimatedCost, 10.5);
  assert.equal(plan.meals.guidance?.totalPrepMinutes, 45);
  assert.equal(plan.meals.guidance?.maxDrinks, 0);
});

test("a pregnancy typed as weeks along drops the calorie deficit and the alcohol", async () => {
  const plan = async (medicalNotes: string) => {
    const { store, targets } = setup({
      goal: "lose_fat",
      drinkingLevel: "regular",
      drinksPerWeek: 7,
      medicalNotes,
    });
    const { asker } = scriptedAsker((agent) =>
      agent === "exercise" ? WORKOUT : meals(targets.calories, targets.proteinG),
    );
    return new Planner(asker, store).plan(MONDAY);
  };
  const [without, typed] = [await plan(""), await plan("20 weeks along")];
  assert.ok(typed.meals.targets.calories > without.meals.targets.calories);
  assert.ok(typed.meals.targets.why.includes("No weight-loss calorie deficit during pregnancy."));
  assert.ok((without.meals.guidance?.maxDrinks ?? 0) > 0);
  assert.equal(typed.meals.guidance?.maxDrinks, 0);
  assert.ok(typed.flags.includes("needs_clearance"));
  const denied = await plan("not pregnant");
  assert.deepEqual(denied.meals.targets, without.meals.targets);
  assert.deepEqual(denied.flags, without.flags);
});

test("a daily plan has no alcohol under 21, and keeps the allowance at 21", async () => {
  const plan = async (age: number) => {
    const { store, targets } = setup({ age, drinkingLevel: "regular" });
    // Wine with dinner at first, then water once the agent is told what's wrong.
    const { asker, calls } = scriptedAsker((agent, attempt) =>
      agent === "exercise"
        ? WORKOUT
        : meals(targets.calories, targets.proteinG, ["rice"], (i) =>
            i === 2 && attempt === 1 ? { drink: "1 glass red wine", alcoholDrinks: 1 } : {},
          ),
    );
    const { guidance } = (await new Planner(asker, store).plan(MONDAY)).meals;
    const diet = calls.filter((c) => c.agent === "diet");
    const { drinking } = JSON.parse(diet[0]?.messages[0]?.content ?? "").limits;
    return { guidance, drinking, asked: diet.length };
  };
  for (const age of [13, 20]) {
    const { guidance, drinking, asked } = await plan(age);
    assert.equal(drinking.maxAlcoholicDrinksToday, 0);
    assert.match(drinking.rule, /under 21/);
    assert.equal(asked, 2, "the wine is sent back");
    assert.equal(guidance?.drinks, 0);
    assert.equal(guidance?.maxDrinks, 0);
    assert.match(guidance?.drinkingNote ?? "", /under 21/);
  }
  const adult = await plan(21);
  assert.equal(adult.drinking.maxAlcoholicDrinksToday, 2);
  assert.equal(adult.asked, 1);
  assert.equal(adult.guidance?.drinks, 1);
});

test("the diet agent is asked again when meals break the budget, time or recipe limits", async () => {
  const { store, targets } = setup({
    foodBudgetAmount: 10,
    foodBudgetPeriod: "daily",
    cookingMinutes: 30,
    eatingMinutes: 20,
  });
  const { asker, calls } = scriptedAsker((agent, attempt) => {
    if (agent === "exercise") return WORKOUT;
    if (attempt === 1) {
      return meals(targets.calories, targets.proteinG, ["rice"], (i) => ({
        estimatedCost: 6,
        prepMinutes: 25,
        eatingMinutes: i === 2 ? 45 : 15,
        recipe: [],
        suggestedTime: i === 0 ? "8am" : i === 1 ? "8:10" : "19:00",
      }));
    }
    return meals(targets.calories, targets.proteinG, ["rice"], (i) => ({
      estimatedCost: 3,
      prepMinutes: 10,
      eatingMinutes: 15,
      // Out of order on purpose: the plan comes back in eating order.
      suggestedTime: ["19:00", "08:00", "13:00"][i],
    }));
  });
  const plan = await new Planner(asker, store).plan(MONDAY);
  const diet = calls.filter((c) => c.agent === "diet");
  assert.equal(diet.length, 2);
  const feedback = diet[1]?.messages.at(-1)?.content ?? "";
  assert.match(feedback, /meals cost about 18\.00 but the food budget is 10\.00 a day/);
  assert.match(feedback, /meals take 75 min to prepare but the cooking limit is 30 min a day/);
  assert.match(feedback, /Dinner: takes 45 min to eat but the limit is 20 min a meal/);
  assert.match(feedback, /Breakfast at 08:00 and Lunch at 08:10 overlap/);
  assert.match(feedback, /takes 25 min to make but has no step-by-step recipe/);

  assert.deepEqual(plan.meals.issues, []);
  assert.deepEqual(
    plan.meals.meals.map((m) => `${m.suggestedTime} ${m.slot}`),
    ["08:00 Lunch", "13:00 Dinner", "19:00 Breakfast"],
  );
  assert.equal(plan.meals.guidance?.estimatedCost, 9);
});

test("limits the model doesn't fix stay on the plan as issues and in the text plan", async () => {
  const { store, targets } = setup({ cookingMinutes: 20, drinkingLevel: "none" });
  const { asker } = scriptedAsker((agent) =>
    agent === "exercise"
      ? WORKOUT
      : meals(targets.calories, targets.proteinG, ["rice"], (i) =>
          i === 2 ? { drink: "1 glass red wine", alcoholDrinks: 1 } : {},
        ),
  );
  const plan = await new Planner(asker, store).plan(MONDAY);
  assert.deepEqual(plan.meals.issues, [
    "meals take 45 min to prepare but the cooking limit is 20 min a day",
    "Dinner: '1 glass red wine' has alcohol. No alcohol: you don't drink.",
  ]);
  assert.deepEqual(plan.meals.warnings, []);
  assert.equal(plan.meals.guidance?.drinks, 1);

  const text = mealPlanLines(plan.meals).join("\n");
  assert.match(text, /Cooking: 45 of 20 min today · Eating: up to 30 min a meal/);
  assert.match(
    text,
    /- 07:30 Breakfast: Breakfast bowl \(.*15 min prep, 20 min to eat, about 3\.50\)/,
  );
  assert.match(text, / {2}1\. Cook the rice for 12 minutes\./);
  assert.match(text, / {2}2\. Pan-sear the chicken/);
  assert.match(text, /Drink: 1 glass red wine/);
  assert.match(text, /! limit: meals take 45 min to prepare/);
});

test("drinks planned earlier in the week count toward the weekly drinking amount", async () => {
  const { store, targets } = setup({ drinkingLevel: "occasional", drinksPerWeek: 2 });
  // Titles differ per day so the meal cooldown doesn't interfere.
  const answer = (drink: boolean, tag: string) =>
    meals(targets.calories, targets.proteinG, ["rice"], (i) => ({
      title: `${tag} meal ${i}`,
      ...(drink && i === 2 ? { drink: "1 beer", alcoholDrinks: 1 } : {}),
    }));
  const first = scriptedAsker((agent, attempt, messages) =>
    agent === "exercise"
      ? WORKOUT
      : answer(true, /2026-11-26/.test(messages[0]?.content ?? "") ? "a" : "b"),
  );
  await new Planner(first.asker, store).plan("2026-11-26");
  await new Planner(first.asker, store).plan("2026-11-27");
  // The first diet prompt for a date, whether or not the model was asked again.
  const prompt = (calls: typeof first.calls, date: string) =>
    JSON.parse(
      calls.find((c) => c.agent === "diet" && c.messages[0]?.content.includes(date))?.messages[0]
        ?.content ?? "",
    );
  assert.equal(prompt(first.calls, "2026-11-26").limits.drinking.maxAlcoholicDrinksToday, 2);
  assert.equal(prompt(first.calls, "2026-11-27").limits.drinking.maxAlcoholicDrinksToday, 1);

  const later = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : answer(false, "c")));
  const plan = await new Planner(later.asker, store).plan(MONDAY);
  const limits = prompt(later.calls, MONDAY).limits;
  assert.equal(limits.drinking.maxAlcoholicDrinksToday, 0);
  assert.match(limits.drinking.rule, /2 already planned in the last 6 days/);
  assert.equal(plan.meals.guidance?.maxDrinks, 0);
  assert.deepEqual(plan.meals.issues, []);
});

test("Mifflin-St Jeor targets reach the diet agent unchanged next to the new limits", async () => {
  const { store, targets } = setup({ foodBudgetAmount: 100 });
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(targets.calories, targets.proteinG),
  );
  const plan = await new Planner(asker, store).plan(MONDAY);
  const prompt = JSON.parse(calls.find((c) => c.agent === "diet")?.messages[0]?.content ?? "");
  assert.deepEqual(prompt.targets, {
    calories: targets.calories,
    proteinG: targets.proteinG,
    carbsG: targets.carbsG,
    fatG: targets.fatG,
  });
  assert.deepEqual(plan.meals.targets, targets);
});

test("a main meal planned in the last 3 days is rejected, then fixed on retry", async () => {
  const { store, targets } = setup();
  const day = (tag: string) =>
    meals(targets.calories, targets.proteinG, ["rice"], (i) => ({ title: `${tag} ${i}` }));
  const first = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : day("old")));
  await new Planner(first.asker, store).plan("2026-11-28");

  // Day 3 after: identical titles are still on cooldown; a snack may repeat.
  const second = scriptedAsker((agent, attempt) =>
    agent === "exercise"
      ? WORKOUT
      : attempt === 1
        ? day("old")
        : meals(targets.calories, targets.proteinG, ["rice"], (i) => ({ title: `new ${i}` })),
  );
  const plan = await new Planner(second.asker, store).plan("2026-12-01");
  const dietCalls = second.calls.filter((c) => c.agent === "diet");
  assert.equal(dietCalls.length, 2);
  assert.match(dietCalls[1]?.messages.at(-1)?.content ?? "", /already planned on 2026-11-28/);
  assert.equal(plan.meals.meals[0]?.title, "new 0");
  assert.deepEqual(plan.meals.issues, []);
  const prompt = JSON.parse(dietCalls[0]?.messages[0]?.content ?? "");
  assert.equal(prompt.mealCooldown.days, 3);
  assert.equal(prompt.mealCooldown.recentMainMeals[0].date, "2026-11-28");

  // Four days after 2026-11-28 the cooldown has passed, so no retry.
  const third = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : day("old")));
  await new Planner(third.asker, store).plan("2026-12-02");
  assert.equal(third.calls.filter((c) => c.agent === "diet").length, 1);
});

test("a meal repeat the model never fixes stays on the plan as an issue", async () => {
  const { store, targets } = setup();
  const same = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(targets.calories, targets.proteinG),
  );
  await new Planner(same.asker, store).plan("2026-11-29");
  const plan = await new Planner(same.asker, store).plan("2026-11-30");
  assert.ok(plan.meals.issues?.some((p) => /already planned on 2026-11-29/.test(p)));
});

test("identical workout sessions back-to-back are rejected, then rotated on retry", async () => {
  const { store, targets } = setup({ trainingDays: [0, 1, 2, 3, 4, 5, 6] });
  const food = (i: string) =>
    meals(targets.calories, targets.proteinG, ["rice"], (n) => ({ title: `${i} ${n}` }));
  const a = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : food("d1")));
  await new Planner(a.asker, store).plan("2026-11-30");

  const other = {
    ...WORKOUT,
    exercises: [{ ...WORKOUT.exercises[0], name: "Overhead press" }],
  };
  const b = scriptedAsker((agent, attempt) =>
    agent === "exercise" ? (attempt === 1 ? WORKOUT : other) : food("d2"),
  );
  const plan = await new Planner(b.asker, store).plan("2026-12-01");
  const exCalls = b.calls.filter((c) => c.agent === "exercise");
  assert.equal(exCalls.length, 2);
  assert.match(exCalls[1]?.messages.at(-1)?.content ?? "", /back-to-back/);
  assert.equal(plan.workout.exercises[0]?.name, "Overhead press");
  assert.ok(!plan.workout.cautions.some((c) => /back-to-back/.test(c)));
});
