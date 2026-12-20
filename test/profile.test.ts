import assert from "node:assert/strict";
import { test } from "node:test";
import { parseProfile, ValidationError, withProfileDefaults } from "../src/profile.ts";
import type { TherapyProgram } from "../src/types.ts";
import { profile } from "./helpers.ts";

const knee: TherapyProgram = {
  kind: "pt",
  active: true,
  condition: "Left knee patellar tendinopathy",
  recommendedExercises: "Spanish squats",
  clinicianRestrictions: "No jumping",
};
const hand: TherapyProgram = {
  kind: "ot",
  active: true,
  condition: "Right wrist fracture recovery",
  recommendedExercises: "Putty grip squeezes",
  clinicianRestrictions: "No heavy gripping",
};
const shoulder: TherapyProgram = {
  kind: "pt",
  active: false,
  condition: "Old rotator cuff strain",
  recommendedExercises: "Band external rotations",
  clinicianRestrictions: "",
};

const problemsOf = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (error) {
    if (error instanceof ValidationError) return error.problems;
    throw error;
  }
  return [];
};

test("a profile keeps any number of PT and OT programs in order", () => {
  const p = profile({ therapies: [knee, hand, shoulder] });
  assert.deepEqual(p.therapies, [knee, hand, shoulder]);
  assert.equal("otPt" in p, false);
});

test("a program is active unless it says otherwise, and blank text is kept", () => {
  const p = profile({ therapies: [{ kind: "ot" }] });
  assert.deepEqual(p.therapies, [
    {
      kind: "ot",
      active: true,
      condition: "",
      recommendedExercises: "",
      clinicianRestrictions: "",
    },
  ]);
  assert.deepEqual(profile({}).therapies, []);
});

test("the old single OT/PT block becomes one program of unspecified type", () => {
  const p = profile({
    otPt: {
      enrolled: true,
      condition: "Shoulder impingement",
      recommendedExercises: "Scapular wall slides",
      clinicianRestrictions: "No overhead pressing",
    },
  });
  assert.deepEqual(p.therapies, [
    {
      kind: "unspecified",
      active: true,
      condition: "Shoulder impingement",
      recommendedExercises: "Scapular wall slides",
      clinicianRestrictions: "No overhead pressing",
    },
  ]);
  // Past notes stay on file but inactive; an empty, unenrolled block is no program at all.
  const past = profile({ otPt: { enrolled: false, condition: "Old ankle sprain" } });
  assert.equal(past.therapies[0]?.active, false);
  assert.deepEqual(profile({ otPt: { enrolled: false } }).therapies, []);
  // A list sent alongside the old block wins.
  assert.deepEqual(profile({ otPt: { enrolled: true }, therapies: [hand] }).therapies, [hand]);
});

test("profiles saved before programs existed load with their OT/PT as a program", () => {
  const saved: Record<string, unknown> = { ...profile({}) };
  delete saved.therapies;
  const legacy = withProfileDefaults({
    ...(saved as { age: number }),
    otPt: { enrolled: true, condition: "Hip bursitis", recommendedExercises: "Clamshells" },
  } as never);
  assert.deepEqual(legacy.therapies, [
    {
      kind: "unspecified",
      active: true,
      condition: "Hip bursitis",
      recommendedExercises: "Clamshells",
      clinicianRestrictions: "",
    },
  ]);
  assert.equal("otPt" in legacy, false);
  assert.deepEqual(withProfileDefaults(saved as never).therapies, []);
  const current = withProfileDefaults({ ...(saved as { age: number }), therapies: [knee] });
  assert.deepEqual(current.therapies, [knee]);
});

test("bad program input is reported with the program's number", () => {
  const base = profile({});
  assert.ok(
    problemsOf(() => parseProfile({ ...base, therapies: "knee" })).includes(
      "OT/PT programs must be a list",
    ),
  );
  const problems = problemsOf(() =>
    parseProfile({
      ...base,
      therapies: [knee, "hand", { kind: "speech" }, { kind: "pt", active: "yes" }],
    }),
  );
  assert.ok(problems.includes("OT/PT program 2 must be an object"), problems.join("; "));
  assert.ok(problems.some((p) => p.startsWith("OT/PT program 3 type must be one of")));
  assert.ok(problems.includes("OT/PT program 4 attending must be true or false"));
  assert.ok(
    problemsOf(() => parseProfile({ ...base, therapies: [{ kind: "pt", condition: 5 }] })).some(
      (p) => p.startsWith("OT/PT program 1: condition must be text"),
    ),
  );
});

test("a profile holds at most 20 programs", () => {
  const base = profile({});
  assert.equal(profile({ therapies: Array(20).fill(hand) }).therapies.length, 20);
  assert.ok(
    problemsOf(() => parseProfile({ ...base, therapies: Array(21).fill(hand) })).includes(
      "List at most 20 OT/PT programs",
    ),
  );
});
