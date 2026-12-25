import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { recoveryFlags } from "../src/training.ts";
import type { CheckIn } from "../src/types.ts";
import { all, checkInHarness, OT, withExtras } from "./checkin-harness.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

// Emptying an answer on the check-in form removes it from the saved day, while an answer the
// request doesn't mention stays. Both the API and the page run against a real server and store.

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
let today = "";

const getState = async () => (await fetch(`${base}/api/state`)).json();
const post = (body: object) =>
  fetch(`${base}/api/checkin`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ date: today, ...body }),
  });

const ANSWERS = {
  weightKg: 80,
  workout: "partial",
  rpe: 9,
  soreness: 0,
  pain: "left knee",
  workoutNotes: "Squat 3x8",
  mealAdherence: "most",
  mealNotes: "Loved the curry",
  energy: 3,
  sleepHours: 0,
} satisfies Omit<CheckIn, "date">;

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  store.saveProfile(profile({ maxSessionsPerDay: 3 }));
  today = (await getState()).today;
});
after(() => server.close());

const FILLED = { externalWorkouts: [], ...ANSWERS };
const cleared = Object.fromEntries(Object.keys(ANSWERS).map((key) => [key, null]));
beforeEach(async () => {
  store.savePlan(withExtras(today, []));
  assert.equal((await post({ ...cleared, extraSessions: [], externalWorkouts: [] })).status, 200);
  assert.equal((await post(ANSWERS)).status, 200);
});

const saved = () => {
  const { extraSessions, ...rest } = store.checkIn(today)!;
  return extraSessions?.length ? { ...rest, extraSessions } : rest;
};

// ---------- The API ----------

for (const key of Object.keys(ANSWERS) as (keyof typeof ANSWERS)[]) {
  test(`the API clears ${key} sent as null or blank and keeps the other answers`, async () => {
    const { [key]: value, ...others } = FILLED;
    for (const empty of [null, ""]) {
      await post({ [key]: value });
      assert.deepEqual(saved(), { date: today, ...FILLED });
      const response = await post({ [key]: empty });
      assert.equal(response.status, 200);
      assert.equal(key in (await response.json()), false, "the reply has no emptied answer");
      assert.deepEqual(saved(), { date: today, ...others });
    }
  });
}

test("an answer the request leaves out stays as it was", async () => {
  await post({ rpe: 6 });
  assert.deepEqual(saved(), { date: today, ...FILLED, rpe: 6 });
});

test("a refused check-in clears nothing", async () => {
  assert.equal((await post({ pain: null, rpe: 11 })).status, 400);
  assert.deepEqual(saved(), { date: today, ...FILLED });
});

test("cleared pain stops raising the pain flag", async () => {
  const pain = () =>
    recoveryFlags(store.checkIns(today, today), today).filter((f) => f.startsWith("reported_pain"));
  assert.deepEqual(pain(), ["reported_pain: left knee"]);
  await post({ pain: null });
  assert.deepEqual(pain(), []);
});

// ---------- The form ----------

const openForm = async () => {
  const ui = checkInHarness(await getState(), base);
  ui.run("renderDashboard = renderCheckIn;");
  return ui;
};
const message = (ui: Awaited<ReturnType<typeof openForm>>) =>
  ui.elements.get("#checkin-msg")!.textContent;

for (const key of Object.keys(ANSWERS) as (keyof typeof ANSWERS)[]) {
  test(`emptying ${key} on the form removes it from the saved check-in`, async () => {
    const others: Partial<typeof FILLED> = { ...FILLED };
    delete others[key];
    const ui = await openForm();
    const field = ui.form[key === "weightKg" ? "weight" : key]!;
    assert.notEqual(field.value, "");
    field.value = "";
    await ui.save();
    assert.match(message(ui), /^Saved/);
    assert.deepEqual(saved(), { date: today, ...others });
    assert.equal(field.value, "", "and it doesn't come back");
  });
}

test("the form leaves alone an answer saved elsewhere since it was opened", async () => {
  await post({ pain: null, rpe: null });
  const ui = await openForm();
  await post({ pain: "left knee" });
  ui.form.energy!.value = "4";
  await ui.save();
  assert.equal(store.checkIn(today)?.pain, "left knee");
  assert.equal(store.checkIn(today)?.energy, 4);
});

test("an answer saved a moment ago can be emptied even if the page couldn't refresh", async () => {
  await post({ pain: null });
  const ui = await openForm();
  ui.run(`checkInDraft = { date: state.today };
    const realApi = api;
    api = (method, ...rest) => method === "GET" ? Promise.reject(new Error("offline")) : realApi(method, ...rest);`);
  ui.form.pain!.value = "right hip";
  await ui.save();
  assert.equal(store.checkIn(today)?.pain, "right hip");
  ui.form.pain!.value = " ";
  await ui.save();
  assert.equal("pain" in store.checkIn(today)!, false);
});

test("text a number box can't read stops the save instead of clearing the answer", async () => {
  const ui = await openForm();
  // A browser gives "" for a number box holding something like "7-".
  Object.assign(ui.form.rpe!, { value: "", validity: { badInput: true } });
  await ui.save();
  assert.match(message(ui), /number for RPE/);
  assert.deepEqual(saved(), { date: today, ...FILLED });
});

// ---------- Extra sessions ----------

test("emptying an extra session's answers removes them, and emptying all removes its report", async () => {
  store.savePlan(withExtras(today, [OT]));
  const report = { key: "wrist-ot", title: "Wrist OT", status: "done" };
  await post({ extraSessions: [{ ...report, rpe: 5, pain: "wrist ache", notes: "Red putty" }] });
  const ui = await openForm();
  const controls = () =>
    all(ui.box, (n) => ["SELECT", "INPUT", "TEXTAREA"].includes(n.tagName)) as {
      value: string;
      validity: { badInput: boolean };
    }[];

  Object.assign(controls()[1]!, { value: "", validity: { badInput: true } });
  await ui.save();
  assert.match(message(ui), /number for RPE \(Wrist OT\)/);
  assert.equal(store.checkIn(today)?.extraSessions?.[0]?.rpe, 5);
  controls()[1]!.validity = { badInput: false };

  for (const control of controls().slice(1)) control.value = "";
  await ui.save();
  assert.deepEqual(store.checkIn(today)?.extraSessions, [report]);

  controls()[0]!.value = "";
  await ui.save();
  assert.deepEqual(saved(), { date: today, ...FILLED });
});
