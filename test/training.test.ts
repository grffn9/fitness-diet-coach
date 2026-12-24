import assert from "node:assert/strict";
import { test } from "node:test";
import {
  availableEquipment,
  checkWorkoutSafety,
  chooseSplit,
  medicalFlags,
  needsClearance,
  nextSessionType,
  recoveryFlags,
  splitById,
  workoutGuardrails,
} from "../src/training.ts";
import { profile, WORKOUT } from "./helpers.ts";

test("the split follows training days and experience", () => {
  assert.equal(chooseSplit(profile({ trainingDays: [1, 3, 5] })).id, "full_body");
  assert.equal(chooseSplit(profile({ trainingDays: [1, 2, 4, 5] })).id, "upper_lower");
  assert.equal(chooseSplit(profile({ trainingDays: [1, 2, 3, 5, 6] })).id, "ppl_upper_lower");
  assert.equal(chooseSplit(profile({ trainingDays: [1, 2, 3, 4, 5, 6] })).id, "ppl_x2");
  assert.equal(
    chooseSplit(profile({ trainingDays: [1, 2, 3, 4, 5, 6], experience: "beginner" })).id,
    "upper_lower",
  );
  assert.equal(chooseSplit(profile({ trainingDays: [1, 3, 5], experience: "advanced" })).id, "ppl");
  assert.equal(chooseSplit(profile({ goal: "endurance" })).id, "full_body_conditioning");
});

test("a chosen split wins, unless a condition needs a clinician's go-ahead", () => {
  assert.equal(chooseSplit(profile({ preferredSplit: "ppl" })).id, "ppl");
  const heart = profile({ preferredSplit: "ppl_x2", conditions: ["heart_condition"] });
  assert.equal(needsClearance(heart), true);
  assert.equal(chooseSplit(heart).id, "full_body");
  const cleared = profile({
    preferredSplit: "ppl_x2",
    conditions: ["heart_condition"],
    doctorCleared: true,
  });
  assert.equal(chooseSplit(cleared).id, "ppl_x2");
});

test("medical flags come from conditions and free-text records", () => {
  const p = profile({
    conditions: ["type2_diabetes"],
    injuries: "Left knee ACL reconstruction 2023",
    medicalNotes: "History of lumbar disc herniation. BP 150/95, hypertension stage 2.",
  });
  assert.deepEqual(medicalFlags(p), ["diabetes", "hypertension", "knee", "lower_back"]);
  assert.ok(medicalFlags(profile({ age: 70 })).includes("older_adult"));
});

test("the rotation advances past done sessions but repeats a skipped one", () => {
  const ppl = splitById("ppl", "");
  assert.equal(nextSessionType(ppl, []), "push");
  assert.equal(
    nextSessionType(ppl, [
      { date: "2026-11-23", sessionType: "push", status: "done" },
      { date: "2026-11-25", sessionType: "pull", status: undefined },
    ]),
    "legs",
  );
  assert.equal(
    nextSessionType(ppl, [
      { date: "2026-11-23", sessionType: "push", status: "done" },
      { date: "2026-11-25", sessionType: "pull", status: "skipped" },
    ]),
    "pull",
  );
});

test("recovery flags catch pain, hard sessions and poor sleep", () => {
  const flags = recoveryFlags(
    [
      { date: "2026-11-24", rpe: 9, sleepHours: 5 },
      { date: "2026-11-25", rpe: 9.5, sleepHours: 5.5 },
      { date: "2026-11-26", rpe: 7, pain: "right shoulder pinch", soreness: 3, sleepHours: 5 },
    ],
    "2026-11-26",
  );
  assert.ok(flags.includes("reported_pain: right shoulder pinch"));
  assert.ok(flags.includes("severe_soreness"));
  assert.ok(flags.some((f) => f.startsWith("deload")));
  assert.ok(flags.some((f) => f.startsWith("low_sleep")));
});

test("medicalFlags includes active OT/PT enrollment and condition/restriction flags", () => {
  const p = profile({
    otPt: {
      enrolled: true,
      condition: "Right shoulder rotator cuff tendinitis",
      recommendedExercises: "band external rotations, scapular wall slides",
      clinicianRestrictions: "No overhead pressing",
    },
  });
  const flags = medicalFlags(p);
  assert.ok(flags.includes("ot_pt"));
  assert.ok(flags.includes("shoulder"));
});

test("availableEquipment adapts to gym vs. home location and equipment notes", () => {
  const homeDb = availableEquipment(
    profile({
      trainingLocation: "home",
      equipment: "dumbbells",
      homeEquipment: "adjustable dumbbells, resistance bands",
    }),
  );
  assert.equal(homeDb.disallowed.has("barbell"), true);
  assert.equal(homeDb.disallowed.has("cable"), true);
  assert.equal(homeDb.disallowed.has("machine"), true);
  assert.equal(homeDb.disallowed.has("dumbbell"), false);
  assert.equal(homeDb.disallowed.has("band"), false);

  const homeFull = availableEquipment(
    profile({ trainingLocation: "home", equipment: "full_gym", homeEquipment: "squat rack" }),
  );
  assert.deepEqual([...homeFull.disallowed].sort(), ["band", "cable", "dumbbell", "machine"]);

  const bodyweightWithNotes = availableEquipment(
    profile({
      trainingLocation: "home",
      equipment: "bodyweight",
      homeEquipment: "resistance bands, pair of dumbbells, kettlebells",
    }),
  );
  assert.equal(bodyweightWithNotes.disallowed.has("band"), false);
  assert.equal(bodyweightWithNotes.disallowed.has("dumbbell"), false);
  assert.equal(bodyweightWithNotes.disallowed.has("barbell"), true);
  assert.equal(bodyweightWithNotes.disallowed.has("cable"), true);
  assert.equal(bodyweightWithNotes.disallowed.has("machine"), true);
});

test("a full gym at home means only the listed home equipment, bodyweight when none is", () => {
  const unavailable = (homeEquipment: string, trainingLocation = "home") =>
    [
      ...availableEquipment(
        profile({
          trainingLocation,
          equipment: "full_gym",
          homeEquipment,
          gymEquipment: "squat racks, cable machines",
        }),
      ).disallowed,
    ].sort();
  const all = ["band", "barbell", "cable", "dumbbell", "machine"];
  assert.deepEqual(unavailable("  "), all);
  assert.deepEqual(unavailable("yoga mat, pull-up bar"), all);
  assert.deepEqual(unavailable("kettlebells, bands"), ["barbell", "cable", "machine"]);
  // Other names for the same kit count too.
  assert.deepEqual(unavailable("Olympic bar and plates, hand weights, functional trainer"), [
    "band",
    "machine",
  ]);
  // A gym, or a location with both, still has everything.
  assert.deepEqual(unavailable("", "gym"), []);
  assert.deepEqual(unavailable("dumbbells", "both"), []);
});

test("a listed Smith machine or leg curl can be planned with at home", () => {
  const problems = (homeEquipment: string, name: string) =>
    checkWorkoutSafety(
      profile({ trainingLocation: "home", equipment: "full_gym", homeEquipment }),
      {
        ...WORKOUT,
        exercises: [{ name, sets: 3, reps: "10", rest: "90 s", intensity: "RPE 7", notes: "" }],
      },
      { trainingDay: true, flags: [], recent: [] },
    ).filter((p) => p.includes("which is unavailable"));
  assert.deepEqual(problems("Smith machine", "Smith machine squat"), []);
  assert.deepEqual(problems("leg curl", "Lying leg curl"), []);
  assert.deepEqual(problems("", "Push-up"), []);
  assert.equal(problems("", "Barbell back squat").length, 1);
});

test("workoutGuardrails enforces clearance holds, deloads, and progression bounds", () => {
  const clearance = workoutGuardrails(
    profile({ conditions: ["heart_condition"], doctorCleared: false }),
    ["heart_condition", "needs_clearance"],
    [],
  );
  assert.equal(clearance.clearanceHold, true);
  assert.equal(clearance.maxRpe, 6);
  assert.equal(clearance.maxSetsPerExercise, 3);

  const deload = workoutGuardrails(
    profile({ sessionMinutes: 60 }),
    ["deload: two or more of the last three sessions at RPE 9+"],
    [],
  );
  assert.equal(deload.deload, true);
  assert.equal(deload.maxRpe, 7);
  assert.equal(deload.maxSetsPerExercise, 3);
  assert.ok(deload.maxTotalSets <= 12);

  const progression = workoutGuardrails(
    profile(),
    [],
    [
      {
        date: "2026-11-28",
        plan: {
          date: "2026-11-28",
          createdAt: "2026-11-28T00:00:00.000Z",
          split: splitById("full_body", ""),
          flags: [],
          workout: {
            ...WORKOUT,
            exercises: [
              {
                name: "Bench press",
                sets: 3,
                reps: "8",
                rest: "2 min",
                intensity: "60 kg",
                notes: "",
              },
            ],
          },
          meals: {
            targets: { calories: 2000, proteinG: 150, carbsG: 200, fatG: 60, why: [] },
            meals: [],
            hydration: "",
            groceryList: [],
            rationale: "",
            warnings: [],
          },
          models: { exercise: "fake", diet: "fake" },
        },
        checkIn: { date: "2026-11-28", workout: "done", rpe: 7 },
      },
    ],
  );
  assert.equal(progression.holdOrReduce, false);
  assert.deepEqual(progression.recentLoads.get("bench press"), { value: 60, unit: "kg", sets: 3 });
});

test("checkWorkoutSafety validates OT/PT, restrictions, equipment, time, and guardrails", () => {
  const p = profile({
    trainingLocation: "home",
    equipment: "dumbbells",
    sessionMinutes: 30,
    otPt: {
      enrolled: true,
      condition: "shoulder impingement",
      recommendedExercises: "band external rotations, scapular wall slides",
      clinicianRestrictions: "No overhead pressing",
    },
  });
  const bad = checkWorkoutSafety(
    p,
    {
      ...WORKOUT,
      durationMinutes: 45,
      exercises: [
        {
          name: "Barbell overhead press",
          sets: 4,
          reps: "8",
          rest: "2 min",
          intensity: "RPE 8",
          notes: "",
        },
      ],
    },
    { trainingDay: true, flags: ["ot_pt", "shoulder"], recent: [] },
  );
  assert.ok(bad.some((m) => m.includes("exceeds available workout time")));
  assert.ok(bad.some((m) => m.includes("requires barbell")));
  assert.ok(bad.some((m) => m.includes("clinician/injury restriction")));

  const good = checkWorkoutSafety(
    p,
    {
      ...WORKOUT,
      durationMinutes: 25,
      warmup: ["Band external rotations", "Scapular wall slides"],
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
    },
    { trainingDay: true, flags: ["ot_pt", "shoulder"], recent: [] },
  );
  assert.deepEqual(good, []);
});

test("checkWorkoutSafety allows plural equipment notes, dosage OT/PT notes, and catches warmup/cooldown restrictions", () => {
  const p = profile({
    trainingLocation: "home",
    equipment: "bodyweight",
    homeEquipment: "resistance bands, pair of dumbbells",
    sessionMinutes: 40,
    otPt: {
      enrolled: true,
      condition: "hip and neck rehab",
      recommendedExercises: "Clamshells 3x10, Chin tucks 2 sets of 10 reps",
      clinicianRestrictions: "No overhead pressing",
    },
  });

  const valid = checkWorkoutSafety(
    p,
    {
      ...WORKOUT,
      durationMinutes: 35,
      warmup: ["Clamshells", "Chin tucks"],
      exercises: [
        {
          name: "Dumbbell goblet squat",
          sets: 3,
          reps: "10",
          rest: "90s",
          intensity: "RPE 7",
          notes: "",
        },
        {
          name: "Resistance band row",
          sets: 3,
          reps: "12",
          rest: "60s",
          intensity: "RPE 7",
          notes: "",
        },
      ],
    },
    { trainingDay: true, flags: ["ot_pt"], recent: [] },
  );
  assert.deepEqual(valid, []);

  const restrictedInWarmupCooldown = checkWorkoutSafety(
    p,
    {
      ...WORKOUT,
      durationMinutes: 30,
      warmup: ["Clamshells", "Chin tucks", "Overhead press warm-up"],
      exercises: [
        {
          name: "Dumbbell goblet squat",
          sets: 3,
          reps: "10",
          rest: "90s",
          intensity: "RPE 7",
          notes: "",
        },
      ],
      cooldown: ["Jumping jacks cooldown"],
    },
    { trainingDay: true, flags: ["ot_pt", "knee"], recent: [] },
  );
  assert.ok(restrictedInWarmupCooldown.some((m) => m.includes("clinician/injury restriction")));
  assert.ok(restrictedInWarmupCooldown.some((m) => m.includes("knee restriction")));
});

test("every active PT and OT program shapes the workout, and past programs do not", () => {
  const p = profile({
    trainingLocation: "gym",
    equipment: "full_gym",
    sessionMinutes: 60,
    therapies: [
      {
        kind: "pt",
        condition: "Left knee patellar tendinopathy",
        recommendedExercises: "Spanish squats",
        clinicianRestrictions: "No box jumps",
      },
      {
        kind: "ot",
        condition: "Right wrist fracture recovery",
        recommendedExercises: "Putty grip squeezes",
        clinicianRestrictions: "Avoid farmer carries",
      },
      {
        kind: "pt",
        active: false,
        condition: "Old ankle sprain",
        recommendedExercises: "Calf raises",
        clinicianRestrictions: "No running",
      },
    ],
  });
  const flags = medicalFlags(p);
  assert.ok(flags.includes("ot_pt"));
  assert.ok(flags.includes("knee"));
  assert.ok(flags.includes("elbow_wrist"));
  assert.equal(flags.includes("ankle"), false);

  const ctx = { trainingDay: true, flags, recent: [] };
  const lift = { sets: 3, reps: "8", rest: "90s", intensity: "RPE 7", notes: "" };
  const bad = checkWorkoutSafety(
    p,
    {
      ...WORKOUT,
      durationMinutes: 50,
      warmup: ["Treadmill running"],
      exercises: [
        { ...lift, name: "Box jumps" },
        { ...lift, name: "Farmer carries" },
      ],
    },
    ctx,
  );
  assert.ok(bad.some((m) => m.includes('("box jumps")')));
  assert.ok(bad.some((m) => m.includes('("farmer carries")')));
  // The past ankle program asks for nothing and forbids nothing.
  assert.equal(
    bad.some((m) => /calf raises|running/i.test(m)),
    false,
  );

  const good = checkWorkoutSafety(
    p,
    {
      ...WORKOUT,
      durationMinutes: 50,
      warmup: ["Spanish squats", "Putty grip squeezes"],
      exercises: [{ ...lift, name: "Seated leg curl" }],
    },
    ctx,
  );
  assert.deepEqual(good, []);
});

test("checkWorkoutSafety leaves which therapy exercises are due to the model and skips timing restrictions", () => {
  const p = profile({
    trainingLocation: "home",
    equipment: "bodyweight",
    sessionMinutes: 60,
    therapies: [
      {
        kind: "pt",
        condition: "Lower back rehab",
        recommendedExercises:
          "Program (rest are for back, program time is 1 hour):\nBird Dog on Mat — 2x10reps\nDead Hang (Body Weight) — 3x10reps",
        clinicianRestrictions: "",
      },
      {
        kind: "ot",
        condition: "Hand surgery recovery",
        recommendedExercises: "# Schedule\n## Mirror work (every time)\nHand rub with towel",
        clinicianRestrictions: "Do not work out in a similar time period to completing OT",
      },
    ],
  });
  const problems = checkWorkoutSafety(
    p,
    {
      ...WORKOUT,
      durationMinutes: 40,
      warmup: ["Bird dog on a mat, 2x10"],
      exercises: [
        { name: "Glute bridge", sets: 3, reps: "10", rest: "60s", intensity: "RPE 6", notes: "" },
      ],
      cooldown: ["Do the hand rub with a towel later, at a separate time from this workout"],
    },
    { trainingDay: true, flags: [], recent: [] },
  );
  // The hang is missing, but whether it is due today (or optional) is for the model to read in the note.
  assert.deepEqual(problems, []);
});
