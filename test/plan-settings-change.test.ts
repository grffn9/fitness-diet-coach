import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import type { Asker } from "../src/agents.ts";
import { ROOT } from "../src/app.ts";
import { Planner, SettingsChangedError } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { parseTrip } from "../src/travel.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

// 2026-11-30 is a Monday, a training day for the default profile (Mon/Wed/Fri).
const TODAY = "2026-11-30";
const TOMORROW = "2026-12-01";
const NOW = new Date(`${TODAY}T10:00:00`);

const settings = (overrides: Record<string, unknown> = {}) =>
  profile({
    trainingLocation: "both",
    equipment: "full_gym",
    homeEquipment: "adjustable dumbbells",
    gymEquipment: "squat racks",
    otherPlaces: [
      {
        id: "cabin",
        name: "Cabin",
        trainingLocation: "home",
        equipment: "dumbbells",
        homeEquipment: "one kettlebell",
        gymEquipment: "",
      },
    ],
    ...overrides,
  });

/**
 * A planner whose model answers are held open until `release()`; later ones come at once. The
 * diet agent plans peanut butter unless its prompt has the peanut allergy. `onAsk` runs as each
 * model call starts.
 */
function heldPlanner(onAsk: (store: Store) => void = () => {}) {
  const store = new Store(":memory:");
  store.saveProfile(settings());
  const { asker, calls } = scriptedAsker((agent, _attempt, prompt) =>
    agent === "exercise"
      ? WORKOUT
      : meals(2700, 150, [
          prompt[0]?.content.includes("peanut allergy") ? "rice" : "2 tbsp peanut butter",
        ]),
  );
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const held: Asker = {
    async *ask(prompt, options) {
      onAsk(store);
      started.resolve();
      await gate.promise;
      yield* asker.ask(prompt, options);
    },
  };
  return {
    store,
    calls,
    planner: new Planner(held, store, () => NOW),
    /** Resolves once a build is waiting on the model. */
    started: started.promise,
    release: () => gate.resolve(),
  };
}

test("an allergy saved while a plan is being written is in the plan that's saved", async () => {
  const savedWhileAsking: unknown[] = [];
  const { store, planner, started, release } = heldPlanner((s) =>
    savedWhileAsking.push(s.plan(TOMORROW)),
  );
  const first = planner.plan(TOMORROW);
  await started;
  store.saveProfile(settings({ allergies: "peanut allergy" }), TODAY);
  const second = planner.plan(TOMORROW);
  release();

  for (const plan of [await first, await second]) {
    assert.doesNotMatch(JSON.stringify(plan.meals), /peanut butter/);
    assert.deepEqual(plan, store.plan(TOMORROW));
  }
  assert.ok(
    savedWhileAsking.every((plan) => plan === null),
    "the plan from the old profile was never saved",
  );
  assert.equal(planner.isPlanning(TOMORROW), false);
});

test("a trip started, then ended, while a plan is being written is planned for", async () => {
  const away = heldPlanner();
  const trip = parseTrip(
    { location: "Tokyo", durationDays: 5, equipment: "bands", primaryFoodSource: "restaurants" },
    TODAY,
    NOW,
  );
  const outbound = away.planner.plan(TOMORROW);
  await away.started;
  away.store.startTrip(trip, TODAY);
  away.release();
  assert.equal((await outbound).travel?.location, "Tokyo");
  assert.equal(away.store.plan(TOMORROW)?.travel?.location, "Tokyo");

  const home = heldPlanner();
  home.store.startTrip(trip, TODAY);
  const inbound = home.planner.plan(TOMORROW);
  await home.started;
  home.store.endTrip(TODAY);
  home.release();
  assert.equal((await inbound).travel, undefined);
  assert.equal(home.store.plan(TOMORROW)?.travel, undefined);
});

test("the gym-or-home choice made while a plan is being written is planned for", async () => {
  const { store, planner, started, release } = heldPlanner();
  store.setTrainingChoice({ date: TOMORROW, choice: "gym" }, TODAY);
  const job = planner.plan(TOMORROW);
  await started;
  store.setTrainingChoice({ date: TOMORROW, choice: "home" }, TODAY);
  release();
  assert.equal((await job).trainingChoice, "home");
  assert.equal(store.plan(TOMORROW)?.trainingChoice, "home");
});

test("a move to another location while a plan is being written is planned for", async () => {
  const { store, planner, started, release } = heldPlanner();
  const job = planner.plan(TOMORROW);
  await started;
  store.setStay({ placeId: "cabin", from: TOMORROW, to: TOMORROW }, TODAY);
  release();
  assert.equal((await job).place?.id, "cabin");
  assert.equal(store.plan(TOMORROW)?.place?.id, "cabin");
});

test("requests share one build while nothing the plan is made from has changed", async () => {
  const { store, calls, planner, started, release } = heldPlanner();
  const first = planner.plan(TODAY);
  await started;
  // Saved again as it was, planned at another time, and a choice for another day.
  store.saveProfile(settings({ planMode: "morning", planTime: "06:30" }), TODAY);
  store.setTrainingChoice({ date: TOMORROW, choice: "home" }, TODAY);
  const second = planner.plan(TODAY);
  release();
  assert.equal(await first, await second);
  const builds = calls.filter((c) => c.agent === "exercise" && c.messages.length === 1);
  assert.equal(builds.length, 1);
});

test("settings that keep changing stop the build with an error and save nothing", async () => {
  let asks = 0;
  let changing = true;
  const { store, planner, release } = heldPlanner((s) => {
    asks++;
    if (changing) s.saveProfile(settings({ weightKg: 80 + asks / 10 }), TODAY);
  });
  release();
  await assert.rejects(planner.plan(TOMORROW), SettingsChangedError);
  assert.ok(asks <= 12, `three builds at most, not ${asks} model calls`);
  assert.equal(store.plan(TOMORROW), null);
  assert.equal(planner.isPlanning(TOMORROW), false);

  changing = false;
  await planner.plan(TOMORROW);
  assert.ok(store.plan(TOMORROW), "once they settle, the day can be planned");
});

test("the API says why a plan wasn't built when settings kept changing", async () => {
  let asks = 0;
  const { store, planner, release } = heldPlanner((s) =>
    s.saveProfile(settings({ weightKg: 80 + ++asks / 10 }), TODAY),
  );
  release();
  const server = createServer({
    app: { status: async () => [] },
    store,
    planner,
    publicDir: path.join(ROOT, "public"),
    now: () => NOW,
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/api/plan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ date: TOMORROW }),
    });
    assert.equal(res.status, 409);
    assert.match(((await res.json()) as { error: string }).error, /settings kept changing/);
  } finally {
    server.close();
  }
});
