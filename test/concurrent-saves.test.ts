import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { AuthStore } from "../src/auth.ts";
import { DataFileError, Store } from "../src/store.ts";
import { profile } from "./helpers.ts";

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "coach-saves-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const tempDir = () => mkdtempSync(path.join(tempRoot, "data-"));

/** Starts another process on the data folder. It waits at the start line until `go`. */
async function worker(...args: string[]) {
  const child = spawn(
    process.execPath,
    [path.join(import.meta.dirname, "save-worker.ts"), ...args],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => (errors += text));
  const ended = new Promise<{ ok: boolean; errors: string }>((resolve) =>
    child.once("close", (code) => resolve({ ok: code === 0, errors })),
  );
  await Promise.race([new Promise((resolve) => child.stdout.once("data", resolve)), ended]);
  return { go: () => child.stdin.end(), ended };
}

test("two processes saving at the same time lose nothing", async () => {
  const dir = tempDir();
  const each = 40;
  const store = new Store(dir);
  store.saveProfile(profile());
  const workers = await Promise.all(["a", "b"].map((id) => worker("save", dir, id, `${each}`)));
  for (const { go } of workers) go();

  // Reading meanwhile neither fails nor finds the file missing or half-written.
  let running = true;
  const results = Promise.all(workers.map((w) => w.ended)).finally(() => (running = false));
  while (running) {
    assert.equal(store.profile?.name, "Sam");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }

  for (const { ok, errors } of await results) assert.ok(ok, errors);
  assert.equal(store.checkIns("", "~").length, 2 * each);
  assert.equal(new AuthStore(dir).listUsers().length, 2 * each);
  assert.deepEqual(readdirSync(dir).sort(), ["auth.json", "coach.json"]);
});

test("a save waits for a file another process has open", async () => {
  const dir = tempDir();
  const store = new Store(dir);
  store.saveProfile(profile());
  const reader = await worker("hold", dir);
  store.saveCheckIn({ date: "2026-12-01", rpe: 7 });
  assert.equal(store.checkIn("2026-12-01")?.rpe, 7);
  assert.deepEqual(readdirSync(dir), ["coach.json"]);
  await reader.ended;
});

test("a process that ends in the middle of a save holds up the next one only briefly", async () => {
  const dir = tempDir();
  const store = new Store(dir);
  store.saveProfile(profile());
  const crashing = await worker("crash", dir);
  crashing.go();
  assert.equal((await crashing.ended).ok, false);
  assert.notDeepEqual(readdirSync(dir), ["coach.json"], "it left its lock");

  const start = performance.now();
  store.saveCheckIn({ date: "2026-12-02", rpe: 7 });
  assert.ok(performance.now() - start < 10_000);
  assert.equal(store.profile?.name, "Sam");
  assert.deepEqual(store.checkIns("", "~"), [{ date: "2026-12-02", rpe: 7 }]);
  assert.deepEqual(readdirSync(dir), ["coach.json"], "the lock is gone");
});

test("a save that stalls until another takes over fails instead of undoing it", () => {
  const dir = tempDir();
  const store = new Store(dir);
  const stalled = {
    date: "2026-12-01",
    get rpe() {
      new Store(dir).saveCheckIn({ date: "2026-12-02", rpe: 8 });
      return 7;
    },
  };
  assert.throws(() => store.saveCheckIn(stalled), DataFileError);
  assert.deepEqual(store.checkIns("", "~"), [{ date: "2026-12-02", rpe: 8 }]);
  assert.deepEqual(readdirSync(dir), ["coach.json"]);
});

test("a save that is refused or can't finish leaves only the data file", () => {
  const dir = tempDir();
  const store = new Store(dir);
  store.saveProfile(profile());
  const refused = {
    date: "2026-12-01",
    get rpe(): number {
      throw new Error("refused");
    },
  };
  assert.throws(() => store.saveCheckIn(refused), /refused/);
  assert.deepEqual(readdirSync(dir), ["coach.json"]);
  store.saveCheckIn({ date: "2026-12-01", rpe: 7 });
  assert.equal(store.checkIn("2026-12-01")?.rpe, 7);
});

test("a lock nobody can remove is an error, not an endless wait", () => {
  const dir = tempDir();
  const store = new Store(dir);
  mkdirSync(path.join(dir, "coach.json.lock", "folder"), { recursive: true });
  assert.throws(() => store.saveCheckIn({ date: "2026-12-01", rpe: 7 }), DataFileError);
});
