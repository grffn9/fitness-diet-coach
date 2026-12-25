import assert from "node:assert/strict";
import { test } from "node:test";
import { checkWorkoutSafety, restrictionStem } from "../src/training.ts";
import type { Profile, WorkoutPlan } from "../src/types.ts";
import { profile, WORKOUT } from "./helpers.ts";

const CTX = { trainingDay: true, flags: [], recent: [] };

/** The exercise names a plan is told break these restrictions, wherever the profile holds them. */
function flagged(restrictions: string, names: string[]): string[] {
  const asInjury = flaggedBy(profile({ injuries: restrictions }), names);
  const therapy = {
    kind: "pt",
    active: true,
    condition: "",
    recommendedExercises: "",
    clinicianRestrictions: restrictions,
  };
  assert.deepEqual(flaggedBy(profile({ therapies: [therapy] }), names), asInjury);
  return asInjury;
}

function flaggedBy(person: Profile, names: string[]): string[] {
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
  return checkWorkoutSafety(person, plan, CTX)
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

/** Asserts that the restriction flags exactly the first list, out of both lists. */
function assertFlags(restriction: string, broken: string[], fine: string[] = []): void {
  assert.deepEqual(flagged(restriction, [...broken, ...fine]), broken, restriction);
}

test("a restriction that names several movements covers each of them", () => {
  assertFlags("Avoid squats and lunges", ["Goblet squat", "Walking lunges"], ["Glute bridge"]);
  assertFlags("No running or jumping", ["Easy run", "Box jumps"], ["Stationary cycle"]);
  assertFlags(
    "No squats, lunges or overhead pressing",
    ["Goblet squat", "Walking lunges", "Overhead press"],
    ["Bench press"],
  );
  assertFlags("No running/jumping", ["Easy run", "Box jumps"]);
  assertFlags("No push-ups or pull-ups", ["Push-up", "Pull-ups"], ["Push press", "Lat pulldown"]);
  assertFlags("No pull-ups if painful", ["Pull-up", "Assisted pullups"], ["Push-up"]);
  assertFlags("Avoid: running, jumping, and burpees", ["Easy run", "Box jumps", "Burpees"]);
  assertFlags("Do not run, jump or do squats", ["Easy run", "Box jumps", "Goblet squat"]);
  assertFlags("Avoid impact, such as running", ["Easy run"]);
});

test("a time limit or a reason doesn't lift a restriction", () => {
  const press = ["Overhead press"];
  for (const limit of [
    "until cleared by surgeon",
    "until after PT evaluation",
    "until 6 weeks after surgery",
    "before the physical therapist clears it",
    "after surgery",
    "for 6 weeks after surgery",
    "for at least the next six weeks",
    "for a period of 6 weeks",
    "for 48 hours after the injection",
    "within 3 months of surgery",
    "for the time being",
    "at this time",
    "yet",
    "this month",
    "due to shoulder pain",
  ]) {
    assertFlags(`No overhead pressing ${limit}`, press, ["Bench press"]);
  }
  assertFlags("No running for 6 weeks after surgery", ["Easy run"]);
  assertFlags("No running until June, jumping until July", ["Easy run", "Box jumps"]);
  assertFlags("No running for 6 weeks or jumping for 12 weeks", ["Easy run", "Box jumps"]);
});

test("curly apostrophes and never are read as restrictions", () => {
  assertFlags("Don\u2019t squat", ["Goblet squat"]);
  assertFlags("Dont squat", ["Goblet squat"]);
  assertFlags("Never deadlift", ["Conventional deadlift"]);
  assertFlags("No squats, never deadlift", ["Goblet squat", "Conventional deadlift"]);
});

test("a modifier stays with its own movement", () => {
  assertFlags("No overhead pressing", ["Overhead press"], ["Bench press", "Overhead carry"]);
  assertFlags("No overhead pressing or running", ["Overhead press", "Easy run"], ["Bench press"]);
  assertFlags(
    "No barbell, dumbbell or kettlebell swings",
    ["Barbell swing", "Dumbbell swing", "Kettlebell swing"],
    ["Barbell row", "Dumbbell curl"],
  );
  assertFlags("No front or back squats", ["Front squat", "Back squat"], ["Front raise"]);
  assertFlags("No barbells or overhead pressing", ["Overhead press"], ["Bench press"]);
  assertFlags("Avoid loading knees and shoulders", [], ["Shoulder press"]);
});

test("a restriction only about when to train isn't matched against exercise names", () => {
  const names = ["Easy run", "Goblet squat", "Putty squeeze", "Hand rub", "Overhead press"];
  for (const timing of [
    "Do not work out in a similar time period to completing OT",
    "Do not do OT exercises and the workout on the same day",
    "No squats or running within 2 hours of OT",
    "No running before or after OT",
    "No running for 24 hours after PT",
    "Don\u2019t run after hand therapy, putty squeezes or squats",
    "No putty squeezes until after the workout",
    "No OT exercises, such as putty squeezes, within 2 hours of the workout",
    "No running the same day as OT until cleared by surgeon",
    "Limit running to 20 minutes",
  ]) {
    assertFlags(timing, [], names);
  }
  assertFlags("No squats, keep OT separate from the workout", ["Goblet squat"], ["Easy run"]);
});

test("what a note allows after a restriction isn't restricted", () => {
  assertFlags("No running, cycling is fine", ["Easy run"], ["Stationary cycle"]);
  assertFlags("No running, do cycling instead", ["Easy run"], ["Stationary cycle"]);
  assertFlags("Avoid squats and use the leg press", ["Goblet squat"], ["Leg press"]);
  assertFlags(
    "No squats or push-ups (leg press is fine)",
    ["Goblet squat", "Push-up"],
    ["Leg press"],
  );
  assertFlags("No squats but lunges are ok", ["Goblet squat"], ["Walking lunges"]);
});

test("a list after a phrase that forbids nothing isn't restricted", () => {
  const names = ["Easy run", "Goblet squat", "Walking lunges", "Hamstring stretch"];
  assertFlags("No pain with squats, lunges or running", [], names);
  assertFlags("No injuries, enjoys running and squats", [], names);
  assertFlags("Don't skip the warm-up and stretching", [], names);
  assertFlags("No need to avoid squats or lunges", [], names);
  assertFlags("No more than 3 sets of squats or lunges", [], names);
});

test("a long note is read quickly, whatever it repeats", () => {
  for (const words of [
    "until ",
    "before the or and ",
    "for a ",
    "no , and ",
    "after my ",
    "a ",
    " ",
  ]) {
    const start = performance.now();
    flagged(`No ${words.repeat(3900 / words.length)}x`, ["Easy run"]);
    assert.ok(performance.now() - start < 2000, words);
  }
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
