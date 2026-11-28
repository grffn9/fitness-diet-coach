import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { createServer, isAllowedRequest } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { meals, scriptedAsker, WORKOUT } from "./helpers.ts";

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

const json = (method: string, url: string, body?: unknown) =>
  fetch(base + url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

test("only loopback hosts and same-origin requests are allowed", () => {
  assert.equal(isAllowedRequest("localhost:4317"), true);
  assert.equal(isAllowedRequest("127.0.0.1:4317", "http://127.0.0.1:4317"), true);
  assert.equal(isAllowedRequest("evil.example:4317"), false);
  assert.equal(isAllowedRequest("localhost:4317", "https://evil.example"), false);
});

test("serves the page with a strict CSP", async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-security-policy") ?? "", /script-src 'self'/);
  assert.match(await res.text(), /Set up your profile/);
});

test("profile, check-in and plan round trip", async () => {
  let state = await (await fetch(`${base}/api/state`)).json();
  assert.equal(state.profile, null);

  const bad = await json("PUT", "/api/profile", { age: 5 });
  assert.equal(bad.status, 400);
  const { problems } = await bad.json();
  assert.ok(problems.includes("Age must be a number from 13 to 100"));
  assert.ok(problems.includes("Pick at least one training day"));

  const ok = await json("PUT", "/api/profile", {
    age: 34,
    sex: "female",
    heightCm: 168,
    weightKg: 64,
    goal: "strength",
    experience: "intermediate",
    trainingDays: [1, 2, 4, 5],
    equipment: "full_gym",
    constraints: ["gluten_free"],
  });
  assert.equal(ok.status, 200);
  state = await ok.json();
  assert.equal(state.split.id, "upper_lower");
  assert.ok(state.targets.calories > 1200);

  const checkIn = await json("POST", "/api/checkin", { date: state.today, weightKg: 63.8, rpe: 7 });
  assert.equal(checkIn.status, 200);

  const plan = await json("POST", "/api/plan", { date: state.tomorrow });
  assert.equal(plan.status, 200);
  assert.equal((await plan.json()).workout.title, "Push day");

  state = await (await fetch(`${base}/api/state`)).json();
  assert.ok(state.plans[state.tomorrow]);
  assert.equal(state.checkIns.at(-1).weightKg, 63.8);

  assert.equal((await json("POST", "/api/plan", { date: "tomorrow" })).status, 400);
});
