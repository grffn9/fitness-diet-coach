import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { checkWorkout, EXERCISE_INSTRUCTIONS, exercisePrompt } from "../src/agents.ts";
import { ROOT } from "../src/app.ts";
import { formatPlan } from "../src/main.ts";
import { dailyTargets } from "../src/nutrition.ts";
import { Planner } from "../src/planner.ts";
import { ValidationError, withProfileDefaults } from "../src/profile.ts";
import { Store } from "../src/store.ts";
import { checkWorkoutSafety, chooseSplit } from "../src/training.ts";
import type { DayPlan, WorkoutPlan } from "../src/types.ts";
import { planFor } from "./meal-fixtures.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

// 2026-11-30 is a Monday, a training day for the default profile (Mon/Wed/Fri).
const MONDAY = "2026-11-30";

const OT = {
  kind: "ot",
  active: true,
  condition: "Right wrist fracture recovery",
  recommendedExercises: "Putty grip squeezes",
  clinicianRestrictions: "Keep OT exercises separate from the workout",
};

const OT_SESSION = {
  title: "Wrist OT",
  timing: "Evening",
  durationMinutes: 15,
  exercises: [
    {
      name: "Putty grip squeezes",
      sets: 3,
      reps: "10",
      rest: "30 s",
      intensity: "easy",
      notes: "",
    },
  ],
  notes: "Kept apart from the workout, as your OT asks.",
};

const STRETCH = {
  title: "Nightly stretch",
  timing: "Before bed",
  durationMinutes: 10,
  exercises: [
    { name: "Calf stretch", sets: 2, reps: "30 s", rest: "", intensity: "easy", notes: "" },
  ],
  notes: "",
};

const RUN = {
  title: "Easy run",
  timing: "Morning",
  durationMinutes: 30,
  exercises: [{ name: "Easy run", sets: 1, reps: "5 km", rest: "", intensity: "RPE 4", notes: "" }],
  notes: "",
};

const workout = (raw: Record<string, unknown>, overrides: Record<string, unknown> = {}) =>
  checkWorkout({ ...WORKOUT, ...raw }, { trainingDay: true, profile: profile(overrides) });

test("the profile takes a most-sessions-per-day number from 1 to 4, or leaves it to the coach", () => {
  assert.equal(profile({ maxSessionsPerDay: 2 }).maxSessionsPerDay, 2);
  assert.equal(profile({ maxSessionsPerDay: "3" }).maxSessionsPerDay, 3);
  assert.equal(profile({ maxSessionsPerDay: "auto" }).maxSessionsPerDay, "auto");
  assert.equal(profile().maxSessionsPerDay, "auto", "left out, the coach decides");
  for (const bad of [0, 5, "lots"]) {
    assert.throws(() => profile({ maxSessionsPerDay: bad }), /Sessions per day/);
    assert.throws(() => profile({ maxSessionsPerDay: bad }), ValidationError);
  }
});

test("a profile saved before the setting leaves sessions per day to the coach", () => {
  const { maxSessionsPerDay, ...old } = profile({ maxSessionsPerDay: 2 });
  assert.equal(maxSessionsPerDay, 2);
  assert.equal(withProfileDefaults(old).maxSessionsPerDay, "auto");
});

test("a workout keeps the extra sessions the model writes, and none when it writes none", () => {
  const plain = workout({});
  assert.deepEqual(plain.value?.extraSessions, []);
  assert.deepEqual(plain.problems, []);

  const { value, problems } = workout({ extraSessions: [STRETCH] }, { maxSessionsPerDay: 2 });
  assert.deepEqual(problems, []);
  assert.equal(value?.extraSessions?.length, 1);
  const extra = value!.extraSessions![0]!;
  assert.equal(extra.title, "Nightly stretch");
  assert.equal(extra.timing, "Before bed");
  assert.equal(extra.durationMinutes, 10);
  assert.equal(extra.exercises[0]?.name, "Calf stretch");
});

test("extra sessions past the profile's limit are a problem and are dropped", () => {
  const one = workout({ extraSessions: [STRETCH] }, { maxSessionsPerDay: 1 });
  assert.deepEqual(one.value?.extraSessions, []);
  assert.match(one.problems.join("\n"), /only one session a day/);

  const two = workout({ extraSessions: [STRETCH, RUN] }, { maxSessionsPerDay: 2 });
  assert.equal(two.value?.extraSessions?.length, 1);
  assert.match(two.problems.join("\n"), /at most 1 extra session/);

  // Left to the coach, the day still holds no more than 4 sessions in all.
  const coach = workout({ extraSessions: [STRETCH, RUN, OT_SESSION, STRETCH] });
  assert.equal(coach.value?.extraSessions?.length, 3);
  assert.match(coach.problems.join("\n"), /at most 3 extra sessions/);
});

test("past extra sessions, warm-ups and cool-downs reach the coach, so it knows when therapy work is due", () => {
  const p = profile({ therapies: [OT] });
  const yesterday = planFor("2026-11-29");
  yesterday.workout = {
    ...yesterday.workout,
    warmup: ["Chin tucks 10 reps"],
    cooldown: ["Doorway pec stretch"],
    extraSessions: [OT_SESSION as NonNullable<WorkoutPlan["extraSessions"]>[number]],
  };
  const prompt = JSON.parse(
    exercisePrompt(p, {
      date: MONDAY,
      weekday: "Monday",
      trainingDay: true,
      split: chooseSplit(p),
      sessionType: "full_body",
      flags: [],
      recent: [{ date: "2026-11-29", plan: yesterday }],
    }),
  );
  const day = prompt.recentHistory[0];
  const planned = day.planned;
  assert.deepEqual(planned.warmup, ["Chin tucks 10 reps"]);
  assert.deepEqual(planned.cooldown, ["Doorway pec stretch"]);
  assert.equal(day.extraSessions[0].title, "Wrist OT");
  assert.match(day.extraSessions[0].exercises[0], /Putty grip squeezes/);
});

test("an extra session obeys the same injury, equipment, time and intensity rules", () => {
  const p = profile({ injuries: "No lunges", sessionMinutes: 20, equipment: "bodyweight" });
  const extra: WorkoutPlan["extraSessions"] = [
    {
      ...RUN,
      exercises: [
        ...RUN.exercises,
        { name: "Walking lunges", sets: 2, reps: "10", rest: "", intensity: "RPE 5", notes: "" },
        { name: "Barbell curl", sets: 3, reps: "10", rest: "", intensity: "RPE 10", notes: "" },
      ],
    },
  ];
  const plan: WorkoutPlan = {
    ...WORKOUT,
    durationMinutes: 20,
    exercises: [],
    extraSessions: extra,
  };
  const problems = checkWorkoutSafety(p, plan, { trainingDay: true, flags: [], recent: [] }).join(
    "\n",
  );
  assert.match(problems, /restriction \("lunges"\): "Walking lunges"/);
  assert.match(problems, /"Barbell curl" requires barbell/);
  assert.match(problems, /"Easy run" session \(30 min\) exceeds available workout time \(20 min\)/);
  assert.match(problems, /"Barbell curl" intensity \(RPE 10\) exceeds/);
});

test("the exercise agent is told how many sessions it may plan and when to split one out", async () => {
  const prompt = async (overrides: Record<string, unknown>) => {
    const store = new Store(":memory:");
    const p = profile(overrides);
    store.saveProfile(p);
    const targets = dailyTargets(p, [], { trainingDay: true });
    const { asker, calls } = scriptedAsker((agent) =>
      agent === "exercise"
        ? { ...WORKOUT, extraSessions: [OT_SESSION] }
        : meals(targets.calories, targets.proteinG),
    );
    const plan = await new Planner(asker, store).plan(MONDAY);
    const exercise = JSON.parse(
      calls.find((c) => c.agent === "exercise")?.messages[0]?.content ?? "",
    );
    return { plan, athlete: exercise.athlete };
  };
  const fixed = await prompt({ maxSessionsPerDay: 2, therapies: [OT] });
  assert.equal(fixed.athlete.maxSessionsPerDay, 2);
  assert.equal(fixed.plan.workout.extraSessions?.[0]?.title, "Wrist OT", "the plan keeps it");

  const coach = await prompt({ maxSessionsPerDay: "auto" });
  assert.equal(coach.athlete.maxSessionsPerDay, 4);
  assert.match(coach.athlete.sessionsPerDay, /left the number of sessions to the coach/);

  assert.match(EXERCISE_INSTRUCTIONS, /extraSessions/);
  assert.match(EXERCISE_INSTRUCTIONS, /occupational therapy|OT/);
  assert.match(EXERCISE_INSTRUCTIONS, /stretch/);
  // A therapy note can take any form; the model infers what it can and uses past days for timing.
  assert.match(EXERCISE_INSTRUCTIONS, /whatever form/);
  assert.match(EXERCISE_INSTRUCTIONS, /recentHistory/);
});

test("the printed plan lists each extra session after the workout", () => {
  const plan: DayPlan = {
    ...planFor(MONDAY),
    workout: { ...WORKOUT, extraSessions: [OT_SESSION] },
  };
  const text = formatPlan(plan);
  assert.match(text, /## Evening · Wrist OT · ~15 min/);
  assert.match(text, /- Putty grip squeezes: 3 × 10/);
  assert.ok(text.indexOf("Wrist OT") > text.indexOf("Bench press"));
});

// A small DOM, enough for h(), fill() and the workout card.
class Node {
  tagName = "";
  className = "";
  textContent = "";
  attrs: Record<string, string> = {};
  style: Record<string, string> = {};
  childNodes: Node[] = [];
  setAttribute(key: string, value: string) {
    this.attrs[key] = value;
  }
  append(...children: Node[]) {
    this.childNodes.push(...children);
  }
  replaceChildren(...children: Node[]) {
    this.childNodes = children;
  }
  addEventListener() {}
  querySelectorAll() {
    return [];
  }
  classList = { toggle() {} };
}

const text = (node: Node): string =>
  [node.textContent, ...node.childNodes.map(text)].filter(Boolean).join(" ");

test("the workout card shows each extra session with its time, title and exercises", () => {
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  const elements = new Map<string, Node>();
  const context = vm.createContext({
    Node,
    window: { location: { protocol: "http:" } },
    document: {
      querySelector(selector: string) {
        if (!elements.has(selector)) elements.set(selector, new Node());
        return elements.get(selector);
      },
      querySelectorAll: () => [],
      createElement: (tag: string) => Object.assign(new Node(), { tagName: tag.toUpperCase() }),
      createTextNode: (value: string) => Object.assign(new Node(), { textContent: value }),
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  });
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  const plan = { ...planFor(MONDAY), workout: { ...WORKOUT, extraSessions: [OT_SESSION] } };
  vm.runInContext(`state = { today: "${MONDAY}", checkIns: [] }`, context);
  vm.runInContext(`renderWorkout(${JSON.stringify(plan)})`, context);
  const card = text(elements.get("#workout-card")!);
  assert.match(card, /Evening/);
  assert.match(card, /Wrist OT/);
  assert.match(card, /15 min/);
  assert.match(card, /Putty grip squeezes/);
  assert.match(card, /Kept apart from the workout/);
  assert.ok(card.indexOf("Wrist OT") > card.indexOf("Bench press"));

  // Plans made before extra sessions render as they did.
  vm.runInContext(`renderWorkout(${JSON.stringify(planFor(MONDAY))})`, context);
  assert.match(text(elements.get("#workout-card")!), /Bench press/);
});
