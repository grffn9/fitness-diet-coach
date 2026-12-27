import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { withExtras } from "./checkin-harness.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { openPage as openPageAt } from "./page-harness.ts";

// Replies that cross on the way: the server answers a request before a save, and that answer
// arrives after it. The shipped public/app.js is really started, in front of a real server.

const MONDAY = "2026-12-21";
const TUESDAY = "2026-12-22";
const STATE = "GET /api/state";

let store: Store;
let clock = new Date();
let server: ReturnType<typeof createServer>;
let base = "";

beforeEach(async () => {
  clock = new Date(`${MONDAY}T12:00:00`);
  store = new Store(":memory:");
  store.saveProfile(profile());
  store.savePlan(withExtras(MONDAY, []));
  store.savePlan(withExtras(TUESDAY, []));
  store.saveCheckIn({ date: MONDAY, workout: "done", workoutNotes: "easy day" });
  const { asker } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(2700, 150, ["200 g lentils", "2 eggs"]),
  );
  server = createServer({
    app: { status: async () => [] },
    store,
    planner: new Planner(asker, store),
    publicDir: path.join(ROOT, "public"),
    log: () => {},
    now: () => clock,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterEach(() => server.close());

/** The page while Tuesday's plan is being written, so it polls. */
async function openPage() {
  const page = await openPageAt(base);
  /** Answers the page's reads with its own state and these days being planned. */
  const serverSays = (planning: string[]) => {
    const next = { ...JSON.parse(page.eval("JSON.stringify(state)") as string), planning };
    page.control.intercept = (_method, url) => (url === "/api/state" ? Response.json(next) : null);
  };
  return {
    ...page,
    serverSays,
    note: () => page.form.workoutNotes!.value,
    asked: () => page.requests.filter((r) => r === STATE).length,
    polling: () => page.eval("polling !== null") as boolean,
    startPolling: () =>
      page.run(() => page.eval(`state.planning = ["${TUESDAY}"]; renderDashboard()`)),
    /** One poll and nothing else: the once-a-minute look at the date stops while hidden. */
    async poll() {
      await page.hide();
      await page.tick();
    },
  };
}
type Page = Awaited<ReturnType<typeof openPage>>;

/** Sends a poll whose answer, given before anything else is saved, is kept back. */
async function holdPoll(page: Page) {
  await page.startPolling();
  const held = page.hold(STATE);
  const pending = page.poll();
  const reply = (await (await held.answered).clone().json()) as Record<string, unknown>;
  return {
    reply,
    async release(planning: string[]) {
      held.release(Response.json({ ...reply, planning }));
      await pending;
      await page.run(() => {});
    },
  };
}

async function saveNote(page: Page, note: string) {
  await page.type("workoutNotes", note);
  await page.save();
  assert.match(page.message(), /^Saved\./);
}

for (const [what, planning] of [
  ["still lists a plan being written", [TUESDAY]],
  ["lists none", []],
] as [string, string[]][]) {
  test(`a check-in survives a poll answered before it that ${what}`, async () => {
    const page = await openPage();
    assert.equal(page.note(), "easy day");
    const late = await holdPoll(page);
    await saveNote(page, "NEW NOTE");
    await late.release(planning);
    assert.equal(page.note(), "NEW NOTE");
    assert.match(page.message(), /^Saved\./);
    assert.equal(page.polling(), true, "the late reply says nothing about the plan now");

    await page.type("energy", "3");
    await page.save();
    assert.equal(store.checkIn(MONDAY)?.workoutNotes, "NEW NOTE");
    assert.equal(store.checkIn(MONDAY)?.energy, 3);
  });
}

test("the poll after a late one is used, and ends the polling once the plan is written", async () => {
  const page = await openPage();
  const late = await holdPoll(page);
  await saveNote(page, "NEW NOTE");
  await late.release([]);
  page.serverSays([TUESDAY]);
  await page.poll();
  assert.equal(page.polling(), true);
  page.serverSays([]);
  await page.poll();
  assert.equal(page.polling(), false);
  assert.equal(page.note(), "NEW NOTE");
});

test("a poll sent before the check-in is ignored even when the refresh after it fails", async () => {
  const page = await openPage();
  const late = await holdPoll(page);
  await page.type("workoutNotes", "NEW NOTE");
  page.control.intercept = (_method, url) => {
    if (url === "/api/state") throw new TypeError("Failed to fetch");
    return null;
  };
  await page.save();
  await late.release([]);
  assert.match(page.message(), /^Saved\..*reload the page/);
  assert.equal(page.note(), "NEW NOTE");
  assert.equal(page.polling(), true);
});

test("a poll nothing overtook is used", async () => {
  const page = await openPage();
  const poll = await holdPoll(page);
  store.saveCheckIn({ date: MONDAY, workoutNotes: "from my phone" });
  await poll.release([]);
  assert.equal(page.polling(), false);
  await page.startPolling();
  await page.poll();
  assert.equal(page.note(), "from my phone");
});

test("a save made while a check-in is being read back isn't dropped with that late reply", async () => {
  const page = await openPage();
  await page.type("workoutNotes", "NEW NOTE");
  const refresh = page.hold(STATE);
  const saving = page.save();
  await refresh.answered;
  await page.run(() => page.eval(`$("#training-select").value = "home"; changeTrainingChoice()`));
  const choice = () => page.eval("state.trainingChoiceByDate[state.today]");
  assert.equal(choice(), "home");
  const asked = page.asked();
  refresh.release(undefined);
  await saving;
  assert.equal(page.asked(), asked + 1, "the state is read again");
  assert.equal(choice(), "home");
  assert.equal(page.note(), "NEW NOTE");
  assert.match(page.message(), /^Saved\./);
});

test("a save's own reply doesn't undo a check-in saved while it was on its way", async () => {
  const page = await openPage();
  const change = page.hold("PUT /api/training-choice");
  const changing = page.run(() =>
    page.eval(`$("#training-select").value = "home"; changeTrainingChoice()`),
  );
  await change.answered;
  await saveNote(page, "NEW NOTE");
  change.release(undefined);
  await changing;
  assert.equal(page.note(), "NEW NOTE");
  assert.match(page.$("#place-msg").textContent, /^Saved: /);
});

test("a save nothing overtook is shown from its own reply", async () => {
  const page = await openPage();
  const asked = page.asked();
  await page.run(() => page.eval(`$("#training-select").value = "home"; changeTrainingChoice()`));
  assert.match(page.$("#place-msg").textContent, /^Saved: /);
  assert.equal(page.asked(), asked, "without reading the state again");
});

test("a late look at the date doesn't undo a check-in", async () => {
  const page = await openPage();
  const look = page.hold(STATE);
  const looking = page.tick();
  const reply = (await (await look.answered).clone().json()) as object;
  await saveNote(page, "NEW NOTE");
  look.release(Response.json({ ...reply, today: TUESDAY }));
  await looking;
  assert.equal(page.eval("state.today"), MONDAY);
  assert.equal(page.note(), "NEW NOTE");
});

test("a built plan is shown as the server has it now, not as it was when built", async () => {
  const page = await openPage();
  const build = page.hold("POST /api/plan");
  const building = page.fire(page.$("#build-plan"), "click");
  await build.answered;
  const plan = withExtras(MONDAY, []);
  store.savePlan({ ...plan, workout: { ...plan.workout, title: "Changed since" } });
  build.release(undefined);
  await building;
  assert.match(page.$("#workout-card").textContent, /Changed since/);
});
