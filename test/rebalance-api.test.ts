import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import type { RunEvent } from "model-backends";
import type { Asker } from "../src/agents.ts";
import { ROOT, type AskOptions } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { Planner } from "../src/planner.ts";
import { createServer, type ServerDeps } from "../src/server.ts";
import { Store } from "../src/store.ts";
import type { DayPlan, RebalanceProposal } from "../src/types.ts";
import { profile, WORKOUT } from "./helpers.ts";
import { planFor, TODAY } from "./meal-fixtures.ts";

/** 13:00 local time on TODAY: breakfast is past, dinner is still to come. */
const NOW = new Date(2026, 11, 20, 13, 0);

/** Answers a rebalance with a dinner that hits the prompt's aim exactly, and records each task. */
function rebalanceAsker() {
  const tasks: string[] = [];
  const asker: Asker = {
    async *ask(prompt, opts: AskOptions = {}): AsyncGenerator<RunEvent> {
      tasks.push(opts.task ?? "");
      const first = typeof prompt === "string" ? prompt : String(prompt[0]?.content);
      const aim = (JSON.parse(first) as { targets?: Record<string, number> }).targets;
      const value =
        opts.task === "diet-rebalance"
          ? {
              meals: [
                {
                  slot: "Dinner",
                  suggestedTime: "19:00",
                  title: "Turkey lettuce cups",
                  ingredients: ["150 g turkey mince", "1 head little gem lettuce"],
                  recipe: ["Brown the turkey for 8 minutes.", "Spoon it into the lettuce."],
                  prepMinutes: 12,
                  eatingMinutes: 15,
                  estimatedCost: 3,
                  drink: "Water",
                  alcoholDrinks: 0,
                  ...aim,
                },
              ],
              rationale: "A lighter dinner after the pizza.",
            }
          : WORKOUT;
      yield { type: "text", text: JSON.stringify(value) };
      yield {
        type: "done",
        backend: "fake",
        label: "Diet model",
        inputTokens: 1,
        outputTokens: 1,
        usd: 0,
        latencyMs: 1,
      };
    },
  };
  return { asker, tasks };
}

async function serve(deps: Omit<ServerDeps, "publicDir" | "app">) {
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

const pizza = {
  date: TODAY,
  title: "Pepperoni pizza",
  calories: 1100,
  proteinG: 45,
  carbsG: 120,
  fatG: 45,
  replaces: { slot: "Lunch", title: "Lunch bowl" },
  source: "photo",
  model: "Vision model",
};

test("after a logged meal the day offers a rebalance, previews it, and saves it only when accepted", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const plan = planFor(TODAY);
  store.savePlan(plan);
  const { asker, tasks } = rebalanceAsker();
  const { call, close } = await serve({ store, planner: new Planner(asker, store, () => NOW) });
  try {
    assert.equal((await call("GET", "/api/state")).body.rebalance, null, "nothing logged yet");
    const refused = await call("POST", "/api/meals/rebalance");
    assert.equal(refused.status, 409);
    assert.match(String(refused.body.error), /Log a meal/);

    const logged = await call("POST", "/api/meal-log", pizza);
    assert.equal(logged.status, 200);
    assert.deepEqual(logged.body.rebalance, {
      mealsToCome: [{ slot: "Dinner", title: "Dinner bowl" }],
    });

    const previewed = await call("POST", "/api/meals/rebalance");
    assert.equal(previewed.status, 200);
    const proposal = previewed.body as unknown as RebalanceProposal;
    assert.deepEqual(tasks, ["diet-rebalance"]);
    assert.equal(proposal.meals[0]!.title, "Turkey lettuce cups");
    assert.deepEqual(proposal.replaces, [{ slot: "Dinner", title: "Dinner bowl" }]);
    assert.equal(proposal.left.calories, 2100 - 700 - 1100);
    assert.deepEqual(store.plan(TODAY), plan, "a preview saves nothing");

    assert.equal((await call("POST", "/api/meals/rebalance/accept", { id: "nope" })).status, 409);
    const accepted = await call("POST", "/api/meals/rebalance/accept", { id: proposal.id });
    assert.equal(accepted.status, 200);
    const saved = (accepted.body.plans as Record<string, DayPlan>)[TODAY]!;
    assert.deepEqual(
      saved.meals.meals.map((m) => m.title),
      ["Breakfast bowl", "Lunch bowl", "Turkey lettuce cups"],
    );
    assert.deepEqual(saved.meals.targets, plan.meals.targets);
    assert.equal(accepted.body.rebalance, null, "not offered again for the same logged meal");
    assert.deepEqual(store.plan(TODAY), saved);
  } finally {
    await close();
  }
});

test("a rebalance can be discarded, leaving the plan as it was", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const plan = planFor(TODAY);
  store.savePlan(plan);
  const { asker } = rebalanceAsker();
  const { call, close } = await serve({ store, planner: new Planner(asker, store, () => NOW) });
  try {
    await call("POST", "/api/meal-log", pizza);
    const proposal = (await call("POST", "/api/meals/rebalance"))
      .body as unknown as RebalanceProposal;
    const discarded = await call("DELETE", `/api/meals/rebalance?id=${proposal.id}`);
    assert.equal(discarded.status, 200);
    assert.equal(discarded.body.discarded, true);
    const late = await call("POST", "/api/meals/rebalance/accept", { id: proposal.id });
    assert.equal(late.status, 409);
    assert.match(String(late.body.error), /no longer available/);
    assert.deepEqual(store.plan(TODAY), plan);
  } finally {
    await close();
  }
});

test("signed-in people on a data folder can accept their own rebalance, and only their own", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "coach-rebalance-test-"));
  const auth = new AuthStore(dir);
  const { asker } = rebalanceAsker();
  const { call, close } = await serve({ auth, asker, host: "127.0.0.1" });
  try {
    const tokens: string[] = [];
    for (const username of ["alex", "blair"]) {
      const reg = await call("POST", "/api/auth/register", {
        username,
        password: `${username}-password-123`,
      });
      tokens.push(reg.body.token as string);
      await call("PUT", "/api/profile", profile(), reg.body.token as string);
      auth.storeFor((reg.body.user as { id: string }).id).savePlan(planFor(TODAY));
      await call("POST", "/api/meal-log", pizza, reg.body.token as string);
    }
    const [alex, blair] = tokens as [string, string];
    const preview = await call("POST", "/api/meals/rebalance", undefined, alex);
    assert.equal(preview.status, 200);
    const { id } = preview.body as unknown as RebalanceProposal;
    assert.equal(
      (await call("POST", "/api/meals/rebalance/accept", { id }, blair)).status,
      409,
      "one person can't accept another's rebalance",
    );
    // Each request reads the person's data afresh from disk; the preview must still be there.
    const accepted = await call("POST", "/api/meals/rebalance/accept", { id }, alex);
    assert.equal(accepted.status, 200, String(accepted.body.error));
    const plans = accepted.body.plans as Record<string, DayPlan>;
    assert.equal(plans[TODAY]!.meals.meals[2]!.title, "Turkey lettuce cups");
    const theirs = (await call("GET", "/api/state", undefined, blair)).body;
    assert.equal(
      (theirs.plans as Record<string, DayPlan>)[TODAY]!.meals.meals[2]!.title,
      "Dinner bowl",
    );
    assert.equal((await call("POST", "/api/meals/rebalance")).status, 401);
  } finally {
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});
