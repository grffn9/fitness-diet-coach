import assert from "node:assert/strict";
import { test } from "node:test";
import { Planner } from "../src/planner.ts";
import { Store } from "../src/store.ts";
import { addDays, checkWorkoutSafety, type RecentDay, workoutGuardrails } from "../src/training.ts";
import type { CheckIn, DayPlan, ExerciseItem } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

// Which past session the next load of an exercise is measured from.

// A Monday, a training day for the default profile (Mon/Wed/Fri).
const TODAY = "2026-12-21";
const ago = (days: number) => addDays(TODAY, -days);

const lift = (intensity: string, name = "Bench press", sets = 3): ExerciseItem => ({
  name,
  sets,
  reps: "8",
  rest: "",
  intensity,
  notes: "",
});

interface Planned {
  flags?: string[];
  rest?: boolean;
  extra?: string;
  report?: Omit<CheckIn, "date">;
}

/** A day with one planned bench press load, and an optional report on it. */
function day(date: string, load: string | null, options: Planned = {}): RecentDay {
  const { flags = [], rest = false, extra, report } = options;
  const plan = {
    date,
    flags,
    workout: {
      ...WORKOUT,
      rest,
      exercises: load ? [lift(load)] : [],
      extraSessions: extra
        ? [
            {
              title: "Evening lift",
              timing: "evening",
              durationMinutes: 20,
              exercises: [lift(extra)],
              notes: "",
            },
          ]
        : [],
    },
  } as unknown as DayPlan;
  return { date, plan, ...(report ? { checkIn: { date, ...report } } : {}) };
}

const DONE = { report: { workout: "done" } } as const;
const SKIPPED = { report: { workout: "skipped" } } as const;
const EVENING = { key: "evening-lift", title: "Evening lift" };

/** The problems with benching `load` today, after `days`, the last 21 of them in the window. */
const problems = (load: string, days: RecentDay[]) =>
  checkWorkoutSafety(
    profile(),
    { ...WORKOUT, exercises: [lift(load)] },
    {
      trainingDay: true,
      flags: [],
      recent: days.filter((d) => d.date >= ago(21)),
      past: { date: TODAY, days },
    },
  );

const accepts = (load: string, days: RecentDay[], why: string) =>
  assert.deepEqual(problems(load, days), [], why);
const refuses = (load: string, days: RecentDay[], from: string) => {
  const found = problems(load, days);
  assert.equal(found.length, 1, `${load}: ${found.join("; ")}`);
  assert.ok(found.join().includes(from), found.join());
};

test("a skipped session never sets the last load", () => {
  const history = [day(ago(6), "60 kg", DONE), day(ago(4), "65 kg", SKIPPED)];
  // Training again since then lifts the hold that a skipped session brings.
  const since = { date: ago(2), checkIn: { date: ago(2), workout: "done" as const } };
  refuses("71 kg", [...history, since], "from 60 kg");
  accepts("65 kg", [...history, since], "one step from the 60 kg that was done");
  // The hold after the skip is measured from the load that was done too.
  refuses("65 kg", history, "over recent (60 kg)");
  accepts("60 kg", history, "the same load");
});

test("a session on a day reported as rest doesn't set the last load", () => {
  const history = [
    day(ago(6), "60 kg", DONE),
    day(ago(4), "65 kg", { report: { workout: "rest" } }),
  ];
  refuses("71 kg", history, "from 60 kg");
  // On a planned rest day "rest" is the usual answer, so its light load still counts.
  const restDay = day(ago(2), "5 kg", { rest: true, report: { workout: "rest" } });
  refuses("24 kg", [restDay], "from 5 kg");
});

test("a skipped extra session never sets the last load, and a done one does", () => {
  const extra = (status: "done" | "partial" | "skipped") => [
    day(ago(6), null, { extra: "60 kg", ...DONE }),
    day(ago(2), null, {
      extra: "65 kg",
      report: { workout: "done", extraSessions: [{ ...EVENING, status }] },
    }),
  ];
  refuses("71 kg", extra("skipped"), "from 60 kg");
  accepts("71 kg", extra("done"), "one step from 65 kg");
  accepts("71 kg", extra("partial"), "one step from 65 kg");
  // Each session goes by its own report: skipping the workout doesn't undo the evening one.
  const { recentLoads } = workoutGuardrails(
    profile(),
    [],
    [
      day(ago(2), "80 kg", {
        extra: "40 kg",
        report: { workout: "skipped", extraSessions: [{ ...EVENING, status: "done" }] },
      }),
    ],
  );
  assert.deepEqual(recentLoads.get("bench press"), { value: 40, unit: "kg", sets: 3 });
});

test("a light day doesn't replace the last normal load", () => {
  const light: [string, Planned][] = [
    ["rest day", { rest: true }],
    ["reduced day", { flags: ["readiness: Short sleep recently."] }],
    ["deload", { flags: ["deload: two or more of the last three sessions at RPE 9+"] }],
  ];
  for (const [why, options] of light) {
    const history = [day(ago(5), "100 kg", DONE), day(ago(2), "60 kg", { ...options, ...DONE })];
    accepts("100 kg", history, why);
    accepts("110 kg", history, why);
    refuses("111 kg", history, "from 100 kg");
    // An extra session on a normal day comes before a light main one too.
    accepts("100 kg", [day(ago(5), null, { extra: "100 kg" }), ...history.slice(1)], why);
    // So does a normal load from before the history window.
    accepts("100 kg", [day(ago(40), "100 kg", DONE), ...history.slice(1)], why);
    // With no normal load to go by, the light one still gives a limit.
    refuses("111 kg", history.slice(1), "from 60 kg");
  }
  // A normal day with a lighter load does replace it.
  refuses("100 kg", [day(ago(5), "100 kg", DONE), day(ago(2), "60 kg", DONE)], "from 60 kg");
});

test("after two weeks without training no load goes above the last one done", () => {
  for (const days of [14, 20, 22, 200]) {
    const history = [day(ago(days), "100 kg", DONE)];
    refuses("110 kg", history, "over recent (100 kg) after two weeks or more without training");
    refuses("225 lb", history, "over recent (100 kg)");
    accepts("100 kg", history, `${days} days off`);
  }
  accepts("110 kg", [day(ago(13), "100 kg", DONE)], "13 days off");
  // Skipped sessions, rest days and check-ins about other things aren't training.
  const idle = [
    day(ago(20), "100 kg", DONE),
    day(ago(12), "105 kg", SKIPPED),
    day(ago(10), "5 kg", { rest: true, report: { workout: "done" } }),
    { date: ago(3), checkIn: { date: ago(3), sleepHours: 8 } },
  ];
  refuses("101 kg", idle, "over recent (100 kg)");
  // Any training since then ends the time off, with or without a plan for it.
  const trained = { date: ago(3), checkIn: { date: ago(3), workout: "partial" as const } };
  assert.equal(
    workoutGuardrails(profile(), [], [], undefined, true, { date: TODAY, days: [...idle, trained] })
      .timeOff,
    false,
  );
  accepts("110 kg", [day(ago(20), "100 kg", DONE), day(ago(3), null)], "trained other lifts");
});

test("the rules tell the agent about time off instead of the usual step up", () => {
  const rules = (days: number) =>
    workoutGuardrails(profile(), [], [], undefined, true, {
      date: TODAY,
      days: [day(ago(days), "100 kg", DONE)],
    }).rules.join(" ");
  assert.match(rules(14), /Two weeks or more without training: no load above the last one done/);
  assert.doesNotMatch(rules(14), /Progression bound/);
  assert.match(rules(13), /Progression bound/);
  assert.doesNotMatch(rules(13), /without training/);
});

test("a session from before the history window still gives a limit", () => {
  const history = [day(ago(60), "100 kg", DONE), day(ago(3), null, DONE)];
  refuses("111 kg", history, "from 100 kg");
  accepts("110 kg", history, "one step");
  // A load in the window comes first.
  refuses("100 kg", [...history, day(ago(5), "60 kg", DONE)], "from 60 kg");
});

test("an unreported session counts as done, and a first one has no load limit", () => {
  refuses("111 kg", [day(ago(3), "100 kg")], "from 100 kg");
  accepts("110 kg", [day(ago(3), "100 kg")], "one step from an unreported session");
  accepts("100 kg", [], "nothing before it");
  accepts("100 kg", [day(ago(3), null, DONE)], "never benched before");
});

test("the planner checks and shows loads from before the history window", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const { asker, calls } = scriptedAsker((agent, attempt, messages) => {
    if (agent === "exercise") {
      return { ...WORKOUT, exercises: [lift(attempt === 1 ? "110 kg" : "100 kg")] };
    }
    const { targets } = JSON.parse(messages[0]?.content ?? "{}");
    return meals(targets.calories, targets.proteinG);
  });
  const planner = new Planner(asker, store);
  const first = await planner.plan(ago(42));
  store.savePlan({ ...first, workout: { ...first.workout, exercises: [lift("100 kg")] } });
  store.saveCheckIn({ date: ago(42), workout: "done" });
  calls.length = 0;

  const plan = await planner.plan(TODAY);
  assert.equal(plan.workout.exercises[0]?.intensity, "100 kg");
  const asked = calls.filter((c) => c.agent === "exercise");
  assert.equal(asked.length, 2, "110 kg was sent back");
  const { guardrails, recentHistory } = JSON.parse(asked[0]?.messages[0]?.content ?? "{}");
  assert.deepEqual(recentHistory, []);
  assert.deepEqual(guardrails.lastLoads, ["bench press: 100 kg, 3 sets"]);
  assert.match(asked[1]?.messages.at(-1)?.content ?? "", /without training/);
});
