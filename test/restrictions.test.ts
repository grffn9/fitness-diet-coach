import assert from "node:assert/strict";
import { test } from "node:test";
import { checkWorkoutSafety, restrictionStem } from "../src/training.ts";
import type { WorkoutPlan } from "../src/types.ts";
import { profile, WORKOUT } from "./helpers.ts";

const CTX = { trainingDay: true, flags: [], recent: [] };

/** The restriction problems a plan of these exercise names gets under these injuries. */
function flagged(injuries: string, names: string[]): string[] {
  const plan: WorkoutPlan = {
    ...WORKOUT,
    warmup: [],
    cooldown: [],
    exercises: names.map((name) => ({
      name,
      sets: 1,
      reps: "10",
      rest: "",
      intensity: "RPE 5",
      notes: "",
    })),
  };
  return checkWorkoutSafety(profile({ injuries }), plan, CTX)
    .filter((p) => p.startsWith("breaks clinician/injury restriction"))
    .map((p) => p.slice(p.lastIndexOf(': "') + 3, -1));
}

test("the stemmer strips -ing and undoubles the consonant left behind", () => {
  assert.equal(restrictionStem("running"), "run");
  assert.equal(restrictionStem("swimming"), "swim");
  assert.equal(restrictionStem("skipping"), "skip");
  assert.equal(restrictionStem("hopping"), "hop");
  assert.equal(restrictionStem("jogging"), "jog");
  assert.equal(restrictionStem("stepping"), "step");
});

test("the stemmer keeps doubled l, s, f and z, which belong to the word", () => {
  assert.equal(restrictionStem("pressing"), "press");
  assert.equal(restrictionStem("rolling"), "roll");
  assert.equal(restrictionStem("pulling"), "pull");
  assert.equal(restrictionStem("presses"), "press");
});

test("the stemmer gives a word and its -ing and plural forms the same stem", () => {
  assert.equal(restrictionStem("cycling"), restrictionStem("cycle"));
  assert.equal(restrictionStem("lunging"), restrictionStem("lunges"));
  assert.equal(restrictionStem("squeezing"), restrictionStem("squeezes"));
  assert.equal(restrictionStem("swimming"), restrictionStem("swim"));
  assert.equal(restrictionStem("jumping"), restrictionStem("jumps"));
});

test("the stemmer leaves short words and words that only end in -ing alone", () => {
  assert.equal(restrictionStem("ring"), "ring");
  assert.equal(restrictionStem("swing"), "swing");
  assert.equal(restrictionStem("run"), "run");
  assert.equal(restrictionStem("rope"), "rope");
});

test('"No running" flags every kind of run', () => {
  const names = ["Easy run", "Running intervals", "5 km run"];
  assert.deepEqual(flagged("No running", names), names);
});

test('"Avoid swimming", "No skipping" and "No cycling" flag swim, skip rope and cycle', () => {
  assert.deepEqual(flagged("Avoid swimming", ["Swim", "Easy swim"]), ["Swim", "Easy swim"]);
  assert.deepEqual(flagged("No skipping", ["Skip rope"]), ["Skip rope"]);
  assert.deepEqual(flagged("No cycling", ["Cycle", "Stationary cycle"]), [
    "Cycle",
    "Stationary cycle",
  ]);
});

test("restrictions don't flag exercises that only share letters with them", () => {
  assert.deepEqual(flagged("No running", ["Bicycle crunch", "Goblet squat"]), []);
  assert.deepEqual(flagged("No pressing on the wrist", ["Bench press", "Leg press"]), []);
  assert.deepEqual(flagged("No rowing", ["Med ball throw"]), []);
  assert.deepEqual(flagged("No ring dips", ["Bench dips", "Spring lunge"]), []);
  assert.deepEqual(flagged("No hopping", ["Shoulder shrug"]), []);
});

test("restrictions that already worked still do", () => {
  assert.deepEqual(flagged("No overhead pressing", ["Overhead press", "Push-up"]), [
    "Overhead press",
  ]);
  assert.deepEqual(flagged("Avoid jumping", ["Jump squats", "Box jumps", "Goblet squat"]), [
    "Jump squats",
    "Box jumps",
  ]);
  assert.deepEqual(flagged("No lunges", ["Walking lunges", "Glute bridge"]), ["Walking lunges"]);
  assert.deepEqual(flagged("No kettlebell swinging", ["Kettlebell swing"]), ["Kettlebell swing"]);
});

test("an active PT or OT routine in the day's plan raises no problem, and its absence is the model's call", () => {
  const pt = {
    kind: "pt",
    active: true,
    condition: "Knee rehab",
    recommendedExercises: "Stationary cycling, band pull-aparts, nerve glides",
    clinicianRestrictions: "",
  };
  const plan: WorkoutPlan = {
    ...WORKOUT,
    warmup: ["10 min stationary cycle"],
    exercises: [
      { name: "Band pull-apart", sets: 2, reps: "15", rest: "", intensity: "easy", notes: "" },
    ],
    cooldown: ["Median nerve glide"],
  };
  const p = profile({ therapies: [pt] });
  assert.deepEqual(checkWorkoutSafety(p, plan, CTX), []);
  // Whether the cycling is due today is read from the note by the model, not checked here.
  assert.deepEqual(checkWorkoutSafety(p, { ...plan, warmup: ["Crunches"] }, CTX), []);
});
