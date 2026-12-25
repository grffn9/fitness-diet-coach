import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { addDays } from "../src/training.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { all, type Node, openPage as openPageAt } from "./page-harness.ts";

// The weekly shopping list on the days after it was made. The shipped public/app.js is really
// started, in front of a real server whose clock the test moves.

// Plans are made each evening for the next day, so a list made on Monday starts on Tuesday.
const MONDAY = "2026-12-21";
const TUESDAY = "2026-12-22";
const WEDNESDAY = "2026-12-23";
const LAST_DAY = "2026-12-28";

const short = (date: string) =>
  new Date(`${date}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });
const range = (from: string) => `${short(from)} – ${short(addDays(from, 6))}`;

let store: Store;
let clock = new Date();
let server: ReturnType<typeof createServer>;
let base = "";
const at = (date: string, time: string) => (clock = new Date(`${date}T${time}:00`));

beforeEach(async () => {
  store = new Store(":memory:");
  store.saveProfile(profile({ planMode: "evening" }));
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
  at(MONDAY, "20:30");
});
afterEach(() => server.close());

/** Answers every read of the list with an error. */
const cantRead = (_method: string, url: string) =>
  url === "/api/shopping-list/current" ? Response.json({ error: "Busy" }, { status: 500 }) : null;

/** The page, and what its shopping card says and does. */
async function openPage(options?: Parameters<typeof openPageAt>[1]) {
  const page = await openPageAt(base, options);
  const boxes = () => all(page.$("#shopping-items"), (n) => n.tagName === "INPUT");
  const box = (name: string): Node => {
    const found = boxes().find((b) => b.attrs["aria-label"] === `Got ${name}`);
    assert.ok(found, `no ${name} on the list`);
    return found;
  };
  return {
    ...page,
    boxes,
    box,
    range: () => page.$("#shopping-range").textContent,
    status: () => page.$("#shopping-status").textContent,
    button: () => page.$("#build-shopping").textContent,
    statusClass: () => page.$("#shopping-status").className,
    canRetry: () => !page.$("#retry-shopping").hidden,
    retry: () => page.fire(page.$("#retry-shopping"), "click"),
    generate: () => page.fire(page.$("#build-shopping"), "click"),
    tickOff: (name: string, checked = true) => {
      const found = box(name);
      found.checked = checked;
      return page.fire(found, "change");
    },
  };
}

test("the day after it was made, the list is still there with its dates and ticks", async () => {
  const before = await openPage();
  assert.match(before.status(), /^No list yet/);
  assert.equal(before.button(), "Generate shopping list");
  await before.generate();
  assert.equal(before.button(), "Regenerate");
  await before.tickOff("lentil");

  at(TUESDAY, "09:00");
  const page = await openPage();
  assert.equal(page.range(), `${range(TUESDAY)} (7 days)`);
  assert.equal(page.box("lentil").checked, true);
  assert.match(page.status(), /^1 of \d+ items checked off$/);

  // Ticks still change, on the list that is shown.
  await page.tickOff("egg");
  await page.tickOff("lentil", false);
  assert.match(page.status(), /^1 of \d+ items checked off$/);
  const saved = store.shoppingList(TUESDAY)!.items.filter((i) => i.checked);
  assert.deepEqual(
    saved.map((i) => i.name),
    ["egg"],
  );
});

test("a page left open past midnight keeps the list", async () => {
  const page = await openPage();
  await page.generate();
  await page.tickOff("lentil");
  at(TUESDAY, "00:01");
  await page.tick();
  assert.equal(page.eval("state.today"), TUESDAY);
  assert.equal(page.range(), `${range(TUESDAY)} (7 days)`);
  assert.equal(page.box("lentil").checked, true);
  await page.tickOff("egg");
  assert.equal(store.shoppingList(TUESDAY)!.items.filter((i) => i.checked).length, 2);
});

test("a list that can't be read again at midnight stays while it covers the day", async () => {
  const page = await openPage();
  await page.generate();
  page.control.intercept = (_method, url) =>
    url.startsWith("/api/shopping-list") ? Response.json({ error: "Busy" }, { status: 500 }) : null;
  at(TUESDAY, "00:01");
  await page.tick();
  assert.equal(page.range(), `${range(TUESDAY)} (7 days)`);
  assert.ok(page.boxes().length > 0);
  assert.match(page.status(), /items checked off$/);
  assert.equal(page.canRetry(), false);

  at("2026-12-29", "00:01");
  await page.tick();
  assert.equal(page.boxes().length, 0, "its week is over");
  assert.match(page.status(), /^Couldn't load/, "a newer list may be saved");
  assert.equal(page.canRetry(), true);
});

test("a saved list that can't be read as the page opens can be loaded again", async () => {
  await (await openPage()).generate();
  const page = await openPage({ intercept: cantRead });
  assert.equal(page.status(), "Couldn't load your shopping list: Busy");
  assert.equal(page.statusClass(), "error small");
  assert.equal(page.canRetry(), true);

  await page.retry();
  assert.match(page.status(), /^Couldn't load/, "it failed again");
  assert.equal(page.canRetry(), true);

  page.control.intercept = () => null;
  await page.retry();
  assert.match(page.status(), /^0 of \d+ items checked off$/);
  assert.equal(page.statusClass(), "muted small");
  assert.ok(page.boxes().length > 0);
  assert.equal(page.canRetry(), false);
});

test("the page says there is no list only once the server has", async () => {
  const page = await openPage({ intercept: cantRead });
  page.control.intercept = () => null;
  const { answered, release } = page.hold("GET /api/shopping-list/current");
  const retried = page.retry();
  await answered;
  assert.equal(page.status(), "Loading your shopping list…");
  assert.equal(page.canRetry(), false);
  release(undefined);
  await retried;
  assert.match(page.status(), /^No list yet/);
  assert.equal(page.statusClass(), "muted small");
  assert.equal(page.canRetry(), false);
});

test("a list made after a failed read is shown, and a failed build keeps the way to reload", async () => {
  const page = await openPage({ intercept: cantRead });
  page.control.intercept = (method, url) =>
    method === "POST" && url === "/api/shopping-list"
      ? Response.json({ error: "No model" }, { status: 502 })
      : null;
  await page.generate();
  assert.match(page.status(), /^Couldn't build the list/);
  assert.equal(page.canRetry(), true);

  page.control.intercept = () => null;
  await page.generate();
  assert.match(page.status(), /^0 of \d+ items checked off$/);
  assert.equal(page.canRetry(), false);
});

test("a list for the coming week can be made while an earlier one still runs", async () => {
  await (await openPage()).generate();
  at(TUESDAY, "09:00");
  const page = await openPage();
  await page.tickOff("lentil");
  assert.equal(page.button(), `New list for ${range(WEDNESDAY)}`);
  await page.generate();
  assert.equal(page.range(), `${range(WEDNESDAY)} (7 days)`);
  assert.equal(page.button(), "Regenerate");
  assert.equal(page.box("lentil").checked, false, "the added day needs more lentils");
  assert.ok(store.shoppingList(TUESDAY), "the earlier list is still stored");

  // The new list is the one shown from then on.
  const again = await openPage();
  assert.equal(again.range(), `${range(WEDNESDAY)} (7 days)`);
});

test("a tick saved while a new list is being made doesn't bring the old one back", async () => {
  await (await openPage()).generate();
  at(TUESDAY, "09:00");
  const page = await openPage();
  const old = JSON.parse(JSON.stringify(store.shoppingList(TUESDAY)));
  await page.generate();
  page.control.intercept = (method) => (method === "PUT" ? Response.json(old) : null);
  await page.run(() => page.eval(`toggleShoppingItem("${TUESDAY}", "lentil|g", true, {})`));
  assert.equal(page.range(), `${range(WEDNESDAY)} (7 days)`);
});

test("a list is shown through its last day, and not once its week has ended", async () => {
  await (await openPage()).generate();
  at(LAST_DAY, "09:00");
  const page = await openPage();
  assert.equal(page.range(), `${range(TUESDAY)} (7 days)`);
  assert.ok(page.boxes().length > 0);

  at("2026-12-29", "00:01");
  await page.tick();
  assert.equal(page.boxes().length, 0);
  assert.match(page.status(), /^No list yet/);
  assert.equal(page.range(), `${range("2026-12-30")} (7 days)`);
  assert.equal(page.button(), "Generate shopping list");
});
