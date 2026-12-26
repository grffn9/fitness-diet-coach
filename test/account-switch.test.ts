import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { createServer } from "../src/server.ts";
import type { Store } from "../src/store.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { all, openPage } from "./page-harness.ts";

// Two people on one page: a reply to the first that arrives once the second has signed in. The
// shipped public/app.js is really started, in front of a real server that knows them both. Then a
// connection that drops, during a request or only the refresh after it.

const PASSWORD = "long-password-123";
const TRIP = {
  location: "Lisbon",
  durationDays: 3,
  equipment: "dumbbells",
  primaryFoodSource: "restaurants",
};

let server: ReturnType<typeof createServer>;
let base = "";
/** Whose name the agents put on the workouts and meals they write. */
let cook = "";
let alice: Awaited<ReturnType<typeof signUp>>;
let bob: Awaited<ReturnType<typeof signUp>>;

async function signUp(auth: AuthStore, username: string) {
  const res = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
  const { user } = (await res.json()) as { user: { id: string } };
  const store: Store = auth.storeFor(user.id);
  store.saveProfile(profile({ name: username }));
  const cookie = res.headers.get("set-cookie")!.split(";")[0]!;
  return {
    cookie,
    store,
    async send(method: string, url: string, body?: object) {
      cook = username;
      const reply = await fetch(base + url, {
        method,
        headers: { "content-type": "application/json", cookie },
        body: body && JSON.stringify(body),
      });
      assert.ok(reply.ok, `${method} ${url}: ${reply.status}`);
      return (await reply.json()) as Record<string, unknown>;
    },
  };
}

beforeEach(async () => {
  const auth = new AuthStore(":memory:");
  const { asker } = scriptedAsker((agent) =>
    agent === "exercise"
      ? { ...WORKOUT, title: `${cook}'s session` }
      : meals(2700, 150, ["200 g lentils"], { title: `${cook}'s stew` }),
  );
  server = createServer({
    app: { status: async () => [] },
    auth,
    asker,
    publicDir: path.join(ROOT, "public"),
    log: () => {},
    now: () => new Date("2026-12-21T09:00:00"),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  alice = await signUp(auth, "alice");
  bob = await signUp(auth, "bob");
  cook = "alice";
});
afterEach(() => server.close());

type Page = Awaited<ReturnType<typeof openPage>>;

const workoutShown = (page: Page) => page.$("#workout-card").textContent;

/** Bob takes over the page from Alice. */
async function switchToBob(page: Page) {
  await page.fire(page.$("#sign-out"), "click");
  assert.equal(page.$("#auth-view").hidden, false);
  const form = page.$("#auth-form");
  form.username!.value = "bob";
  form.password!.value = PASSWORD;
  await page.fire(form, "submit");
  assert.match(page.greeting(), /^bob/);
}

// ---------- Replies that arrive after an account switch ----------

interface Handler {
  name: string;
  /** Its own request. */
  request: string;
  /** Whether it then reads GET /api/state. */
  refreshes?: boolean;
  before?: () => Promise<unknown>;
  start: (page: Page) => Promise<unknown>;
}

const handlers: Handler[] = [
  {
    name: "building a plan",
    request: "POST /api/plan",
    refreshes: true,
    start: (page) => page.fire(page.$("#build-plan"), "click"),
  },
  {
    name: "building a trip plan",
    request: "POST /api/travel/plan",
    refreshes: true,
    before: () => alice.send("POST", "/api/travel", TRIP),
    start: (page) => page.fire(page.$("#travel-plan"), "click"),
  },
  {
    name: "starting a trip",
    request: "POST /api/travel",
    refreshes: true,
    start(page) {
      const form = page.$("#travel-form");
      for (const [name, value] of Object.entries(TRIP)) form[name]!.value = String(value);
      return page.fire(form, "submit");
    },
  },
  {
    name: "ending a trip",
    request: "POST /api/travel/end",
    refreshes: true,
    before: () => alice.send("POST", "/api/travel", TRIP),
    start: (page) => page.fire(page.$("#travel-end"), "click"),
  },
  {
    name: "making a shopping list",
    request: "POST /api/shopping-list",
    refreshes: true,
    start: (page) => page.fire(page.$("#build-shopping"), "click"),
  },
  {
    name: "ticking off a shopping item",
    request: "PUT /api/shopping-list/check",
    async before() {
      // The same week for both, so only the account tells the lists apart.
      for (const who of [alice, bob]) {
        const { next } = (await who.send("GET", "/api/state")) as { next: string };
        await who.send("POST", "/api/shopping-list", { startDate: next, days: 7 });
      }
    },
    start(page) {
      const box = all(page.$("#shopping-items"), (n) => n.tagName === "INPUT")[0]!;
      box.checked = true;
      return page.fire(box, "change");
    },
  },
  {
    name: "saving the profile",
    request: "PUT /api/profile",
    start: (page) =>
      page.run(() =>
        page.eval(`saveProfile({ preventDefault() {}, submitter: $("#profile-next") })`),
      ),
  },
];

for (const { name, request, refreshes, before, start } of handlers) {
  const replies: [string, string, () => Promise<Response | undefined>][] = [
    // The harness form can't be filled in well enough to save, so that reply is written here.
    [
      "its reply",
      request,
      async () =>
        request === "PUT /api/profile"
          ? Response.json(await alice.send("GET", "/api/state"))
          : undefined,
    ],
    ["an error", request, async () => Response.json({ error: "Busy" }, { status: 500 })],
    ["a refused session", request, async () => Response.json({ error: "Gone" }, { status: 401 })],
  ];
  if (refreshes) replies.push(["the refresh after it", "GET /api/state", async () => undefined]);

  for (const [what, held, reply] of replies) {
    test(`${name}: ${what} changes nothing once someone else has signed in`, async () => {
      await before?.();
      const page = await openPage(base, { cookie: alice.cookie });
      cook = "alice";
      const { answered, release } = page.hold(held);
      const pending = start(page);
      const { ok } = await answered;
      if (request !== "PUT /api/profile") assert.ok(ok, `${held} worked for Alice`);
      const late = await reply();
      await switchToBob(page);
      const shown = page.snapshot();
      const asked = page.requests.length;

      release(late);
      await pending;
      await page.run(() => {});
      assert.deepEqual(page.snapshot(), shown);
      assert.equal(page.requests.length, asked, "and asks for nothing more");
    });
  }
}

test("the next person can build a plan and save their profile while the last one's wait", async () => {
  const page = await openPage(base, { cookie: alice.cookie });
  const build = page.hold("POST /api/plan");
  const save = page.hold("PUT /api/profile");
  const pending = [
    page.fire(page.$("#build-plan"), "click"),
    page.run(() =>
      page.eval(`saveProfile({ preventDefault() {}, submitter: $("#profile-next") })`),
    ),
  ];
  await Promise.all([build.answered, save.answered]);
  assert.equal(page.$("#profile-next").disabled, true);

  await switchToBob(page);
  assert.equal(page.$("#profile-next").disabled, false);
  assert.equal(page.$("#build-plan").disabled, false);
  cook = "bob";
  const bobs = page.hold("POST /api/plan");
  pending.push(page.fire(page.$("#build-plan"), "click"));
  await bobs.answered;
  build.release(undefined);
  save.release(undefined);
  await Promise.all(pending.slice(0, 2));
  assert.equal(page.eval("building"), true, "Bob's build is still on its way");
  bobs.release(undefined);
  await Promise.all(pending);
  assert.match(workoutShown(page), /bob's session/);
  assert.doesNotMatch(workoutShown(page), /alice's session/);
});

// ---------- A dropped connection ----------

const dropped = () => {
  throw new TypeError("Failed to fetch");
};

test("a build that loses its connection says so and can be started again", async () => {
  const page = await openPage(base, { cookie: alice.cookie });
  page.control.intercept = dropped;
  await page.fire(page.$("#build-plan"), "click");
  assert.equal(page.$("#plan-status").textContent, "Couldn't build the plan: Failed to fetch");
  assert.equal(page.$("#plan-status").className, "error");
  assert.equal(page.$("#build-plan").disabled, false);

  page.control.intercept = () => null;
  await page.fire(page.$("#build-plan"), "click");
  assert.match(page.$("#plan-status").textContent, /^Planned /);
  assert.match(workoutShown(page), /alice's session/);
});

test("a trip plan that loses its connection says so and can be started again", async () => {
  await alice.send("POST", "/api/travel", TRIP);
  const page = await openPage(base, { cookie: alice.cookie });
  page.control.intercept = dropped;
  await page.fire(page.$("#travel-plan"), "click");
  assert.match(page.$("#travel-msg").textContent, /Couldn't build the trip plan: Failed to fetch/);
  assert.equal(page.$("#travel-plan").disabled, false);
  assert.doesNotMatch(page.$("#plan-status").textContent, /Planning/);

  page.control.intercept = () => null;
  await page.fire(page.$("#travel-plan"), "click");
  assert.match(page.$("#travel-msg").textContent, /^Trip plan ready/);
  assert.match(workoutShown(page), /alice's session/);
});

test("a plan whose refresh is lost is still shown", async () => {
  const page = await openPage(base, { cookie: alice.cookie });
  page.control.intercept = (_method, url) => (url === "/api/state" ? dropped() : null);
  await page.fire(page.$("#build-plan"), "click");
  assert.match(page.$("#plan-status").textContent, /^Planned /);
  assert.match(workoutShown(page), /alice's session/);
  assert.equal(page.$("#build-plan").disabled, false);
});

const loseRefresh = (page: Page) => {
  page.control.intercept = (_method, url) => (url === "/api/state" ? dropped() : null);
};

test("a trip whose refresh is lost is shown as started", async () => {
  const page = await openPage(base, { cookie: alice.cookie });
  loseRefresh(page);
  const form = page.$("#travel-form");
  for (const [name, value] of Object.entries(TRIP)) form[name]!.value = String(value);
  await page.fire(form, "submit");
  assert.match(page.$("#travel-msg").textContent, /^Trip started\..*reload the page/);
  assert.equal(page.$("#travel-msg").className, "muted small");
  assert.match(page.$("#travel-summary").textContent, /Lisbon/);
  assert.equal(form.hidden, true, "so it can't be started a second time");
});

test("a trip whose refresh is lost is shown as ended", async () => {
  await alice.send("POST", "/api/travel", TRIP);
  const page = await openPage(base, { cookie: alice.cookie });
  loseRefresh(page);
  await page.fire(page.$("#travel-end"), "click");
  assert.match(page.$("#travel-msg").textContent, /^Welcome home\..*reload the page/);
  assert.equal(page.$("#travel-msg").className, "muted small");
  assert.equal(page.$("#travel-active").hidden, true);
  assert.equal(page.$("#travel-form").hidden, false);
});

test("a shopping list whose refresh is lost is still shown", async () => {
  const page = await openPage(base, { cookie: alice.cookie });
  loseRefresh(page);
  await page.fire(page.$("#build-shopping"), "click");
  assert.match(
    page.$("#shopping-status").textContent,
    /^0 of \d+ items checked off\. .*reload the page/,
  );
  assert.equal(page.$("#shopping-status").className, "muted small");
  assert.match(page.$("#shopping-items").textContent, /lentil/);
  assert.equal(page.$("#build-shopping").disabled, false);
});
