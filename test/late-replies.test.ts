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
import { all, openPage as openPageAt } from "./page-harness.ts";

// Answers that come after the person has moved on: to another photo, another tick or another day.
// The shipped public/app.js is really started, in front of a real server.

const MONDAY = "2026-12-21";
const TUESDAY = "2026-12-22";
const CHECK = "PUT /api/shopping-list/check";
const CHOICE = "PUT /api/training-choice";

let store: Store;
let server: ReturnType<typeof createServer>;
let base = "";

beforeEach(async () => {
  store = new Store(":memory:");
  store.saveProfile(profile());
  store.savePlan(withExtras(MONDAY, []));
  store.savePlan(withExtras(TUESDAY, []));
  const { asker } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(2700, 150, ["200 g lentils", "2 eggs"]),
  );
  server = createServer({
    app: { status: async () => [] },
    store,
    planner: new Planner(asker, store),
    publicDir: path.join(ROOT, "public"),
    log: () => {},
    now: () => new Date(`${MONDAY}T12:00:00`),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
});
afterEach(() => server.close());

const failure = () => Response.json({ error: "Busy" }, { status: 500 });

/** The page with a shopping list made, and its first two items to tick. */
async function openList() {
  const page = await openPageAt(base);
  await page.fire(page.$("#build-shopping"), "click");
  const boxes = () => all(page.$("#shopping-items"), (n) => n.tagName === "INPUT");
  const rows = () => all(page.$("#shopping-items"), (n) => n.tagName === "LI");
  assert.ok(boxes().length >= 2);
  return {
    ...page,
    shown: () => boxes().map((b) => b.checked),
    struckOut: () => rows().map((r) => r.className === "done"),
    saved: () => store.shoppingList(TUESDAY)!.items.map((i) => i.checked),
    status: () => page.$("#shopping-status").textContent,
    /** Ticks an item, or clears it, as a tap does. */
    tick(index: number, checked = true) {
      const box = boxes()[index]!;
      box.checked = checked;
      return page.fire(box, "change");
    },
    /** Does the same, and returns once the server has answered but the page hasn't heard. */
    async holdTick(index: number, checked = true) {
      const held = page.hold(CHECK);
      const pending = this.tick(index, checked);
      await held.answered;
      return async (instead?: Response) => {
        held.release(instead);
        await pending;
      };
    },
  };
}

test("a tick stays when the reply to an earlier one arrives after its own", async () => {
  const page = await openList();
  const releaseFirst = await page.holdTick(0);
  await page.tick(1);
  assert.deepEqual(page.shown().slice(0, 2), [true, true], "the first is still being saved");
  await releaseFirst();
  assert.deepEqual(page.shown().slice(0, 2), [true, true]);
  assert.deepEqual(page.struckOut().slice(0, 2), [true, true]);
  assert.deepEqual(page.shown(), page.saved());
  assert.match(page.status(), /^2 of \d+ items checked off$/);
});

test("a tick still being saved stays when the reply to an earlier one arrives", async () => {
  const page = await openList();
  const releaseFirst = await page.holdTick(0);
  const releaseSecond = await page.holdTick(1);
  await releaseFirst();
  assert.deepEqual(page.shown().slice(0, 2), [true, true]);
  await releaseSecond();
  assert.deepEqual(page.shown().slice(0, 2), [true, true]);
  assert.deepEqual(page.shown(), page.saved());
});

test("an item ticked and cleared again stays clear when the tick's reply arrives last", async () => {
  for (const late of [undefined, failure()]) {
    const page = await openList();
    const releaseTick = await page.holdTick(0);
    await page.tick(0, false);
    await releaseTick(late);
    assert.equal(page.shown()[0], false);
    assert.equal(page.struckOut()[0], false);
    assert.equal(page.saved()[0], false);
  }
});

test("a tick that couldn't be saved is undone without touching the one made after it", async () => {
  const page = await openList();
  const releaseFirst = await page.holdTick(0);
  await page.tick(1);
  await releaseFirst(failure());
  assert.deepEqual(page.shown().slice(0, 2), [false, true]);
  assert.deepEqual(page.struckOut().slice(0, 2), [false, true]);
  assert.equal(page.status(), "Couldn't save that: Busy");
});

test("a tick on its own still brings in what another device ticked", async () => {
  const page = await openList();
  const key = store.shoppingList(TUESDAY)!.items[1]!.key;
  store.setShoppingItemChecked(TUESDAY, key, true);
  await page.tick(0);
  assert.deepEqual(page.shown().slice(0, 2), [true, true]);
});

for (const [picked, other, tab] of [
  ["today", "tomorrow", MONDAY],
  ["tomorrow", "today", TUESDAY],
] as const) {
  test(`a choice for ${picked} is named as such after switching to ${other}`, async () => {
    const page = await openPageAt(base);
    const show = (day: string) => page.run(() => page.eval(`chooseDay(state.${day})`));
    const dayKey = (day: string) => (day === "today" ? "today" : "next");
    await show(dayKey(picked));
    const held = page.hold(CHOICE);
    const changing = page.run(() =>
      page.eval(`$("#training-select").value = "home"; changeTrainingChoice()`),
    );
    await held.answered;
    await show(dayKey(other));
    held.release(undefined);
    await changing;
    assert.equal(page.$("#place-msg").textContent, `Saved: staying home ${picked}.`);
    assert.equal(page.$("#training-select").value, "either", `${other} is as it was`);
    assert.equal(store.trainingChoice(tab), "home");
  });
}

/** The page with the meal log open, and photos whose reading each test ends. */
async function openMealLog() {
  const page = await openPageAt(base);
  const reads = new Map<string, (result: unknown) => void>();
  Object.assign(page.eval("globalThis") as object, {
    readings: (name: string) => new Promise((resolve) => reads.set(name, resolve)),
  });
  // How a photo is read has its own tests in meal-photo.test.ts.
  page.eval("mealPhotoOf = (file) => readings(file.name); openMealLog()");
  const choose = (name: string) =>
    page.eval(`readMealPhoto({ target: { files: [{ name: "${name}" }] } })`) as Promise<void>;
  return {
    ...page,
    choose,
    finish: (name: string, result: unknown) => reads.get(name)!(result),
    log: () =>
      JSON.parse(page.eval("JSON.stringify(mealLog)") as string) as {
        photo: { name: string } | null;
        photoName: string;
        reading: boolean;
        message: string[];
        isError: boolean;
      },
    card: () => page.$("#meals-card").textContent,
  };
}

const GOOD = { photo: { mime: "image/jpeg", data: "AAAA" } };
const BAD = { error: "Please choose a JPEG, PNG, GIF or WebP photo." };

test("the error of a photo that was replaced isn't shown beside the good one", async () => {
  for (const order of [
    ["notes.pdf", "lunch.jpg"],
    ["lunch.jpg", "notes.pdf"],
  ]) {
    const page = await openMealLog();
    const reading = [page.choose("notes.pdf"), page.choose("lunch.jpg")];
    for (const name of order) {
      page.finish(name, name === "lunch.jpg" ? GOOD : BAD);
      await page.run(() => {});
    }
    await Promise.all(reading);
    page.eval("renderMeals(currentPlan())");
    const log = page.log();
    assert.equal(log.photo?.name, "lunch.jpg");
    assert.equal(log.isError, false);
    assert.doesNotMatch(page.card(), /Please choose/);
  }
});

test("the error of the photo chosen last is shown", async () => {
  const page = await openMealLog();
  const reading = page.choose("notes.pdf");
  page.finish("notes.pdf", BAD);
  await reading;
  assert.equal(page.log().photo, null);
  assert.equal(page.log().reading, false);
  assert.match(page.card(), /Please choose a JPEG/);
});
