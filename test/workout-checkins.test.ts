import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { EXERCISE_INSTRUCTIONS, exercisePrompt } from "../src/agents.ts";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { parseCheckIn, ValidationError } from "../src/profile.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { chooseSplit, recoveryFlags, workoutGuardrails } from "../src/training.ts";
import type { CheckIn, DayPlan } from "../src/types.ts";
import {
  all,
  checkInHarness,
  type Node,
  OT,
  STRETCH,
  text,
  TODAY,
  uiState,
  withExtras,
} from "./checkin-harness.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

// A check-in per workout: the main session and each extra session get their own status, effort,
// pain and notes, and the rest of the check-in (weight, sleep, energy, meals) covers the whole day.

const SUNDAY = "2026-11-29";
const MONDAY = "2026-11-30";

// ---------- Parsing ----------

test("a check-in takes how hard each extra session felt, any pain and notes", () => {
  const checkIn = parseCheckIn({
    date: MONDAY,
    extraSessions: [
      {
        key: "wrist-ot",
        title: "Wrist OT",
        status: "partial",
        rpe: 4,
        pain: "  ache in the right wrist ",
        notes: "Used the red putty",
      },
      { key: "nightly-stretch", title: "Nightly stretch", status: "done", pain: "", notes: "" },
    ],
  });
  assert.deepEqual(checkIn.extraSessions, [
    {
      key: "wrist-ot",
      title: "Wrist OT",
      status: "partial",
      rpe: 4,
      pain: "ache in the right wrist",
      notes: "Used the red putty",
    },
    // Empty details are left off, so a status-only report reads as it always did.
    { key: "nightly-stretch", title: "Nightly stretch", status: "done" },
  ]);
});

test("a check-in refuses a bad extra-session RPE or overlong notes, naming the session", () => {
  const problems = (entry: object) => {
    try {
      parseCheckIn({
        date: MONDAY,
        extraSessions: [
          { key: "wrist-ot", title: "Wrist OT", status: "done" },
          { key: "nightly-stretch", title: "Nightly stretch", status: "done", ...entry },
        ],
      });
    } catch (error) {
      assert.ok(error instanceof ValidationError);
      return error.problems.join("\n");
    }
    assert.fail("expected a ValidationError");
  };
  assert.match(problems({ rpe: 11 }), /Extra session 2: RPE/);
  assert.match(problems({ rpe: "hard" }), /Extra session 2: RPE/);
  assert.match(problems({ notes: "x".repeat(2001) }), /Extra session 2: notes/);
  assert.match(problems({ pain: "x".repeat(2001) }), /Extra session 2: pain/);
});

// ---------- Safety flags ----------

const report = (extra: Partial<NonNullable<CheckIn["extraSessions"]>[number]>): CheckIn => ({
  date: MONDAY,
  extraSessions: [{ key: "wrist-ot", title: "Wrist OT", status: "partial", ...extra }],
});

test("pain reported in an extra session raises the pain flag, naming the session", () => {
  assert.deepEqual(
    recoveryFlags([report({ pain: "ache in the right wrist" })], MONDAY).filter((f) =>
      f.startsWith("reported_pain"),
    ),
    ["reported_pain: Wrist OT: ache in the right wrist"],
  );
  const both = { ...report({ pain: "wrist ache" }), workout: "done" as const, pain: "knee pinch" };
  assert.ok(
    recoveryFlags([both], MONDAY).includes("reported_pain: knee pinch; Wrist OT: wrist ache"),
  );
  // A later day's check-in without pain replaces an earlier one, as with the main session.
  const later = { date: "2026-12-01", workout: "done" as const };
  assert.equal(
    recoveryFlags([report({ pain: "wrist ache" }), later], "2026-12-01").some((f) =>
      f.startsWith("reported_pain"),
    ),
    false,
  );
});

test("pain in an extra session holds progression on the next workout", () => {
  const plan = withExtras(MONDAY, [OT]);
  const sore = workoutGuardrails(
    profile(),
    [],
    [{ date: MONDAY, plan, checkIn: report({ pain: "wrist ache" }) }],
  );
  assert.equal(sore.holdOrReduce, true);
  const fine = workoutGuardrails(
    profile(),
    [],
    [{ date: MONDAY, plan, checkIn: { ...report({ rpe: 3 }), workout: "done" } }],
  );
  assert.equal(fine.holdOrReduce, false, "an easy extra session with no pain changes nothing");
});

// ---------- What the exercise agent is told ----------

function promptFor(recent: { date: string; plan?: DayPlan; checkIn?: CheckIn }[]) {
  const p = profile({ maxSessionsPerDay: 3 });
  return JSON.parse(
    exercisePrompt(p, {
      date: MONDAY,
      weekday: "Monday",
      trainingDay: true,
      split: chooseSplit(p),
      sessionType: "full_body_a",
      flags: [],
      recent,
    }),
  );
}

test("the exercise agent hears each extra session's effort, pain and notes", () => {
  const { recentHistory } = promptFor([
    {
      date: SUNDAY,
      plan: withExtras(SUNDAY, [OT, STRETCH]),
      checkIn: {
        date: SUNDAY,
        workout: "done",
        rpe: 8,
        extraSessions: [
          {
            key: "wrist-ot",
            title: "Wrist OT",
            status: "partial",
            rpe: 5,
            pain: "wrist ache",
            notes: "Stopped after two sets",
          },
          { key: "nightly-stretch", title: "Nightly stretch", status: "done" },
        ],
      },
    },
  ]);
  const [ot, stretch] = recentHistory[0].extraSessions;
  assert.deepEqual(ot.reported, {
    status: "partial",
    rpe: 5,
    pain: "wrist ache",
    notes: "Stopped after two sets",
  });
  assert.deepEqual(stretch.reported, { status: "done" });
  assert.equal(recentHistory[0].reported.rpe, 8, "the main session keeps its own report");
  assert.match(EXERCISE_INSTRUCTIONS, /extraSessions[^\n]*rpe[^\n]*pain[^\n]*notes/);
});

// ---------- Saving and reading over the API ----------

const store = new Store(":memory:");
const { asker } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2700, 150)));
const server = createServer({
  app: { status: async () => [] },
  store,
  planner: new Planner(asker, store),
  publicDir: path.join(ROOT, "public"),
  log: () => {},
});
let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

test("each workout's check-in saves and reads back apart from the day's", async () => {
  store.saveProfile(profile({ maxSessionsPerDay: 3 }));
  const { today } = await (await fetch(`${base}/api/state`)).json();
  store.savePlan(withExtras(today, [OT, STRETCH]));
  const ot = {
    key: "wrist-ot",
    title: "Wrist OT",
    status: "done",
    rpe: 3,
    pain: "wrist ache",
    notes: "Red putty",
  };
  const saved = await fetch(`${base}/api/checkin`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      date: today,
      workout: "done",
      rpe: 8,
      workoutNotes: "Bench 3x8 @ 60 kg",
      sleepHours: 7.5,
      energy: 4,
      extraSessions: [ot],
    }),
  });
  assert.equal(saved.status, 200);
  const state = await (await fetch(`${base}/api/state`)).json();
  const checkIn = state.checkIns.find((c: { date: string }) => c.date === today);
  assert.deepEqual(checkIn.extraSessions, [ot]);
  assert.equal(checkIn.rpe, 8);
  assert.equal(checkIn.workoutNotes, "Bench 3x8 @ 60 kg");
  assert.equal(checkIn.sleepHours, 7.5);
  assert.deepEqual(state.history.find((d: { date: string }) => d.date === today).extraSessions, [
    // The effort and that it hurt, but never the words about the pain or the notes.
    { title: "Wrist OT", status: "done", rpe: 3, pain: true },
    { title: "Nightly stretch", status: null },
  ]);
});

// ---------- The check-in form ----------

const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
/** The names of the form fields inside the fieldset with this id in index.html. */
function fieldsIn(id: string): string[] {
  const start = html.indexOf(`<fieldset id="${id}"`);
  assert.notEqual(start, -1, `index.html has #${id}`);
  const body = html.slice(start, html.indexOf("</fieldset>", start));
  return [...body.matchAll(/name="(\w+)"/g)].map((m) => m[1]!);
}

test("the check-in form has a block for the main workout and one for the whole day", () => {
  assert.deepEqual(fieldsIn("main-workout-checkin"), ["workout", "rpe", "pain", "workoutNotes"]);
  assert.deepEqual(fieldsIn("day-checkin"), [
    "weight",
    "sleepHours",
    "energy",
    "soreness",
    "mealAdherence",
    "mealNotes",
  ]);
  assert.match(html, /<fieldset id="day-checkin">\s*<legend>Your day<\/legend>/);
  // Extra sessions sit between the two, so every workout comes before the day.
  const order = ["main-workout-checkin", "extra-session-checkins", "day-checkin"].map((id) =>
    html.indexOf(`id="${id}"`),
  );
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
  );
});

const controls = (fieldset: Node) =>
  all(fieldset, (n) => ["SELECT", "INPUT", "TEXTAREA"].includes(n.tagName));

test("the main workout's block is titled with today's session", () => {
  const ui = checkInHarness(uiState(withExtras(TODAY, [OT])));
  assert.equal(ui.elements.get("#main-workout-title")!.textContent, WORKOUT.title);
  const none = checkInHarness(uiState(null));
  assert.equal(none.elements.get("#main-workout-title")!.textContent, "Workout");
});

test("each extra session gets its own block with status, effort, pain and notes", async () => {
  const ui = checkInHarness(
    uiState(withExtras(TODAY, [OT, STRETCH]), {
      date: TODAY,
      extraSessions: [
        { key: "nightly-stretch", title: "Nightly stretch", status: "done", rpe: 2, notes: "Easy" },
      ],
    }),
  );
  const blocks = ui.box.childNodes;
  assert.equal(blocks.length, 2);
  assert.ok(blocks.every((b) => b.tagName === "FIELDSET"));
  const legends = blocks.map((b) => text(all(b, (n) => n.tagName === "LEGEND")[0]!));
  assert.deepEqual(legends, ["Wrist OT · Evening", "Nightly stretch · Before bed"]);
  const [otStatus, otRpe, otPain, otNotes] = controls(blocks[0]!);
  assert.deepEqual(
    [otStatus, otRpe, otPain, otNotes].map((n) => n!.tagName),
    ["SELECT", "INPUT", "INPUT", "TEXTAREA"],
  );
  assert.equal(otRpe!.attrs.min, "1");
  assert.equal(otRpe!.attrs.max, "10");
  // The saved report fills back in.
  const [, stretchRpe, , stretchNotes] = controls(blocks[1]!);
  assert.equal(stretchRpe!.value, "2");
  assert.equal(stretchNotes!.value, "Easy");

  otStatus!.value = "partial";
  otRpe!.value = "5";
  otPain!.value = " wrist ache ";
  otNotes!.value = "Stopped after two sets";
  await ui.save();
  assert.deepEqual(ui.posts.at(-1)?.extraSessions, [
    {
      key: "wrist-ot",
      title: "Wrist OT",
      status: "partial",
      rpe: 5,
      pain: "wrist ache",
      notes: "Stopped after two sets",
    },
    { key: "nightly-stretch", title: "Nightly stretch", status: "done", rpe: 2, notes: "Easy" },
  ]);
});

test("details for an extra session without done, partly done or skipped stop the save", async () => {
  const ui = checkInHarness(uiState(withExtras(TODAY, [OT, STRETCH])));
  const [status, , pain] = controls(ui.box.childNodes[0]!);
  pain!.value = "wrist ache";
  await ui.save();
  assert.equal(ui.posts.length, 0, "nothing is sent");
  assert.match(ui.elements.get("#checkin-msg")!.textContent, /Wrist OT/);
  assert.match(ui.elements.get("#checkin-msg")!.className, /error/);
  status!.value = "done";
  await ui.save();
  assert.equal(ui.posts.length, 1);
});
