import assert from "node:assert/strict";
import { test } from "node:test";
import {
  availableEquipment,
  checkWorkoutSafety,
  chooseSplit,
  FLAG_RULES,
  medicalFlags,
  needsClearance,
  needsClearanceForVigorous,
  nextSessionType,
  type RecentSession,
  recoveryFlags,
  splitById,
  workoutGuardrails,
} from "../src/training.ts";
import { CONDITIONS, type DayPlan } from "../src/types.ts";
import { exercisePrompt } from "../src/agents.ts";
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

test("words that only start like a condition set no flag", () => {
  const unrelated = [
    "omeprazole for heartburn",
    "Heart-burn after coffee",
    "Heartbroken since the divorce",
    "Discontinued ibuprofen",
    "Some discomfort after long runs",
    "Discharged from urgent care, discussed diet, discovered a nut allergy",
    "Skin discoloration, discolored nails",
    "Trouble with discipline; disclosed everything; disconnected from the clinic app",
    "Background in dance, keeps a backup inhaler and a back-up EpiPen",
    "Operational stress at work",
    "Signed the HIPAA (HIPPA) form",
    "Seen by Dr. McLean and Dr. McLeod",
    "Cardio three times a week, cardiovascular fitness is good",
    "Tested negative for coronavirus",
    "In a clinical trial for eczema",
    "BP is normal",
    "No high bpm intervals",
    "Rice and kidney beans most days, steak and kidney pie on Sundays",
    "Kidney stones in 2019, a kidney-stone diet sheet",
    "Passed a stone in my left kidney; nephrolithiasis",
    "Kidney infection last winter",
    "Kidney function normal. Renal panel: within normal limits. Kidneys are fine",
    "Normal kidney function, eGFR 95, eGFR >60",
    "No known kidney disease, no history of CKD",
    "No liver, lung or kidney disease; no neuropathy or nephropathy",
    "Family history of kidney disease",
    "Adrenal labs in May",
  ];
  for (const medicalNotes of unrelated) {
    const p = profile({ medicalNotes });
    assert.deepEqual(medicalFlags(p), [], medicalNotes);
    assert.equal(needsClearance(p), false, medicalNotes);
  }
  assert.deepEqual(medicalFlags(profile({ medications: "omeprazole for heartburn" })), []);
});

test("real mentions still set their flag, however they are written", () => {
  const mentions: Record<string, string[]> = {
    heart_condition: [
      "heart disease",
      "Heart attack in 2019",
      "irregular heartbeat",
      "congestive heart failure, and heartburn",
      "heart burns when I climb stairs",
      "cardiac arrhythmia",
      "cardiomyopathy",
      "myocardial infarction",
      "myocarditis in 2021",
      "atrial fibrillation",
      "AFib",
      "a-fib since 2020",
      "pacemaker",
      "implanted defibrillator",
      "coronary artery disease",
      "cardiovascular disease",
      "cardiovascular problems",
      "sees a cardiologist",
      "tachycardia",
      "aortic stenosis",
    ],
    lower_back: [
      "disc herniation",
      "herniated disc",
      "two bulging discs",
      "L5 discectomy",
      "discogenic pain",
      "discitis",
      "discopathy",
      "disc replacement",
      "Discontinued ibuprofen for a slipped disc",
      "discomfort in my back",
      "backache",
      "backpain",
      "spinal stenosis",
      "bulging disk",
      "slipped disks",
      "scoliosis",
      "spondylolisthesis",
    ],
    hypertension: [
      "high BP",
      "high-BP meds",
      "high blood-pressure",
      "elevated blood pressure",
      "BP is high",
      "blood pressure runs high",
      "hypertensive",
    ],
    diabetes: ["prediabetes", "pre-diabetes", "prediabetic"],
    elbow_wrist: ["tendinopathy", "tendonopathy", "tendinosis", "tendonitis"],
    arthritis: ["arthritis in both hands", "osteoarthritis", "arthritic fingers"],
    recent_surgery: ["operation on my foot", "two operations last year", "gallbladder surgery"],
    hip: ["hip pain", "both hips ache", "hip-flexor strain"],
    knee: ["MCL sprain", "ACLR last spring", "torn ACL/MCL"],
  };
  for (const [flag, phrases] of Object.entries(mentions)) {
    for (const injuries of phrases) {
      assert.deepEqual(medicalFlags(profile({ injuries })), [flag], injuries);
    }
  }
});

test("kidney disease sets a flag however it is written, and doesn't hold training", () => {
  const phrases = [
    "stage 4 chronic kidney disease, nephrologist limits protein to 48 g/day",
    "CKD",
    "CKD3b",
    "ESRD",
    "chronic renal insufficiency",
    "kidney failure",
    "kidneys only work at 30%",
    "reduced kidney function",
    "kidney function is not good",
    "below normal kidney function",
    "no kidney function left",
    "liver and kidney problems",
    "polycystic kidneys",
    "kidney transplant in 2020",
    "kidney stones and stage 3 kidney disease",
    "diabetic nephropathy",
    "lupus nephritis",
    "glomerulonephritis",
    "sees a nephrologist",
    "on dialysis three times a week",
    "haemodialysis",
    "eGFR 28",
    "eGFR: 45 mL/min",
    "eGFR <60",
    "No alcohol. CKD stage 3",
  ];
  for (const phrase of phrases) {
    for (const field of ["injuries", "medications", "medicalNotes"]) {
      const p = profile({ [field]: phrase });
      assert.ok(medicalFlags(p).includes("kidney_disease"), `${phrase} in ${field}`);
      assert.equal(needsClearance(p), false, phrase);
    }
  }
  assert.deepEqual(medicalFlags(profile({ conditions: ["kidney_disease"] })), ["kidney_disease"]);
});

test("a long medical record is still read for kidney disease quickly", () => {
  const filler = "no known history of or no salt or ".repeat(550);
  const started = performance.now();
  const flags = medicalFlags(profile({ medicalNotes: `${filler}; kidney failure` }));
  assert.ok(flags.includes("kidney_disease"));
  assert.ok(performance.now() - started < 1000);
});

test("a heart condition typed in any medical field holds training until a clinician clears it", () => {
  const phrases = [
    "cardiomyopathy",
    "myocardial infarction",
    "atrial fibrillation",
    "pacemaker",
    "coronary artery disease",
  ];
  for (const phrase of phrases) {
    for (const field of ["injuries", "medications", "medicalNotes"]) {
      const typed = { [field]: phrase };
      assert.equal(needsClearance(profile(typed)), true, `${phrase} in ${field}`);
      assert.equal(needsClearance(profile({ ...typed, doctorCleared: true })), false, phrase);
      const guardrails = workoutGuardrails(profile(typed), medicalFlags(profile(typed)), []);
      assert.equal(guardrails.maxRpe, 6, `${phrase} in ${field}`);
    }
  }
});

test("more wordings of a serious condition set their flag and hold training", () => {
  const mentions: Record<string, string[]> = {
    heart_condition: [
      "chest pain on exertion",
      "Chest pains when climbing stairs",
      "pain in my chest",
      "chest tightness when I walk uphill",
      "stent",
      "two stents placed in 2020",
      "MI last year",
      "MI 2019",
      "had an MI",
      "had an mi",
      "recovering from MI",
      "Admitted in March, MI confirmed",
      "coronary spasm resulting in MI",
      "treated in Novi, MI last year",
      "Discharged from Mercy Hospital, MI",
      "NSTEMI",
      "CHF",
      "chf, stage 2",
    ],
    pregnancy: [
      "expecting a baby",
      "We are expecting our second child in May",
      "My wife and I are expecting a baby",
      "I'm expecting",
      "I’m expecting, due in June",
      "Expecting twins",
      "20 weeks along",
      "I am 20 weeks along with a girl",
      "Stopped marathon training, 20 weeks along",
      "20 weeks along, on a gluten-free diet",
      "20 weeks along and need a training plan",
      "expecting a baby to arrive in May",
      "expecting in March",
      "24 weeks gestation",
      "second trimester",
    ],
    recent_surgery: [
      "c-section 3 weeks ago",
      "C section in May",
      "caesarean",
      "Cesarean delivery last month",
    ],
    concussion: ["TBI", "tbi in 2022", "traumatic brain injury", "head injury last month"],
    postpartum: [
      "postpartum 3 weeks",
      "3 weeks post-partum",
      "postnatal, 2 months",
      "gave birth 3 weeks ago",
    ],
    stroke_or_aneurysm: [
      "stroke",
      "Had a stroke in 2021",
      "two strokes",
      "mini-stroke",
      "poststroke weakness",
      "left side stroke",
      "stroke permanently weakened my arm",
      "TIA in 2023",
      "CVA with left-sided weakness",
      "brain aneurysm",
      "aneurysms found on a scan",
      "subarachnoid haemorrhage",
    ],
    seizure_or_fainting: [
      "seizures",
      "seizure last month",
      "epilepsy",
      "epileptic",
      "fainting",
      "fainted twice this year",
      "I faint when I stand up",
      "feeling faint after meals",
      "vasovagal syncope",
      "passed out in the shower",
      "loss of consciousness",
    ],
  };
  for (const [flag, phrases] of Object.entries(mentions)) {
    assert.ok(FLAG_RULES[flag], flag);
    for (const phrase of phrases) {
      for (const field of ["injuries", "medications", "medicalNotes"]) {
        const p = profile({ [field]: phrase });
        assert.deepEqual(medicalFlags(p), [flag], `${phrase} in ${field}`);
        assert.equal(needsClearance(p), true, phrase);
        assert.equal(workoutGuardrails(p, medicalFlags(p), []).maxRpe, 6, phrase);
        assert.equal(needsClearance(profile({ [field]: phrase, doctorCleared: true })), false);
      }
    }
  }
});

test("words that only look like those wordings set no flag", () => {
  const unrelated = [
    "Lives in Detroit, MI",
    "Clinic at 5 Elm St, Novi, MI 48375",
    "Ann Arbor MI",
    "My doctor is in MI",
    "Moved to MI in 2020",
    "Physio is in Novi, MI",
    "Physio is in Traverse City, MI.",
    "Ran 5 mi last week",
    "Consistent sleep, persistent cough, non-existent appetite",
    "ureteral stent removed",
    "stent in my ureter",
    "Chest press and chest flyes",
    "Tight chest muscles",
    "Expecting good results",
    "Expecting a delivery on Friday",
    "Expecting to see my child at the gym",
    "Expecting my child to sleep through soon",
    "My wife is expecting a baby",
    "Set realistic expectations",
    "20 weeks of training",
    "Ran a 20 week training plan",
    "8 weeks along in my program",
    "Marathon training is 8 weeks along",
    "20 weeks alongside a coach",
    "2 years postpartum",
    "Gave birth in 2010",
    "Gave birth in 2015, sore throat 3 weeks ago",
    "postpone sessions",
    "Vitamin C deficiency",
    "Heat stroke in 2018",
    "heatstroke",
    "Swims breast stroke and breaststroke",
    "Rowing stroke rate of 24",
    "Improving my stroke in rowing",
    "24 strokes per minute",
    "Butterfly stroke twice a week",
    "Tia is my coach",
    "A faint scar on my arm",
    "Syncopated drumming",
    "Passed out flyers at the gym",
    "My calf seized up",
    "Headaches from a head cold",
  ];
  for (const medicalNotes of unrelated) {
    const p = profile({ medicalNotes });
    assert.deepEqual(medicalFlags(p), [], medicalNotes);
    assert.equal(needsClearance(p), false, medicalNotes);
  }
});

test("a clearly denied pregnancy sets no flag", () => {
  const denials = [
    "not pregnant",
    "Not pregnant.",
    "I'm not currently pregnant",
    "I’m not pregnant right now, just tired",
    "not pregnant or breastfeeding",
    "Not breastfeeding or pregnant",
    "not pregnant but trying",
    "she isn't pregnant",
    "She isn’t pregnant",
    "no pregnancy",
    "No current pregnancy, no allergies",
    "No medications or pregnancy",
    "No pregnancy or allergies",
    "never been pregnant",
    "I have never been pregnant.",
    "denies pregnancy",
    "Denies being pregnant",
    "pregnancy: no",
    "Sleep: fine\r\nPregnancy: No\r\nSmoker: no",
    "- Pregnant: no",
    "Are you pregnant? No",
    "Pregnant or breastfeeding: no",
    "Pregnancy - no",
    "Pregnancy: n/a",
    "pregnancy test negative",
    "Pregnancy test was negative today",
    "negative pregnancy test",
    "not expecting a baby",
    "I'm not expecting",
    "We're not expecting a baby right now",
    "Not pregnant. Pregnancy test negative.",
  ];
  for (const medicalNotes of denials) {
    assert.deepEqual(medicalFlags(profile({ medicalNotes })), [], medicalNotes);
    const ticked = profile({ medicalNotes, conditions: ["pregnancy"] });
    assert.deepEqual(medicalFlags(ticked), ["pregnancy"], medicalNotes);
    const elsewhere = profile({ medicalNotes, injuries: "20 weeks pregnant" });
    assert.deepEqual(medicalFlags(elsewhere), ["pregnancy"], medicalNotes);
  }
  const birth = profile({ medicalNotes: "Not pregnant, gave birth 3 weeks ago" });
  assert.deepEqual(medicalFlags(birth), ["postpartum"]);
});

test("a pregnancy still counts beside a no about something else, or when it's unclear", () => {
  const mentions = [
    "pregnant, no complications",
    "no allergies, pregnant",
    "not diabetic but pregnant",
    "pregnant, not cleared for exercise",
    "I'm pregnant and not sleeping",
    "no longer nauseous, 20 weeks pregnant",
    "not only pregnant but anemic",
    "not just pregnant, also anemic",
    "not sure if I'm pregnant",
    "might be pregnant",
    "was not pregnant in May, now pregnant",
    "was not pregnant in May, now I am",
    "wasn't pregnant at my last visit",
    "not pregnant last month, now 8 weeks",
    "No medications. Pregnant.",
    "not pregnant with twins, just one",
    "no pregnancy complications",
    "no pregnancy issues so far",
    "no pregnancy-related pain",
    "no pregnancy or birth complications",
    "No pregnancy, labor or birth complications",
    "denies pregnancy complications",
    "Pregnancy: no complications",
    "Pregnant: not cleared for running",
    "First pregnancy: no",
    "Problems in pregnancy: no",
    "Pregnancy no. 2",
    "Pregnancy: no 2",
    "Diabetes: no\nPregnant",
    "Diabetes: no pregnant",
    "Diabetes: no pregnancy: yes",
    "not pregnant?",
    "not pregnant, but I might be",
    "not pregnant, period is two weeks late",
    "I hope I'm not pregnant",
    "not sure, probably not pregnant",
    "My weight when not pregnant is 60 kg",
    "60 kg when I'm not pregnant",
    "My sister isn't pregnant but I am",
    "never been pregnant before",
    "never been pregnant until now",
    "never been pregnant, now 12 weeks",
    "no longer pregnant",
    "not pregnant, 20 weeks along",
    "not pregnant, I am due in May",
    "Pregnancy test negative in May",
    "Pregnancy test negative, second test positive",
    "Home test positive, pregnancy test negative",
    "false negative pregnancy test",
    "not expecting the baby until June",
    "not expecting a baby until June",
    "not expecting twins, expecting a baby",
  ];
  for (const medicalNotes of mentions) {
    const flags = medicalFlags(profile({ medicalNotes }));
    assert.ok(flags.includes("pregnancy"), medicalNotes);
  }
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

test("the endurance split alternates full body A and B between conditioning days", () => {
  const split = splitById("full_body_conditioning", "");
  const sessions: RecentSession[] = [];
  for (let n = 0; n < 12; n++) {
    const date = `2026-11-${String(n + 1).padStart(2, "0")}`;
    sessions.push({ date, sessionType: nextSessionType(split, sessions), status: "done" });
  }
  const cycle = ["full_body_a", "conditioning", "full_body_b", "conditioning"];
  assert.deepEqual(
    sessions.map((s) => s.sessionType),
    [...cycle, ...cycle, ...cycle],
  );
});

test("a skipped session in the endurance split comes back before the rotation moves on", () => {
  const split = splitById("full_body_conditioning", "");
  const next = (...days: [string, RecentSession["status"]][]) =>
    nextSessionType(
      split,
      days.map(([sessionType, status], n) => ({ date: `2026-11-0${n + 1}`, sessionType, status })),
    );
  const throughB: [string, RecentSession["status"]][] = [
    ["full_body_a", "done"],
    ["conditioning", undefined],
    ["full_body_b", "done"],
  ];
  assert.equal(next(...throughB, ["conditioning", "skipped"]), "conditioning");
  assert.equal(
    next(...throughB, ["conditioning", "skipped"], ["conditioning", "done"]),
    "full_body_a",
  );
  assert.equal(
    next(...throughB, ["conditioning", "done"], ["full_body_a", "skipped"]),
    "full_body_a",
  );
  // The skip was reported after the next conditioning day was already planned.
  assert.equal(
    next(
      ...throughB,
      ["conditioning", "done"],
      ["full_body_a", "skipped"],
      ["conditioning", "done"],
    ),
    "full_body_a",
  );
});

test("a conditioning day with no known session before it leads to full body B", () => {
  const split = splitById("full_body_conditioning", "");
  const conditioning = { date: "2026-11-02", sessionType: "conditioning", status: "done" } as const;
  assert.equal(nextSessionType(split, [conditioning]), "full_body_b");
  assert.equal(
    nextSessionType(split, [
      { date: "2026-11-01", sessionType: "upper", status: "done" },
      conditioning,
    ]),
    "full_body_b",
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

/** What the safety check says about one exercise for a profile, using the profile's own flags. */
function problemsFor(
  overrides: Record<string, unknown>,
  exercise: { name?: string; intensity?: string },
  extraFlags: string[] = [],
): string[] {
  const p = profile(overrides);
  return checkWorkoutSafety(
    p,
    {
      ...WORKOUT,
      exercises: [
        {
          name: "Bench press",
          sets: 3,
          reps: "8",
          rest: "2 min",
          intensity: "RPE 5",
          notes: "",
          ...exercise,
        },
      ],
    },
    { trainingDay: true, flags: [...medicalFlags(p), ...extraFlags], recent: [] },
  );
}

test("every condition offered on the profile has a hard rule", () => {
  for (const condition of CONDITIONS) {
    const flags = medicalFlags(profile({ conditions: [condition] }));
    assert.equal(flags.length, 1, condition);
    assert.ok(FLAG_RULES[flags[0] ?? ""], `${condition} has no rule`);
  }
});

test("ticking lower back pain gives the same rule and checks as typing it", () => {
  const ticked = { conditions: ["lower_back_pain"] };
  const typed = { injuries: "lower back pain" };
  assert.deepEqual(medicalFlags(profile(ticked)), ["lower_back"]);
  assert.deepEqual(medicalFlags(profile(typed)), ["lower_back"]);
  assert.deepEqual(medicalFlags(profile({ ...ticked, ...typed })), ["lower_back"]);
  for (const name of ["Barbell back squat", "Conventional deadlift"]) {
    const problems = problemsFor(ticked, { name });
    assert.equal(problems.length, 1, name);
    assert.match(problems[0] ?? "", /lower_back restriction/);
    assert.deepEqual(problems, problemsFor(typed, { name }));
  }
  assert.deepEqual(problemsFor(ticked, { name: "Goblet squat" }), []);
});

/** Checks each name is a problem under the profile, as a main lift and in a warm-up. */
function assertChecked(
  overrides: Record<string, unknown>,
  reason: RegExp,
  broken: string[],
  fine: string[],
): void {
  for (const name of broken) {
    for (const typed of [name, name.toUpperCase(), `3 x 5 ${name} (light)`]) {
      const problems = problemsFor(overrides, { name: typed });
      assert.equal(problems.length, 1, typed);
      assert.match(problems[0] ?? "", reason);
    }
  }
  for (const name of fine) assert.deepEqual(problemsFor(overrides, { name }), [], name);
  const p = profile(overrides);
  const plan = { ...WORKOUT, exercises: [], warmup: broken.slice(0, 1), cooldown: fine };
  const ctx = { trainingDay: true, flags: medicalFlags(p), recent: [] };
  assert.equal(checkWorkoutSafety(p, plan, ctx).length, 1);
}

/** Each name with a space, a hyphen and (for "situps") nothing between its words. */
const spellings = (first: string, rest: string[]) =>
  rest.flatMap((word) => [`${first} ${word}`, `${first}-${word}`, `${first}${word}`]);

const HEAVY_AXIAL = [
  ...["Deadlift", "Deadlifts", "Dead lift", "Dead-lifts", "Heavy deadlifts", "Deadlift (barbell)"],
  ...["Barbell deadlift", "Barbell deadlifts", "BB deadlift", "Conventional deadlifts"],
  ...["Back squat", "Back squats", "Back-squats", "Barbell back squat", "Barbell back squats"],
  ...["Barbell squat", "Barbell squats", "Barbell-squat", "Paused barbell squats"],
];

const LIGHTER_LIFTS = [
  ...["Goblet squat", "Goblet squats", "Cable rotation", "Split squat", "Barbell split squat"],
  ...["Bodyweight squat", "Box squat", "Front squat (barbell)", "Hip thrust", "Squat"],
  ...["Romanian deadlift", "Barbell Romanian deadlifts", "Deadlift (Romanian)", "Sumo deadlift"],
  ...["Single-leg deadlift", "Stiff-legged deadlift", "Trap bar deadlift", "Dumbbell deadlifts"],
  ...["Backpack deadlift", "Kettlebell deadlift", "Deadlift pattern with dowel"],
  ...[
    "Deadlift stretch",
    "Dead bug",
    "Dead hang",
    "Back extension",
    "Lower-back stretch",
    "Barbell row",
  ],
];

test("an uncleared back injury blocks the plain and plural names of the heavy lifts", () => {
  const back = { injuries: "herniated disc", doctorCleared: false };
  const names = [...HEAVY_AXIAL, "Good morning", "Good mornings", "Good-mornings"];
  assertChecked(back, /lower_back restriction/, names, LIGHTER_LIFTS);
  assert.deepEqual(problemsFor(back, { name: "Squat (barbell)" }).length, 1);
  for (const name of names) {
    assert.deepEqual(problemsFor({ ...back, doctorCleared: true }, { name }), [], name);
    assert.deepEqual(problemsFor({}, { name }), [], name);
  }
});

test("a clearance hold blocks the plain and plural names of the heavy lifts", () => {
  for (const condition of ["heart_condition", "pregnancy"]) {
    const held = { conditions: [condition], doctorCleared: false };
    assertChecked(held, /clinician-clearance hold/, HEAVY_AXIAL, LIGHTER_LIFTS);
    for (const name of HEAVY_AXIAL) {
      assert.deepEqual(problemsFor({ ...held, doctorCleared: true }, { name }), [], name);
    }
  }
});

test("pregnancy blocks kickboxing, as its rule against contact and falls says", () => {
  const kickboxing = ["Kickboxing", "Kick-boxing", "Kick boxing", "Cardio kickboxing"];
  for (const doctorCleared of [true, false]) {
    const pregnant = { conditions: ["pregnancy"], doctorCleared };
    assertChecked(pregnant, /pregnancy restriction/, kickboxing, ["Box squat", "Donkey kicks"]);
  }
  assert.deepEqual(problemsFor({}, { name: "Kickboxing" }), []);
});

test("a knee or ankle injury blocks jumping under its other names", () => {
  const broken = [
    ...["Skater hop", "Skater hops", "Skater-hops", "Single-leg hopping", "Bounding"],
    ...["Lateral bound", "Lateral bounds", "Skipping", "Rope skipping", "A-skip", "Power skips"],
    ...["Skip rope", "Skip-rope"],
    ...spellings("Depth", ["drop", "drops"]),
    ...spellings("Double", ["under", "unders"]),
  ];
  const fine = [
    ...["Goblet squat", "Split squat", "Step-ups", "Skater squat", "Hip-hop dance", "Hip hop"],
    ...["Reclined bound angle pose", "Easy bike, skip if sore", "Marching, no hopping"],
    ...["Easy bike, skipping the last minute if tired", "Drop set leg curl", "Double leg press"],
    ...["Underhand row", "Standing knee stretch"],
  ];
  assertChecked({ injuries: "torn meniscus" }, /knee restriction/, broken, fine);
  assertChecked({ injuries: "ankle sprain" }, /ankle restriction/, broken, fine);
  assert.equal(problemsFor({ injuries: "torn meniscus" }, { name: "Skip" }).length, 1);
  assert.deepEqual(problemsFor({}, { name: "Skater hops" }), []);
});

test("a clearance hold and a knee or ankle rule block hopping and skipping alike", () => {
  const broken = [
    ...["Hop", "Hops", "Single-leg hops", "Single leg hop", "Hopping in place", "Hop on one leg"],
    ...["Hop onto a low box", "Hop on the spot", "Bunny hops", "Hopscotch", "Pogos", "Pogo hops"],
    ...["Bounding", "Lateral bounds", "Alternating leg bounds", "Skater leaps", "Leaping lunge"],
    ...["Skip", "Skips", "Skipping", "Skipping if pain-free", "Skip for 60 seconds", "Skip, 2 min"],
    ...["Skip one minute", "5 min light skipping", "2 min easy skip", "1 min skip", "Light skip"],
    ...["March and skip", "Jog, skip in place", "Marching skip for 1 min", "High-knee skips"],
    ...["A-skip", "A-skips", "A skips", "B-skips", "C-skip", "Power skip", "High knee skip"],
    ...["Skip rope", "Skip-rope", "Skiprope", "Skipping rope", "Rope skipping", "Rope skip"],
    ...["Jump rope", "Jump-rope", "Jumprope", "Jumping rope", "Speed rope", "Skip roping"],
    ...["Double-unders", "Single unders", "Depth drops", "No-equipment hops"],
  ];
  const fine = [
    ...["Goblet squat", "Step-ups", "Marching in place", "Hip-hop dance", "Hip hop cardio"],
    ...["Easy bike, skip if sore", "Easy bike, skipping if sore", "Leg press, skip the last set"],
    ...["Skip the last set", "Skip last set", "Skip this if it hurts", "Skip if it hurts"],
    ...["Skip a set if tired", "Skip the last set if sore", "Skip to the next exercise"],
    ...["Marching, no hopping", "Step touch without hopping", "March instead of skipping"],
    ...["Side steps, no running or hopping", "Don't hop", "Hop-free step touch"],
    ...["Hop on the bike for 5 minutes", "Hop on a stationary bike", "Hop off the treadmill"],
    ...["Reclined bound angle pose", "Time-bound plank", "Battle ropes", "Hopeful stretch"],
  ];
  for (const condition of [
    { conditions: ["heart_condition"] },
    { conditions: ["pregnancy"] },
    { medicalNotes: "8 weeks postpartum" },
  ]) {
    const held = { ...condition, doctorCleared: false };
    assertChecked(held, /clinician-clearance hold/, broken, fine);
    for (const name of broken) {
      assert.deepEqual(problemsFor({ ...held, doctorCleared: true }, { name }), [], name);
    }
  }
  assertChecked({ injuries: "torn meniscus" }, /knee restriction/, broken, fine);
  assertChecked({ injuries: "ankle sprain" }, /ankle restriction/, broken, fine);
});

test("a clearance hold checks the warm-up and cool-down for hopping and skipping", () => {
  const p = profile({ conditions: ["heart_condition"], doctorCleared: false });
  const ctx = { trainingDay: true, flags: medicalFlags(p), recent: [] };
  const plan = { ...WORKOUT, exercises: [], warmup: ["2 min easy skip"], cooldown: ["Pogos"] };
  assert.deepEqual(
    checkWorkoutSafety(p, plan, ctx).map((problem) => problem.split(": ")[1]),
    ['"2 min easy skip"', '"Pogos"'],
  );
});

test("a shoulder injury blocks a behind-neck press without the word 'the'", () => {
  assertChecked(
    { injuries: "rotator cuff tear" },
    /shoulder restriction/,
    [
      ...["Behind neck press", "Behind neck presses", "Behind-neck press", "Press behind neck"],
      ...["Behind the neck press", "Behind-the-neck presses"],
    ],
    ["Landmine press", "Neck stretch", "Hands behind neck stretch", "Rear delt fly"],
  );
});

test("low bone density blocks sit-ups, V-ups and wood chops however they are written", () => {
  assertChecked(
    { conditions: ["osteoporosis"] },
    /osteoporosis restriction/,
    [
      ...spellings("Sit", ["up", "ups"]),
      ...spellings("V", ["up", "ups"]),
      ...spellings("Wood", ["chop", "chops", "chopper", "choppers"]),
      "Cable woodchops",
    ],
    ["Goblet squat", "Cable rotation", "Sit-to-stand", "Step-ups", "Push-ups", "Pallof press"],
  );
});

test("uncleared diabetes rules out vigorous training and says why", () => {
  for (const diabetes of [
    { conditions: ["type1_diabetes"] },
    { conditions: ["type2_diabetes"], experience: "beginner" },
    { medicalNotes: "Type 1 diabetes since 2010" },
    { conditions: ["type1_diabetes", "hypertension"] },
  ]) {
    const why = /diabetes not cleared for vigorous exercise/;
    for (const intensity of ["RPE 7", "RPE 9.5", "3 RIR", "to failure", "all-out", "vigorous"]) {
      const problems = problemsFor(diabetes, { intensity });
      assert.equal(problems.length, 1, intensity);
      assert.match(problems[0] ?? "", why);
    }
    for (const name of ["Hill sprints", "Bike HIIT", "Tabata rower", "High-intensity intervals"]) {
      const problems = problemsFor(diabetes, { name });
      assert.equal(problems.length, 1, name);
      assert.match(problems[0] ?? "", why);
    }
    // Conditioning can be easy or hard, so it needs an RPE to tell.
    for (const intensity of ["hard / easy", "20 kg", ""]) {
      const problems = problemsFor(diabetes, { name: "Bike intervals", intensity });
      assert.equal(problems.length, 1, intensity);
      assert.match(problems[0] ?? "", /needs an RPE .*diabetes not cleared/);
    }
    assert.match(problemsFor(diabetes, { intensity: "RPE 8" })[0] ?? "", /max RPE 6/);
  }
  // A warm-up is checked too.
  const p = profile({ conditions: ["type2_diabetes"] });
  const plan = { ...WORKOUT, exercises: [], warmup: ["3 short sprints"] };
  const ctx = { trainingDay: true, flags: medicalFlags(p), recent: [] };
  assert.equal(checkWorkoutSafety(p, plan, ctx).length, 1);
});

test("uncleared diabetes leaves low and moderate training as it was", () => {
  const days = { trainingDays: [1, 2, 3, 4, 5, 6] };
  const diabetes = { ...days, conditions: ["type2_diabetes"] };
  const p = profile(diabetes);
  // No clearance hold: the split, sets and lifts are those of anyone else.
  assert.equal(needsClearance(p), false);
  assert.equal(chooseSplit(p).id, chooseSplit(profile(days)).id);
  const limits = workoutGuardrails(p, medicalFlags(p), []);
  const usual = workoutGuardrails(profile(days), [], []);
  assert.equal(limits.clearanceHold, false);
  assert.equal(limits.holdOrReduce, false);
  assert.equal(limits.maxSetsPerExercise, usual.maxSetsPerExercise);
  assert.equal(limits.maxTotalSets, usual.maxTotalSets);
  for (const exercise of [
    { intensity: "RPE 6" },
    { intensity: "RPE 3" },
    { intensity: "4 RIR" },
    { intensity: "60 kg" },
    { intensity: "bodyweight" },
    { name: "Barbell back squat" },
    { name: "Bike intervals", intensity: "RPE 5-6" },
    { name: "Easy run (no sprints)" },
    { name: "Sprinter lunge stretch", intensity: "easy" },
    { name: "Low-intensity cycling", intensity: "easy" },
  ]) {
    assert.deepEqual(problemsFor(diabetes, exercise), [], JSON.stringify(exercise));
  }
});

test("clearance lifts the diabetes limit", () => {
  for (const diabetes of [
    { conditions: ["type1_diabetes"] },
    { medicalNotes: "Type 2 diabetes" },
  ]) {
    const cleared = { ...diabetes, doctorCleared: true };
    const p = profile(cleared);
    const { maxRpe, rules } = workoutGuardrails(p, medicalFlags(p), []);
    assert.equal(maxRpe, 9.5);
    assert.doesNotMatch(rules.join("\n"), /diabetes/i);
    assert.deepEqual(problemsFor(cleared, { name: "Hill sprints", intensity: "RPE 9" }), []);
    assert.deepEqual(problemsFor(cleared, { name: "Bike intervals", intensity: "hard" }), []);
  }
});

test("the diabetes limit is for the person's own diabetes, however it is written", () => {
  const own = [
    "diabetes",
    "Diabetic, takes metformin",
    "type 1 diabetes",
    "Type-2 diabetes",
    "Type II diabetes, diagnosed 2019",
    "history of type 2 diabetes",
    "T1D with a pump",
    "T2DM",
    "gestational diabetes",
    "Prediabetes in 2018, now type 2 diabetes",
    "diabetic neuropathy",
    "Diabetes, no diabetic retinopathy",
    "no diabetic complications",
    "No allergies, type 2 diabetes",
    "No allergies. Diabetes",
    "Diabetes: no insulin",
    "Diabetes not well controlled",
    "Not on insulin, diabetic since May",
    "Patient has diabetes",
    "Patient diagnosed with diabetes",
    "My daughter has asthma and I have diabetes",
    "I'm a mother with type 1 diabetes",
    "Family history of stroke and I have diabetes",
    "Mother had diabetes and I have type 2 diabetes",
    "Diabetes, father had a stroke",
  ];
  for (const text of own) {
    for (const field of ["injuries", "medications", "medicalNotes"]) {
      assert.equal(needsClearanceForVigorous(profile({ [field]: text })), true, text);
    }
  }
  const notOwn = [
    "",
    "prediabetes",
    "pre-diabetic",
    "Pre diabetes",
    "borderline diabetic",
    "no diabetes",
    "No known diabetes",
    "no history of type 1 or type 2 diabetes",
    "No heart disease or diabetes",
    "No asthma, diabetes or heart disease",
    "I don't have diabetes",
    "don’t have type 2 diabetes",
    "not diabetic",
    "I'm not a diabetic",
    "non-diabetic",
    "nondiabetic",
    "never had gestational diabetes",
    "denies diabetes",
    "Diabetes: no",
    "Diabetes - none",
    "family history of diabetes",
    "Family history: type 2 diabetes",
    "family history of heart disease and diabetes",
    "Diabetes in my family",
    "diabetes runs in the family",
    "Diabetes (mother)",
    "My mother has type 2 diabetes",
    "Mum and dad both have diabetes",
    "father's diabetes",
    "my wife is diabetic",
    "at risk of developing diabetes",
    "diabetes insipidus",
    "likes diabetic-friendly recipes",
  ];
  for (const medicalNotes of notOwn) {
    const typed = { medicalNotes };
    assert.equal(needsClearanceForVigorous(profile(typed)), false, medicalNotes);
    assert.equal(workoutGuardrails(profile(typed), [], []).maxRpe, 9.5);
  }
  // A ticked condition counts whatever the notes say, and the flag itself is as wide as before.
  const ticked = profile({ conditions: ["type2_diabetes"], medicalNotes: "no diabetes" });
  assert.equal(needsClearanceForVigorous(ticked), true);
  assert.deepEqual(medicalFlags(profile({ medicalNotes: "prediabetes" })), ["diabetes"]);
});

test("a long medical record is still read for diabetes quickly", () => {
  const started = performance.now();
  for (const text of ["no known diabetes or no, ", "family history of a or diabetes ", "no a, "]) {
    needsClearanceForVigorous(profile({ medicalNotes: text.repeat(2000).slice(0, 20_000) }));
  }
  assert.ok(performance.now() - started < 1000);
});

test("the prompt states the diabetes limit its answer is checked against", () => {
  const deload = "deload: two or more of the last three sessions at RPE 9+";
  for (const conditions of [["type1_diabetes"], ["type2_diabetes", "hypertension"]]) {
    for (const extra of [[], [deload], ["severe_soreness"], ["needs_clearance"]]) {
      for (const [trainingDay, maxRpe] of [
        [true, 6],
        [false, 4],
      ] as const) {
        const p = profile({ conditions });
        const prompt = JSON.parse(
          exercisePrompt(p, {
            date: "2026-11-30",
            weekday: "Monday",
            trainingDay,
            sessionType: "conditioning",
            split: splitById("full_body_conditioning", ""),
            flags: [...medicalFlags(p), ...extra],
            recent: [],
          }),
        );
        assert.equal(prompt.guardrails.maxRpe, maxRpe);
        const text = prompt.guardrails.rules.join("\n");
        assert.match(text, /Diabetes not yet cleared for vigorous exercise/);
        assert.match(text, /no sprints, HIIT, max-effort/);
        assert.match(text, /Always give intervals, circuits and conditioning an RPE/);
        for (const [, rpe] of text.matchAll(/RPE <= ([\d.]+)/g)) {
          assert.equal(Number(rpe), maxRpe);
        }
      }
    }
  }
});

test("blood pressure, heart conditions and pregnancy cap effort, cleared or not", () => {
  const caps = { hypertension: 7, heart_condition: 6, pregnancy: 6 };
  for (const [condition, cap] of Object.entries(caps)) {
    // The number the model is told in the rule is the one the check holds it to.
    assert.match(FLAG_RULES[condition] ?? "", new RegExp(`RPE (?:at )?${cap} or below`));
    for (const doctorCleared of [true, false]) {
      const p = { conditions: [condition], doctorCleared };
      const guardrails = workoutGuardrails(profile(p), medicalFlags(profile(p)), []);
      assert.equal(guardrails.maxRpe, cap, `${condition}, cleared: ${doctorCleared}`);
      assert.deepEqual(problemsFor(p, { intensity: `RPE ${cap}` }), []);
      assert.match(
        problemsFor(p, { intensity: "RPE 9.5" }).join("\n"),
        new RegExp(`exceeds .*\\(max RPE ${cap}\\)`),
      );
    }
  }
  assert.equal(workoutGuardrails(profile(), [], []).maxRpe, 9.5);
});

test("the lowest applicable effort cap wins, and is the only one stated", () => {
  const deload = "deload: two or more of the last three sessions at RPE 9+";
  const cap = (
    conditions: string[],
    extraFlags: string[] = [],
    recovery?: "reduced" | "recovery",
  ) => {
    const p = profile({ conditions, doctorCleared: true });
    const guardrails = workoutGuardrails(p, [...medicalFlags(p), ...extraFlags], [], recovery);
    for (const [, rpe] of guardrails.rules.join("\n").matchAll(/RPE <= ([\d.]+)/g)) {
      assert.equal(Number(rpe), guardrails.maxRpe);
    }
    return guardrails.maxRpe;
  };
  assert.equal(cap(["hypertension", "heart_condition"]), 6);
  assert.equal(cap(["heart_condition"], [deload]), 6);
  assert.equal(cap(["hypertension"], ["severe_soreness"]), 7);
  assert.equal(cap([], ["severe_soreness"]), 8);
  assert.equal(cap([], ["needs_clearance"]), 6);
  assert.equal(cap(["hypertension"], [], "reduced"), 6);
  assert.equal(cap(["heart_condition"], [deload], "recovery"), 4);

  // The reason given back to the model names the cap that applied.
  const heart = { conditions: ["heart_condition"], doctorCleared: true };
  assert.deepEqual(problemsFor(heart, { intensity: "RPE 7" }, [deload]), [
    '"Bench press" intensity (RPE 7) exceeds medical condition limit (max RPE 6)',
  ]);
});

test("the exercise prompt carries the lower back rule and one effort cap", () => {
  const p = profile({ conditions: ["lower_back_pain", "hypertension"] });
  const prompt = JSON.parse(
    exercisePrompt(p, {
      date: "2026-11-30",
      weekday: "Monday",
      trainingDay: true,
      sessionType: "full_body_a",
      split: splitById("full_body", ""),
      flags: medicalFlags(p),
      recent: [],
    }),
  );
  assert.deepEqual(prompt.medical.hardRules, [FLAG_RULES.hypertension, FLAG_RULES.lower_back]);
  assert.equal(prompt.guardrails.maxRpe, 7);
});

const move = (name: string, sets: number, intensity: string) => ({
  name,
  sets,
  reps: "10",
  rest: "60 s",
  intensity,
  notes: "",
});

/** What the safety check says about a rest day's exercises. */
function restDayProblems(
  exercises: ReturnType<typeof move>[],
  overrides: Record<string, unknown> = {},
  recovery?: "reduced" | "recovery",
): string[] {
  const p = profile(overrides);
  const plan = { ...WORKOUT, rest: true, sessionType: "rest", durationMinutes: 20, exercises };
  const flags = medicalFlags(p);
  return checkWorkoutSafety(p, plan, { trainingDay: false, flags, recent: [], recovery });
}

test("heavy lifting on a rest day is a problem, however its effort is written", () => {
  const heavy = restDayProblems([
    move("Barbell back squat", 6, "140 kg"),
    ...["Bench press", "Barbell row", "Leg press", "Pull-up", "Overhead press"].map((name) =>
      move(name, 6, "RPE 9"),
    ),
  ]).join("\n");
  assert.match(heavy, /total working sets \(36\) exceeds rest-day limit \(18 sets\)/);
  assert.match(heavy, /"Barbell back squat" sets \(6\) exceeds limit \(3 sets\)/);
  assert.match(heavy, /"Bench press" intensity \(RPE 9\) exceeds rest-day limit \(max RPE 4\)/);
  assert.match(heavy, /"Barbell back squat" \(140 kg\) needs an RPE/);

  // Each limit holds by itself.
  assert.equal(restDayProblems([move("Barbell back squat", 2, "140 kg")]).length, 1);
  assert.equal(restDayProblems([move("Barbell back squat", 2, "300 lb")]).length, 1);
  assert.equal(restDayProblems([move("Bench press", 3, "60 kg, RPE 7")]).length, 1);
  assert.equal(restDayProblems([move("Push-up", 5, "RPE 4")]).length, 1);
});

test("walking, mobility, stretching and prescribed therapy pass on every kind of rest day", () => {
  const therapy = {
    therapies: [
      {
        kind: "pt",
        condition: "Shoulder rehab",
        recommendedExercises: "Band external rotations 3x10, side-lying rotations 3x10 with 2 kg",
        clinicianRestrictions: "No overhead pressing",
      },
    ],
  };
  for (const recovery of [undefined, "reduced", "recovery"] as const) {
    assert.deepEqual(
      restDayProblems(
        [
          move("Easy walk", 1, "easy, able to chat"),
          move("Cat-cow", 2, ""),
          move("Hip flexor stretch", 2, "gentle"),
          move("Band external rotations", 3, "RPE 3-4"),
          move("Side-lying external rotation", 3, "2 kg"),
          move("Scapular wall slides", 3, "light"),
          move("Suitcase carry", 3, "8 kg, RPE 4"),
        ],
        // The time limit covers a short day; easy sets aren't also counted against it.
        { ...therapy, sessionMinutes: 20 },
        recovery,
      ),
      [],
      `readiness: ${recovery ?? "normal"}`,
    );
  }
});

test("a rest day's prompt states the limits its answer is checked against", () => {
  const deload = "deload: two or more of the last three sessions at RPE 9+";
  for (const recovery of [undefined, "reduced", "recovery"] as const) {
    for (const flags of [[], [deload], ["needs_clearance"]]) {
      const prompt = JSON.parse(
        exercisePrompt(profile(), {
          date: "2026-12-01",
          weekday: "Tuesday",
          trainingDay: false,
          sessionType: "rest",
          split: splitById("full_body", ""),
          flags,
          recent: [],
          recovery,
        }),
      );
      const { maxRpe, maxSetsPerExercise, maxTotalSets, rules } = prompt.guardrails;
      assert.deepEqual([maxRpe, maxSetsPerExercise, maxTotalSets], [4, 3, 18]);
      const text = rules.join("\n");
      assert.match(text, /Rest day: no lifting/);
      const stated = (pattern: RegExp) =>
        new Set([...text.matchAll(pattern)].map((match) => Number(match[1])));
      assert.deepEqual(stated(/RPE <= ([\d.]+)/g), new Set([maxRpe]));
      assert.deepEqual(stated(/max (\d+) sets\/exercise/g), new Set([maxSetsPerExercise]));
      assert.deepEqual(stated(/(?:max|<=) (\d+) total/g), new Set([maxTotalSets]));
    }
  }
  // A training day keeps its own limits.
  assert.equal(workoutGuardrails(profile(), [], []).maxTotalSets, 30);
  assert.equal(workoutGuardrails(profile(), [], [], "reduced").maxTotalSets, 10);
});

/** What the safety check says about a bench press at `next`, `last` being its latest load. */
function loadProblems(last: string, next: string, pain = false): string[] {
  const day = (intensity: string) => ({
    ...WORKOUT,
    exercises: [move("Bench press", 3, intensity)],
  });
  const date = "2026-11-28";
  const plan = { date, workout: day(last) } as unknown as DayPlan;
  const checkIn = { date, workout: "done" as const, ...(pain ? { pain: "sore shoulder" } : {}) };
  return checkWorkoutSafety(profile(), day(next), {
    trainingDay: true,
    flags: [],
    recent: [{ date, plan, checkIn }],
  });
}

test("a load in the other unit is held to the same progression limits", () => {
  assert.deepEqual(loadProblems("60 kg", "220 lb", true), [
    '"Bench press" load (220 lb) increases over recent (60 kg) during hold/deload',
  ]);
  assert.deepEqual(loadProblems("60 kg", "220 lb"), [
    '"Bench press" load (220 lb) exceeds progression bound from 60 kg',
  ]);
  for (const [last, next] of [
    ["60 kg", "135 lb"],
    ["60 kg", "220 pounds"],
    ["135 lb", "65 kg"],
    ["135 lb", "65 kilos"],
    ["5 kg", "12 lb"],
  ] as const) {
    assert.equal(loadProblems(last, next, true).length, 1, `${last} to ${next} on hold`);
  }
  // The limits are 66 kg (145.5 lb) and 148.5 lb (67.4 kg).
  assert.deepEqual(loadProblems("60 kg", "145 lb"), []);
  assert.equal(loadProblems("60 kg", "150 lb").length, 1);
  assert.deepEqual(loadProblems("135 lb", "67.5 kg"), []);
  assert.equal(loadProblems("135 lb", "70 kg").length, 1);
});

test("the same load rounded into the other unit is not an increase", () => {
  for (const [last, next] of [
    ["60 kg", "132.28 lb"],
    ["60 kg", "132.5 lb"],
    ["62.5 kg", "138 lb"],
    ["2 kg", "5 lb"],
    ["155 lb", "70.5 kg"],
    ["25 lb", "12.5 kg"],
    ["225 lb", "102.5 kg"],
  ] as const) {
    assert.deepEqual(loadProblems(last, next, true), [], `${last} to ${next}`);
  }
  // 40 kg may rise by 10% to 44 kg, which is 97 lb.
  assert.deepEqual(loadProblems("40 kg", "97.5 lb"), []);
  assert.equal(loadProblems("40 kg", "100 lb").length, 1);
  // In one unit there is nothing to round.
  assert.equal(loadProblems("60 kg", "60.5 kg", true).length, 1);
});

test("effort is held to the cap in RPE or RIR, on either side of the number", () => {
  const cappedAt7 = { conditions: ["hypertension"], doctorCleared: true };
  for (const intensity of [
    "RPE 9",
    "9 RPE",
    "9RPE",
    "7-9 RPE",
    "9/10 RPE",
    "1 RIR",
    "RIR 1",
    "RIR: 1",
    "0 RIR",
    "1-3 RIR",
    "RIR 1-3",
    "1 to 3 RIR",
    "60 kg, 1 rep in reserve",
    "RPE 7, 1 RIR",
    "RPE 7, last set 9 RPE",
  ]) {
    assert.deepEqual(
      problemsFor(cappedAt7, { intensity }),
      [`"Bench press" intensity (${intensity}) exceeds medical condition limit (max RPE 7)`],
      intensity,
    );
  }
  for (const intensity of [
    "RPE 7",
    "7 RPE",
    "7/10 RPE",
    "3 RIR",
    "3-4 RIR",
    "3+ RIR",
    "3 reps in reserve",
    "RPE 7 (3 RIR)",
    "3 RIR, RPE 7",
    "3x10 RPE 7",
  ]) {
    assert.deepEqual(problemsFor(cappedAt7, { intensity }), [], intensity);
  }
});

test("effort written as RIR or number first counts where an RPE is required", () => {
  assert.deepEqual(restDayProblems([move("Suitcase carry", 3, "8 kg, 4 RPE")]), []);
  assert.deepEqual(restDayProblems([move("Suitcase carry", 3, "8 kg, 6 RIR")]), []);
  assert.deepEqual(restDayProblems([move("Suitcase carry", 3, "8 kg, 3 RIR")]), [
    '"Suitcase carry" intensity (8 kg, 3 RIR) exceeds rest-day limit (max RPE 4)',
  ]);
});
