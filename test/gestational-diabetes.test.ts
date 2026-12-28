import assert from "node:assert/strict";
import { test } from "node:test";
import { nameGestationalDiabetes, withoutPastGestational } from "../src/gestational.ts";
import { checkMeals, dailyTargets, PREGNANCY_CARBS_G, plannedDietStyle } from "../src/nutrition.ts";
import {
  medicalFlags,
  needsClearance,
  needsClearanceForVigorous,
  workoutGuardrails,
} from "../src/training.ts";
import { meals, profile } from "./helpers.ts";

const flagsIn = (medicalNotes: string) => medicalFlags(profile({ medicalNotes }));
const FIELDS = ["injuries", "medications", "medicalNotes"];
const YEAR = new Date().getFullYear();

test("gestational diabetes now sets both the pregnancy and the diabetes flag", () => {
  const current = [
    "gestational diabetes",
    "Gestational Diabetes Mellitus",
    "gestational  diabetes",
    "gestational\ndiabetes",
    "gestational-diabetes",
    "GDM",
    "gdm",
    "G.D.M.",
    "GDMA2, on insulin",
    "gestational DM",
    "gest. diabetes",
    "gest diabetes",
    "diabetes of pregnancy",
    "pregnancy-induced diabetes",
    "Diabetes (gestational)",
    "Diabetes: gestational",
    "gestational diabetes (GDM)",
    "I have gestational diabetes",
    "I've had GDM since May",
    "I have had GDM for a month",
    "just had GDM confirmed",
    "Diagnosed with GDM last week",
    "was diagnosed with gestational diabetes",
    `GDM, diagnosed ${YEAR}`,
    "GDM, diet controlled",
    "GDM, 1900 kcal a day",
    "C-section in 2019, GDM",
    "had a scan, GDM",
    "GDM: no insulin",
    "GDM, no complications",
    "GDM - no medication so far",
    "No allergies, GDM",
    "No allergies. Gestational diabetes.",
    "Medical history: gestational diabetes",
    "Not on insulin, GDM",
    "Had surgery in May and gestational diabetes",
    "My husband cooks. I have GDM",
    "My sister has GDM and so do I",
    "Type 2 diabetes in the family, I have GDM",
  ];
  for (const notes of current) {
    for (const field of FIELDS) {
      const p = profile({ [field]: notes });
      const flags = medicalFlags(p);
      assert.ok(flags.includes("pregnancy"), `${notes} in ${field}`);
      assert.ok(flags.includes("diabetes"), `${notes} in ${field}`);
      assert.equal(needsClearance(p), true, notes);
    }
  }
  const therapies = [
    { kind: "pt", condition: "GDM", clinicianRestrictions: "", exercises: "", active: true },
  ];
  assert.ok(medicalFlags(profile({ therapies })).includes("pregnancy"));
});

test("past gestational diabetes is no pregnancy, and counts for diabetes as before", () => {
  const past = [
    "had gestational diabetes",
    "Had gestational diabetes in 2019",
    "I had GDM in 2019.",
    `had GDM in ${YEAR}`,
    "Had GDM twice",
    "I had mild gestational diabetes 3 years ago",
    "had preeclampsia and gestational diabetes",
    "Had GDM with my second child",
    "Had GDM in my last pregnancy",
    "had gestational diabetes in both pregnancies",
    "had gestational diabetes during my first pregnancy, I run twice a week",
    "In my last pregnancy I had GDM",
    "had gestational diabetes when I was pregnant with my son",
    "history of GDM",
    "History of gestational diabetes (GDM)",
    "history of asthma and gestational diabetes",
    "hx of gestational diabetes in prior pregnancy",
    "h/o GDM",
    "previous gestational diabetes",
    "Previously had GDM",
    "used to have GDM",
    "GDM in 2019",
    "GDM (2019)",
    "2019: GDM",
    "Diagnosed with GDM in May 2019",
    "gestational diabetes 5 years ago",
    "GDM in my previous pregnancy",
    "I've had GDM in a past pregnancy",
    "GDM, resolved",
    "GDM, resolved after delivery",
    "previously diagnosed with GDM",
    "Had GDM in 2019, now type 2 diabetes",
    "Had GDM in 2019. Currently training 3 times a week",
    "Had GDM, gave birth 6 weeks ago",
  ];
  for (const notes of past) {
    for (const field of FIELDS) {
      const p = profile({ [field]: notes });
      const flags = medicalFlags(p);
      assert.equal(flags.includes("pregnancy"), false, `${notes} in ${field}`);
      assert.ok(flags.includes("diabetes"), notes);
      assert.equal(needsClearanceForVigorous(p), true, notes);
    }
  }
});

test("denied gestational diabetes sets no flag", () => {
  for (const notes of [
    "no gestational diabetes",
    "No GDM.",
    "never had GDM",
    "I have never had gestational diabetes",
    "I don't have GDM",
    "denies gestational diabetes",
    "no history of GDM",
    "No history of diabetes or GDM",
    "No gestational diabetes or pre-eclampsia",
    "No asthma, GDM or heart disease",
    "No GDM, asthma or heart disease",
    "No asthma or GDM",
    "GDM: no",
    "Gestational diabetes? No",
    "Gestational diabetes - none",
  ]) {
    assert.deepEqual(flagsIn(notes), [], notes);
  }
  for (const notes of [
    "haven't had gestational diabetes",
    "I’ve not had GDM",
    "never been diagnosed with GDM",
    "negative for GDM",
    "no type 2 or gestational diabetes",
    "No pregnancy or gestational diabetes",
    "not gestational diabetes, type 1",
    "no gestational diabetes, type 2",
    "GDM (no)",
  ]) {
    assert.equal(flagsIn(notes).includes("pregnancy"), false, notes);
  }
  assert.ok(flagsIn("no gestational diabetes, type 2").includes("diabetes"));
});

test("other people's gestational diabetes is no pregnancy", () => {
  for (const notes of ["My wife has GDM", "my friend had gestational diabetes", "Wife has GDM"]) {
    assert.deepEqual(flagsIn(notes), [], notes);
  }
  // A blood relative's diabetes keeps its flag, since it runs in families.
  for (const notes of [
    "my sister has GDM",
    "My sister was diagnosed with gestational diabetes",
    "my mother had GDM",
    "family history of GDM",
    "Family history: heart disease and gestational diabetes",
    "gestational diabetes in my family",
    "GDM (sister)",
  ]) {
    const flags = flagsIn(notes);
    assert.equal(flags.includes("pregnancy"), false, notes);
    assert.ok(flags.includes("diabetes"), notes);
  }
});

test("unclear gestational diabetes counts as a pregnancy", () => {
  for (const notes of [
    "Had GDM in 2019 and have it again",
    "Had GDM in 2019. Now I have it again.",
    "had GDM in 2019, have GDM now",
    "History of GDM, 24 weeks",
    "history of GDM, due in May",
    "Had GDM last time, expecting number two",
    "had GDM in my first pregnancy, pregnant again",
    "had GDM in this pregnancy",
    "I've had gestational diabetes",
    "no gestational diabetes yet",
    "no GDM so far",
    "No GDM this time",
    "no gestational diabetes complications",
    "no gestational diabetes medication",
    "not just gestational diabetes",
    "not sure if it's type 2 or gestational diabetes",
    "I hope no GDM",
    "no GDM?",
    "GDM: no, retest at 28 weeks",
    "No GDM. I'm 28 weeks",
    "no medication for asthma or GDM",
    "No surgery, GDM",
    "GDM test next week",
    "at risk of gestational diabetes",
    "might have GDM",
    "asked if I had GDM",
    "My wife says I have GDM",
    "I'm a mother with GDM",
  ]) {
    assert.ok(flagsIn(notes).includes("pregnancy"), notes);
  }
});

test("a past or denied mention never hides a pregnancy said some other way", () => {
  for (const other of [
    { conditions: ["pregnancy"] },
    { injuries: "20 weeks pregnant" },
    { medications: "GDM, insulin" },
  ]) {
    for (const medicalNotes of ["had GDM in 2019", "no gestational diabetes"]) {
      const flags = medicalFlags(profile({ medicalNotes, ...other }));
      assert.ok(flags.includes("pregnancy"), JSON.stringify(other));
    }
  }
  const type2 = profile({ medicalNotes: "no GDM", conditions: ["type2_diabetes"] });
  assert.deepEqual(medicalFlags(type2), ["diabetes"]);
});

test("like words are no gestational diabetes", () => {
  for (const notes of ["GDMT for years", "good digestion", "gesture drawing"]) {
    assert.deepEqual(flagsIn(notes), [], notes);
  }
  assert.deepEqual(flagsIn("type 2 diabetes"), ["diabetes"]);
});

test("GDM alone gets the pregnancy's diet, food safety and training rules", () => {
  const p = profile({ sex: "female", dietStyle: "keto", medicalNotes: "GDM", doctorCleared: true });
  const flags = medicalFlags(p);
  assert.equal(plannedDietStyle(p), "omnivore");
  const pregnancy = flags.includes("pregnancy");
  assert.ok(dailyTargets(p, [], { trainingDay: false, pregnancy }).carbsG >= PREGNANCY_CARBS_G);
  const sushi = meals(2000, 120, ["sushi-grade tuna"]).meals;
  assert.match(checkMeals(p, sushi).join("\n"), /pregnancy: /);
  assert.equal(workoutGuardrails(p, flags, []).maxRpe, 6);
});

test("a long medical record is still read quickly for gestational diabetes", () => {
  for (const filler of [
    "GDM ",
    "gestational ",
    "gestational diabetes (",
    "had GDM in 2019 and ",
    "history of a b and GDM, ",
    "no known type 2 or type 1 or ",
    "no GDM or ",
    "family history of a or GDM ",
    "in my last pregnancy ",
    "diabetes ( ",
    "gest. ",
    " ",
    "had GDM. ",
  ]) {
    const notes = `${filler.repeat(Math.floor(19_000 / filler.length))}; GDM`;
    const started = performance.now();
    assert.match(withoutPastGestational(nameGestationalDiabetes(notes)), /(GDM|diabetes)$/, filler);
    assert.ok(performance.now() - started < 500, filler);
  }
});
