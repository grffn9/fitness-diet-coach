import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { profile, WORKOUT } from "./helpers.ts";
import { burritoEstimate, estimateAsker, planFor } from "./meal-fixtures.ts";
import { openPage } from "./page-harness.ts";
import { TODAY, workoutHarness } from "./workout-player-harness.ts";

// The guided workout with the phone put down: a sound when a rest ends, and a screen that stays on.

const EXERCISE = {
  name: "Bench press",
  sets: 3,
  reps: "6-8",
  rest: "90 s",
  intensity: "RPE 7",
  notes: "",
};
const DAY = {
  ...planFor(TODAY),
  workout: { ...WORKOUT, warmup: [], exercises: [EXERCISE], cooldown: [] },
};

/** Lets the promises the page is waiting for settle. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

// ---------- The sound ----------

/** Web Audio as far as the page uses it. A tone counts as heard only while its context runs. */
function speaker() {
  const contexts: FakeAudio[] = [];
  let heard = 0;
  class FakeAudio {
    state = "running";
    currentTime = 0;
    destination = {};
    constructor() {
      contexts.push(this);
    }
    createOscillator() {
      return {
        frequency: { value: 0 },
        connect: (next: unknown) => next,
        start: () => void (heard += this.state === "running" ? 1 : 0),
        stop() {},
      };
    }
    createGain() {
      const gain = { setValueAtTime() {}, linearRampToValueAtTime() {} };
      return { gain, connect: (next: unknown) => next };
    }
    async resume() {
      this.state = "running";
    }
    async close() {
      this.state = "closed";
    }
  }
  return { AudioContext: FakeAudio, contexts, heard: () => heard > 0 };
}

test("a sound plays when a rest ends, and not before", async () => {
  const { AudioContext, contexts, heard } = speaker();
  const ui = workoutHarness(DAY, { browser: { AudioContext } });
  assert.equal(contexts.length, 0, "browsers only allow sound after a tap");
  await ui.tap("Start workout", "card");
  await ui.tap("Set 1 done");
  ui.wait(60);
  assert.equal(heard(), false);
  ui.wait(30);
  assert.match(ui.player(), /Set 2 of 3/);
  assert.equal(heard(), true);
});

test("a rest cut short makes no sound", async () => {
  const { AudioContext, heard } = speaker();
  const ui = workoutHarness(DAY, { browser: { AudioContext } });
  await ui.tap("Start workout", "card");
  await ui.tap("Set 1 done");
  await ui.tap("Start set 2 now");
  ui.wait(90);
  assert.equal(heard(), false);
});

test("a rest still counting after a reload ends with a sound too", async () => {
  const before = workoutHarness(DAY);
  await before.tap("Start workout", "card");
  await before.tap("Set 1 done");
  const { AudioContext, heard } = speaker();
  const ui = workoutHarness(DAY, { storage: before.storage, browser: { AudioContext } });
  await ui.tap("Resume workout", "card");
  ui.wait(90);
  assert.equal(heard(), true);
});

test("sound the phone paused is started again by the next tap", async () => {
  const { AudioContext, contexts, heard } = speaker();
  const ui = workoutHarness(DAY, { browser: { AudioContext } });
  await ui.tap("Start workout", "card");
  contexts[0]!.state = "interrupted";
  await ui.tap("Set 1 done");
  ui.wait(90);
  assert.equal(heard(), true);
  assert.equal(contexts.length, 1);
});

test("the sound can be muted and turned on again, and the device remembers", async () => {
  const { AudioContext, heard } = speaker();
  const ui = workoutHarness(DAY, { browser: { AudioContext } });
  await ui.tap("Start workout", "card");
  await ui.tap("Mute rest sound");
  assert.ok(ui.labels().includes("Turn on rest sound"));
  await ui.tap("Set 1 done");
  ui.wait(90);
  assert.match(ui.player(), /Set 2 of 3/, "the rest still ends");
  assert.equal(heard(), false);

  const reloaded = workoutHarness(DAY, {
    storage: ui.storage,
    user: "alex",
    browser: { AudioContext },
  });
  await reloaded.tap("Start workout", "card");
  await reloaded.tap("Set 1 done");
  await reloaded.tap("Turn on rest sound");
  assert.ok(reloaded.labels().includes("Mute rest sound"));
  reloaded.wait(90);
  assert.equal(heard(), true);

  const again = workoutHarness(DAY, { storage: ui.storage, browser: { AudioContext } });
  await again.tap("Resume workout", "card");
  assert.ok(again.labels().includes("Mute rest sound"));
});

test("leaving the workout lets go of the phone's sound", async () => {
  const { AudioContext, contexts } = speaker();
  const ui = workoutHarness(DAY, { browser: { AudioContext } });
  await ui.tap("Start workout", "card");
  await ui.tap("Leave");
  assert.deepEqual(
    contexts.map((c) => c.state),
    ["closed"],
  );
});

// ---------- The screen ----------

/** The Screen Wake Lock API. With `hold`, requests wait until the test answers them. */
function screen({ hold = false } = {}) {
  const locks: { released: boolean; release(): Promise<void> }[] = [];
  const waiting: (() => void)[] = [];
  const wakeLock = {
    async request() {
      if (hold) await new Promise<void>((resolve) => waiting.push(resolve));
      const lock = {
        released: false,
        async release() {
          lock.released = true;
        },
      };
      locks.push(lock);
      return lock;
    },
  };
  return {
    wakeLock,
    locks,
    held: () => locks.filter((lock) => !lock.released).length,
    async answer() {
      for (const resolve of waiting.splice(0)) resolve();
      await settle();
    },
  };
}

test("the screen stays awake from starting a workout until leaving it", async () => {
  const { wakeLock, locks, held } = screen();
  const ui = workoutHarness(DAY, { browser: { navigator: { wakeLock } } });
  assert.equal(locks.length, 0);
  await ui.tap("Start workout", "card");
  await settle();
  assert.equal(held(), 1);
  await ui.tap("Set 1 done");
  ui.wait(90);
  await settle();
  assert.equal(locks.length, 1, "one lock lasts the workout");
  await ui.tap("Leave");
  assert.equal(held(), 0);
});

test("finishing the workout lets the screen sleep again", async () => {
  const { wakeLock, held } = screen();
  const exercises = [{ ...EXERCISE, sets: 1 }];
  const day = { ...DAY, workout: { ...DAY.workout, exercises } };
  const ui = workoutHarness(day, { browser: { navigator: { wakeLock } } });
  await ui.tap("Start workout", "card");
  await settle();
  assert.equal(held(), 1);
  await ui.tap("Finish workout");
  assert.equal(held(), 0);
});

test("a wake lock granted late is let go, whether the workout was left or has one", async () => {
  const { wakeLock, locks, held, answer } = screen({ hold: true });
  const ui = workoutHarness(DAY, { browser: { navigator: { wakeLock } } });
  await ui.tap("Start workout", "card");
  await ui.tap("Leave");
  await answer();
  assert.equal(locks.length, 1);
  assert.equal(held(), 0);

  await ui.tap("Resume workout", "card");
  await ui.tap("Set 1 done");
  await answer();
  assert.equal(held(), 1);
  await ui.tap("Leave");
  assert.equal(held(), 0);
});

test("the shipped page asks for the wake lock again when it is shown, only in a workout", async (t) => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  store.savePlan(DAY);
  const { asker } = estimateAsker(() => burritoEstimate());
  const server = createServer({
    app: { status: async () => [] },
    store,
    planner: new Planner(asker, store),
    publicDir: path.join(ROOT, "public"),
    log: () => {},
    now: () => new Date(`${TODAY}T12:00:00`),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const page = await openPage(`http://localhost:${(server.address() as AddressInfo).port}`);
  const { wakeLock, locks, held } = screen();
  const { AudioContext, contexts } = speaker();
  Object.assign(page.eval("globalThis") as object, { navigator: { wakeLock }, AudioContext });

  await page.hide();
  await page.wake();
  assert.equal(locks.length, 0);

  await page.tap(/^Start workout/, "#workout-card");
  assert.equal(held(), 1);
  // Hiding the page takes the lock away, and a phone may pause the sound.
  await locks[0]!.release();
  contexts[0]!.state = "suspended";
  await page.hide();
  assert.equal(held(), 0);
  await page.wake();
  assert.equal(held(), 1);
  assert.equal(contexts[0]!.state, "running");

  await page.goToDashboard();
  assert.equal(held(), 0);
});

// ---------- Without them ----------

test("a browser without sound or a wake lock walks through as before", async () => {
  const ui = workoutHarness(DAY);
  await ui.tap("Start workout", "card");
  assert.deepEqual(ui.labels(), ["Leave", "Set 1 done", "Skip exercise"], "nothing to mute");
  await ui.tap("Set 1 done");
  ui.wait(90);
  assert.match(ui.player(), /Set 2 of 3/);
  await ui.tap("Leave");
});

test("a browser that refuses both causes no errors", async () => {
  class NoAudio {
    constructor() {
      throw new Error("no audio device");
    }
  }
  const refuse = async () => {
    throw new Error("NotAllowedError");
  };
  const ui = workoutHarness(DAY, {
    browser: { AudioContext: NoAudio, navigator: { wakeLock: { request: refuse } } },
  });
  await ui.tap("Start workout", "card");
  await ui.tap("Set 1 done");
  ui.wait(90);
  await settle(); // An unhandled rejection would fail the test here.
  assert.match(ui.player(), /Set 2 of 3/);
  await ui.tap("Leave");
});
