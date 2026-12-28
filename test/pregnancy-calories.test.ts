// Extra calories by trimester. Everyone here is made up.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { dietPrompt } from "../src/agents.ts";
import { ROOT } from "../src/app.ts";
import { dailyTargets, mealLimits } from "../src/nutrition.ts";
import { Planner } from "../src/planner.ts";
import { createServer, dashboardState } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { addDays, medicalFlags, parseDate } from "../src/training.ts";
import { parseProfile, withProfileDefaults } from "../src/profile.ts";
import type { CheckIn, Profile } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { openPage } from "./page-harness.ts";

const DATE = "2026-12-01";
/** The due date of someone `weeks` along on DATE. */
const dueAt = (weeks: number, days = 0) => addDays(DATE, 280 - weeks * 7 - days);

/** 165 cm and 62 kg: BMI 22.8. */
const person = (overrides: Record<string, unknown> = {}) =>
  profile({
    sex: "female",
    heightCm: 165,
    weightKg: 62,
    goal: "general_health",
    activityLevel: "light",
    conditions: ["pregnancy"],
    ...overrides,
  });

const targetsFor = (p: Profile, checkIns: CheckIn[] = [], trainingDay = true, date = DATE) =>
  dailyTargets(p, checkIns, {
    date,
    trainingDay,
    pregnancy: medicalFlags(p).includes("pregnancy"),
  });

/** What the due date adds to a person's target, before rounding to 10 kcal. */
function extraFor(p: Profile, checkIns: CheckIn[] = [], trainingDay = true): number {
  const without = targetsFor({ ...p, pregnancyDueDate: null }, checkIns, trainingDay);
  return targetsFor(p, checkIns, trainingDay).calories - without.calories;
}
const reasons = (p: Profile, checkIns: CheckIn[] = []) => targetsFor(p, checkIns).why.join("\n");

test("the second and third trimesters add 340 and 450 kcal, with the reason", () => {
  const cases: [number, number, number, RegExp][] = [
    [6, 0, 0, /First trimester: no extra calories/],
    [13, 6, 0, /First trimester/],
    [14, 0, 340, /Second trimester: \+340 kcal/],
    [27, 6, 340, /Second trimester/],
    [28, 0, 450, /Third trimester: \+450 kcal/],
    [40, 0, 450, /Third trimester/],
  ];
  for (const [weeks, days, extra, reason] of cases) {
    for (const flagged of [{}, { conditions: [], medicalNotes: "I'm pregnant" }]) {
      const p = person({ pregnancyDueDate: dueAt(weeks, days), ...flagged });
      for (const trainingDay of [true, false]) {
        assert.equal(extraFor(p, [], trainingDay), extra, `${weeks}+${days}`);
      }
      assert.match(reasons(p), reason);
      assert.match(reasons(p), /clinician/);
    }
  }
});

test("macros still add up, and protein doesn't move with the trimester", () => {
  for (const more of [{}, { conditions: ["pregnancy", "kidney_disease"] }, { dietStyle: "keto" }]) {
    const p = person({ pregnancyDueDate: dueAt(30), ...more });
    const t = targetsFor(p);
    assert.ok(Math.abs(4 * t.proteinG + 4 * t.carbsG + 9 * t.fatG - t.calories) <= 10);
    const without = targetsFor({ ...p, pregnancyDueDate: null });
    assert.equal(t.proteinG, without.proteinG);
    assert.equal(t.calories, without.calories + 450);
    assert.ok(t.carbsG >= 175);
  }
});

test("without a due date the target is maintenance and says to ask a clinician", () => {
  const t = targetsFor(person(), [], false);
  // (620 + 1031.25 − 150 − 161) × 1.375 = 1843.
  assert.equal(t.calories, 1840);
  assert.match(t.why.join("\n"), /no due date\. Ask your clinician/);
});

test("the extra is left out, and a clinician asked, where the usual figures don't fit", () => {
  const cases: [Record<string, unknown>, RegExp][] = [
    [{ weightKg: 50 }, /outside BMI 18\.5 to 24\.9/],
    [{ weightKg: 70 }, /outside BMI/],
    [{ weightKg: 95 }, /outside BMI/],
    [{ age: 16 }, /under 18/],
    [{ medicalNotes: "Pregnant with twins" }, /more than one baby/],
    [{ medicalNotes: "multiple pregnancy" }, /more than one baby/],
    [{ medicalNotes: "having 2 babies" }, /more than one baby/],
    [{ injuries: "expecting triplets" }, /more than one baby/],
    [{ medicalNotes: "not sure if twins" }, /more than one baby/],
  ];
  for (const [who, reason] of cases) {
    const p = person({ pregnancyDueDate: dueAt(30), ...who });
    assert.equal(extraFor(p), 0, JSON.stringify(who));
    assert.match(reasons(p), reason);
    assert.match(reasons(p), /Ask your clinician/);
  }
  for (const medicalNotes of [
    "one baby, not twins",
    "no twins",
    "sore quads",
    "takes a multivitamin",
  ]) {
    assert.equal(
      extraFor(person({ pregnancyDueDate: dueAt(30), medicalNotes })),
      450,
      medicalNotes,
    );
  }
  // The edges of the range, at 165 cm.
  for (const weightKg of [50.4, 68]) {
    assert.equal(extraFor(person({ pregnancyDueDate: dueAt(20), weightKg })), 340);
  }
});

test("a normal gain keeps the extra, and a gain past the usual range asks", () => {
  const p = person({ weightKg: 66, pregnancyDueDate: dueAt(36) });
  assert.equal(extraFor(p, [{ date: DATE, weightKg: 79 }]), 450, "BMI 29 now, 24.2 before");
  assert.equal(extraFor(p, [{ date: DATE, weightKg: 83 }]), 0);
  assert.match(reasons(p, [{ date: DATE, weightKg: 83 }]), /over 16 kg above/);
});

test("a due date that has passed counts for two weeks, then adds nothing", () => {
  const p = person({ goal: "lose_fat", pregnancyDueDate: addDays(DATE, -14) });
  assert.equal(extraFor(p), 450);
  assert.match(reasons(p), /due date has passed, so update/);
  const old = { ...p, pregnancyDueDate: addDays(DATE, -15) };
  assert.equal(extraFor(old), 0, "maintenance, still with no deficit");
  assert.match(reasons(old), /due date has passed\. Update or clear it/);
  const far = { ...p, pregnancyDueDate: addDays(DATE, 281) };
  assert.equal(extraFor(far), 0);
  assert.match(reasons(far), /over 40 weeks away/);
});

test("no goal, target weight or trend turns the extra into less than maintenance plus it", () => {
  const flat = [0, 7, 14].map((d) => ({ date: addDays(DATE, -d), weightKg: 62 }));
  const base = targetsFor(person(), flat).calories;
  for (const goal of ["lose_fat", "recomposition", "build_muscle", "strength", "endurance"]) {
    for (const targetWeightKg of [null, 50, 70]) {
      const p = person({ goal, targetWeightKg, pregnancyDueDate: dueAt(20) });
      assert.ok(targetsFor(p, flat).calories >= base + 340, `${goal}, target ${targetWeightKg}`);
    }
  }
});

test("a due date does nothing without a pregnancy", () => {
  const p = person({ conditions: [], pregnancyDueDate: dueAt(30) });
  assert.deepEqual(targetsFor(p), targetsFor({ ...p, pregnancyDueDate: null }));
  assert.doesNotMatch(reasons(p), /trimester|pregnan/i);
});

test("the due date is optional, has to be a real day, and old profiles load without it", () => {
  assert.equal(person().pregnancyDueDate, null);
  for (const empty of [null, "", undefined]) {
    assert.equal(person({ pregnancyDueDate: empty }).pregnancyDueDate, null);
  }
  for (const bad of ["2026-02-30", "soon", 20270301]) {
    const input = { ...person(), pregnancyDueDate: bad };
    assert.throws(() => parseProfile(input), /Due date must be a calendar day|must be text/);
  }
  assert.equal(person({ pregnancyDueDate: "2020-01-01" }).pregnancyDueDate, "2020-01-01");
  const old: Partial<Profile> & Pick<Profile, "age"> = person();
  delete old.pregnancyDueDate;
  assert.equal(withProfileDefaults(old).pregnancyDueDate, null);
  // Targets also cope with a profile that never went through the defaults, or was edited by hand.
  for (const odd of [old, { ...old, pregnancyDueDate: "March" }] as Profile[]) {
    assert.match(reasons(odd), /no due date/);
  }
});

test("the diet agent gets the new target, but not the due date", () => {
  const p = person({ pregnancyDueDate: dueAt(30) });
  const targets = targetsFor(p);
  const text = dietPrompt(p, {
    date: DATE,
    weekday: "Tuesday",
    trainingDay: true,
    sessionType: "push",
    targets,
    weightKgPerWeek: null,
    recent: [],
    limits: mealLimits(p, { pregnancy: true }),
  });
  assert.equal(JSON.parse(text).targets.calories, targets.calories);
  assert.ok(!text.includes(dueAt(30)));
});

test("a day is planned by its own trimester, and saved plans follow the due date", async () => {
  const store = new Store(":memory:");
  store.saveProfile(person({ pregnancyDueDate: dueAt(28), trainingDays: [0, 1, 2, 3, 4, 5, 6] }));
  const { asker } = scriptedAsker((agent, _attempt, messages) => {
    if (agent === "exercise") return WORKOUT;
    const { targets } = JSON.parse(messages[0]?.content ?? "{}");
    return meals(targets.calories, targets.proteinG);
  });
  const planner = new Planner(asker, store);
  const eve = addDays(DATE, -1);
  const state = () => dashboardState({ store, planner, now: () => parseDate(eve) });
  const plan = await planner.plan(eve);
  const { targetsByDate } = state();
  assert.equal(plan.meals.targets.calories, targetsByDate?.[eve]?.calories);
  assert.match(targetsByDate?.[eve]?.why.join() ?? "", /Second trimester/);
  assert.match(targetsByDate?.[DATE]?.why.join() ?? "", /Third trimester/);
  assert.deepEqual(state().plans?.[eve]?.meals.targets, plan.meals.targets);
  store.saveProfile(person({ pregnancyDueDate: null }));
  const now = state().plans?.[eve]?.meals;
  assert.match(now?.targets.why.join() ?? "", /no due date/);
  assert.equal(now?.targets.calories, plan.meals.targets.calories - 340);
  assert.match(now?.targetsNote ?? "", /targets have changed/);
  assert.deepEqual(store.plan(eve)?.meals.targets, plan.meals.targets, "as it was saved");
});

test("the form offers the due date only when pregnancy is ticked or written down", async (t) => {
  const store = new Store(":memory:");
  store.saveProfile(person());
  const { asker } = scriptedAsker(() => WORKOUT);
  const server = createServer({
    app: { status: async () => [] },
    store,
    planner: new Planner(asker, store),
    publicDir: path.join(ROOT, "public"),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const page = await openPage(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  const form = page.$("#profile-form");
  let ticked: string[] = [];
  Object.assign(form, {
    querySelectorAll: (selector: string) =>
      selector.includes('"conditions"') ? ticked.map((value) => ({ value })) : [],
  });
  const notes = form.medicalNotes!;
  const due = form.pregnancyDueDate!;
  const sent = () => page.eval("readProfile().pregnancyDueDate");
  due.value = "2027-03-01";
  const look = async () => {
    await page.fire(form, "input");
    return !page.$("#due-date").hidden;
  };

  notes.value = "asthma";
  ticked = ["asthma"];
  assert.equal(await look(), false);
  assert.equal(sent(), null, "off the form, the date is cleared");
  ticked = ["pregnancy"];
  assert.equal(await look(), true);
  assert.equal(sent(), "2027-03-01");
  due.value = "";
  assert.equal(sent(), null);
  // Any wording the server takes as a pregnancy shows it too.
  ticked = [];
  for (const text of [
    "20 weeks pregnant",
    "expecting a baby",
    "I'm expecting",
    "20 weeks  along",
    "5 months along",
    "12 weeks of gestation",
    "expectant mother",
    "third trimester",
  ]) {
    notes.value = text;
    assert.deepEqual(medicalFlags(profile({ medicalNotes: text })), ["pregnancy"], text);
    assert.equal(await look(), true, text);
  }
});
