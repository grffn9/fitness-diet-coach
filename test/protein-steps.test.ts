import assert from "node:assert/strict";
import { test } from "node:test";
import { dailyTargets } from "../src/nutrition.ts";
import type { Targets } from "../src/types.ts";
import { profile } from "./helpers.ts";

const GOALS = [
  ["lose_fat", 2.0],
  ["build_muscle", 1.8],
  ["strength", 1.8],
  ["recomposition", 2.0],
  ["endurance", 1.4],
  ["general_health", 1.2],
] as const;
const HEIGHTS = [145, 160, 180, 205];

/** Every 0.1 kg from about BMI 16 to 45 at a height. */
function weights(heightCm: number): number[] {
  const perBmi = (heightCm / 100) ** 2;
  const first = Math.ceil(16 * perBmi * 10);
  const last = Math.floor(45 * perBmi * 10);
  return Array.from({ length: last - first + 1 }, (_, i) => (first + i) / 10);
}

const macroCalories = (t: Targets) => 4 * t.proteinG + 4 * t.carbsG + 9 * t.fatG;

function targets(overrides: Record<string, unknown>, pregnancy = false, trainingDay = false) {
  return dailyTargets(profile(overrides), [], { trainingDay, pregnancy });
}

/** Fails where 0.1 kg more lowers protein, or raises it by more than 1 g. */
function assertSmooth(label: string, heightCm: number, at: (weightKg: number) => Targets) {
  let before: number | null = null;
  for (const weightKg of weights(heightCm)) {
    const { proteinG } = at(weightKg);
    if (before !== null) {
      const step: number = proteinG - before;
      assert.ok(
        step >= 0 && step <= 1,
        `${label}, ${heightCm} cm, ${weightKg} kg: ${before} g to ${proteinG} g`,
      );
    }
    before = proteinG;
  }
}

test("0.1 kg across BMI 30 doesn't move protein", () => {
  const at = (weightKg: number) => targets({ goal: "lose_fat", weightKg }).proteinG;
  // 2 g for each of the 81 kg that are BMI 25 at 180 cm.
  assert.equal(at(97.2), 162);
  assert.equal(at(97.3), 162);
});

test("protein never falls or jumps as weight rises, for every goal, height and diet", () => {
  for (const [goal] of GOALS) {
    for (const heightCm of HEIGHTS) {
      for (const dietStyle of ["omnivore", "keto"]) {
        for (const conditions of [[], ["kidney_disease"]]) {
          assertSmooth(`${goal}, ${dietStyle}, ${conditions.join()}`, heightCm, (weightKg) =>
            targets({ goal, heightCm, weightKg, dietStyle, conditions }),
          );
        }
      }
    }
  }
});

test("protein never falls or jumps during pregnancy, also where keto's carbs trim it", () => {
  for (const [goal] of GOALS) {
    for (const heightCm of HEIGHTS) {
      for (const dietStyle of ["omnivore", "keto"]) {
        for (const conditions of [["pregnancy"], ["pregnancy", "kidney_disease"]]) {
          const body = { sex: "female", age: 40, activityLevel: "sedentary" };
          let last = 0;
          for (const weightKg of weights(heightCm)) {
            const t = targets({ ...body, goal, heightCm, weightKg, dietStyle, conditions }, true);
            const label = `${goal}, ${dietStyle}, ${conditions.join()}, ${heightCm} cm, ${weightKg} kg`;
            assert.ok(t.proteinG >= last, `${label}: ${last} g to ${t.proteinG} g`);
            if (last) assert.ok(t.proteinG - last <= 3, `${label}: ${last} g to ${t.proteinG} g`);
            last = t.proteinG;
          }
        }
      }
    }
  }
});

test("protein goes by body weight up to BMI 25 and by the weight at BMI 25 above it", () => {
  for (const [goal, perKg] of GOALS) {
    // BMI 25 at 180 cm is 81 kg.
    for (const [weightKg, basis] of [
      [60, 60],
      [80, 80],
      [81, 81],
      [90, 81],
      [140, 81],
    ] as const) {
      const label = `${goal}, ${weightKg} kg`;
      assert.equal(targets({ goal, weightKg }).proteinG, Math.round(perKg * basis), label);
      const kidneys = targets({ goal, weightKg, conditions: ["kidney_disease"] });
      assert.equal(kidneys.proteinG, Math.round(0.8 * basis), `${label}, kidney disease`);
    }
  }
});

test("macros add up to the calorie target across weights, heights, goals and diets", () => {
  for (const [goal] of GOALS) {
    for (const heightCm of HEIGHTS) {
      for (const body of [
        { sex: "male", age: 30, activityLevel: "light" },
        // The lowest calories, where protein takes the largest share.
        { sex: "female", age: 80, activityLevel: "sedentary" },
      ]) {
        for (const dietStyle of ["omnivore", "keto"]) {
          for (const weightKg of weights(heightCm)) {
            const t = targets({ ...body, goal, heightCm, weightKg, dietStyle });
            const off = Math.abs(macroCalories(t) - t.calories);
            const label = `${goal}, ${dietStyle}, ${body.sex}, ${heightCm} cm, ${weightKg} kg`;
            // Calories round to 10 and each macro to a whole gram.
            assert.ok(off <= 12, `${label}: ${macroCalories(t)} vs ${t.calories} kcal`);
            assert.ok(t.carbsG >= 0 && t.fatG > 0, label);
          }
        }
      }
    }
  }
});
