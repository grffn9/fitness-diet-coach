import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { buildShoppingList } from "../src/shopping.ts";
import { Store } from "../src/store.ts";
import type { ShoppingList } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { planFor } from "./meal-fixtures.ts";
import { all, openPage } from "./page-harness.ts";

// A saved shopping list after its days' meals change: a swap, its undo, or a day planned again.

const TODAY = "2026-12-01";
const TOMORROW = "2026-12-02";
const LAST_DAY = "2026-12-03";
const AFTER = "2026-12-04";

/** A day of oats, then rice with salmon, then rice with tofu. */
const day = (date: string, lunch = ["200 g rice", "150 g salmon"]) =>
  planFor(date, (i) => ({
    ingredients: [["50 g oats"], lunch, ["100 g rice", "120 g tofu"]][i] ?? [],
  }));

/** Two planned days and their saved list, behind a server whose models can't be asked. */
async function dashboard(t: TestContext, change: (list: ShoppingList) => void = () => {}) {
  const store = new Store(":memory:");
  store.saveProfile(profile({ planMode: "evening" }), TODAY);
  const plans = [day(TOMORROW), day(LAST_DAY)];
  for (const plan of plans) store.savePlan(plan);
  const list = buildShoppingList(profile(), plans, TOMORROW, 2, null, new Date(`${TODAY}T20:00`));
  change(list);
  store.saveShoppingList(list);

  let today = TODAY;
  const now = () => new Date(`${today}T20:30:00`);
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(2700, 150),
  );
  const server = createServer({
    app: { status: async () => [] },
    store,
    planner: new Planner(asker, store, now),
    publicDir: path.join(ROOT, "public"),
    now,
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const base = `http://localhost:${(server.address() as AddressInfo).port}`;
  const send = (method: string, route: string, body?: unknown) =>
    fetch(base + route, {
      method,
      headers: { "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const api = async (method: string, route: string, body?: unknown) => {
    const res = await send(method, route, body);
    assert.equal(res.status, 200, route);
    return res.json();
  };
  const title = () => store.plan(TOMORROW)!.meals.meals[1]!.title;
  return {
    ...{ base, store, calls, send, api },
    setToday: (date: string) => (today = date),
    read: (): Promise<ShoppingList> => api("GET", "/api/shopping-list/current"),
    update: (): Promise<ShoppingList> =>
      api("POST", "/api/shopping-list/update", { startDate: TOMORROW }),
    tick: (key: string, checked = true) =>
      api("PUT", "/api/shopping-list/check", { startDate: TOMORROW, key, checked }),
    /** Puts the person's own meal in place of tomorrow's lunch. */
    swap: (...ingredients: string[]) =>
      api("POST", "/api/meals/swap", {
        ...{ date: TOMORROW, replaces: { index: 1, title: title() }, title: "My lunch" },
        ...{ calories: 600, ingredients },
      }),
    undo: () =>
      api(
        "DELETE",
        `/api/meals/swap?date=${TOMORROW}&index=1&title=${encodeURIComponent(title())}`,
      ),
  };
}

/** "300 g salmon", with "[x]" before what is ticked off. */
const lines = ({ items }: ShoppingList) =>
  items.map((i) => `${i.checked ? "[x] " : ""}${i.amount} ${i.name}`);

const PLANNED = ["100 g oat", "600 g rice", "300 g salmon", "240 g tofu"];

test("a swap marks the list outdated, and updating it follows the new meal", async (t) => {
  const { read, swap, update, calls } = await dashboard(t);
  assert.equal((await read()).outdated, false);
  await swap("180 g chicken breast", "50 g rice");
  const before = await read();
  assert.equal(before.outdated, true);
  assert.deepEqual(lines(before), PLANNED, "it only changes when it's asked to");

  const after = await update();
  assert.deepEqual(lines(after), [
    "180 g chicken breast",
    "100 g oat",
    // The other meals' rice stays.
    "450 g rice",
    "150 g salmon",
    "240 g tofu",
  ]);
  assert.equal(after.outdated, false);
  assert.equal("bought" in after || "meals" in after, false);
  assert.deepEqual((await read()).items, after.items);
  assert.equal(calls.length, 0, "no model is asked");
});

test("undoing the swap marks an updated list again, and one that wasn't updated is right", async (t) => {
  const { read, swap, undo, update } = await dashboard(t);
  await swap("180 g chicken breast");
  await undo();
  assert.equal((await read()).outdated, false);
  await swap("180 g chicken breast");
  await update();
  await undo();
  assert.equal((await read()).outdated, true);
  assert.deepEqual(lines(await update()), PLANNED);
});

test("a day that's planned again marks the list, unless it needs the same food", async (t) => {
  const { store, read, update } = await dashboard(t);
  store.savePlan({ ...day(LAST_DAY), createdAt: `${TODAY}T21:00:00Z` });
  assert.equal((await read()).outdated, false);
  store.savePlan(day(LAST_DAY, ["200 g lentils"]));
  assert.equal((await read()).outdated, true);
  assert.ok(lines(await update()).includes("200 g lentil"));
});

test("a tick survives when no more is needed, and says what was bought when more is", async (t) => {
  const { swap, tick, update, undo, read } = await dashboard(t);
  await tick("rice|g");
  await tick("tofu|g");
  await tick("salmon|g");
  await swap("400 g rice");
  const more = await update();
  assert.deepEqual(lines(more), ["100 g oat", "800 g rice", "[x] 150 g salmon", "[x] 240 g tofu"]);
  assert.equal(more.items.find((i) => i.name === "rice")?.had, "600 g");
  assert.deepEqual((await update()).items, more.items, "updating twice changes nothing");

  // Only the outstanding food counts: what's ticked off isn't asked for.
  await undo();
  await tick("oat|g");
  assert.equal((await read()).outdated, true);
  const back = await update();
  assert.deepEqual(
    lines(back),
    ["100 g oat", "600 g rice", "300 g salmon", "240 g tofu"].map((line) =>
      line.includes("salmon") ? line : `[x] ${line}`,
    ),
  );
  assert.equal(back.items.find((i) => i.name === "salmon")?.had, "150 g");
});

test("food that was bought for a dropped meal is ticked again when the meal comes back", async (t) => {
  const { store, tick, update, read } = await dashboard(t);
  await tick("salmon|g");
  for (const date of [TOMORROW, LAST_DAY]) store.savePlan(day(date, ["200 g rice"]));
  assert.equal((await read()).outdated, false, "the list doesn't ask for salmon any more");
  assert.deepEqual(lines(await update()), ["100 g oat", "600 g rice", "240 g tofu"]);
  for (const date of [TOMORROW, LAST_DAY]) store.savePlan(day(date));
  assert.ok(lines(await update()).includes("[x] 300 g salmon"));

  // An item unticked by hand stays that way.
  await tick("salmon|g", false);
  assert.ok(lines(await update()).includes("300 g salmon"));
});

test("a new meal's allergens are flagged once the list is updated", async (t) => {
  const { store, read, update } = await dashboard(t);
  store.saveProfile(profile({ planMode: "evening", allergies: "almond" }), TODAY);
  // The same line on the list, but this one has something the person can't eat in it.
  store.savePlan(day(TOMORROW, ["200 g rice (contains almonds)", "150 g salmon"]));
  assert.equal((await read()).outdated, true);
  const after = await update();
  assert.deepEqual(after.items.find((i) => i.name === "rice")?.flags, ["allergy: almond"]);
  assert.ok(after.warnings.some((w) => w.includes("contains almonds")));
});

test("a list saved with old item names and without its meals isn't outdated by itself", async (t) => {
  const { swap, read } = await dashboard(t, (list) => {
    delete list.meals;
    const rice = list.items.find((i) => i.name === "rice")!;
    Object.assign(rice, { key: "g rice|", name: "g rice", unit: "" });
  });
  assert.equal((await read()).outdated, false);
  await swap("180 g chicken breast");
  assert.equal((await read()).outdated, true);
});

test("a list whose last day is over isn't outdated, and an unknown one can't be updated", async (t) => {
  const { store, setToday, api, send } = await dashboard(t);
  store.savePlan(day(LAST_DAY, ["200 g lentils"]));
  setToday(AFTER);
  const over = (await api("GET", `/api/shopping-list?startDate=${TOMORROW}`)) as ShoppingList;
  assert.equal(over.outdated, undefined);
  const route = "/api/shopping-list/update";
  assert.equal((await send("POST", route, { startDate: AFTER })).status, 404);
  assert.equal((await send("POST", route, { startDate: "soon" })).status, 400);
});

test("the page offers to update the list after a swap, and keeps the ticks", async (t) => {
  const { base, store, swap, tick } = await dashboard(t);
  await tick("rice|g");
  const page = await openPage(base);
  const button = page.$("#update-shopping");
  const summary = () => page.$("#shopping-summary").textContent;
  const items = () => page.$("#shopping-items").textContent;
  assert.equal(button.hidden, true);
  assert.doesNotMatch(summary(), /meals have changed/);

  await swap("400 g rice");
  await page.run(() => page.eval("refreshState().then((s) => { state = s; renderDashboard(); })"));
  assert.equal(button.hidden, false);
  assert.match(summary(), /Your meals have changed, and this list doesn't match them/);

  page.control.intercept = (_method, url) =>
    url.endsWith("/update") ? Response.json({ error: "Busy" }, { status: 500 }) : null;
  await page.fire(button, "click");
  assert.match(page.$("#shopping-status").textContent, /^Couldn't update the list: Busy/);
  assert.equal(button.hidden, false);

  page.control.intercept = () => null;
  await page.fire(button, "click");
  assert.equal(button.hidden, true);
  assert.doesNotMatch(summary(), /meals have changed/);
  assert.match(items(), /800 g/);
  assert.match(items(), /You ticked off 600 g before your meals changed/);
  assert.equal(store.shoppingList(TOMORROW)!.items.find((i) => i.name === "rice")!.checked, false);
});

test("undoing a swap on the page offers the update at once", async (t) => {
  const { base, swap, update } = await dashboard(t);
  await swap("180 g chicken breast");
  await update();
  const page = await openPage(base);
  await page.run(() => page.eval("chooseDay(state.next)"));
  assert.equal(page.$("#update-shopping").hidden, true);
  await page.tap(/^Undo swap$/, "#meals-card");
  assert.equal(page.$("#update-shopping").hidden, false);
  await page.fire(page.$("#update-shopping"), "click");
  assert.match(page.$("#shopping-items").textContent, /300 g/);
});

test("a tick made while the list is read again stays on the page", async (t) => {
  const { base, swap } = await dashboard(t);
  const page = await openPage(base);
  const box = () =>
    all(page.$("#shopping-items"), (n) => n.attrs?.["aria-label"] === "Got tofu")[0]!;
  await swap("180 g chicken breast");
  const read = page.hold("GET /api/shopping-list/current");
  await page.run(() => page.eval("refreshState().then((s) => { state = s; renderDashboard(); })"));
  box().checked = true;
  await page.fire(box(), "change");
  await page.run(() => read.release(undefined));
  assert.equal(box().checked, true);
  assert.equal(page.$("#update-shopping").hidden, false);
});
