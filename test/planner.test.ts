import assert from "node:assert/strict";
import { test } from "node:test";
import { extractJson } from "../src/agents.ts";
import { planDue, Planner, targetDate } from "../src/planner.ts";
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

test("exercise agent receives OT/PT, equipment, time, and guardrails and retries violations", async () => {
  const { store, targets } = setup({
    trainingLocation: "home",
    equipment: "dumbbells",
    homeEquipment: "adjustable dumbbells, resistance band",
    sessionMinutes: 35,
    otPt: {
      enrolled: true,
      condition: "shoulder rehab",
      recommendedExercises: "band external rotations",
      clinicianRestrictions: "No overhead pressing",
    },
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
          warmup: ["5 min brisk walk", "Band external rotations"],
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
  assert.equal(prompt.medical.otPt.enrolled, true);
  assert.ok(prompt.guardrails.rules.length >= 1);
  assert.match(exerciseCalls[1]?.messages.at(-1)?.content ?? "", /missing active OT\/PT/);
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
