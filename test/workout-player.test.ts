import assert from "node:assert/strict";
import { test } from "node:test";
import { checkWorkout, EXERCISE_INSTRUCTIONS } from "../src/agents.ts";
import { OT, text } from "./checkin-harness.ts";
import { WORKOUT } from "./helpers.ts";
import { planFor } from "./meal-fixtures.ts";
import { TODAY, workoutHarness } from "./workout-player-harness.ts";

// The guided workout: what the coach writes for each exercise, and the walk-through of a session.

// ---------- What the coach writes ----------

test("the exercise coach is asked for each exercise's muscles and how to do it", () => {
  assert.match(EXERCISE_INSTRUCTIONS, /"muscles": \[string\]/);
  assert.match(EXERCISE_INSTRUCTIONS, /"description": string/);
});

test("a plan keeps each exercise's muscles and description, in extra sessions too", () => {
  const exercise = {
    ...WORKOUT.exercises[0],
    muscles: ["chest", " triceps ", ""],
    description: " Lower the bar to your chest, then press it up. ",
  };
  const { value } = checkWorkout(
    {
      ...WORKOUT,
      exercises: [exercise],
      extraSessions: [{ title: "Evening stretch", timing: "Evening", exercises: [exercise] }],
    },
    { trainingDay: true },
  );
  for (const item of [value!.exercises[0]!, value!.extraSessions![0]!.exercises[0]!]) {
    assert.deepEqual(item.muscles, ["chest", "triceps"]);
    assert.equal(item.description, "Lower the bar to your chest, then press it up.");
  }
});

test("a plan without muscles or a description is still accepted", () => {
  const { value, problems } = checkWorkout(WORKOUT, { trainingDay: true });
  assert.deepEqual(problems, []);
  assert.equal(value!.exercises[0]!.muscles, undefined);
  assert.equal(value!.exercises[0]!.description, undefined);
});

// ---------- The Exercise tab ----------

const BENCH = {
  name: "Bench press",
  sets: 3,
  reps: "6-8",
  rest: "90 s",
  intensity: "RPE 7",
  notes: "Same load as Monday",
  muscles: ["chest", "triceps"],
  description: "Lower the bar to your chest, then press it up.",
};
const RAISE = {
  name: "Lateral raise",
  sets: 1,
  reps: "15",
  rest: "",
  intensity: "easy",
  notes: "",
  muscles: ["Shoulders", "Triceps"],
  description: "Lift the dumbbells out to shoulder height.",
};
const DAY = {
  ...planFor(TODAY),
  workout: { ...WORKOUT, exercises: [BENCH, RAISE], cautions: ["Keep your elbows tucked"] },
};
const withRest = (rest: string) => ({
  ...DAY,
  workout: { ...DAY.workout, warmup: [], exercises: [{ ...BENCH, rest }] },
});

test("the Exercise tab sums up the workout and offers to start it", () => {
  const ui = workoutHarness(DAY);
  const card = ui.card();
  assert.match(card, /Push day/);
  assert.match(card, /60 min/);
  assert.match(card, /2 exercises/);
  assert.match(card, /4 sets/);
  assert.match(card, /Works chest, triceps, shoulders/, "each muscle once");
  assert.match(card, /Bench press/);
  assert.match(card, /Keep your elbows tucked/, "cautions show before starting");
  // The detail waits for the walk-through.
  assert.doesNotMatch(card, /RPE 7|90 s|Same load as Monday|Lower the bar|5 min bike/);
  assert.deepEqual(ui.labels("card"), ["Start workout"]);
});

test("tomorrow's workout can be looked at but not started", () => {
  const ui = workoutHarness(DAY);
  ui.run(`state.plans = { [state.tomorrow]: { ...state.plans[state.today], date: state.tomorrow } };
    selectedDay = "tomorrow"; renderDashboard();`);
  assert.match(ui.card(), /Push day/);
  assert.deepEqual(ui.labels("card"), []);
});

test("a workout checked in as done has no start button, and a skipped one still does", () => {
  const done = workoutHarness(DAY, { checkIn: { date: TODAY, workout: "done" } });
  assert.match(done.card(), /Done/);
  assert.deepEqual(done.labels("card"), []);
  const skipped = workoutHarness(DAY, { checkIn: { date: TODAY, workout: "skipped" } });
  assert.deepEqual(skipped.labels("card"), ["Start workout"]);
});

// ---------- The walk-through ----------

test("starting walks through the warm-up, each exercise and the cool-down", async () => {
  const ui = workoutHarness(DAY);
  await ui.tap("Start workout", "card");
  assert.equal(ui.$("#workout-view").hidden, false);
  assert.equal(ui.$("#dashboard-view").hidden, true);
  assert.match(ui.player(), /Step 1 of 4/);
  assert.match(ui.player(), /Warm-up.*5 min bike/);
  await ui.tap("Next: Bench press");
  assert.match(ui.player(), /Step 2 of 4/);
  for (const shown of [
    /Works chest, triceps/,
    /Lower the bar to your chest/,
    /Set 1 of 3/,
    /6-8/,
    /RPE 7/,
    /90 s/,
    /Same load as Monday/,
  ]) {
    assert.match(ui.player(), shown);
  }
});

test("each set but the last starts the rest timer, which leads into the next set", async () => {
  const ui = workoutHarness(DAY);
  await ui.tap("Start workout", "card");
  await ui.tap("Next: Bench press");
  await ui.tap("Set 1 done");
  assert.match(ui.player(), /1:30/);
  assert.match(ui.player(), /Next: set 2 of 3/);
  ui.wait(30);
  assert.match(ui.player(), /1:00/);
  ui.wait(60);
  assert.match(ui.player(), /Set 2 of 3/);
  assert.match(text(ui.$("#player-status")), /Rest over. Set 2 of 3/);
  assert.equal(ui.intervals.size, 0, "the timer stops with the rest");
  await ui.tap("Set 2 done");
  await ui.tap("Start set 3 now");
  assert.match(ui.player(), /Set 3 of 3/);
  await ui.tap("Next: Lateral raise");
  assert.match(ui.player(), /Lift the dumbbells/);
  assert.doesNotMatch(ui.player(), /Set 1 of 1/, "one set needs no counting");
});

test("rest can be lengthened", async () => {
  const ui = workoutHarness(withRest("90 s"));
  await ui.tap("Start workout", "card");
  await ui.tap("Set 1 done");
  await ui.tap("Add 15 seconds");
  assert.match(ui.player(), /1:45/);
});

test("the timer reads the ways a coach writes rest", () => {
  const ui = workoutHarness(DAY);
  const seconds = (rest: string) => ui.run(`restSeconds(${JSON.stringify(rest)})`);
  for (const [rest, expected] of [
    ["90 s", 90],
    ["90s", 90],
    ["90 seconds", 90],
    ["2 min", 120],
    ["1.5 min", 90],
    ["2 minutes between sets", 120],
    ["60-90 s", 90],
    ["2–3 min", 180],
    ["1 to 2 minutes", 120],
    ["30 s - 1 min", 60],
    ["1:30", 90],
    ["1:30-2:00", 120],
    ["1 min 30 s", 90],
    ["1m30s", 90],
    ["75", 75],
    ["2-3", 180],
    ["", 0],
    ["none", 0],
    ["No rest", 0],
    ["0 s", 0],
    ["-", 0],
    ["as needed", null],
    ["2 breaths", null],
    ["2-3 breaths", null],
  ] as const) {
    assert.equal(seconds(rest), expected, rest);
  }
});

test("no rest goes straight to the next set, and rest without a time waits for a tap", async () => {
  const none = workoutHarness(withRest("none"));
  await none.tap("Start workout", "card");
  await none.tap("Set 1 done");
  assert.match(none.player(), /Set 2 of 3/);
  const open = workoutHarness(withRest("as needed"));
  await open.tap("Start workout", "card");
  await open.tap("Set 1 done");
  assert.match(open.player(), /as needed/);
  assert.equal(open.intervals.size, 0);
  await open.tap("Start set 2 now");
  assert.match(open.player(), /Set 2 of 3/);
});

test("Back undoes a tap: the rest, then the set, then the exercise", async () => {
  const ui = workoutHarness(DAY);
  await ui.tap("Start workout", "card");
  await ui.tap("Next: Bench press");
  await ui.tap("Set 1 done");
  await ui.tap("Back");
  assert.match(ui.player(), /Set 1 of 3/);
  await ui.tap("Set 1 done");
  await ui.tap("Start set 2 now");
  await ui.tap("Back");
  assert.match(ui.player(), /Set 1 of 3/);
  await ui.tap("Back");
  assert.match(ui.player(), /5 min bike/);
  assert.ok(!ui.labels().includes("Back"), "nothing before the first step");
});

test("leaving keeps the place, also across a reload, with the rest still counting", async () => {
  const ui = workoutHarness(DAY);
  await ui.tap("Start workout", "card");
  await ui.tap("Next: Bench press");
  await ui.tap("Set 1 done");
  await ui.tap("Leave");
  assert.equal(ui.$("#workout-view").hidden, true);
  assert.equal(ui.intervals.size, 0);
  assert.match(ui.card(), /Step 2 of 4/);
  assert.deepEqual(ui.labels("card"), ["Resume workout"]);

  const reloaded = workoutHarness(DAY, { storage: ui.storage });
  reloaded.wait(40);
  await reloaded.tap("Resume workout", "card");
  assert.match(reloaded.player(), /0:50/);

  const other = workoutHarness(DAY, { storage: ui.storage, user: "alex" });
  assert.deepEqual(other.labels("card"), ["Start workout"], "someone else starts fresh");
  const rebuilt = workoutHarness(withRest("2 min"), { storage: ui.storage });
  assert.deepEqual(rebuilt.labels("card"), ["Start workout"], "so does a rebuilt plan");
});

test("what's saved on the device names no exercise", async () => {
  const ui = workoutHarness(DAY);
  await ui.tap("Start workout", "card");
  await ui.tap("Next: Bench press");
  assert.doesNotMatch([...ui.storage].join(" "), /bench|push day|lateral/i);
});

test("a plan from before muscles and descriptions still walks through", async () => {
  const ui = workoutHarness(planFor(TODAY));
  assert.doesNotMatch(ui.card(), /Works/);
  await ui.tap("Start workout", "card");
  await ui.tap("Next: Bench press");
  assert.match(ui.player(), /Set 1 of 4/);
  assert.match(ui.player(), /plan was written before/);
});

// ---------- Finishing ----------

async function finish(ui: ReturnType<typeof workoutHarness>, skipBench = false) {
  await ui.tap("Start workout", "card");
  await ui.tap("Next: Bench press");
  if (skipBench) await ui.tap("Skip exercise");
  else {
    await ui.tap("Set 1 done");
    await ui.tap("Start set 2 now");
    await ui.tap("Set 2 done");
    await ui.tap("Start set 3 now");
    await ui.tap("Next: Lateral raise");
  }
  await ui.tap("Next: Cool-down");
  await ui.tap("Finish workout");
}

test("finishing opens the check-in with the workout marked done", async () => {
  const ui = workoutHarness(DAY);
  const opened: string[] = [];
  Object.assign(ui.run("globalThis") as object, { opened });
  ui.run(
    "const realOpenTab = openTab; openTab = (n, f) => { opened.push(n); realOpenTab(n, f); };",
  );
  await finish(ui);
  assert.deepEqual(opened, ["checkin"]);
  assert.equal(ui.$("#dashboard-view").hidden, false);
  assert.equal(ui.$("#checkin-finished").hidden, false);
  assert.match(text(ui.$("#checkin-finished")), /Push day/);
  const form = ui.$("#checkin-form") as unknown as Record<string, { value: string }>;
  assert.equal(form.workout!.value, "done");
  assert.deepEqual(ui.labels("card"), ["Check in"], "no start option once it's complete");

  await ui.save();
  assert.equal(ui.posts[0]!.workout, "done");
  assert.equal(ui.$("#checkin-finished").hidden, true);
  assert.deepEqual(ui.labels("card"), []);
});

test("the check-in can wait, and is still filled in after a reload", async () => {
  const ui = workoutHarness(DAY);
  await finish(ui);
  await ui.tap("Do it later", "note");
  assert.equal(ui.$("#checkin-finished").hidden, true);
  assert.equal(ui.storage.get("fdc_dash_tab"), "exercise");
  assert.equal(ui.posts.length, 0, "nothing is saved for them");

  const reloaded = workoutHarness(DAY, { storage: ui.storage });
  assert.match(reloaded.card(), /Done/);
  assert.deepEqual(reloaded.labels("card"), ["Check in"]);
  const form = reloaded.$("#checkin-form") as unknown as Record<string, { value: string }>;
  assert.equal(form.workout!.value, "done");
});

test("an answer cleared after a finished workout isn't filled in again", async () => {
  const ui = workoutHarness(DAY);
  const form = ui.$("#checkin-form") as unknown as Record<string, { value: string }>;
  await finish(ui);
  await ui.save();
  assert.equal(form.workout!.value, "done");

  form.workout!.value = "";
  await ui.save();
  assert.equal(ui.posts.at(-1)!.workout, null);
  assert.equal(form.workout!.value, "", "the finished walk-through doesn't bring it back");
  const reloaded = workoutHarness(DAY, { storage: ui.storage });
  const again = reloaded.$("#checkin-form") as unknown as Record<string, { value: string }>;
  assert.equal(again.workout!.value, "");
});

test("a workout with a skipped exercise is checked in as partly done", async () => {
  const ui = workoutHarness(DAY);
  await finish(ui, true);
  const form = ui.$("#checkin-form") as unknown as Record<string, { value: string }>;
  assert.equal(form.workout!.value, "partial");
});

test("an extra session has its own walk-through and check-in", async () => {
  const ui = workoutHarness({
    ...DAY,
    workout: { ...DAY.workout, extraSessions: [OT] },
  });
  assert.match(ui.card(), /Evening.*Wrist OT.*Kept apart from the workout/);
  assert.deepEqual(ui.labels("card"), ["Start workout", "Start Wrist OT"]);
  await ui.tap("Start Wrist OT", "card");
  assert.match(ui.player(), /Putty grip squeezes/);
  await ui.tap("Set 1 done");
  assert.match(ui.player(), /0:30/);
  await ui.tap("Start set 2 now");
  await ui.tap("Set 2 done");
  await ui.tap("Start set 3 now");
  await ui.tap("Finish workout");
  const form = ui.$("#checkin-form") as unknown as Record<string, { value: string }>;
  assert.equal(form.workout!.value, "", "the main workout isn't done yet");
  assert.equal(ui.run("extraSessionFields[0].status.value"), "done");
  assert.deepEqual(ui.labels("card"), ["Start workout", "Check in"]);
});

test("a rest day's routine is walked through and checked in as a rest day", async () => {
  const ui = workoutHarness({
    ...DAY,
    workout: { ...DAY.workout, rest: true, exercises: [], warmup: ["10 min walk"], cooldown: [] },
  });
  await ui.tap("Start routine", "card");
  await ui.tap("Finish routine");
  const form = ui.$("#checkin-form") as unknown as Record<string, { value: string }>;
  assert.equal(form.workout!.value, "rest");
});

test("signing out mid-workout stops the timer", async () => {
  const ui = workoutHarness(withRest("90 s"));
  await ui.tap("Start workout", "card");
  await ui.tap("Set 1 done");
  assert.equal(ui.intervals.size, 1);
  await ui.run("signOutUser()");
  assert.equal(ui.intervals.size, 0);
  assert.equal(ui.player(), "");
  assert.equal(ui.$("#workout-view").hidden, true);
  assert.equal(ui.$("#auth-view").hidden, false);
});
