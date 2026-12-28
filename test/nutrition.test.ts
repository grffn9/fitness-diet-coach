import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allergenRules,
  allergensInProse,
  bmr,
  checkMealLimits,
  checkMeals,
  dailyFoodBudget,
  dailyTargets,
  dietRules,
  drinkingAllowance,
  mealGuidance,
  mealLimits,
  mentionsAlcohol,
  plannedDietStyle,
  weightTrend,
} from "../src/nutrition.ts";
import type { CheckIn, Meal, MealLimits, Profile, Targets } from "../src/types.ts";
import { profile } from "./helpers.ts";

const meal = (
  slot: string,
  title: string,
  ingredients: string[],
  extra: Partial<Meal> = {},
): Meal => ({
  slot,
  title,
  suggestedTime: "12:00",
  ingredients,
  instructions: "",
  recipe: ["Prep the ingredients.", "Cook and serve."],
  prepMinutes: 10,
  eatingMinutes: 20,
  estimatedCost: null,
  drink: "",
  alcoholDrinks: 0,
  calories: 500,
  proteinG: 30,
  carbsG: 50,
  fatG: 15,
  ...extra,
});

test("BMR uses Mifflin-St Jeor", () => {
  assert.equal(bmr({ sex: "male", age: 30, heightCm: 180 }, 80), 1780);
  assert.equal(bmr({ sex: "female", age: 30, heightCm: 165 }, 60), 1320.25);
});

test("targets follow the goal and the day", () => {
  const p = profile({ goal: "lose_fat", activityLevel: "moderate" });
  const train = dailyTargets(p, [], { trainingDay: true });
  const rest = dailyTargets(p, [], { trainingDay: false });
  // 1780 × 1.55 × 0.8 = 2207, ±100 for the day.
  assert.equal(train.calories, 2310);
  assert.equal(rest.calories, 2110);
  assert.equal(train.proteinG, 160);
  assert.ok(train.carbsG > 0 && train.fatG > 0);
});

test("kidney disease replaces the goal's protein with a careful figure", () => {
  const ckd = { medicalNotes: "stage 4 CKD, nephrologist limits protein to 48 g/day" };
  for (const goal of ["lose_fat", "build_muscle", "general_health"]) {
    for (const kidney of [ckd, { conditions: ["kidney_disease"] }]) {
      const plain = dailyTargets(profile({ goal }), [], { trainingDay: true });
      const t = dailyTargets(profile({ goal, ...kidney }), [], { trainingDay: true });
      assert.equal(t.proteinG, 64, goal);
      assert.equal(t.calories, plain.calories, goal);
      assert.ok(Math.abs(t.proteinG * 4 + t.carbsG * 4 + t.fatG * 9 - t.calories) <= 10, goal);
      assert.match(t.why.join(" "), /64 g instead of a goal-based target.*clinician/);
      assert.doesNotMatch(plain.why.join(" "), /kidney/i);
    }
  }
  const keto = profile({ goal: "lose_fat", dietStyle: "keto", ...ckd });
  assert.equal(dailyTargets(keto, [], { trainingDay: true }).proteinG, 64);
  const beans = profile({ goal: "lose_fat", medicalNotes: "eats kidney beans, had kidney stones" });
  assert.equal(dailyTargets(beans, [], { trainingDay: true }).proteinG, 160);
});

test("with kidney disease a low-protein day passes and a very high one doesn't", () => {
  const ckd = profile({ medicalNotes: "stage 4 CKD" });
  const targets = { ...TARGETS, proteinG: 64 };
  const about = (person: Profile, proteinG: number) => {
    const meals = day([{ proteinG }, { proteinG: 0 }, { proteinG: 0 }]);
    const problems = checkMealLimits(person, meals, targets, LIMITS);
    return problems.filter((p) => p.includes("protein"));
  };
  for (const proteinG of [20, 48, 64, 96]) assert.deepEqual(about(ckd, proteinG), []);
  assert.match(about(ckd, 400)[0] ?? "", /400 g protein, too much with kidney disease.*64 g/);
  assert.match(about(profile(), 48)[0] ?? "", /48 g protein but the target is 64 g/);
  assert.deepEqual(about(profile(), 400), [], "nobody else gets an upper limit");
});

test("keto training-day reason does not say carbs", () => {
  const ketoProfile = profile({ goal: "lose_fat", activityLevel: "moderate", dietStyle: "keto" });
  const keto = dailyTargets(ketoProfile, [], { trainingDay: true });
  const omnivore = dailyTargets(profile({ goal: "lose_fat", activityLevel: "moderate" }), [], {
    trainingDay: true,
  });
  const ketoLine = keto.why.find((line) => line.startsWith("Training day:"));
  assert.ok(ketoLine);
  assert.doesNotMatch(ketoLine, /mostly carbs/i);
  assert.ok(omnivore.why.includes("Training day: +100 kcal, mostly carbs."));
});

test("a stalled cut drops 150 kcal, a fast one adds 150", () => {
  const p = profile({ goal: "lose_fat", activityLevel: "moderate" });
  const flat: CheckIn[] = [
    { date: "2026-11-06", weightKg: 80 },
    { date: "2026-11-13", weightKg: 80.1 },
    { date: "2026-11-20", weightKg: 80 },
    { date: "2026-11-26", weightKg: 80 },
  ];
  assert.ok(Math.abs(weightTrend(p, flat).kgPerWeek ?? 1) < 0.05);
  assert.equal(dailyTargets(p, flat, { trainingDay: true }).calories, 2160);

  const fast: CheckIn[] = [
    { date: "2026-11-06", weightKg: 84 },
    { date: "2026-11-13", weightKg: 83 },
    { date: "2026-11-20", weightKg: 82 },
    { date: "2026-11-26", weightKg: 81 },
  ];
  const t = dailyTargets(p, fast, { trainingDay: true });
  assert.ok(t.why.some((w) => w.includes("+150 kcal")));
});

test("keto macros add up to the calories across goals and body sizes", () => {
  const goals = [
    ["lose_fat", 2.0],
    ["build_muscle", 1.8],
    ["strength", 1.8],
    ["recomposition", 2.0],
    ["endurance", 1.4],
    ["general_health", 1.2],
  ] as const;
  // The last two are over BMI 25, so protein goes by 25 × 1.8² = 81 kg and 25 × 1.6² = 64 kg.
  const bodies = [
    { sex: "female", age: 70, heightCm: 150, weightKg: 45, proteinKg: 45 },
    { sex: "male", age: 30, heightCm: 180, weightKg: 95, proteinKg: 81 },
    { sex: "female", age: 45, heightCm: 160, weightKg: 140, proteinKg: 64 },
  ];
  for (const [goal, perKg] of goals) {
    for (const { proteinKg, ...body } of bodies) {
      for (const trainingDay of [true, false]) {
        const p = profile({ ...body, goal, dietStyle: "keto" });
        const t = dailyTargets(p, [], { trainingDay });
        const label = `${goal}, ${body.weightKg} kg, training ${trainingDay}`;
        assert.equal(t.carbsG, 25, label);
        assert.equal(t.proteinG, Math.round(perKg * proteinKg), label);
        const total = 4 * t.proteinG + 4 * t.carbsG + 9 * t.fatG;
        // Fat is a whole number of grams, so it can be off by half of one.
        assert.ok(Math.abs(total - t.calories) <= 4.5, `${label}: ${total} vs ${t.calories} kcal`);
      }
    }
  }
});

test("keto during pregnancy gets the usual split, at least 175 g of carbs and a reason", () => {
  const goals = ["lose_fat", "build_muscle", "recomposition", "endurance", "general_health"];
  // From a very low calorie target to a high one.
  const bodies = [
    { age: 45, heightCm: 145, weightKg: 45, activityLevel: "sedentary" },
    { age: 40, heightCm: 150, weightKg: 58, activityLevel: "sedentary" },
    { age: 32, heightCm: 165, weightKg: 70, activityLevel: "light" },
    { age: 30, heightCm: 160, weightKg: 120, activityLevel: "sedentary" },
    { age: 25, heightCm: 180, weightKg: 80, activityLevel: "active" },
  ];
  const fewer: string[] = [];
  for (const goal of goals) {
    for (const body of bodies) {
      for (const conditions of [["pregnancy"], ["pregnancy", "kidney_disease"]]) {
        for (const trainingDay of [true, false]) {
          const label = `${goal}, ${body.weightKg} kg, ${conditions}, training ${trainingDay}`;
          const p = profile({ ...body, sex: "female", goal, conditions, dietStyle: "keto" });
          const usual = { ...p, dietStyle: "omnivore" as const };
          const options = { trainingDay, pregnancy: true };
          const t = dailyTargets(p, [], options);
          const split = dailyTargets(usual, [], options);
          assert.ok(t.carbsG >= 175, `${label}: ${t.carbsG} g carbs`);
          const macrosOf = (x: typeof t) => [x.calories, x.proteinG, x.carbsG, x.fatG];
          assert.deepEqual(macrosOf(t), macrosOf(split), `${label}: the same on every diet`);
          const without = dailyTargets({ ...usual, conditions: [] }, [], { trainingDay });
          if (without.carbsG < 175) fewer.push(label);
          const total = 4 * t.proteinG + 4 * t.carbsG + 9 * t.fatG;
          assert.ok(Math.abs(total - t.calories) <= 10, `${label}: ${total} vs ${t.calories}`);
          assert.ok(t.fatG * 9 >= t.calories * 0.19, `${label}: ${t.fatG} g fat`);
          const kg = Math.min(body.weightKg, 25 * (body.heightCm / 100) ** 2);
          if (conditions.includes("kidney_disease"))
            assert.equal(t.proteinG, Math.round(0.8 * kg), label);
          else assert.ok(t.proteinG >= Math.round(1.2 * kg), `${label}: ${t.proteinG} g protein`);
          assert.match(t.caution ?? "", /Keto is off during pregnancy: .*clinician/, label);
          assert.ok(t.why.includes(t.caution ?? ""), label);
          assert.doesNotMatch(t.why.join(" "), /keto carbs stay/, label);
          assert.equal(split.caution, undefined, label);
        }
      }
    }
  }
  assert.ok(fewer.length > 5, "some of these would get under 175 g without a pregnancy");
});

test("a low calorie target in pregnancy trims protein no lower than the general amount", () => {
  const p = profile({
    sex: "female",
    age: 45,
    heightCm: 145,
    weightKg: 45,
    activityLevel: "sedentary",
    goal: "lose_fat",
    dietStyle: "keto",
    conditions: ["pregnancy"],
  });
  // 1200 kcal: 700 from carbs, 240 (a fifth) kept for fat, which leaves 65 g of protein, not 90.
  const t = dailyTargets(p, [], { trainingDay: false, pregnancy: true });
  assert.deepEqual([t.calories, t.proteinG, t.carbsG, t.fatG], [1200, 65, 175, 27]);
  assert.match(t.caution ?? "", /Protein is 65 g to leave room/);
});

test("the least carbs in pregnancy hold on every diet, and the reasons are true", () => {
  const body = { sex: "female", age: 45, heightCm: 145, weightKg: 45, activityLevel: "sedentary" };
  for (const dietStyle of ["omnivore", "vegetarian", "vegan", "pescatarian", "mediterranean"]) {
    const p = profile({ ...body, goal: "lose_fat", dietStyle, conditions: ["pregnancy"] });
    const t = dailyTargets(p, [], { trainingDay: false, pregnancy: true });
    assert.deepEqual([t.calories, t.proteinG, t.carbsG, t.fatG], [1200, 65, 175, 27], dietStyle);
    const why = t.why.join("\n");
    assert.match(why, /Carbs are raised to 175 g.* Protein is 65 g to leave room.*clinician/);
    assert.equal(t.caution, undefined);
    const training = dailyTargets(p, [], { trainingDay: true, pregnancy: true });
    assert.equal(training.carbsG, 175);
    assert.ok(training.why.includes("Training day: +100 kcal."), "the extra isn't carbs");
  }

  // Where fat alone makes room, protein stays and isn't mentioned.
  const light = { ...body, heightCm: 165, weightKg: 60, conditions: ["pregnancy"] };
  const fatOnly = dailyTargets(profile({ ...light, goal: "strength" }), [], {
    trainingDay: false,
    pregnancy: true,
  });
  assert.equal(fatOnly.carbsG, 175);
  assert.equal(fatOnly.proteinG, 108);
  assert.match(fatOnly.why.join("\n"), /Carbs are raised to 175 g/);
  assert.doesNotMatch(fatOnly.why.join("\n"), /Protein is/);

  // With plenty of calories, or no pregnancy, nothing changes.
  const active = { ...light, activityLevel: "active" };
  const roomy = dailyTargets(profile(active), [], { trainingDay: true, pregnancy: true });
  assert.ok(roomy.carbsG > 175);
  assert.ok(roomy.why.includes("Training day: +100 kcal, mostly carbs."));
  assert.doesNotMatch(roomy.why.join("\n"), /raised/);
  const other = dailyTargets(profile({ ...body, goal: "lose_fat" }), [], { trainingDay: false });
  assert.ok(other.carbsG < 175);
});

test("too few carbs in a pregnancy with diabetes leaves room for the clinician's number", () => {
  const low = (conditions: string[], medicalNotes = "") =>
    checkMealLimits(
      profile({ sex: "female", conditions, medicalNotes }),
      day([{ carbsG: 100 }, { carbsG: 0 }, { carbsG: 0 }]),
      { ...TARGETS, carbsG: 175 },
      LIMITS,
    ).find((p) => p.includes("carbs"));
  assert.match(
    low(["pregnancy"], "gestational diabetes") ?? "",
    /175 g, or the clinician's number/,
  );
  for (const conditions of [["pregnancy"], ["type2_diabetes"]]) {
    assert.equal(low(conditions), "meals have 100 g carbs but the target is 175 g");
  }
});

test("keto meals in pregnancy are checked against the new carbs and may have rice", () => {
  const ingredients = ["2 cups cooked rice"];
  const rice = (carbsG: number) =>
    day([{ carbsG }, { carbsG: 0 }, { carbsG: 0 }]).map((m) => ({ ...m, ingredients }));
  const targets = { ...TARGETS, carbsG: 175 };
  const carbs = (person: Profile, grams: number) =>
    checkMealLimits(person, rice(grams), targets, LIMITS).filter((p) => p.includes("carbs"));
  for (const pregnancy of [{ conditions: ["pregnancy"] }, { medicalNotes: "20 weeks pregnant" }]) {
    const p = profile({ sex: "female", dietStyle: "keto", ...pregnancy });
    assert.equal(plannedDietStyle(p), "omnivore");
    assert.deepEqual(carbs(p, 175), []);
    assert.deepEqual(carbs(p, 25), ["meals have 25 g carbs but the target is 175 g"]);
    assert.deepEqual(checkMeals(p, rice(175)), []);
  }
  const keto = profile({ dietStyle: "keto" });
  assert.equal(plannedDietStyle(keto), "keto");
  assert.match(checkMeals(keto, rice(25)).join(), /not keto/);
  const vegan = profile({ sex: "female", dietStyle: "vegan", conditions: ["pregnancy"] });
  assert.equal(plannedDietStyle(vegan), "vegan", "only keto is set aside");
});

test("keto with diabetes keeps its numbers and says to check with a clinician first", () => {
  const plain = dailyTargets(profile({ dietStyle: "keto" }), [], { trainingDay: true });
  assert.equal(plain.carbsG, 25);
  assert.equal(plain.caution, undefined);
  assert.doesNotMatch(plain.why.join(" "), /clinician|diabetes/i);
  for (const diabetes of [
    { conditions: ["type1_diabetes"] },
    { conditions: ["type2_diabetes"] },
    { medicalNotes: "diabetic, takes metformin" },
  ]) {
    const t = dailyTargets(profile({ dietStyle: "keto", ...diabetes }), [], { trainingDay: true });
    const { caution, why, ...macros } = t;
    assert.match(caution ?? "", /Keto with diabetes: check with your clinician first/);
    assert.deepEqual(why, [...plain.why, caution]);
    assert.deepEqual({ ...macros, why: plain.why }, plain);
    const omnivore = dailyTargets(profile(diabetes), [], { trainingDay: true });
    assert.equal(omnivore.caution, undefined, "only keto gets the note");
  }
  const both = profile({ dietStyle: "keto", conditions: ["pregnancy", "type2_diabetes"] });
  const t = dailyTargets(both, [], { trainingDay: true, pregnancy: true });
  assert.ok(t.carbsG >= 175);
  assert.match(t.caution ?? "", /Keto is off during pregnancy.*clinician/);
});

test("other diet styles keep fat at 28% of calories, with carbs as the rest", () => {
  for (const dietStyle of ["omnivore", "vegan", "mediterranean"]) {
    const p = profile({ goal: "lose_fat", activityLevel: "moderate", dietStyle });
    const t = dailyTargets(p, [], { trainingDay: false });
    // 2107 kcal before rounding: 590 from fat, 640 from protein, the rest from carbs.
    assert.deepEqual([t.calories, t.proteinG, t.carbsG, t.fatG], [2110, 160, 218, 66], dietStyle);
  }
});

test("too little weight data gives no trend", () => {
  const p = profile();
  assert.equal(weightTrend(p, [{ date: "2026-11-26", weightKg: 79 }]).kgPerWeek, null);
  assert.equal(weightTrend(p, [{ date: "2026-11-26", weightKg: 79 }]).latestKg, 79);
});

/** Weigh-ins a week apart, the last on 2026-11-26. */
const weighIns = (...kgs: [number, number, number]): CheckIn[] =>
  ["2026-11-12", "2026-11-19", "2026-11-26"].map((date, i) => ({ date, weightKg: kgs[i]! }));

const pregnant = (goal: Profile["goal"]) =>
  profile({
    goal,
    sex: "female",
    heightCm: 165,
    weightKg: 70,
    activityLevel: "light",
    conditions: ["pregnancy"],
  });

const TREND_CUT = /flat|Gaining over|−150|−100 kcal to limit/;

test("pregnancy never gets a deficit from the goal", () => {
  for (const goal of ["lose_fat", "recomposition"] as const) {
    const t = dailyTargets(pregnant(goal), [], { trainingDay: true, pregnancy: true });
    // 1420.25 × 1.375 = 1953, +100 for training.
    assert.equal(t.calories, 2050);
    assert.ok(t.why.includes("No weight-loss calorie deficit during pregnancy."));
  }
});

test("a flat or rising weight never lowers calories during pregnancy", () => {
  const options = { trainingDay: true, pregnancy: true };
  const flat = dailyTargets(pregnant("lose_fat"), weighIns(70, 70, 70), options);
  assert.equal(flat.calories, 2050);
  // At the latest 70.8 kg: 1428.25 × 1.375 = 1964, +100 for training.
  const rising = dailyTargets(pregnant("lose_fat"), weighIns(70, 70.4, 70.8), options);
  assert.equal(rising.calories, 2060);
  for (const t of [flat, rising]) {
    assert.ok(t.why.includes("No weight-loss calorie deficit during pregnancy."));
    assert.doesNotMatch(t.why.join(" "), TREND_CUT);
  }
});

test("gaining fast doesn't lower a muscle or strength target during pregnancy", () => {
  for (const goal of ["build_muscle", "strength"] as const) {
    const p = pregnant(goal);
    const gaining = weighIns(70, 70.5, 71);
    const options = { trainingDay: true, pregnancy: true };
    const steady = dailyTargets(p, gaining.slice(-1), options);
    const t = dailyTargets(p, gaining, options);
    assert.equal(t.calories, steady.calories);
    assert.doesNotMatch(t.why.join(" "), TREND_CUT);
    // The same weigh-ins still trim the target without a pregnancy.
    assert.equal(dailyTargets(p, gaining, { trainingDay: true }).calories, steady.calories - 100);
  }
});

test("losing weight fast still raises calories during pregnancy", () => {
  const options = { trainingDay: true, pregnancy: true };
  const t = dailyTargets(pregnant("lose_fat"), weighIns(72, 71, 70), options);
  assert.equal(t.calories, 2200);
  assert.ok(t.why.some((w) => w.includes("+150 kcal")));
});

test("a rest day stays at maintenance during pregnancy, and the reasons say so", () => {
  const p = pregnant("lose_fat");
  const t = dailyTargets(p, [], { trainingDay: false, pregnancy: true });
  // 1420.25 × 1.375 = 1953, to the nearest 10.
  assert.equal(t.calories, 1950);
  assert.ok(t.why.includes("Rest day: no calorie cut during pregnancy."));
  assert.doesNotMatch(t.why.join(" "), /−100 kcal/);
  // Without a pregnancy, a rest day still takes 100 kcal off.
  const other = dailyTargets({ ...p, goal: "general_health" }, [], { trainingDay: false });
  assert.equal(other.calories, 1850);
  assert.ok(other.why.includes("Rest day: −100 kcal."));
});

const NO_DEFICIT = /No calorie deficit/;
const DAYS = [{ trainingDay: true }, { trainingDay: false }];

/** Maintenance to the nearest 10 kcal, plus 100 on a training day. */
const uncut = (p: Profile, kg: number, trainingDay: boolean) => {
  const factor = { sedentary: 1.2, light: 1.375, moderate: 1.55, active: 1.725 }[p.activityLevel];
  return Math.round((bmr(p, kg) * factor + (trainingDay ? 100 : 0)) / 10) * 10;
};

/** People whose calories are never cut, each with the reason the targets give. */
const NEVER_CUT: [Record<string, unknown>, RegExp][] = [
  [{ age: 13, weightKg: 42, heightCm: 160 }, /before age 18/],
  [{ age: 17 }, /before age 18/],
  [{ age: 25, weightKg: 45, heightCm: 175, targetWeightKg: 55 }, /under the usual range/],
  [{ age: 25, weightKg: 56.6, heightCm: 175 }, /under the usual range/],
  [{ weightKg: 42, heightCm: 170, medicalNotes: "anorexia nervosa" }, /eating disorder/],
  [{ medicalNotes: "In recovery from bulimia" }, /eating disorder/],
];

test("nobody under 18, underweight or with an eating disorder gets a deficit", () => {
  for (const [person, reason] of NEVER_CUT) {
    for (const goal of ["lose_fat", "recomposition", "general_health"] as const) {
      const p = profile({ sex: "female", goal, ...person });
      for (const day of DAYS) {
        const t = dailyTargets(p, [], day);
        const label = JSON.stringify([person, goal, day]);
        assert.equal(t.calories, uncut(p, p.weightKg, day.trainingDay), label);
        const leftOut = goal !== "general_health" || !day.trainingDay;
        assert.equal(t.why.filter((w) => reason.test(w)).length, leftOut ? 1 : 0, label);
        assert.doesNotMatch(t.why.join(" "), /−/, label);
      }
    }
  }
});

test("the weight trend never cuts calories for them either", () => {
  for (const [person] of NEVER_CUT) {
    const lose = profile({ sex: "female", goal: "lose_fat", ...person });
    const kg = lose.weightKg;
    const flat = dailyTargets(lose, weighIns(kg, kg, kg), { trainingDay: true });
    assert.equal(flat.calories, uncut(lose, kg, true));
    const gaining = weighIns(kg - 1, kg - 0.5, kg);
    for (const goal of ["build_muscle", "strength"] as const) {
      const p = { ...lose, goal };
      const t = dailyTargets(p, gaining, { trainingDay: false });
      assert.ok(t.calories >= uncut(p, kg, false), JSON.stringify([person, goal]));
      assert.doesNotMatch([...flat.why, ...t.why].join(" "), TREND_CUT);
    }
    const falling = dailyTargets(lose, weighIns(kg + 2, kg + 1, kg), { trainingDay: true });
    assert.ok(falling.why.some((w) => w.includes("+150 kcal")));
  }
});

test("the latest weigh-in decides whether someone is underweight or at their target", () => {
  const p = profile({ goal: "lose_fat", heightCm: 175, weightKg: 58, targetWeightKg: 57 });
  assert.doesNotMatch(dailyTargets(p, [], { trainingDay: true }).why.join(" "), NO_DEFICIT);
  const at = (weightKg: number) =>
    dailyTargets(p, [{ date: "2026-11-26", weightKg }], { trainingDay: true }).why.join(" ");
  assert.match(at(57), /at or below your target weight/);
  assert.match(at(56), /under the usual range/);
});

test("an eating disorder is found in the notes however it's written", () => {
  const texts = [
    "Eating disorder in my teens",
    "eating-disorders clinic",
    "history of disordered eating",
    "anorexic for two years",
    "Annorexia",
    "bulimic",
    "bullimia",
    "diabulimia",
    "binge eating",
    "binge-eating disorder",
    "bingeing and purging",
    "binge/purge",
    "Orthorexia",
    "pregorexia",
    "ARFID",
    "EDNOS",
  ];
  for (const text of texts) {
    const t = dailyTargets(profile({ goal: "lose_fat", medicalNotes: text }), [], {
      trainingDay: true,
    });
    assert.match(t.why.join(" "), /eating disorder/, text);
  }
  const therapy = { kind: "ot", condition: "anorexia", active: false };
  for (const place of [
    { goalNotes: "recovering from anorexia" },
    { dietNotes: "recovering from anorexia" },
    { injuries: "stress fracture from anorexia" },
    { medications: "fluoxetine for bulimia" },
    { therapies: [therapy] },
  ]) {
    const t = dailyTargets(profile({ goal: "lose_fat", ...place }), [], { trainingDay: true });
    assert.match(t.why.join(" "), /eating disorder/, JSON.stringify(place));
  }
  for (const medicalNotes of [
    "Anorectal surgery in 2019",
    "Sleep disorder, eating late most nights",
    "I binge-watch TV and binge on podcasts",
    "Seen in the ED for a sprain",
  ]) {
    const t = dailyTargets(profile({ goal: "lose_fat", medicalNotes }), [], { trainingDay: true });
    assert.doesNotMatch(t.why.join(" "), NO_DEFICIT, medicalNotes);
  }
});

test("no deficit at or below the target weight, and the usual one above it", () => {
  for (const goal of ["lose_fat", "recomposition", "general_health"] as const) {
    for (const targetWeightKg of [80, 85]) {
      const p = profile({ goal, targetWeightKg });
      for (const day of DAYS) {
        const t = dailyTargets(p, weighIns(80, 80, 80), day);
        assert.equal(t.calories, uncut(p, 80, day.trainingDay));
        const leftOut = goal !== "general_health" || !day.trainingDay;
        assert.equal(/at or below your target weight/.test(t.why.join(" ")), leftOut);
        assert.doesNotMatch(t.why.join(" "), /−/);
      }
    }
    for (const day of DAYS) {
      assert.deepEqual(
        dailyTargets(profile({ goal, targetWeightKg: 79.9 }), weighIns(80, 80, 80), day),
        dailyTargets(profile({ goal }), weighIns(80, 80, 80), day),
      );
    }
  }
});

test("someone gaining toward a target weight keeps the usual plan, but never under maintenance", () => {
  const gaining = weighIns(79, 79.5, 80);
  for (const day of DAYS) {
    const bulk = profile({ goal: "build_muscle" });
    assert.deepEqual(
      dailyTargets({ ...bulk, targetWeightKg: 90 }, gaining, day),
      dailyTargets(bulk, gaining, day),
    );
  }
  // 5% over maintenance is less than the 200 kcal a rest day and a fast gain take off.
  const strength = profile({ goal: "strength", targetWeightKg: 90 });
  const t = dailyTargets(strength, gaining, { trainingDay: false });
  assert.equal(t.calories, uncut(strength, 80, false));
  assert.match(t.why.join(" "), /at or below your target weight\. Held at maintenance/);
  const past = dailyTargets({ ...strength, targetWeightKg: 79 }, gaining, { trainingDay: false });
  assert.ok(past.calories < t.calories);
});

test("an adult at BMI 18.5 or an 18-year-old still gets the usual deficit", () => {
  const p = profile({ goal: "lose_fat", age: 18, heightCm: 200, weightKg: 74 });
  const t = dailyTargets(p, [], { trainingDay: true });
  assert.ok(t.calories < uncut(p, 74, true));
  assert.ok(t.why.some((w) => w.includes("-20%")));
  assert.doesNotMatch(t.why.join(" "), NO_DEFICIT);
});

test("the constraint check catches gluten but allows gluten-free swaps", () => {
  const p = profile({ constraints: ["gluten_free"] });
  const problems = checkMeals(p, [
    meal("Lunch", "Turkey wrap", ["1 whole wheat tortilla", "100 g turkey"]),
    meal("Dinner", "Stir fry", ["2 tbsp soy sauce", "150 g tofu"]),
    meal("Breakfast", "Pancakes", ["gluten-free pancake mix"]),
    meal("Snack", "Noodles", ["rice noodles", "tamari", "corn tortilla"]),
  ]);
  assert.deepEqual(problems, [
    "Lunch: 'Turkey wrap' (gluten)",
    "Lunch: '1 whole wheat tortilla' (gluten)",
    "Dinner: '2 tbsp soy sauce' (gluten)",
    "Breakfast: 'Pancakes' (gluten)",
    "Snack: 'Noodles' (gluten)",
  ]);
});

test("dairy, nut, vegan, allergy and dislike rules", () => {
  const p = profile({
    constraints: ["dairy_free", "nut_free"],
    dietStyle: "vegan",
    allergies: "sesame",
    dislikes: "olives",
  });
  const problems = checkMeals(p, [
    meal("Breakfast", "Oats", ["oat milk", "1 tbsp peanut butter", "coconut flakes"]),
    meal("Lunch", "Salad", ["feta", "olives", "sesame seeds", "walnuts", "vegan sausage"]),
    meal("Dinner", "Curry", ["chicken thigh", "coconut cream", "honey"]),
  ]);
  assert.deepEqual(problems, [
    "Lunch: 'feta' (dairy, not vegan)",
    "Lunch: 'olives' (dislike: olives)",
    "Lunch: 'sesame seeds' (allergy: sesame)",
    "Lunch: 'walnuts' (tree nuts)",
    "Dinner: 'chicken thigh' (not vegan)",
    "Dinner: 'honey' (not vegan)",
  ]);
});

/** Which of `foods` the check reports for this profile, each tried as a meal's only ingredient. */
const reported = (p: ReturnType<typeof profile>, foods: string[]) =>
  foods.filter((food) => checkMeals(p, [meal("Lunch", "Bowl", [food])]).length > 0);

test("an allergy is caught in its plural, singular and food-group forms", () => {
  const pairs: [allergy: string, food: string][] = [
    ["peanuts", "2 tbsp peanut butter"],
    ["eggs", "1 egg"],
    ["tree nuts", "30 g almonds"],
    ["nuts", "cashews"],
    ["nuts", "peanuts"],
    ["shellfish", "150 g shrimp"],
    ["shellfish", "calamari"],
    ["crustaceans", "crab"],
    ["fish", "salmon fillet"],
    ["fish", "swordfish steak"],
    ["seafood", "cod"],
    ["seafood", "prawns"],
    ["dairy", "cheddar"],
    ["milk", "1 scoop whey"],
    ["cheese", "gouda"],
    ["soy", "tofu"],
    ["gluten", "2 slices wheat bread"],
    ["celiac disease", "barley"],
    ["wheat", "couscous"],
    ["sesame", "tahini"],
    ["strawberries", "1 strawberry"],
    ["strawberry", "strawberries"],
    ["tomatoes", "1 tomato"],
    ["peaches", "1 peach"],
    ["corn", "1 tbsp cornstarch"],
    ["Severe peanut allergy", "peanuts"],
    ["cow's milk", "yogurt"],
    ["macadamia nuts", "macadamias"],
    ["treenuts", "walnuts"],
    ["shell fish", "lobster"],
    ["dairy-free", "butter"],
  ];
  for (const [allergies, food] of pairs) {
    assert.deepEqual(
      checkMeals(profile({ allergies }), [meal("Lunch", "Bowl", [food])]),
      [`Lunch: '${food}' (allergy: ${allergies.toLowerCase()})`],
      `${allergies} with ${food}`,
    );
  }
});

test("allergies joined by and, & or a slash are checked separately", () => {
  for (const allergies of ["peanuts and kiwis", "peanuts & kiwis", "Peanuts/kiwis"]) {
    assert.deepEqual(
      checkMeals(profile({ allergies }), [meal("Lunch", "Bowl", ["peanuts", "1 kiwi", "rice"])]),
      ["Lunch: 'peanuts' (allergy: peanuts)", "Lunch: '1 kiwi' (allergy: kiwis)"],
      allergies,
    );
  }
  const both = profile({ allergies: "peanuts and shellfish" });
  assert.deepEqual(reported(both, ["peanuts", "shrimp"]), ["peanuts", "shrimp"]);
  // A disliked dish keeps its "and".
  const dislikes = profile({ dislikes: "mac and cheese" });
  assert.deepEqual(reported(dislikes, ["mac and cheese", "cheese"]), ["mac and cheese"]);
});

test("the drink is checked against the same rules as the ingredients", () => {
  const p = profile({ allergies: "milk", constraints: ["dairy_free"], dislikes: "cola" });
  const drinking = (drink: string) => checkMeals(p, [meal("Lunch", "Bowl", ["rice"], { drink })]);
  assert.deepEqual(drinking("300 ml whole milk"), [
    "Lunch: '300 ml whole milk' (dairy, allergy: milk)",
  ]);
  assert.deepEqual(drinking("Cola"), ["Lunch: 'Cola' (dislike: cola)"]);
  assert.equal(drinking("Iced latte").length, 1);
  for (const fine of ["", "Water", "Oat milk latte", "Latte with soy milk", "Coffee, no milk"]) {
    assert.deepEqual(drinking(fine), [], fine);
  }
  const keto = profile({ dietStyle: "keto", constraints: ["gluten_free"] });
  for (const drink of ["Tea without sugar", "Ginger beer"]) {
    assert.deepEqual(checkMeals(keto, [meal("Lunch", "Bowl", [], { drink })]), [], drink);
  }
});

test("a planned meal's food counts as left out only when the text clearly says so", () => {
  const p = profile({ allergies: "peanuts, milk, eggs", constraints: ["gluten_free"] });
  const caught = [
    "Zero-lactose milk",
    "No-butter cream sauce",
    "Zero fat milk",
    "Tiramisu (no raw eggs)",
    "Porridge, no whole milk",
    "No-bake peanut bars",
    "No-cook peanut noodles",
    "No-bake oat or peanut bars",
    "No added sugar jam or peanut spread",
    "No garlic bread",
    "No sugar added peanut spread",
    "Noodles with or without peanuts",
    "Can't be made without eggs",
    "Dairy-free sauce for cheese",
    // Ordering words mean something else in a recipe.
    "Remove the peanut noodles from the heat",
    "Hold the cheese in the fridge",
    "Skip the cheese",
    "Swap the milk for water",
    "Leave out the butter to soften",
    "Avoid browning the butter",
    "Add the milk without boiling",
  ];
  assert.deepEqual(reported(p, caught), caught);
  const fine = [
    "Coffee, no milk",
    "Granola without any peanuts",
    "Salad (no eggs or cheese)",
    "Oat milk instead of milk",
    "Curry free of peanuts",
    "Does not contain eggs",
    "Tea, zero added milk",
  ];
  assert.deepEqual(reported(p, fine), []);
});

/** Which of `steps` the check reports, each tried as the only recipe step of a meal. */
const reportedSteps = (p: Profile, ingredients: string[], steps: string[]) =>
  steps.filter(
    (step) => checkMeals(p, [meal("Lunch", "Bowl", ingredients, { recipe: [step] })]).length > 0,
  );

test("an allergen only the recipe or instructions name is reported", () => {
  const p = profile({ allergies: "peanuts" });
  const lunch = meal("Lunch", "Bowl", ["rice"], {
    instructions: "Top with peanut sauce",
    recipe: ["Cook the rice. Stir in 2 tbsp peanut butter, then rest."],
  });
  assert.deepEqual(checkMeals(p, [lunch]), [
    "Lunch: 'Top with peanut sauce' (allergy: peanuts)",
    "Lunch: 'Stir in 2 tbsp peanut butter' (allergy: peanuts)",
  ]);
  // One line is enough when the ingredients already show it.
  assert.deepEqual(checkMeals(p, [{ ...lunch, ingredients: ["peanut butter"] }]), [
    "Lunch: 'peanut butter' (allergy: peanuts)",
  ]);
  const caught = [
    "Contains peanut sauce",
    "May contain peanuts",
    "Not suitable for a peanut allergy",
    "Don't add the peanuts until the end",
    "Remove the peanut noodles from the heat",
    "Skip the salt and add peanut butter",
    "Skip the bread and peanut sauce",
    "Swap the rice for peanut noodles",
    "No more than 1 tbsp peanut butter",
    "No-cook peanut noodles",
    "No cheese, peanut sauce on the side",
    "Make sure the peanut sauce is warm",
    "Check the chicken is cooked, then add peanut sauce",
    "Watch for the peanut sauce to bubble",
    "The peanut sauce can be left out",
    "Leave out the peanuts if you prefer",
    "Ask for extra peanut sauce",
    "Use a peanut-free pan then peanut sauce",
    "Peanuts removed from the shell",
    "Without peanuts it is bland, so add peanuts",
  ];
  assert.deepEqual(reportedSteps(p, ["rice"], caught), caught);
});

test("prose that leaves an allergen out or warns about it isn't reported", () => {
  const fine = [
    "No peanuts",
    "Ask for it without peanuts",
    "Use a peanut-free sauce",
    "Swap the peanut sauce for tahini",
    "Use tahini instead of peanut butter",
    "Check that the sauce has no nuts or peanuts",
    "Check the label for peanuts",
    "Ask whether the sauce contains peanuts",
    "Tell the kitchen about your peanut allergy",
    "Made without nuts, dairy or peanuts",
    "Free from gluten, dairy and peanuts",
    "Doesn't use peanuts",
    "Cook without peanuts until crisp",
    "Avoid sauces made with peanuts",
    "The peanut sauce is left off",
    "Butter the pan",
  ];
  assert.deepEqual(reportedSteps(profile({ allergies: "peanuts" }), ["rice"], fine), []);
});

test("a recipe may name a safe swap by its short name, but not a food it doesn't have", () => {
  const p = profile({ allergies: "milk, tree nuts", constraints: ["gluten_free"] });
  const swaps = ["200 g gluten-free penne", "oat milk", "vegan butter"];
  const steps = ["Cook the pasta for 10 minutes", "Pour in the milk", "Melt the butter"];
  assert.deepEqual(reportedSteps(p, swaps, steps), []);
  // Sunflower butter isn't used in place of butter.
  assert.deepEqual(reportedSteps(p, ["rice", "sunflower butter"], steps), steps);
  const cooking = [
    "Toast the rice in a dry pan",
    "Wrap in foil and rest",
    "Line a muffin tin",
    "Roll into walnut-sized balls",
    "Check the soy sauce is gluten-free",
  ];
  assert.deepEqual(reportedSteps(p, ["rice"], cooking), []);
  const wheat = ["Serve with toast", "Dust with flour", "Serve in the wrap"];
  assert.deepEqual(reportedSteps(p, ["rice"], wheat), wheat);
});

test("recipe steps aren't checked against dislikes, diet styles or limits like low sodium", () => {
  const p = profile({ dietStyle: "keto", dislikes: "olives", constraints: ["low_sodium"] });
  const steps = ["Keeps blood sugar steady", "Top with olives", "Add pickles"];
  assert.deepEqual(reportedSteps(p, ["beef"], steps), []);
});

test("dairy_free and gluten_free catch more cheeses, breads and plurals", () => {
  const dairy = ["buttermilk", "gouda", "2 cheeses", "cheeseburger", "gruyère"];
  assert.deepEqual(reported(profile({ constraints: ["dairy_free"] }), dairy), dairy);
  const gluten = ["sourdough", "1 hamburger bun", "ciabatta", "flatbread", "toast", "baguettes"];
  assert.deepEqual(reported(profile({ constraints: ["gluten_free"] }), gluten), gluten);
});

test("an allergy written with extra words still finds the food", () => {
  const wordings = [
    "kiwi allergy",
    "allergic to kiwi",
    "severe kiwi",
    "kiwi (anaphylaxis)",
    "Kiwi: anaphylaxis",
    "Kiwi - hives",
    "kiwi-allergic",
    "I'm deathly allergic to kiwis.",
    "I can’t eat raw kiwi",
    "Food allergies: kiwi",
    "kiwi gives me an itchy mouth",
    "any kind of kiwi",
    "kiwi fruit allergy",
    "anything containing kiwi",
    "1. kiwi",
    "- kiwi",
    "no known allergies except kiwi",
    "not sure about kiwi",
    "peanut allergy with kiwi intolerance",
  ];
  for (const allergies of wordings) {
    const problems = checkMeals(profile({ allergies }), [
      meal("Lunch", "Bowl", ["1 kiwi", "rice"]),
    ]);
    assert.equal(problems.length, 1, `${allergies}: ${problems.join()}`);
    assert.match(problems[0]!, /^Lunch: '1 kiwi' \(allergy: .*\)$/, allergies);
  }
});

test("allergies joined by or, plus, brackets or a full stop are checked separately", () => {
  for (const allergies of [
    "peanuts or kiwi",
    "peanuts and/or kiwi",
    "peanuts plus kiwi",
    "peanuts + kiwi",
    "peanuts (kiwi too)",
    "Peanuts. Kiwi.",
  ]) {
    assert.deepEqual(
      reported(profile({ allergies }), ["peanuts", "1 kiwi", "rice"]),
      ["peanuts", "1 kiwi"],
      allergies,
    );
  }
});

test("text that says there are no allergies adds no rule", () => {
  for (const allergies of [
    "no known allergies",
    "No known food or drug allergies.",
    "none",
    "None that I know of",
    "NKDA",
    "N/A",
    "NA",
    "no",
    "--",
    "Nothing known",
    "I don't have any allergies",
    "I don’t have any food allergies at this time",
    "no allergies or intolerances",
    "not aware of any",
    "seasonal allergies",
  ]) {
    assert.deepEqual(dietRules(profile({ allergies })), [], allergies);
  }
});

test("extra words don't make an allergy cover unrelated foods", () => {
  const cases: [allergies: string, foods: string[]][] = [
    ["severe kiwi allergy", ["severely burnt toast", "all-purpose flour", "mild salsa"]],
    ["allergic to bell peppers", ["black pepper", "bell-shaped pasta"]],
    ["cream of tartar allergy", ["sour cream", "tartar sauce"]],
    ["red meat allergy", ["red onion", "crab meat"]],
    ["St. John's wort", ["steak", "strawberries"]],
    ["yellow no. 5", ["yellow onion"]],
    ["bee and cat allergy", ["beef", "beets", "catfish"]],
    ["half-and-half", ["half an avocado"]],
    ["dust allergy", ["cocoa-dusted almonds"]],
    ["coconut milk allergy", ["cheddar"]],
    ["tree nut allergy", ["peanut butter"]],
  ];
  for (const [allergies, foods] of cases) {
    assert.deepEqual(reported(profile({ allergies }), foods), [], allergies);
  }
  for (const food of ["cream of tartar", "beef and bell peppers", "yellow no. 5"]) {
    const allergies = "cream of tartar allergy, allergic to bell peppers, yellow no. 5";
    assert.deepEqual(reported(profile({ allergies }), [food]), [food]);
  }
});

test("foods that only sound like an allergen still pass", () => {
  const allowed: [Parameters<typeof profile>[0], string[]][] = [
    [
      { constraints: ["dairy_free"], allergies: "milk" },
      [
        "almond milk",
        "soy-milk",
        "peanut butter",
        "dairy-free cheddar",
        "vegan cream cheese",
        "butter beans",
      ],
    ],
    [{ constraints: ["dairy_free"] }, ["lactose-free milk"]],
    [{ allergies: "lactose" }, ["lactose-free cottage cheese"]],
    [
      { constraints: ["nut_free"], allergies: "nuts" },
      [
        "coconut",
        "coconut milk",
        "nutmeg",
        "butternut squash",
        "water chestnuts",
        "nut-free pesto",
      ],
    ],
    [{ allergies: "tree nuts" }, ["peanut butter"]],
    [{ allergies: "pine nuts" }, ["almonds"]],
    [{ allergies: "peanuts" }, ["peanut-free granola", "almonds", "peanut-free satay sauce"]],
    [{ allergies: "eggs" }, ["eggplant", "egg-free mayo", "vegan mayo", "flax egg"]],
    [{ allergies: "fish" }, ["shellfish", "crayfish"]],
    [{ allergies: "shellfish" }, ["salmon", "oyster mushrooms", "oyster crackers"]],
    [{ allergies: "soy" }, ["coconut aminos", "soy-free mayo"]],
    [
      { constraints: ["gluten_free"], allergies: "gluten" },
      ["gluten-free hamburger bun", "rice noodles", "buckwheat", "lettuce bun", "tamari"],
    ],
    [{ allergies: "wheat" }, ["barley", "wheat-free bread"]],
    [{ allergies: "coconut milk" }, ["cheddar"]],
    [{ allergies: "peas" }, ["1 peach", "peanuts", "1 pear"]],
    [{ allergies: "strawberries" }, ["strawberry-free jam", "blueberries"]],
  ];
  for (const [changes, foods] of allowed) {
    assert.deepEqual(reported(profile(changes), foods), [], JSON.stringify(changes));
  }
});

const SHELLFISH_SETTINGS: Partial<Profile>[] = [
  { dietStyle: "vegetarian" },
  { dietStyle: "vegan" },
  { constraints: ["kosher"] },
  { constraints: ["shellfish_free"] },
  { allergies: "shellfish" },
];

test("mushrooms and other foods named after shellfish aren't shellfish", () => {
  const foods = [
    ...["200 g oyster mushrooms", "Oyster mushroom risotto", "king oyster mushrooms, sliced"],
    ...["1 tbsp vegetarian oyster sauce", "vegan oyster sauce", "2 tbsp mushroom oyster sauce"],
    ...["mushroom oyster sauce", "tofu with mushroom oyster sauce", "oyster crackers"],
    ...["lobster mushrooms", "2 crab apples", "1 crab apple", "crab apple jelly", "crabapples"],
  ];
  const others: Partial<Profile>[] = [
    { dietStyle: "pescatarian" },
    { constraints: ["halal"] },
    { allergies: "molluscs, crustaceans" },
    { allergies: "oysters, crab, lobster" },
    { allergies: "oyster" },
  ];
  for (const changes of [...SHELLFISH_SETTINGS, ...others]) {
    assert.deepEqual(reported(profile(changes), foods), [], JSON.stringify(changes));
  }
});

test("oysters are still reported beside mushrooms and in oyster sauce", () => {
  const foods = [
    ...["6 oysters", "1 oyster", "1 tbsp oyster sauce", "oysters and mushrooms"],
    ...["oyster, mushroom", "mushrooms in oyster sauce", "mushroom and oyster sauce"],
    ...["oyster mushrooms with oysters", "oyster mushrooms in oyster sauce", "smoked oysters"],
  ];
  const settings = [...SHELLFISH_SETTINGS, { allergies: "molluscs" }, { allergies: "oysters" }];
  for (const changes of settings) {
    assert.deepEqual(reported(profile(changes), foods), foods, JSON.stringify(changes));
  }
});

test("a shellfish allergy still reports names that could be read either way", () => {
  const foods = [
    ...["crab apple salad", "lobster mushroom ravioli", "beef and mushroom oyster sauce"],
    ...["chicken mushroom oyster sauce", "non-vegetarian oyster sauce", "crab and apple salad"],
  ];
  for (const changes of [{ allergies: "shellfish" }, { constraints: ["shellfish_free"] }]) {
    assert.deepEqual(reported(profile(changes as Partial<Profile>), foods), foods);
  }
  const crab = ["crab", "crabmeat", "crab cakes", "imitation crab"];
  assert.deepEqual(reported(profile({ allergies: "crabs" }), crab), crab);
});

test("an allergy to mushrooms still covers oyster mushrooms", () => {
  const foods = ["oyster mushrooms", "king oyster mushrooms"];
  for (const allergies of ["mushrooms", "oyster mushrooms"]) {
    assert.deepEqual(reported(profile({ allergies }), foods), foods, allergies);
  }
});

test("a recipe step with oysters isn't excused by oyster mushrooms or vegetarian oyster sauce", () => {
  for (const allergies of ["shellfish", "oysters"]) {
    const rules = allergenRules(profile({ allergies }));
    const found = (step: string, foods: string[]) => allergensInProse(rules, step, foods).length;
    assert.equal(found("Fry the oyster mushrooms", ["oyster mushrooms"]), 0);
    assert.equal(found("Stir in the oyster sauce", ["vegetarian oyster sauce"]), 0);
    assert.equal(found("Stir in the oyster sauce", ["oyster mushrooms"]), 1);
    assert.equal(found("Shuck the oysters", ["oyster mushrooms"]), 1);
    assert.equal(found("Shuck the oysters", ["vegetarian oyster sauce"]), 1);
  }
});

test("a swap or a free-from label excuses only the allergen it names", () => {
  assert.deepEqual(reported(profile({ allergies: "milk" }), ["lactose-free milk"]), [
    "lactose-free milk",
  ]);
  const cases: [string, string][] = [
    ["peanuts", "tree nut-free peanut butter"],
    ["nuts", "peanut-free almond butter"],
    ["gluten", "wheat-free rye bread"],
    ["gluten", "potato bun"],
    ["gluten", "gluten-free pasta with breadcrumbs"],
    ["milk", "almond milk and cheddar"],
    ["milk", "hazelnut latte"],
    ["milk", "coconut cheesecake"],
    ["milk", "almond milk chocolate"],
    ["milk", "pistachio ice cream"],
    ["milk", "latte with whole milk"],
    ["eggs", "vegan bowl with egg"],
  ];
  for (const [allergies, food] of cases) {
    assert.deepEqual(reported(profile({ allergies }), [food]), [food], `${allergies}: ${food}`);
  }
});

/** Foods named in the singular, plural and other spellings, with the settings that rule them out. */
const HIDDEN_ALLERGENS: [settings: Partial<Profile>[], foods: string[]][] = [
  [
    [{ allergies: "eggs" }, { constraints: ["egg_free"] }, { dietStyle: "vegan" }],
    [
      ...["omelette", "2 omelettes", "omelet", "omelets", "frittata", "frittatas", "quiche"],
      ...["quiches", "hollandaise", "carbonara", "French toast"],
    ],
  ],
  [
    [{ allergies: "wheat" }, { allergies: "celiac disease" }, { constraints: ["gluten_free"] }],
    [
      ...["fettuccine", "fettuccini", "linguine", "linguini", "rigatoni", "pizza dough"],
      ...["pizza doughs", "pretzel", "pretzels", "teriyaki sauce", "chicken teriyaki", "kamut"],
      ...["phyllo", "filo", "fillo", "matzo", "matzos", "matzah", "matzo ball soup", "gyoza"],
      ...["cookie", "3 cookies", "cake", "cakes", "cupcakes", "shoyu"],
      ...["triticale", "einkorn", "farina", "freekeh"],
    ],
  ],
  [
    [{ allergies: "gluten" }, { constraints: ["gluten_free"] }],
    [
      ...["brewer's yeast", "brewer’s yeast", "brewers yeast", "oats", "50 g rolled oats"],
      ...["steel-cut oats", "oatmeal", "oat flour", "oat bread", "oatcakes", "oat bran"],
      ...["overnight oats with oat milk", "gluten-free granola with oats", "gf bun with oats"],
      "oats, gluten-free bread",
    ],
  ],
  [
    [{ allergies: "milk" }, { allergies: "lactose" }, { constraints: ["dairy_free"] }],
    [
      ...["skyr", "quark", "half-and-half", "half and half", "half & half", "dulce de leche"],
      ...["labneh", "labne", "curds", "curd", "asiago", "asiago cheese", "buttercream"],
      ...["panna cotta", "panna cottas", "tzatziki", "bechamel sauce", "béchamel"],
    ],
  ],
  [[{ allergies: "cheese" }], ["asiago", "quark", "labneh"]],
  [
    [{ allergies: "tree nuts" }, { allergies: "nuts" }, { constraints: ["nut_free"] }],
    ["filbert", "filberts", "frangipane", "gianduja", "praline", "pralines", "baklava"],
  ],
  [
    [{ allergies: "peanuts" }, { constraints: ["peanut_free"] }],
    [
      ...["mixed nuts", "mixed nut butter", "arachis oil", "PB&J", "PB & J", "PB and J", "PBJ"],
      "mixed nuts, no peanut butter",
    ],
  ],
  [
    [{ allergies: "sesame" }],
    [
      ...["halvah", "halva", "houmous", "hummus", "baba ganoush", "baba ghanoush", "gomasio"],
      ...["benne seeds", "benne seed"],
    ],
  ],
  [
    [{ allergies: "soy" }, { constraints: ["soy_free"] }],
    [
      ...["shoyu", "bean curd", "bean curds", "TVP", "textured vegetable protein"],
      ...["hoisin sauce", "teriyaki sauce"],
    ],
  ],
  [
    [{ allergies: "fish" }, { constraints: ["fish_free"] }, { dietStyle: "vegetarian" }],
    ["hake", "basa", "branzino", "bonito flakes", "Worcestershire sauce", "Worcester sauce"],
  ],
  [
    [{ allergies: "shellfish" }, { constraints: ["shellfish_free"] }, { dietStyle: "vegan" }],
    [
      ...["crabmeat", "crabcake", "crabcakes", "cockle", "cockles", "abalone", "abalones"],
      ...["conch", "conchs", "conches", "whelk", "whelks", "langostino", "langostinos"],
    ],
  ],
  [[{ allergies: "crustaceans" }], ["crabmeat", "crabcakes", "langostino"]],
  [[{ allergies: "molluscs" }], ["cockle", "abalone", "conch", "whelk"]],
  [
    [{ allergies: "shrimp" }, { allergies: "prawns" }, { allergies: "severe shrimp allergy" }],
    ["shrimp", "shrimps", "prawn", "6 king prawns", "prawn crackers"],
  ],
  [
    [{ allergies: "corn" }, { allergies: "maize" }, { allergies: "sweetcorn" }],
    [
      ...["corn", "corn on the cob", "cornstarch", "cornmeal", "cornbread", "sweetcorn", "maize"],
      ...["polenta", "masa harina", "popcorn"],
    ],
  ],
  [
    [{ allergies: "hazelnuts" }, { allergies: "filberts" }],
    ["hazelnut", "filberts"],
  ],
];

test("foods that contain an allergen without naming it are caught", () => {
  for (const [settings, foods] of HIDDEN_ALLERGENS) {
    for (const changes of settings) {
      assert.deepEqual(reported(profile(changes), foods), foods, JSON.stringify(changes));
    }
  }
});

test("free-from versions and lookalikes of those foods still pass", () => {
  const allowed: [Partial<Profile>[], string[]][] = [
    [
      [{ allergies: "eggs" }, { constraints: ["egg_free"] }, { dietStyle: "vegan" }],
      ["egg-free omelette", "vegan French toast", "vegan hollandaise", "chickpea flour omelette"],
    ],
    [
      [{ allergies: "gluten" }, { allergies: "wheat" }, { constraints: ["gluten_free"] }],
      [
        ...["gluten-free oats", "gluten-free tamari", "certified gluten-free steel-cut oats"],
        ...["gluten-free old fashioned rolled oats", "50 g rolled oats (gluten-free)"],
        ...[
          "oats, certified gluten-free",
          "GF rolled oats",
          "GF oat flour",
          "gluten-free oat bran",
        ],
        ...["gluten-free oatmeal raisin cookies", "gluten-free teriyaki sauce", "GF pizza dough"],
        ...[
          "GF pretzels",
          "oat milk",
          "oat-milk latte",
          "oat yogurt",
          "oat half-and-half",
          "goat stew",
        ],
        ...["2 rice cakes", "brown rice cake", "flourless chocolate cake", "chickpea rigatoni"],
        ...["hearts of palm linguine", "no oat flour", "nutritional yeast"],
      ],
    ],
    [[{ allergies: "wheat" }], ["oats", "oat flour", "oat bread", "oatcakes", "brewer's yeast"]],
    [
      [{ allergies: "milk" }, { constraints: ["dairy_free"] }],
      [
        ...["bean curd", "soybean curd", "tofu curds", "dairy-free tzatziki", "coconut skyr"],
        ...["dairy-free half-and-half", "oat half-and-half", "vegan buttercream", "vegan bechamel"],
      ],
    ],
    [[{ allergies: "peanuts" }], ["mixed nuts (no peanuts)", "mixed nuts without peanuts"]],
    [[{ allergies: "tree nuts" }], ["PB&J", "nut-free baklava"]],
    [[{ allergies: "sesame" }], ["sesame-free hummus", "chickpeas"]],
    [[{ allergies: "soy" }], ["soy-free teriyaki sauce", "soy-free hoisin sauce", "lemon curd"]],
    [
      [{ allergies: "fish" }, { constraints: ["fish_free"] }],
      ["protein shake", "vegan Worcestershire sauce", "crabcakes", "basil"],
    ],
    [
      [{ allergies: "shellfish" }, { constraints: ["shellfish_free"] }],
      ["conchiglie", "concha", "cockerel", "abalone mushrooms", "hake"],
    ],
    [[{ allergies: "crustaceans" }], ["cockles", "conch"]],
    [[{ allergies: "molluscs" }], ["langostino", "crabmeat"]],
    [[{ allergies: "shrimp" }], ["crab", "clams", "shrimp-free paella"]],
    [
      [{ allergies: "corn" }],
      [
        ...["corned beef", "cornichons", "peppercorns", "acorn squash", "Cornish hen"],
        ...["garam masala", "corn-free tortilla", "cornflower tea"],
      ],
    ],
    [[{ allergies: "hazelnuts" }], ["almonds", "hazelnut-free spread"]],
  ];
  for (const [settings, foods] of allowed) {
    for (const changes of settings) {
      assert.deepEqual(reported(profile(changes), foods), [], JSON.stringify(changes));
    }
  }
});

test("vegetable and konjac noodles are gluten-free, but wheat and unclear ones are reported", () => {
  const safe = [
    "200 g zucchini noodles",
    "1 pack shirataki noodles",
    "konjac noodles",
    "Shirataki noodle soup",
    "chicken with zucchini noodles",
  ];
  const reportedFoods = [
    "noodles",
    "egg noodles",
    "udon noodles",
    "wheat noodles",
    "zucchini noodles with udon",
    "shirataki noodles in soy sauce",
    "konjac wheat noodles",
    "zucchini and noodles",
    // Could be wheat pasta, bread or noodle soup with zucchini in it.
    "zucchini pasta",
    "zucchini bread",
    "chicken zucchini noodle soup",
  ];
  for (const changes of [
    { constraints: ["gluten_free"] },
    { allergies: "gluten" },
    { allergies: "wheat" },
  ] satisfies Partial<Profile>[]) {
    const found = reported(profile(changes), [...safe, ...reportedFoods]);
    assert.deepEqual(found, reportedFoods, JSON.stringify(changes));
  }
});

const TARGETS: Targets = { calories: 1500, proteinG: 90, carbsG: 150, fatG: 45, why: [] };
const LIMITS: MealLimits = {
  dailyBudget: 12,
  budgetNote: "84.00 weekly ÷ 7 days",
  cookingMinutes: 45,
  eatingMinutes: 25,
  maxDrinks: 0,
  drinkingNote: "No alcohol: you don't drink.",
};

/** Three meals that fit TARGETS and LIMITS; `changes` edits meal i. */
function day(changes: Partial<Meal>[] = []): Meal[] {
  const times = ["07:30", "12:30", "18:30"];
  return ["Breakfast", "Lunch", "Dinner"].map((slot, i) =>
    meal(slot, `${slot} bowl`, ["1 cup cooked rice", "100 g black beans"], {
      suggestedTime: times[i] ?? "12:00",
      estimatedCost: 3.5,
      ...changes[i],
    }),
  );
}

test("the food budget becomes a daily amount", () => {
  assert.deepEqual(dailyFoodBudget({ foodBudgetAmount: null, foodBudgetPeriod: "weekly" }), {
    amount: null,
    note: "",
  });
  assert.equal(dailyFoodBudget({ foodBudgetAmount: 84, foodBudgetPeriod: "weekly" }).amount, 12);
  assert.equal(dailyFoodBudget({ foodBudgetAmount: 15, foodBudgetPeriod: "daily" }).amount, 15);
  assert.equal(dailyFoodBudget({ foodBudgetAmount: 365, foodBudgetPeriod: "monthly" }).amount, 12);
  const limits = mealLimits(
    profile({ foodBudgetAmount: 70, foodBudgetPeriod: "weekly", cookingMinutes: 30 }),
  );
  assert.equal(limits.dailyBudget, 10);
  assert.match(limits.budgetNote, /70\.00 weekly/);
  assert.equal(limits.cookingMinutes, 30);
  assert.equal(limits.eatingMinutes, 30);
});

test("the drinking allowance follows the preference, the week so far and pregnancy", () => {
  assert.equal(drinkingAllowance(profile({ drinkingLevel: "none" })).maxDrinks, 0);
  assert.equal(drinkingAllowance(profile({ drinkingLevel: "moderate" })).maxDrinks, 2);
  const woman = profile({ sex: "female", drinkingLevel: "regular", drinksPerWeek: 10 });
  assert.equal(drinkingAllowance(woman).maxDrinks, 1, "1 a day for women");
  assert.equal(drinkingAllowance(woman, { pregnancy: true }).maxDrinks, 0);
  assert.match(drinkingAllowance(woman, { pregnancy: true }).note, /pregnancy/);
  const occasional = profile({ drinkingLevel: "occasional", drinksPerWeek: 2 });
  assert.equal(drinkingAllowance(occasional, { recentDrinks: 1 }).maxDrinks, 1);
  assert.equal(drinkingAllowance(occasional, { recentDrinks: 2 }).maxDrinks, 0);
  assert.match(drinkingAllowance(occasional, { recentDrinks: 2 }).note, /already planned/);
});

test("nobody under 21 gets a drinking allowance, whatever they chose", () => {
  for (const drinkingLevel of ["none", "occasional", "moderate", "regular"]) {
    for (const drinksPerWeek of [null, 14]) {
      for (const age of [13, 20]) {
        const young = profile({ age, drinkingLevel, drinksPerWeek });
        const { maxDrinks, note } = drinkingAllowance(young);
        assert.equal(maxDrinks, 0, `${drinkingLevel} at ${age}`);
        assert.match(note, drinkingLevel === "none" ? /you don't drink/ : /you're under 21/);
        assert.equal(mealLimits(young).maxDrinks, 0);
        assert.equal(mealLimits(young).drinkingNote, note);
      }
      const at = (age: number) =>
        drinkingAllowance(profile({ age, drinkingLevel, drinksPerWeek }), { recentDrinks: 1 });
      assert.deepEqual(at(21), at(30), `${drinkingLevel} at 21`);
    }
  }
  for (const [sex, cap] of [
    ["male", 2],
    ["female", 1],
  ] as const) {
    const adult = profile({ age: 21, sex, drinkingLevel: "moderate" });
    assert.equal(drinkingAllowance(adult).maxDrinks, cap, sex);
  }
});

test("alcohol is found in drinks and ingredients but not in alcohol-free swaps", () => {
  for (const text of ["1 glass red wine", "beer-battered cod", "2 tbsp mirin", "Gin and tonic"]) {
    assert.ok(mentionsAlcohol(text), text);
  }
  for (const text of [
    "red wine vinegar",
    "alcohol-free beer",
    "ginger ale",
    "Sparkling water, no alcohol",
    "non-alcoholic sparkling wine",
  ]) {
    assert.ok(!mentionsAlcohol(text), text);
  }
});

test("cocktails, spirits, liqueurs, wines and beers are found by name", () => {
  for (const text of [
    "Mojito",
    "2 mojitos",
    "Classic negroni",
    "Baileys on ice",
    "Bailey’s hot chocolate",
    "Piña colada",
    "Caipirinha",
    "Daiquiri",
    "Espresso martini",
    "Moscow mule",
    "Old Fashioned",
    "Old-fashioned with orange peel",
    "Bloody Mary",
    "White Russian",
    "Manhattan",
    "Aperol and soda",
    "Campari and orange juice",
    "Kahlúa coffee",
    "1 tbsp Cointreau",
    "Triple sec",
    "Amaretto sour",
    "Limoncello",
    "Jägermeister",
    "Crème de menthe",
    "Irish cream",
    "Absinthe",
    "Cachaça",
    "Assorted whiskies",
    "Jack and Coke",
    "Soda water with bitters",
    "Glass of port",
    "Port-poached pears",
    "Glass of rosé",
    "Pinot noir",
    "Pilsner",
    "White Claw",
    "Spiked lemonade",
  ]) {
    assert.ok(mentionsAlcohol(text), text);
  }
});

test("alcohol-free versions of a drink aren't alcohol", () => {
  for (const text of [
    "Virgin mojito",
    "Virgin margarita",
    "Virgin frozen strawberry daiquiri",
    "Virgin piña colada",
    "Virgin gin and tonic",
    "Mojito (virgin)",
    "Mojito mocktail",
    "Mocktail mojito",
    "Non-alcoholic negroni",
    "Negroni (non-alcoholic)",
    "Mojito, alcohol-free",
    "Heineken 0.0",
    "Heineken 0.0 beer",
    "Guinness 0.0 (330 ml)",
  ]) {
    assert.ok(!mentionsAlcohol(text), text);
  }
  for (const text of [
    "Virgin mojito with a shot of rum",
    "Virgin mojito or a margarita",
    "Virgin avocado oil and gin",
    "Red wine, virgin mojito",
    "Gin or a mocktail",
    "Extra virgin olive oil and white wine",
    "Extra-virgin olive oil, vodka sauce",
    "Hard seltzer, zero sugar",
  ]) {
    assert.ok(mentionsAlcohol(text), text);
  }
});

test("alcohol named after an alcohol-free drink is found", () => {
  for (const text of [
    "Non-alcoholic beer and a negroni",
    "Alcohol-free beer with a shot of vodka",
    "Heineken 0.0 plus a whisky",
    "Zero-proof spritz or a glass of prosecco",
    "Non-alcoholic red or white wine and a brandy",
  ]) {
    assert.ok(mentionsAlcohol(text), text);
  }
  for (const text of [
    "Non-alcoholic gin and tonic",
    "Non-alcoholic dark and stormy",
    "Alcohol-free red or white wine",
    "Non-alcoholic beer and a virgin mojito",
    "Alcohol-free wine with red wine vinegar",
    "A crisp non-alcoholic pick for beer lovers",
  ]) {
    assert.ok(!mentionsAlcohol(text), text);
  }
});

test("foods that share a word with a drink aren't alcohol", () => {
  for (const text of [
    "1/2 cup old-fashioned oats",
    "Old-fashioned (rolled) oats",
    "Old-fashioned or quick oats",
    "Rolled oats, old-fashioned",
    "Old-fashioned chicken soup",
    "Campari tomatoes",
    "Campari or cherry tomatoes",
    "Black Russian tomatoes",
    "Manhattan clam chowder",
    "Malibu chicken",
    "Port Salut cheese",
    "Porterhouse steak",
    "Corona beans",
    "Maraschino cherries",
    "Shrimp cocktail with cocktail sauce",
    "Fruit cocktail",
    "Scotch bonnet pepper",
    "Scotch egg",
    "Margarita pizza",
    "Champagne vinegar",
    "Red wine vinaigrette",
    "Champagne mango",
    "Bourbon vanilla extract",
    "Sugar alcohols",
    "Piña colada smoothie",
    "Irish cream coffee creamer",
    "Rosé pasta sauce",
    "Rose water",
    "Extra virgin olive oil",
    "Crostini",
    "Spritz of lemon juice",
    "Clam liquor",
    "Bitter greens",
    "Sour cream",
  ]) {
    assert.ok(!mentionsAlcohol(text), text);
  }
});

test("a plan inside the targets and limits has no problems", () => {
  assert.deepEqual(checkMealLimits(profile(), day(), TARGETS, LIMITS), []);
  const guidance = mealGuidance(day(), LIMITS);
  assert.equal(guidance.estimatedCost, 10.5);
  assert.equal(guidance.totalPrepMinutes, 30);
  assert.equal(guidance.drinks, 0);
  assert.equal(guidance.dailyBudget, 12);
});

test("calorie and macro misses are caught", () => {
  const problems = checkMealLimits(
    profile(),
    day([{ calories: 900, proteinG: 10, carbsG: 120, fatG: 40 }]),
    TARGETS,
    LIMITS,
  );
  assert.ok(problems.includes("meals add up to 1900 kcal but the target is 1500 kcal"));
  assert.ok(problems.includes("meals have 70 g protein but the target is 90 g"));
  assert.ok(problems.includes("meals have 220 g carbs but the target is 150 g"));
  assert.ok(problems.includes("meals have 70 g fat but the target is 45 g"));
});

test("going over the food budget, or leaving out a cost, is a problem", () => {
  assert.deepEqual(checkMealLimits(profile(), day([{ estimatedCost: 8 }]), TARGETS, LIMITS), [
    "meals cost about 15.00 but the food budget is 12.00 a day",
  ]);
  assert.deepEqual(
    checkMealLimits(profile(), day([{}, { estimatedCost: null }]), TARGETS, LIMITS),
    ["Lunch: estimatedCost is missing; estimate the ingredients' cost"],
  );
  const noBudget = { ...LIMITS, dailyBudget: null };
  assert.deepEqual(
    checkMealLimits(profile(), day([{ estimatedCost: null }]), TARGETS, noBudget),
    [],
    "no budget set, no cost needed",
  );
});

test("cooking and eating time limits are enforced", () => {
  const problems = checkMealLimits(
    profile(),
    day([{ prepMinutes: 5 }, { prepMinutes: 20 }, { prepMinutes: 30, eatingMinutes: 40 }]),
    TARGETS,
    LIMITS,
  );
  assert.deepEqual(problems, [
    "meals take 55 min to prepare but the cooking limit is 45 min a day",
    "Dinner: takes 40 min to eat but the limit is 25 min a meal",
  ]);
});

test("every meal needs a valid eating time, without overlapping the one before", () => {
  const problems = checkMealLimits(
    profile(),
    day([
      { suggestedTime: "breakfast time" },
      { suggestedTime: "12:30" },
      { suggestedTime: "12:40" },
    ]),
    TARGETS,
    LIMITS,
  );
  assert.deepEqual(problems, [
    `Breakfast: suggestedTime 'breakfast time' must be a 24-hour time like "07:30"`,
    "Lunch at 12:30 and Dinner at 12:40 overlap; space them at least 20 minutes apart",
  ]);
  assert.match(
    checkMealLimits(profile(), day([{ suggestedTime: "" }]), TARGETS, LIMITS)[0] ?? "",
    /Breakfast: suggestedTime must be/,
  );
});

test("meals that take real preparation need a step-by-step recipe", () => {
  const problems = checkMealLimits(
    profile(),
    day([
      { prepMinutes: 2, recipe: [] },
      { prepMinutes: 20, recipe: ["Cook it."] },
    ]),
    TARGETS,
    LIMITS,
  );
  assert.deepEqual(problems, [
    "Lunch: 'Lunch bowl' takes 20 min to make but has no step-by-step recipe; add the steps",
  ]);
});

test("non-drinkers get no alcohol, and drinkers stay inside today's allowance", () => {
  const boozy = day([
    { ingredients: ["150 g chicken", "50 ml white wine"] },
    {},
    { drink: "1 glass red wine (150 ml)", alcoholDrinks: 1 },
  ]);
  assert.deepEqual(checkMealLimits(profile(), boozy, TARGETS, LIMITS), [
    "Breakfast: '50 ml white wine' has alcohol. No alcohol: you don't drink.",
    "Dinner: '1 glass red wine (150 ml)' has alcohol. No alcohol: you don't drink.",
  ]);
  const drinker = { ...LIMITS, maxDrinks: 1, drinkingNote: "Up to 1 standard drink today." };
  assert.deepEqual(checkMealLimits(profile(), boozy, TARGETS, drinker), [], "cooking wine is fine");
  for (const text of [
    "Non-alcoholic beer and a negroni",
    "alcohol-free beer with a shot of vodka",
  ]) {
    for (const meal of [{ title: text }, { ingredients: [text] }, { drink: text }]) {
      assert.deepEqual(
        checkMealLimits(profile(), day([meal]), TARGETS, LIMITS),
        [`Breakfast: '${text}' has alcohol. No alcohol: you don't drink.`],
        text,
      );
    }
  }
  for (const drink of ["Non-alcoholic sparkling wine", "Non-alcoholic gin and tonic"]) {
    assert.deepEqual(checkMealLimits(profile(), day([{ drink }]), TARGETS, LIMITS), [], drink);
  }

  const twoBeers = day([{ drink: "1 lager" }, {}, { drink: "1 IPA", alcoholDrinks: 1 }]);
  assert.deepEqual(checkMealLimits(profile(), twoBeers, TARGETS, drinker), [
    "meals have 2 alcoholic drinks but the limit today is 1",
  ]);
  assert.equal(mealGuidance(twoBeers, drinker).drinks, 2);
});
