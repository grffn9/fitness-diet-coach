import assert from "node:assert/strict";
import { test } from "node:test";
import { withoutOthers } from "../src/others.ts";
import { medicalFlags, needsClearance } from "../src/training.ts";
import { profile } from "./helpers.ts";

const flagsIn = (medicalNotes: string) => medicalFlags(profile({ medicalNotes }));

test("somebody else's condition sets no flag and doesn't hold training", () => {
  const others = [
    "My wife is pregnant",
    "My wife's pregnant",
    "My wife’s pregnant.",
    "my wife is 20 weeks pregnant",
    "My wife is six months pregnant with our second child",
    "My wife is pregnant and due in May",
    "My wife is pregnant, so I cook for two",
    "My wife is pregnant. She is due in May and she is on her feet a lot",
    "My wife is pregnant. She's 20 weeks along.",
    "My wife is currently pregnant and I am tired",
    "Wife is pregnant",
    "Partner is pregnant",
    "My wife Anna is pregnant",
    "my girlfriend is expecting",
    "My partner is expecting a baby",
    "My wife is expecting in May",
    "My sister just got pregnant",
    "I have two kids and my wife is pregnant",
    "Stressed because my wife is pregnant",
    "I think my wife is pregnant",
    "cooking for my pregnant wife",
    "I live with my wife, who is pregnant",
    "Busy with my wife's pregnancy",
    "my daughter is pregnant",
    "my wife is in her third trimester",
    "My wife is 20 weeks along",
    "My wife gave birth 3 weeks ago",
    "My wife had a c-section last month",
    "My partner had knee surgery",
    "My sister had surgery on Friday",
    "Caring for my wife after her surgery",
    "My friend had a stroke",
    "My wife has epilepsy",
    "My partner has asthma",
    "My sister has asthma and I train alone",
    "My daughter has a broken wrist",
    "my friend has a bad knee",
    "My husband hurt his back",
    "my husband had a heart attack last year",
    "My mother-in-law has heart disease",
    "my roommate has high blood pressure",
    "my kids have asthma",
    "My friend passed out at the gym",
    "My wife is pregnant\nVegetarian",
    "I'm not pregnant, my wife is pregnant",
    "My wife is pregnant, I'm not pregnant",
    "my son has a concussion",
    "My wife is diabetic",
    "My wife is expecting my child",
    "My wife is expecting our second child",
    "My partner's expecting twins",
    "Tired, my wife's expecting a baby in May",
    "my wife is pregnant and has asthma",
    "My wife is pregnant and I have two kids",
    "My daughter had surgery and my wife is pregnant",
    "My friend tore his ACL",
    "My wife is pregnant, can I train with her?",
    "My brother has a slipped disc",
    "My colleague had a knee replacement",
    "my wife's sister is pregnant",
    "my brother's wife is pregnant",
  ];
  for (const notes of others) {
    for (const field of ["injuries", "medications", "medicalNotes"]) {
      const p = profile({ [field]: notes });
      assert.deepEqual(medicalFlags(p), [], `${notes} in ${field}`);
      assert.equal(needsClearance(p), false, notes);
    }
  }
});

test("a condition still counts when it is or could be the person's own", () => {
  const kept: Record<string, string[]> = {
    pregnancy: [
      "my wife and I are pregnant",
      "we're pregnant",
      "Me and my wife are pregnant",
      "my wife says I'm pregnant",
      "My wife is pregnant and so am I",
      "My wife is pregnant. So am I.",
      "My wife is pregnant, I am too",
      "My wife is pregnant and I am",
      "My wife is pregnant too",
      "My wife is pregnant, me too",
      "both my wife and I are pregnant",
      "my wife is pregnant, I'm due in May",
      "My wife is happy I'm pregnant",
      "My husband is excited, pregnant with twins",
      "pregnant, my husband cooks",
      "Pregnant. My husband cooks",
      "my wife is pregnant and I'm pregnant",
      "My husband is helping with the pregnancy",
      "my sister is pregnant like me",
      "filling this in for my wife. my wife is pregnant",
      "Is my wife pregnant?",
      "my wife is a pregnant woman's coach, I'm pregnant",
      "My coach has a pregnancy program",
      "my trainer is pregnancy certified",
      "my sister isn't pregnant but I am",
      "My sister's pregnant and so might I be",
      "We are expecting our second child in May",
      "My wife and I are expecting a baby",
      "I'm a pregnant wife",
      "I'm a mother and pregnant",
      "My wife is expecting a baby and so am I",
      "since my daughter's pregnancy, leaking",
      "Mother is 20 weeks pregnant",
      "she is pregnant",
      "Patient lives with husband. She is pregnant",
      "our baby is 20 weeks along",
      "my daughter is 20 weeks along",
      "my wife is pregnant, I am the one carrying",
      "my wife was pregnant, now me",
      "The mother is pregnant",
      "Me, my wife is pregnant",
      "I and my wife is pregnant",
      "My wife is expecting me to rest while expecting a baby",
      "My wife is pregnant asthma since 2010",
      "my wife is pregnant. I'm pregnant with twins",
      "my wife is 45, pregnant",
      "My boyfriend knows I'm pregnant",
      "My husband got me pregnant",
      "my husband is why I'm expecting",
      "my husband's wife is pregnant",
      "my mother's daughter is pregnant",
      "My wife is pregnant (that's me)",
    ],
    lower_back: [
      "back pain since my son's birth",
      "My wife hurt my back",
      "My coach has back pain exercises for me",
      "helping my husband with back pain",
      "lower back stroke in 2020",
      "bad back stroke in 2020",
      "hurt my back stroke 2020",
      "I had back surgery",
    ],
    stroke_or_aneurysm: [
      "my father had a stroke",
      "my father had a stroke and so did I",
      "my friend had a stroke and so did I",
      "My father and my wife had a stroke",
      "lower back stroke in 2020",
      "bad back stroke in 2020",
      "My wife thinks I had a stroke",
      "My wife is a nurse. I had a stroke",
    ],
    heart_condition: [
      "my doctor says my heart is weak",
      "my husband had a heart attack and I had one too",
      "my father had a heart attack",
      "family history of heart disease",
      "My wife noticed my heart murmur",
      "My wife had me see a doctor about chest pain",
      "faint heart sounds",
      "heart failure",
      "faint, heart racing",
      "my father and my wife had a heart attack",
      "My brother has a bad heart",
    ],
    diabetes: ["My mother has type 2 diabetes"],
    asthma: [
      "I have my father's asthma",
      "I use my wife's asthma inhaler",
      "My sister and I have asthma",
      "My wife has asthma, I have asthma",
      "Like my sister, I have asthma",
      "same as my sister, my wife has asthma",
      "My sister has asthma, I get attacks when running",
      "My sister has asthma and so do I",
      "my wife is pregnant and I have asthma",
      "My wife is pregnant asthma since 2010",
      "My wife has asthma and I've got it as well",
      "my wife and my sister has asthma but not me",
      "my wife has asthma that I also have",
    ],
    recent_surgery: [
      "my wife's surgery was the same as mine",
      "my husband had knee surgery, I had it in May",
      "my wife had surgery and I had surgery",
      "I had back surgery",
      "my friend had surgery on my knee",
      "My wife had surgery; I had one last year",
    ],
    knee: [
      "my husband had knee surgery, I had it in May",
      "my friend has knee pain like me",
      "my husband has asthma, knee pain",
      "my friend had surgery on my knee",
      "My wife has a knee brace I use",
    ],
    seizure_or_fainting: ["I feel faint"],
    hypertension: ["my wife has high blood pressure, takes lisinopril"],
  };
  for (const [flag, phrases] of Object.entries(kept)) {
    for (const notes of phrases) assert.ok(flagsIn(notes).includes(flag), `${flag}: ${notes}`);
  }
});

test("a blood relative's condition still counts only where it can run in the family", () => {
  assert.deepEqual(flagsIn("My father had a heart attack and knee surgery"), ["heart_condition"]);
  assert.deepEqual(flagsIn("My sister has high blood pressure and asthma"), ["hypertension"]);
  assert.deepEqual(flagsIn("My daughter is epileptic"), ["seizure_or_fainting"]);
  assert.deepEqual(flagsIn("My wife is epileptic"), []);
});

test("only the other person's condition goes, and the rest of the notes still counts", () => {
  assert.deepEqual(flagsIn("My wife is pregnant and I have a bad knee"), ["knee"]);
  assert.deepEqual(flagsIn("My husband has asthma. Heart failure"), ["heart_condition"]);
  assert.deepEqual(flagsIn("My husband has asthma\tpregnant").includes("pregnancy"), true);
  const medicalNotes = "My wife is pregnant";
  const ticked = profile({ medicalNotes, conditions: ["pregnancy"] });
  assert.deepEqual(medicalFlags(ticked), ["pregnancy"]);
  assert.deepEqual(medicalFlags(profile({ medicalNotes, injuries: "20 weeks pregnant" })), [
    "pregnancy",
  ]);
  // A due date on the profile is the person's own.
  assert.deepEqual(medicalFlags(profile({ medicalNotes, pregnancyDueDate: "2026-09-01" })), [
    "pregnancy",
  ]);
  const treated = profile({ medicalNotes: "My wife has asthma", medications: "Albuterol" });
  assert.deepEqual(medicalFlags(treated), ["asthma"]);
});

test("a swimming stroke and a faint heart are no condition", () => {
  const words = [
    "backstroke",
    "I swim back stroke",
    "Back stroke twice a week",
    "back stroke",
    "Swims backstroke and breaststroke",
    "not for the faint-hearted",
    "faint of heart",
    "Not for the faint of heart.",
    "faint hearted",
    "I'm not fainthearted",
    "Light-hearted, whole-hearted, hearty meals",
    "I feel faint-hearted about squats",
  ];
  for (const notes of words) assert.deepEqual(flagsIn(notes), [], notes);
});

test("a long medical record is still read quickly for other people", () => {
  const fillers = [
    "my wife is ",
    "my wife has a bad a bad ",
    "my wife has asthma and ",
    "my wife is pregnant. ",
    "she has asthma. ",
    "20 weeks ",
  ];
  for (const filler of fillers) {
    const notes = `${filler.repeat(Math.floor(19_000 / filler.length))}; heart failure`;
    const started = performance.now();
    assert.match(withoutOthers(notes), /heart failure$/, filler);
    assert.ok(performance.now() - started < 500, filler);
  }
});
