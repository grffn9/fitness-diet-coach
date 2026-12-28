import assert from "node:assert/strict";
import { test } from "node:test";
import { checkWorkout } from "../src/agents.ts";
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
  assert.equal(restrictionStem("press"), "press");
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

test("a reason in brackets doesn't hide a one-word restriction", () => {
  const jumps = ["Box jumps", "Jump squats"];
  const fine = ["Knee extension", "Easy run"];
  for (const reason of [
    "(my knee is sore)",
    "(sore knee)",
    "(knee pain)",
    "(it hurts my knee, back and shoulders)",
    "(hurts when I land)",
    "(sore all the time)",
    "(my knee is sore. It swells)",
    "(my knee has no cartilage)",
    "(ACL surgery in May)",
    "(Dr. Lee's orders)",
    "(my knee is sore",
    "[my knee is sore]",
  ]) {
    assertFlags(`No jumping ${reason}`, jumps, fine);
    assertFlags(`- No jumping ${reason}`, jumps, fine);
    assertFlags(`Avoid:\n- jumping ${reason}\n- lunges`, [...jumps, "Walking lunges"], fine);
    assertFlags(`Avoid:\njumping ${reason}\nlunges`, [...jumps, "Walking lunges"], fine);
  }
  assertFlags("No jumping (bad knee), running (shin splints)", ["Box jumps", "Easy run"]);
  assertFlags("No jumping (bad knee) or running", ["Box jumps", "Easy run"], ["Leg press"]);
  assertFlags("No jumping (bad knee, or running)", ["Box jumps", "Easy run"]);
  assertFlags("No jumping (including box jumps)", jumps, fine);
  assertFlags("No squats (sore knee) within 2 hours of OT", [], ["Goblet squat"]);
});

test("a reason without brackets doesn't hide a one-word restriction", () => {
  for (const reason of [
    " because my knee is sore",
    " - sore knee",
    " \u2013 my knee is sore",
    ", my knee is sore",
    ": sore knee",
    " as my knee is sore",
    " given my bad knee",
    " with a sore knee",
    " with my bad knee and hip",
  ]) {
    assertFlags(`No jumping${reason}`, ["Box jumps"], ["Knee extension", "Hip thrust"]);
  }
  assertFlags("No squats with bad form", [], ["Goblet squat"]);
});

test("brackets that narrow a restriction don't widen it to the whole movement", () => {
  assertFlags("No pressing (overhead)", ["Overhead press"], ["Bench press", "Leg press"]);
  assertFlags("No squats (barbell)", ["Barbell squat"], ["Goblet squat"]);
  assertFlags("Avoid impact (running, jumping)", ["Easy run", "Box jumps"], ["Goblet squat"]);
  assert.deepEqual(cautioned("No pressing (overhead)", ["Bench press"]), []);
  assertFlags("Limit running (3 miles per week)", [], ["Easy run"]);
  assertFlags("Avoid:\n[x] running\n[ ] squats are fine", ["Easy run"], ["Goblet squat"]);
  assertFlags("No squats (within 2 hours of OT)", [], ["Goblet squat"]);
});

test("the first movement in a bracketed list is checked like the rest", () => {
  const lifts = ["Goblet squat", "Overhead press"];
  const fine = ["Bench dips", "Easy run"];
  for (const list of [
    "(squats, overhead press)",
    "[squats, overhead press]",
    "(squats, overhead press",
    "(squats and overhead press)",
    "(squats/overhead press)",
    "(like squats, overhead press)",
    "(squats, overhead press) for 6 weeks",
    "(squats, overhead press hurts my shoulder)",
  ]) {
    assertFlags(`No heavy lifting ${list}`, lifts, fine);
    assertFlags(`Avoid:\n- heavy lifting ${list}\n- lunges`, [...lifts, "Walking lunges"], fine);
  }
  assertFlags("No plyometrics (burpees, box jumps)", ["Burpees", "Box jumps"], fine);
  assertFlags("No plyometrics (including burpees, box jumps)", ["Burpees", "Box jumps"], fine);
  assertFlags(
    "No running, heavy lifting (squats, rows)",
    ["Easy run", "Goblet squat"],
    ["Leg press"],
  );
  assertFlags("No lifting (barbell or dumbbell rows)", ["Barbell row"], ["Barbell curl"]);
  assertFlags("No heavy lifting (bench, squat, deadlift)", ["Bench press"], ["Bench dips"]);
});

test("a bracketed list of varieties, places or body parts isn't read as movements", () => {
  assertFlags("No pressing (overhead, incline)", ["Overhead press"], ["Overhead carry"]);
  assertFlags("No pressing (bench, overhead)", ["Bench press"], ["Bench dips"]);
  assertFlags("No running (treadmill, outdoors)", ["Treadmill run"], ["Treadmill walk"]);
  assertFlags("No stretching (hamstrings, calves)", ["Hamstring stretch"], ["Hamstring curl"]);
  assertFlags("No jumping (shoulder, back)", [], ["Shoulder press"]);
});

test("an example in brackets doesn't loosen the restrictions around it", () => {
  // Read as "overhead squats", this would let the overhead press through.
  assertFlags("Avoid impact (overhead or squats) if it hurts", ["Overhead press"]);
});

test("a bracketed list that forbids nothing itself isn't restricted", () => {
  const names = ["Goblet squat"];
  for (const note of [
    "No heavy lifting (squats, rows are fine)",
    "No heavy lifting (squats, rows are fine",
    "No running (do squats, rows)",
    "No running (can squat, row)",
    "No running (squats or rows preferred)",
    "No heavy lifting (other than squats, rows)",
    "No pain with lifting (squats, rows)",
    "No running, lifting is fine (squats, rows)",
    "No running, lifting (squats, rows) is fine",
    "No heavy lifting (squats, rows) within 2 hours of OT",
    "No heavy lifting (squats, rows), within 2 hours of OT",
    "No heavy lifting (squats, rows) before or after OT",
  ]) {
    assertFlags(note, [], names);
  }
  assert.equal(cautioned("No heavy lifting (squats, rows) if it hurts", names).length, 1);
});

test("brackets that may be a reason or a variety add a caution", () => {
  for (const note of [
    "No jumping (knee)",
    "No jumping (trampoline)",
    "No jumping (if it hurts)",
    "No jumping (only when my knee is sore)",
  ]) {
    assert.equal(cautioned(note, ["Box jumps", "Leg press"]).length, 1, note);
  }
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

test("a ban that names the movement first is read as a restriction", () => {
  for (const ban of [
    "should not be done",
    "shouldn\u2019t be performed",
    "must never be done",
    "cannot be done",
    "should no longer be done",
    "are to be avoided",
    "must be avoided",
    "should be avoided!",
    "need to be avoided",
    "are best avoided",
    "are off limits",
    "are off-limits (knee surgery)",
    "are contraindicated",
    "are strictly contraindicated, no exceptions",
    "are not allowed",
    "aren't allowed at the moment",
    "have not been cleared yet",
    "are not recommended with my bad knee",
    "are forbidden",
    "are out for 6 weeks",
    "not allowed",
    ": off limits",
    " - not allowed",
    ": avoid",
    "should not be done until cleared by surgeon",
    "are off limits for me",
    "are not allowed per my PT",
    "are not allowed because of my knee",
    "are off limits, lunges are fine",
    "cannot be done but lunges are ok",
  ]) {
    assertFlags(`Squats ${ban}`, ["Goblet squat"], ["Walking lunges", "Glute bridge"]);
    assertFlags(`- Easy cycling daily\n- Squats ${ban}`, ["Goblet squat"], ["Stationary cycle"]);
  }
  assertFlags("Deadlifts are to be avoided", ["Conventional deadlift"], ["Goblet squat"]);
  assertFlags("Running is off limits", ["Easy run"], ["Stationary cycle"]);
  assertFlags("Overhead pressing is contraindicated", ["Overhead press"], ["Bench press"]);
});

test("a ban covers every movement listed before it, and nothing from another statement", () => {
  const both = ["Goblet squat", "Easy run"];
  const fine = ["Stationary cycle", "Knee raise"];
  for (const list of [
    "Squats and running",
    "Squats, lunges, and running",
    "Squats as well as running",
    "Movements such as squats and running",
    "Exercises that load the knee, like squats or running,",
    "Heavy lifting (squats, deadlifts) and running",
    "Squats and running, for 6 weeks after surgery,",
    "Due to knee surgery, squats and running",
    "Cycling is fine, squats and running",
    "My doctor said that squats and running",
  ]) {
    assertFlags(`${list} are off limits`, both, fine);
  }
  for (const before of [
    "Cycling is fine but",
    "No swimming,",
    "Cycling is fine and",
    "After knee surgery",
    "PT told me",
    "I can't swim, and",
    "Knee:",
    "Stationary cycle 3x10,",
  ]) {
    assertFlags(`${before} running is not allowed`, ["Easy run"], fine);
  }
  assertFlags("My PT said squats were off limits", ["Goblet squat"]);
  assertFlags("Squats are off limits and running should be avoided", both, fine);
});

test("wording like a ban that forbids nothing isn't restricted", () => {
  const names = ["Goblet squat", "Easy run", "Knee raise", "Shoulder shrug"];
  for (const note of [
    "Squats should not be a problem",
    "Squats should not hurt",
    "Squats should not be avoided",
    "Squats should not be loaded",
    "Squats are no longer off limits",
    "Squats are not off limits",
    "Squats aren't contraindicated",
    "Squats don't need to be avoided",
    "Squats do not have to be avoided",
    "Squats were off limits but are fine now",
    "Squats used to be off limits",
    "Not doing squats made my knee worse",
    "Skipping squats is not recommended",
    "Neither squats nor running are off limits",
    "I don't think squats are off limits",
    "My PT never said squats are off limits",
    "Are squats off limits?",
    "If squats are off limits, do lunges",
    "Everything but squats is off limits",
    "Pain during squats is not ok",
    "My knee is not ok",
    "My shoulder is off limits",
    "Patient not cleared to work",
    "Running should not be done on the same day as OT",
    "Running should not be done within 2 hours of OT",
    "Running should not be done more than 3 times a week",
    "Running for more than 20 minutes is not allowed",
  ]) {
    assertFlags(note, [], names);
    assert.deepEqual(cautioned(note, names), [], note);
  }
});

/** What the plan's cautions say about restrictions a name can't show were kept. */
function cautioned(injuries: string, names: string[]): string[] {
  const exercises = names.map((name) => ({ name, sets: 1, reps: "10", intensity: "RPE 5" }));
  const { value, problems, unsafe } = checkWorkout(
    { ...WORKOUT, warmup: [], cooldown: [], cautions: [], exercises },
    { trainingDay: true, profile: profile({ injuries }) },
  );
  assert.deepEqual(problems, [], injuries);
  assert.equal(unsafe, false, injuries);
  return value?.cautions ?? [];
}

test("a condition, depth or surface a name can't show adds a caution instead of a problem", () => {
  for (const [note, name] of [
    ["No running if it hurts", "Easy run"],
    ["No running when the knee is swollen", "Easy run"],
    ["Cannot run without pain", "Easy run"],
    ["No running on hard surfaces", "Easy run"],
    ["No running on concrete for 6 weeks", "Easy run"],
    ["No squats below parallel", "Goblet squat"],
    ["No squats past 90 degrees", "Goblet squat"],
    ["Avoid if painful:\n- squats", "Goblet squat"],
    ["Restrictions:\n- Squats no deeper than parallel", "Goblet squat"],
    ["Squats should not be done if painful", "Goblet squat"],
    ["Squats and lunges must be avoided below parallel", "Goblet squat"],
    ["Squats should not be done to failure", "Goblet squat"],
    ["Running on concrete is not allowed", "Easy run"],
    ["Running: avoid when the knee is swollen", "Easy run"],
  ] as const) {
    const cautions = cautioned(note, [name, "Glute bridge"]);
    assert.equal(cautions.length, 1, note);
    assert.match(cautions[0] ?? "", new RegExp(`"${name}"`), note);
    assert.doesNotMatch(cautions[0] ?? "", /Glute bridge/, note);
  }
  assert.deepEqual(cautioned("No pressing on the wrist", ["Bench press", "Leg press"]), []);
  assert.deepEqual(cautioned("No pain when squatting", ["Goblet squat"]), []);
});

test("one caution covers every exercise a qualified restriction may apply to", () => {
  const cautions = cautioned("No squats below parallel", ["Goblet squat", "Split squat"]);
  assert.equal(cautions.length, 1);
  assert.match(cautions[0] ?? "", /"Goblet squat", "Split squat"/);
});

test("a qualifier never softens a movement that is restricted without it", () => {
  assertFlags("No squats. No squats below parallel", ["Goblet squat"]);
  assertFlags("No running, or squats below parallel", ["Easy run"], ["Goblet squat"]);
  assertFlags("No squats below parallel or lunges", ["Walking lunges"], ["Goblet squat"]);
  assertFlags("No overhead pressing above 90 degrees", ["Overhead press"]);
  assertFlags("No running unless cleared", ["Easy run"]);
});

test('"cannot", "can\'t" and "e.g." are read', () => {
  assertFlags("Cannot run", ["Easy run"], ["Stationary cycle"]);
  assertFlags("Can\u2019t squat or lunge", ["Goblet squat", "Walking lunges"]);
  assertFlags("I can't do push-ups, cannot run", ["Push-up", "Easy run"], ["Leg press"]);
  assertFlags("I cannot walk far so avoid running", ["Easy run"]);
  assertFlags("Avoid e.g. running", ["Easy run"]);
  assertFlags("Avoid impact, e.g. skip running", ["Easy run"]);
  assertFlags("Avoid: e.g., running or jumping", ["Easy run", "Box jumps"]);
  assertFlags("Avoid impact (e.g. running, jumping)", ["Easy run", "Box jumps"]);
  assertFlags("Avoid plyometrics (e.g. jumping)", ["Plyometric push-up", "Box jumps"]);
  assertFlags("Avoid squats e.g. on a barbell", ["Goblet squat"]);
});

test("a list under a restriction heading is checked item by item", () => {
  const broken = ["Easy run", "Box jumps"];
  const fine = ["Stationary cycle", "Goblet squat"];
  for (const heading of [
    "Avoid:",
    "Avoid",
    "**Avoid:**",
    "Do not do the following:",
    "Knee surgery in May. Avoid these for 6 weeks:",
    "After surgery, avoid:",
    "Movements to avoid:",
    "Avoid high-impact exercises, such as:",
    "Cannot do:",
    "Restrictions:",
    "Contraindicated movements:",
    "Not allowed:",
  ]) {
    for (const [a, b] of [
      ["- ", "- "],
      ["* ", "* "],
      ["\u2022 ", "\u2022 "],
      ["1. ", "2) "],
      ["  - ", "- "],
    ]) {
      assertFlags(`${heading}\n${a}Running\n${b}jumping.`, broken, fine);
    }
  }
  assertFlags("Avoid:\r\n\r\n- Running, jumping\r\n\r\n- Squats", [...broken, "Goblet squat"]);
  assertFlags("- Avoid:\n  - running\n  - jumping\n- Stationary cycling daily", broken, fine);
  assertFlags("Restrictions:\n- Knee: avoid running\n- Shoulder: jumping", broken, fine);
  assertFlags("Avoid:\n- running, no jumping", broken, fine);
  assertFlags("Do not:\n- start running\n- do jumps", broken, fine);
});

test("a list restricts nothing past its end or under a heading that forbids nothing", () => {
  const names = ["Easy run", "Goblet squat"];
  assertFlags("Avoid:\n- running\nHome program:\n- squats", ["Easy run"], ["Goblet squat"]);
  assertFlags("Avoid:\n- running\n- squats are fine", ["Easy run"], ["Goblet squat"]);
  assertFlags("Avoid:\n- running\n- Allowed:\n  - squats", ["Easy run"], ["Goblet squat"]);
  assertFlags("Restrictions:\n- running\n- use a neutral grip", ["Easy run"], ["Neutral grip row"]);
  for (const heading of [
    "Don't skip:",
    "No need to avoid:",
    "No pain with:",
    "No restrictions on:",
    "Restricted to:",
    "Restrictions lifted:",
    "No jumping, do:",
    "Avoid these within 2 hours of OT:",
    "Home program:",
  ]) {
    assertFlags(`${heading}\n- running\n- squats`, [], names);
  }
  assertFlags("- Avoid heavy lifts\n- Easy running daily", [], names);
  // A list in one note doesn't go on into the next field.
  const therapy = {
    kind: "pt",
    active: true,
    condition: "",
    recommendedExercises: "",
    clinicianRestrictions: "Avoid:\n- jumping",
  };
  assert.deepEqual(
    flaggedBy(profile({ therapies: [therapy], injuries: "- squats hurt" }), names),
    [],
  );
});

test("lines straight after a restriction heading are checked without bullets", () => {
  const broken = ["Easy run", "Box jumps"];
  const fine = ["Stationary cycle", "Goblet squat"];
  for (const heading of [
    "Avoid:",
    "Avoid",
    "**Avoid:**",
    "Do not do the following:",
    "Knee surgery in May. Avoid these for 6 weeks:",
    "Movements to avoid:",
    "Cannot do:",
    "Restrictions:",
    "Restrictions",
    "Knee restrictions",
    "Not allowed:",
    "- Avoid:",
  ]) {
    assertFlags(`${heading}\nRunning\njumping.`, broken, fine);
    assertFlags(`${heading}\r\n  Running\r\n  jumping`, broken, fine);
  }
  assertFlags("Restrictions:\nKnee: running\nno jumping", broken, fine);
  assertFlags("Restrictions:\nno running\njumping", broken, fine);
  assertFlags("Avoid:\nrunning until it is cleared\njumping", broken, fine);
  assertFlags("Avoid:\nrunning is not safe\njumping", ["Box jumps"], fine);
  assertFlags("Avoid:\nrunning\n- jumping", broken, fine);
  assertFlags("Do not:\nstart running\ndo jumps", broken, fine);
  assert.equal(cautioned("Avoid:\nsquats below parallel", ["Goblet squat"]).length, 1);
});

test("a list without bullets ends where the note turns to something else", () => {
  const names = ["Goblet squat", "Glute bridge"];
  for (const next of [
    "\nsquats\nglute bridges",
    "Home program:\nsquats\nglute bridges",
    "Home program: squats\nglute bridges",
    "Home program\nsquats\nglute bridges",
    "Prescribed exercises\nsquats\nglute bridges",
    "Allowed:\nsquats\nglute bridges",
    "Allowed: squats, glute bridges",
    "squats are fine\nglute bridges",
    "Do squats\nglute bridges",
    "Continue squats\nglute bridges",
    "squats 3x10\nglute bridges 2 sets",
    "squats daily\nglute bridges",
    "She enjoys squats\nglute bridges",
    "Can squat\nglute bridges",
    "- squats 3 x 10\n- glute bridges",
  ]) {
    assertFlags(`Avoid:\nrunning\n${next}`, ["Easy run"], names);
  }
  assertFlags("- Avoid:\nrunning\n- squats", ["Easy run"], names);
});

test("lines without bullets restrict nothing after a heading that leaves nothing restricted", () => {
  const names = ["Easy run", "Goblet squat"];
  for (const note of [
    "Restrictions:\nNone\nrunning\nsquats",
    "Restrictions:\nNo known restrictions\nrunning\nsquats",
    "Restrictions:\n\nrunning\nsquats",
    "Restrictions lifted:\nrunning\nsquats",
    "Restricted to:\nrunning\nsquats",
    "No need to avoid:\nrunning\nsquats",
    "Lunges not allowed\nrunning\nsquats",
    "Avoid heavy lifts\nrunning\nsquats",
  ]) {
    assertFlags(note, [], names);
  }
});

test("a line without a bullet doesn't cut off the bulleted list it introduces", () => {
  for (const intro of ["  My knee is sore", "  Home program:", "  None", "  impact\n"]) {
    assertFlags(`Avoid:\n${intro}\n- running`, ["Easy run"], ["Goblet squat"]);
  }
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
    "avoid:\n- ",
    "avoid:\nrun\n",
    "a\n",
    "avoid these ",
    "on the ",
    "e.g. ",
    "(",
    "(my knee ",
    "(a, ",
    "with a bad ",
    "as my ",
    ": ",
    "not cleared ",
    "should not ",
    "stay away from ",
    "squats are not allowed, ",
    "squats and ",
    "off limits ",
    "is not ",
    "still now ",
    " - ",
  ]) {
    const start = performance.now();
    flagged(`No ${words.repeat(3900 / words.length)}x`, ["Easy run"]);
    assert.ok(performance.now() - start < 2000, words);
  }
});

test("every way of saying a movement is off limits is read as a restriction", () => {
  for (const ban of [
    "shouldn't",
    "Shouldn\u2019t",
    "should not",
    "must not",
    "mustn't",
    "unable to",
    "not able to",
    "isn't able to",
    "not allowed to",
    "not supposed to",
    "not cleared to",
    "hasn't been cleared to",
    "No running, must not",
    "Unable to run and should not",
  ]) {
    assertFlags(`${ban} squat`, ["Goblet squat"], ["Glute bridge"]);
    assertFlags(`${ban} do squats, or lunges`, ["Goblet squat", "Walking lunges"], ["Leg press"]);
    assertFlags(`${ban} squat until cleared by surgeon`, ["Goblet squat"]);
  }
  for (const ban of ["Stay away from", "Keep away from", "Steer clear of", "Refrain from"]) {
    assertFlags(`${ban} lunges and jumping`, ["Walking lunges", "Box jumps"], ["Goblet squat"]);
    assertFlags(`${ban}:\n- lunges\n- jumping`, ["Walking lunges", "Box jumps"], ["Goblet squat"]);
  }
  assertFlags("Must not:\n- run\n- do jumps", ["Easy run", "Box jumps"], ["Goblet squat"]);
  assertFlags("Must not deadlift", ["Conventional deadlift"]);
  assertFlags("Avoid painful squats, lunges", ["Walking lunges"]);
  assertFlags("Shouldn't run so avoid jumping", ["Easy run", "Box jumps"]);
  assertFlags("Stay away from e.g. lunges", ["Walking lunges"]);
  assertFlags("Must not squat within 2 hours of OT", [], ["Goblet squat"]);
  assert.equal(cautioned("Unable to squat below parallel", ["Goblet squat"]).length, 1);
});

test("wordings that allow a movement still allow it", () => {
  const names = ["Barbell back squat", "Conventional deadlift", "Walking lunges", "Leg press"];
  for (const note of [
    "Squats are fine",
    "Cleared to deadlift",
    "Don't avoid squats",
    "Don't avoid back squats",
    "Don't stop back squats",
    "No need to avoid lunges",
    "No need to stay away from back squats, lunges",
    "Should not skip leg day",
    "Shouldn't skip the leg press or back squats",
    "Should not avoid back squats, lunges",
    "No reason she should not back squat",
    "Should not be afraid to back squat",
    "Should not worry about back squats, lunges",
    "Shouldn't have pain with squats, lunges",
    "Squats should not be painful",
    "Must not exceed RPE 7 on back squats, lunges",
    "If unable to back squat, do lunges",
  ]) {
    assertFlags(note, [], names);
    assert.deepEqual(cautioned(note, names), [], note);
  }
  assertFlags("No running, cleared to back squat", ["Easy run"], names);
  assertFlags("Unable to run, back squats are fine", ["Easy run"], names);
  assertFlags("The knee should not be bent", [], ["Bent-over row"]);
  assertFlags("Don't skip rope", ["Skip rope"]);
});

test("a movement is found by its other names", () => {
  assertFlags(
    "Avoid overhead pressing",
    [
      "Military Press",
      "Shoulder Press",
      "Seated dumbbell shoulder press",
      "Push press",
      "Arnold press",
      "OHP",
    ],
    ["Bench press", "Leg press", "Shoulder-width bench press", "Shoulder press-up", "Shoulder tap"],
  );
  assertFlags(
    "No running",
    ["Jogging", "Sprints", "Treadmill jog", "Hill sprints"],
    ["Bike sprints", "Rowing sprints", "Runner's lunge", "Sprinter sit-up", "Brisk walk"],
  );
  assertFlags("No deadlifts", ["RDL", "Single-leg RDLs"], ["Hurdle step"]);
  assertFlags("Avoid RDLs", ["Romanian deadlift", "RDL"], ["Conventional deadlift"]);
  assertFlags("No military press", ["Overhead press", "Shoulder press"], ["Bench press"]);
  assertFlags("No jogging", ["Easy run", "Jog"], ["Brisk walk"]);
  assert.equal(cautioned("No running on concrete", ["Treadmill jog"]).length, 1);
});

test("a restriction on one kind of a movement leaves the others", () => {
  assertFlags("No sprints", ["Sprints"], ["Easy run", "Jogging"]);
  assertFlags("No push press", ["Push press"], ["Overhead press", "Push-up"]);
});

/** What a restriction makes of an exercise whose name shows nothing and whose notes say this. */
function readNotes(injuries: string, notes: string): "problem" | "caution" | "nothing" {
  const { value, problems, unsafe } = checkWorkout(
    {
      ...WORKOUT,
      warmup: [],
      cooldown: [],
      cautions: [],
      exercises: [{ name: "Leg circuit", sets: 1, reps: "10", intensity: "RPE 5", notes }],
    },
    { trainingDay: true, profile: profile({ injuries }) },
  );
  assert.equal(unsafe, problems.length > 0, notes);
  if (problems.length) {
    assert.match(problems.join(), /breaks clinician\/injury restriction .*notes of "Leg circuit"/);
    return "problem";
  }
  return value?.cautions.length ? "caution" : "nothing";
}

test("a movement an exercise's notes have the person do is a problem", () => {
  for (const [restriction, notes] of [
    ["No squats", "Alternate barbell back squats and box jumps"],
    ["Avoid jumping", "Alternate barbell back squats and box jumps"],
    ["No squats", "Squats, bridges, planks; 3 rounds"],
    ["No squats", "Do 10 slow squats"],
    ["No squats", "No rest, squats and bridges back to back"],
    ["No squats", "Avoid jumping but do squats"],
    ["No squats", "Instead of lunges, do squats"],
    ["No squats", "No jumping today. Superset with goblet squats."],
    ["No running", "Finish with a 5-minute jog"],
    ["No deadlifts", "Alternate with RDLs"],
    ["No overhead pressing", "Superset with a light shoulder press"],
    ["No pressing", "Alternate presses and rows"],
  ] as const) {
    assert.equal(readNotes(restriction, notes), "problem", notes);
  }
});

test("notes that name a movement to leave it out or compare raise nothing", () => {
  for (const notes of [
    "No squatting today",
    "No jumping, lunging or squatting",
    "Keep the hips level (no squats)",
    "Do not do any squats",
    "You shouldn't squat today",
    "Not cleared for squats yet",
    "Instead of squats",
    "Do these instead of your usual heavy squats",
    "Rather than squats, do this slowly",
    "Replaces back squats while the knee settles",
    "Easier on the knee than squats",
    "Like a squat, but seated",
    "Squats are out today",
    "Squat-free session",
    "Set the pins in the squat rack",
    "Skip the squats",
  ]) {
    assert.equal(readNotes("No squats", notes), "nothing", notes);
  }
  assert.equal(readNotes("Avoid jumping", "Low impact: avoid jumping"), "nothing");
  assert.equal(readNotes("No running", "Walk instead of running"), "nothing");
});

test("words in notes that aren't the movement raise nothing", () => {
  for (const [restriction, notes] of [
    ["No pressing", "Press through your heels"],
    ["No heavy lifting", "Lift 3 seconds, lower 3 seconds"],
    ["No heavy lifting", "Add load when it feels easy"],
    ["No hopping", "Hopefully this feels easy"],
    ["No running", "Runner's lunge, 30 seconds a side"],
    ["Avoid jumping", "Jump to 10 kg next week"],
    ["No front squats", "Front plank, then goblet squats"],
    ["Do not let the knee travel past the toes", "Keep the knee over the toes for 3 seconds"],
  ] as const) {
    assert.equal(readNotes(restriction, notes), "nothing", notes);
  }
});

test("notes that mention a movement in an unclear way add one caution", () => {
  for (const notes of [
    "Don't rush the squats",
    "Don't skip the squats",
    "No more than 10 squats",
    "Prepares you for squats later",
    "Avoid rounding your back, squats or bridges",
  ]) {
    assert.equal(readNotes("No squats", notes), "caution", notes);
  }
  assert.equal(readNotes("No squats below parallel", "Do 10 squats"), "caution");
});

test("long exercise notes are read quickly, whatever they repeat", () => {
  for (const words of ["no , or ", "do ", "squat ", "jog ", "press the ", "shoulder dumbbell "]) {
    const start = performance.now();
    readNotes("No squats or jogging", words.repeat(8000 / words.length));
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
