import assert from "node:assert/strict";
import { test } from "node:test";
import { withoutDenials } from "../src/denials.ts";
import { medicalFlags, needsClearance, recoveryFlags } from "../src/training.ts";
import { profile } from "./helpers.ts";

const flagsIn = (medicalNotes: string) => medicalFlags(profile({ medicalNotes }));

test("a clearly denied condition sets no flag and doesn't hold training", () => {
  const denials = [
    "no surgery",
    "No surgery.",
    "No surgeries!",
    "no recent surgery",
    "no previous surgeries",
    "No operations",
    "never had surgery",
    "I've never had any surgery",
    "I’ve never had a c-section",
    "no heart disease",
    "No known heart disease",
    "no heart problems at all",
    "I have no heart condition",
    "I don't have a heart condition",
    "He doesn’t have heart problems",
    "no chest pain",
    "No chest pain or shortness of breath",
    "denies chest pain",
    "Patient denies any chest pain.",
    "Denied chest pain",
    "Denies chest pain, palpitations, or syncope",
    "never had a heart attack",
    "I have never had a heart attack or a stroke",
    "no history of high blood pressure",
    "No hypertension",
    "No personal history of stroke",
    "no past history of seizures",
    "No strokes, no seizures, no concussions",
    "no heart disease, diabetes or surgery",
    "No heart disease, diabetes, or surgery",
    "No allergies, asthma or arthritis",
    "No heart disease, pregnancy or diabetes",
    "no heart disease and no diabetes",
    "No heart disease\nNo surgery\nNo diabetes",
    "- no heart disease\n- no asthma",
    "no surgery\nno asthma",
    "(no surgery)",
    "Vegetarian, no heart disease",
    "No heart disease. I run twice a week.",
    "No heart disease, I run or cycle daily",
    "No heart disease, 45 years old",
    "not diabetic",
    "I'm not diabetic or asthmatic",
    "No kidney disease, stroke or epilepsy",
    "no knee pain",
    "No back problems or hip pain",
    "no osteoporosis",
    "Heart disease: no",
    "Heart disease: no\r\nStroke: none\r\nSurgery: No\r\nSmoker: no",
    "Chest pain? No",
    "Heart disease or stroke: none",
    "- High blood pressure - no",
    "Diabetes: no, asthma: no",
  ];
  for (const notes of denials) {
    for (const field of ["injuries", "medications", "medicalNotes"]) {
      const p = profile({ [field]: notes });
      assert.deepEqual(medicalFlags(p), [], `${notes} in ${field}`);
      assert.equal(needsClearance(p), false, notes);
    }
  }
});

test("only what is denied goes, and the rest of the notes still counts", () => {
  const mixed: [string, string[]][] = [
    ["torn meniscus in 2019, no surgery", ["knee"]],
    ["No knee surgery", ["knee"]],
    ["no heart surgery", ["heart_condition"]],
    ["no heart disease, asthma", ["asthma"]],
    ["no allergies, heart disease", ["heart_condition"]],
    ["no allergies, asthma, diabetes", ["asthma", "diabetes"]],
    ["No chest pain. Surgery in May", ["recent_surgery"]],
    ["No chest pain, chest pain on stairs", ["heart_condition"]],
    ["Never had a stroke. Had a heart attack in 2020", ["heart_condition"]],
    ["Heart disease: no\nStroke: yes", ["stroke_or_aneurysm"]],
    ["Diabetes: no\nHeart disease", ["heart_condition"]],
    ["no surgery\nno asthma\nepilepsy", ["seizure_or_fainting"]],
  ];
  for (const [notes, flags] of mixed) assert.deepEqual(flagsIn(notes), flags, notes);
});

test("a condition still counts when the no is about something else, limited or unclear", () => {
  const kept: Record<string, string[]> = {
    recent_surgery: [
      "no surgery yet, scheduled Friday",
      "no surgery, scheduled Friday",
      "No surgery. Scheduled for Friday.",
      "No surgery\nIt's on Friday",
      "No surgery so far. I see the surgeon on Monday.",
      "No surgery (yet)",
      "(no surgery) yet",
      "no surgery\nyet",
      "no surgery until May",
      "no surgery, it's in May",
      "no surgery, had my ACL done in May",
      "Surgery: no, booked for May",
      "Surgery: no (scheduled Friday)",
      "haven't had surgery",
      "insurance denied surgery",
      "Denied surgery",
      "not cleared after surgery",
      "Not cleared after\nsurgery: no",
      "Cleared after surgery: no",
      "Cleared after stroke, surgery: no",
      "Recovered from:\nSurgery: no",
      "no improvement since surgery",
      "no lifting after surgery",
      "no surgery complications",
      "surgery: no complications",
      "no surgery?",
      "no surgery: false",
      "no surgery since 2022",
      "no surgery in the last year",
      "No, surgery",
      "No. Surgery in May",
      "Allergies: no surgery: yes",
      "Smoker no\tSurgery",
      "no problems with my surgery",
      "no pain after surgery",
      "no issues, surgery went well",
      "no asthma or surgery complications",
      "no more surgery",
      "no surgery, doctor wants to operate in May",
      "no surgery, birth or stent complications",
      "no allergies, surgery",
    ],
    heart_condition: [
      "no longer has chest pain but had a heart attack",
      "no longer has chest pain",
      "no chest pain at rest, chest pain on stairs",
      "no chest pain at rest",
      "no chest pain\nat rest",
      "No chest pain. Except on stairs.",
      "No chest pain, only on stairs",
      "no chest pain - only on stairs",
      "no chest pain, but it comes back when I run",
      "no chest pain today",
      "no recent chest pain",
      "I had no chest pain",
      "no severe chest pain",
      "no new heart problems",
      "no chest pain on medication",
      "On beta blockers, no chest pain",
      "At rest, no chest pain",
      "If I rest, no chest pain",
      "No chest pain. Takes metoprolol",
      "Doctor says no heart disease",
      "I have no idea if my heart condition is serious",
      "I have no idea if my heart condition matters",
      "not sure, no heart disease",
      "I hope no heart disease",
      "no heart disease?",
      "I am worried though the doctors at the clinic found\nno heart disease",
      "no doubt heart disease",
      "no heart rate limit",
      "no heart medication",
      "no medication for heart disease",
      "no treatment, heart failure",
      "no family history of heart disease",
      "not only heart disease",
      "no heart attack, just a warning",
      "never had a heart attack before 2020",
      "never had a heart attack until last year",
      "never treated my heart condition",
      "no cure for my heart disease",
      "no exercise, heart condition",
      "no exercise, heart condition or stroke",
      "no heart disease, stroke or surgery in the last year",
      "no heart disease or diabetes medication",
      "Heart disease: no change",
      "Heart disease: not controlled",
      "Heart disease: no improvement",
      "Heart disease - no treatment",
      "heart condition, no surgery",
      "no chest pain, stairs are hard",
      "No chest pain. Running brings it on.",
      "No heart disease. That was wrong.",
      "no heart disease, bypass in 2015",
      "no heart disease, valve replaced",
      "no other heart problems",
    ],
    hypertension: [
      "no medication for high blood pressure",
      "no high blood pressure on lisinopril",
      "On lisinopril, no high blood pressure",
      "no high blood pressure, takes lisinopril",
      "no high blood pressure, controlled with diet",
      "No high blood pressure any more",
      "no meds for hypertension",
      "No high blood pressure. BP 160/100",
      "no meds, high blood pressure",
      "High blood pressure: no medication",
    ],
    seizure_or_fainting: [
      "no seizures since 2020",
      "no seizures, 2 years now",
      "no seizures for 2 years",
      "No seizures. Takes Keppra",
      "epilepsy, no seizures",
    ],
    diabetes: [
      "no diabetes complications",
      "no diabetes medication",
      "no diabetes, on metformin",
      "not diabetic yet",
      "not diabetic, just prediabetic",
      "not only diabetic",
      "no type 1 diabetes",
      "no diabetes, a1c 7.2",
    ],
    asthma: ["no asthma attacks", "No asthma. Uses an inhaler daily", "asthma, no attacks"],
    stroke_or_aneurysm: ["no deficits after stroke", "Stroke: no lasting effects"],
    knee: ["no running, knee pain", "no knee pain when resting", "no squats because of knee pain"],
  };
  for (const [flag, phrases] of Object.entries(kept)) {
    for (const notes of phrases) assert.ok(flagsIn(notes).includes(flag), notes);
  }
});

test("notes never remove a condition ticked on the profile or written in another field", () => {
  for (const condition of ["heart_condition", "hypertension", "recent_surgery", "asthma"]) {
    const medicalNotes = "No heart disease, high blood pressure, surgery or asthma";
    assert.deepEqual(flagsIn(medicalNotes), []);
    assert.deepEqual(medicalFlags(profile({ medicalNotes, conditions: [condition] })), [condition]);
  }
  const elsewhere = profile({ medicalNotes: "no heart disease", injuries: "heart failure" });
  assert.deepEqual(medicalFlags(elsewhere), ["heart_condition"]);
  const drug = profile({ medicalNotes: "no high blood pressure", medications: "Lisinopril 10 mg" });
  assert.deepEqual(medicalFlags(drug), ["hypertension"]);
  const planned = profile({ injuries: "no surgery", medicalNotes: "Scheduled for Friday" });
  assert.deepEqual(medicalFlags(planned), ["recent_surgery"]);
});

test("pain in a check-in is passed on as written, whatever else it denies", () => {
  const pain = "no chest pain at rest, chest pain on stairs";
  assert.deepEqual(recoveryFlags([{ date: "2026-03-02", pain }], "2026-03-02"), [
    `reported_pain: ${pain}`,
  ]);
});

test("a long medical record is still read quickly", () => {
  const fillers = [
    "no known history of or no salt or ",
    "no heart disease, diabetes, surgery, ",
    "no any any known a an history of ",
    "heart disease, stroke, asthma or ",
    "no surgery. ",
  ];
  for (const filler of fillers) {
    const notes = `${filler.repeat(Math.floor(19_000 / filler.length))}; heart failure`;
    const started = performance.now();
    assert.match(withoutDenials(notes), /heart failure$/, filler);
    assert.ok(performance.now() - started < 500, filler);
  }
});
