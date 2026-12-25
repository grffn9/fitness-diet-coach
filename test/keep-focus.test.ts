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
import { all, type Node, openPage as openPageAt } from "./page-harness.ts";

// Where the keyboard is when the page refreshes itself. The shipped public/app.js is really started,
// in front of a real server.

const MONDAY = "2026-12-21";
const TUESDAY = "2026-12-22";

let store: Store;
let clock = new Date();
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
    now: () => clock,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  clock = new Date(`${MONDAY}T12:00:00`);
});
afterEach(() => server.close());

type Field = Node & {
  selectionStart: number;
  selectionEnd: number;
  setSelectionRange(start: number, end: number): void;
};

async function openPage() {
  const page = await openPageAt(base);
  /** What the server says at the next refresh: the page's own state, with these changes. */
  const serverSays = (changes: Record<string, unknown>) => {
    const next = { ...JSON.parse(page.eval("JSON.stringify(state)") as string), ...changes };
    page.control.intercept = (_method, url) => (url === "/api/state" ? Response.json(next) : null);
  };
  return {
    ...page,
    serverSays,
    /** Tomorrow's plan starts being written, so the page asks for news until it's done. */
    async startPlanning() {
      serverSays({ planning: [TUESDAY] });
      await page.run(() =>
        page.eval('api("GET", "/api/state").then((next) => { state = next; renderDashboard(); })'),
      );
    },
    async typeIn(name: string, value: string, cursor = value.length) {
      const field = page.field(name, "#meals-card") as Field;
      field.focus();
      field.value = value;
      field.setSelectionRange(cursor, cursor);
      await page.fire(field, "input");
      return field;
    },
  };
}

// ---------- The shopping list ----------

test("ticking a shopping item keeps the focus on its checkbox and updates the count", async () => {
  const page = await openPage();
  await page.fire(page.$("#build-shopping"), "click");
  const boxes = () => all(page.$("#shopping-items"), (n) => n.tagName === "INPUT");
  const box = boxes().find((b) => b.attrs["aria-label"] === "Got lentil")!;
  const row = page.$("#shopping-items").childNodes.find((li) => all(li, (n) => n === box).length)!;
  for (const [checked, count, look] of [
    [true, 1, "done"],
    [false, 0, ""],
  ] as const) {
    box.focus();
    box.checked = checked;
    await page.fire(box, "change");
    assert.ok(page.focused() === box, "the focus moved");
    assert.ok(boxes().includes(box));
    assert.equal(box.checked, checked);
    assert.equal(row.className, look);
    assert.match(page.$("#shopping-status").textContent, new RegExp(`^${count} of \\d+ items`));
  }
});

test("moving on to the next item before the tick is saved keeps the focus there", async () => {
  const page = await openPage();
  await page.fire(page.$("#build-shopping"), "click");
  const [first, second] = all(page.$("#shopping-items"), (n) => n.tagName === "INPUT");
  const save = page.hold("PUT /api/shopping-list/check");
  first!.checked = true;
  const ticked = page.fire(first!, "change");
  await save.answered;
  second!.focus();
  save.release(undefined);
  await ticked;
  assert.match(page.$("#shopping-status").textContent, /^1 of/);
  assert.ok(page.focused() === second, "the focus moved");
});

// ---------- While a plan is being written ----------

test("a refresh with nothing new leaves the field being typed in alone", async () => {
  const page = await openPage();
  await page.startPlanning();
  await page.tap(/^Log a meal$/, "#meals-card");
  const note = await page.typeIn("mealNote", "half the rice", 4);
  await page.tick();
  assert.ok(page.field("mealNote", "#meals-card") === note, "the field was replaced");
  assert.ok(page.focused() === note, "the focus moved");
});

for (const [form, button, name] of [
  ["meal log", /^Log a meal$/, "mealNote"],
  ["meal swap", /^Cook from what I have$/, "pantryIngredients"],
] as const) {
  test(`a refresh with news puts the focus and cursor back in the ${form}`, async () => {
    const page = await openPage();
    await page.startPlanning();
    await page.tap(button, "#meals-card");
    const before = await page.typeIn(name, "half the rice", 4);
    page.serverSays({ planning: [] });
    await page.tick();
    const after = page.field(name, "#meals-card") as Field;
    assert.ok(after !== before, "the card wasn't drawn again");
    assert.ok(page.focused() === after, "the focus moved");
    assert.equal(after.value, "half the rice");
    assert.deepEqual([after.selectionStart, after.selectionEnd], [4, 4]);
  });
}

test("the focus isn't put on something else when its field is gone", async () => {
  const page = await openPage();
  await page.startPlanning();
  await page.tap(/^Cook from what I have$/, "#meals-card");
  await page.typeIn("pantryIngredients", "rice");
  // Today's plan is being written again, so its meals can't be changed meanwhile.
  page.serverSays({ planning: [MONDAY] });
  await page.tick();
  assert.ok(!page.field("pantryIngredients", "#meals-card"));
  assert.equal(page.focused().tagName, "", "nothing on the page has the focus");
});

test("a new day puts the focus back in the meal being logged", async () => {
  const page = await openPage();
  await page.tap(/^Log a meal$/, "#meals-card");
  await page.typeIn("mealNote", "late snack", 4);
  clock = new Date(`${TUESDAY}T00:01:00`);
  await page.tick();
  assert.equal(page.eval("state.today"), TUESDAY);
  const after = page.field("mealNote", "#meals-card") as Field;
  assert.ok(page.focused() === after, "the focus moved");
  assert.equal(after.selectionStart, 4);
});
