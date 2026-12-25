import { once } from "node:events";
import { closeSync, openSync } from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { AuthStore } from "../src/auth.ts";
import { Store } from "../src/store.ts";
import type { CheckInUpdate } from "../src/types.ts";
import { planFor } from "./meal-fixtures.ts";

// Run as a process of its own by test/concurrent-saves.test.ts and test/first-signup-move.test.ts: a
// second program using the same data folder. It prints "ready" once it's about to start. All but
// "hold" then wait for their input to close.

const [mode, dir = "", id = "", count = "0"] = process.argv.slice(2);

const started = async () => {
  console.log("ready");
  await once(process.stdin.resume(), "end");
};

if (mode === "save") {
  const store = new Store(dir);
  const auth = new AuthStore(dir);
  await started();
  for (let i = 0; i < Number(count); i++) {
    store.saveCheckIn({ date: `${id}-${i}`, rpe: 7 });
    auth.accountForEmail(`${id}-${i}@example.com`);
    await sleep(1); // Leaves the other process a gap, as a real one would.
  }
} else if (mode === "save-old") {
  const store = new AuthStore(dir).legacyStore();
  if (!store) throw new Error("no single-user data");
  await started();
  for (let i = 0; i < Number(count); i++) {
    store.savePlan(planFor(`${id}-${i}`));
    await sleep(1);
  }
} else if (mode === "crash") {
  const store = new Store(dir);
  await started();
  // Read while the save is under way, so the process ends in the middle of it.
  const update: CheckInUpdate = {
    date: "2026-12-01",
    get rpe(): number {
      process.kill(process.pid, "SIGKILL");
      return 7;
    },
  };
  store.saveCheckIn(update);
} else if (mode === "hold") {
  const file = openSync(path.join(dir, "coach.json"), "r");
  console.log("ready");
  setTimeout(() => closeSync(file), 100);
}
