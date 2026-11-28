import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chooseSplit,
  medicalFlags,
  needsClearance,
  nextSessionType,
  recoveryFlags,
  splitById,
} from "../src/training.ts";
import { profile } from "./helpers.ts";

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
