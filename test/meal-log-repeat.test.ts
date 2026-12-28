// A meal sent again after its reply was lost is logged once, with the numbers sent last.
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import type { Asker } from "../src/agents.ts";
import { ROOT } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { dayIntake, MAX_MEAL_LOGS_PER_DAY, parseLoggedMeal } from "../src/meal-log.ts";
import { Planner } from "../src/planner.ts";
import { ValidationError } from "../src/profile.ts";
import { createServer, type ServerDeps } from "../src/server.ts";
import { Store } from "../src/store.ts";
import type { LoggedMeal } from "../src/types.ts";
import { profile } from "./helpers.ts";
import { burritoEstimate, logged, NOW, planFor, TODAY } from "./meal-fixtures.ts";
import { Node } from "./page-harness.ts";

const ID = "mf3k2abc-0123456789abcdef";
const noModel: Asker = {
  ask() {
    throw new Error("no model is asked");
  },
};

async function serve(deps: Pick<ServerDeps, "store" | "planner" | "auth" | "asker">) {
  const server = createServer({
    app: { status: async () => [] },
    publicDir: path.join(ROOT, "public"),
    now: () => NOW,
    log: () => {},
    ...deps,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, url: string, body?: unknown, token?: string) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { call, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("the same meal sent again, even at once, is logged once and returned", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const { call, close } = await serve({ store, planner: new Planner(noModel, store, () => NOW) });
  try {
    const wine = { requestId: ID, title: "Wine", calories: 120, alcoholDrinks: 1 };
    const both = await Promise.all([
      call("POST", "/api/meal-log", wine),
      call("POST", "/api/meal-log", wine),
    ]);
    both.push(await call("POST", "/api/meal-log", wine));
    for (const { status, body } of both) {
      assert.equal(status, 200);
      assert.deepEqual(body.logged, store.mealLogs(TODAY)[0]);
    }
    assert.equal(store.mealLogs(TODAY).length, 1);

    // The same dish on purpose has an id of its own, or none from a page loaded before this.
    await call("POST", "/api/meal-log", { ...wine, requestId: `${ID}-2` });
    await call("POST", "/api/meal-log", { ...wine, requestId: undefined });
    await call("POST", "/api/meal-log", { ...wine, requestId: undefined });
    assert.equal(store.mealLogs(TODAY).length, 4);

    // Removed, then logged again: the person wants it back.
    await call("DELETE", `/api/meal-log?date=${TODAY}&id=${ID}`);
    assert.equal(store.mealLogs(TODAY).length, 3);
    await call("POST", "/api/meal-log", wine);
    assert.equal(store.mealLogs(TODAY).length, 4);

    const bad = await call("POST", "/api/meal-log", { ...wine, requestId: "a/b" });
    assert.equal(bad.status, 400);
    assert.equal(store.mealLogs(TODAY).length, 4);
  } finally {
    await close();
  }
});

test("a request id matches only the signed-in person's own meals", async () => {
  const auth = new AuthStore(":memory:");
  const store = new Store(":memory:");
  const { call, close } = await serve({
    auth,
    asker: noModel,
    store,
    planner: new Planner(noModel, store, () => NOW),
  });
  try {
    const tokens: string[] = [];
    for (const username of ["sam_test", "alex_test"]) {
      const reg = await call("POST", "/api/auth/register", {
        username,
        password: "correct-horse-battery",
      });
      const token = reg.body.token as string;
      tokens.push(token);
      assert.equal((await call("PUT", "/api/profile", profile(), token)).status, 200);
    }
    const send = (title: string, token: string) =>
      call("POST", "/api/meal-log", { requestId: ID, title, calories: 100 }, token);
    await send("Toast", tokens[0]!);
    assert.equal(((await send("Soup", tokens[1]!)).body.logged as LoggedMeal).title, "Soup");
    const again = await send("Toast", tokens[0]!);
    const intake = again.body.intake as Record<string, { logged: LoggedMeal[] }>;
    assert.deepEqual(
      intake[TODAY]!.logged.map((m) => m.title),
      ["Toast"],
    );
  } finally {
    await close();
  }
});

test("a repeat with changed numbers corrects the meal in its place, even on a full day", () => {
  const store = new Store(":memory:");
  const first = store.saveMealLog(logged({ requestId: ID }));
  for (let i = 1; i < MAX_MEAL_LOGS_PER_DAY; i++)
    store.saveMealLog(logged({ title: `Snack ${i}` }));
  const later = { ...logged({ requestId: ID, calories: 700 }), createdAt: "2026-12-20T14:00:00Z" };
  const saved = store.saveMealLog(later);
  assert.equal(saved.createdAt, first.createdAt);
  assert.equal(store.mealLogs(TODAY).length, MAX_MEAL_LOGS_PER_DAY);
  assert.deepEqual(store.mealLogs(TODAY)[0], saved);
  assert.equal(saved.calories, 700);
});

test("a request id is checked, and one is made when there is none", () => {
  const parse = (requestId?: unknown) =>
    parseLoggedMeal({ title: "Toast", calories: 100, requestId }, TODAY, NOW).id;
  assert.equal(parse("12345678"), "12345678");
  assert.equal(parse("x".repeat(64)).length, 64);
  assert.match(parse(), /^[0-9a-f-]{36}$/);
  assert.match(parse(null), /^[0-9a-f-]{36}$/);
  assert.notEqual(parse(), parse());
  for (const bad of [
    "",
    "short",
    "x".repeat(65),
    "has space",
    "a&b=c&d=e",
    "12345678\n",
    123456789,
    {},
  ])
    assert.throws(() => parse(bad), ValidationError, JSON.stringify(bad));
});

/** The shipped page with no `crypto`, as randomUUID is missing on a plain-http LAN address. */
function page(server: (method: string, body: Record<string, unknown>) => unknown) {
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  const elements = new Map<string, Node>();
  const context = vm.createContext({
    URL,
    Node,
    window: { location: { protocol: "http:" }, scrollTo() {} },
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
    setInterval: () => 1,
    clearInterval() {},
    fetch: async (_url: string, options: RequestInit) =>
      new Response(
        JSON.stringify(
          server(
            options.method ?? "GET",
            JSON.parse(String(options.body ?? "{}")) as Record<string, unknown>,
          ),
        ),
      ),
  });
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  return (code: string): unknown => vm.runInContext(code, context);
}

/** A server that saves each meal but loses its first reply. */
function losesFirstReply() {
  const store = new Store(":memory:");
  const plan = planFor(TODAY);
  const sent: Record<string, unknown>[] = [];
  const state = () => ({
    profile: profile(),
    today: TODAY,
    plans: { [TODAY]: plan },
    planning: [],
    targets: plan.meals.targets,
    targetsByDate: { [TODAY]: plan.meals.targets },
    intake: { [TODAY]: dayIntake(TODAY, plan, store.mealLogs(TODAY)) },
    checkIns: [],
    history: [],
  });
  const run = page((_method, body) => {
    sent.push(body);
    store.saveMealLog(parseLoggedMeal(body, TODAY, NOW));
    if (sent.length === 1) throw new TypeError("Failed to fetch");
    return state();
  });
  const show = () => {
    run(`state = ${JSON.stringify(state())}; selectedDay = "today"; renderMeals(currentPlan())`);
  };
  show();
  return { run, show, sent, store };
}

test("the page sends one id until a meal is logged, and a new one for the next", async () => {
  const { run, sent, store } = losesFirstReply();
  const estimate = JSON.stringify({
    ...burritoEstimate(),
    date: TODAY,
    replaces: null,
    warnings: [],
    source: "photo",
    model: "Vision model",
  });
  const review = `openMealLog("extra"); mealLog.estimate = ${estimate}; mealLog.draft = draftOf(mealLog.estimate);`;
  run(review);
  await run("approveMealLog()");
  assert.equal(run("mealLog.isError"), true, "the review stays open after the lost reply");
  run('mealLog.draft.calories = "700"');
  await run("approveMealLog()");
  assert.equal(run("mealLog"), null);
  assert.equal(sent[0]!.requestId, sent[1]!.requestId);
  assert.deepEqual(
    store.mealLogs(TODAY).map((m) => m.calories),
    [700],
  );

  run(review);
  await run("approveMealLog()");
  assert.equal(store.mealLogs(TODAY).length, 2, "the same dish on purpose is a second meal");
});

test("a dish from a menu keeps the meal it replaced when the page saw it saved", async () => {
  const { run, show, sent, store } = losesFirstReply();
  run(`selectTab = () => {}; $("#meals-card").scrollIntoView = () => {};
    orderDiningItem({ name: "Salmon", calories: 560, proteinG: 46, carbsG: 38, fatG: 22 }, { model: "M", venue: "" });
    mealLog.replaces = "1"; renderMeals(currentPlan())`);
  await run("approveMealLog()");
  show(); // A refresh brings the saved meal while its review is still open.
  await run("approveMealLog()");
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1]!.replaces, { slot: "Lunch", title: "Lunch bowl" });
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(store.mealLogs(TODAY).length, 1);
});
