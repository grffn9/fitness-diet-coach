import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { AuthStore } from "../src/auth.ts";
import { buildOrLoadPlan } from "../src/main.ts";
import { Store } from "../src/store.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { planFor } from "./meal-fixtures.ts";

// The first sign-up moves the data from before there were accounts into the new account, while
// `npm run plan` or the scheduler may be building a plan from it.

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "coach-first-signup-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const DATE = "2026-12-02";
const PASSWORD = "alice-password-123";

/** A data folder from before accounts, with a profile in it. */
function oldData() {
  const dir = mkdtempSync(path.join(tempRoot, "data-"));
  new Store(dir).saveProfile(profile({ name: "Old Sam" }));
  return { dir, file: path.join(dir, "coach.json") };
}

function oldStore(auth: AuthStore): Store {
  const store = auth.legacyStore();
  assert.ok(store);
  return store;
}

/** A clock that runs `action` once the old data has been copied but the account isn't saved. */
function clockAfterCopy(dir: string, action: () => void): () => number {
  let done = false;
  return () => {
    if (!done && existsSync(path.join(dir, "users"))) {
      done = true;
      action();
    }
    return Date.now();
  };
}

/** The folders under users/, one for each account or copy. */
const copiesIn = (dir: string) => readdirSync(path.join(dir, "users"));

test("a plan being built when the first account is created ends up in that account", async () => {
  const { dir, file } = oldData();
  // Two AuthStores, as the server and the `plan` command each have their own.
  const store = oldStore(new AuthStore(dir));
  const auth = new AuthStore(dir);
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(2600, 150),
  );
  const signUp: { done?: ReturnType<AuthStore["register"]> } = {};
  const duringBuild: typeof asker = {
    async *ask(...args) {
      await (signUp.done ??= auth.register("alice", PASSWORD));
      yield* asker.ask(...args);
    },
  };

  const result = await buildOrLoadPlan(duringBuild, store, profile(), { date: DATE });
  assert.ok("plan" in result);
  assert.ok(signUp.done);
  const { user } = await signUp.done;
  const account = auth.storeFor(user.id);
  assert.equal(account.plan(DATE)?.createdAt, result.plan.createdAt);
  assert.equal(account.profile?.name, "Old Sam");
  assert.equal(existsSync(file), false);
  assert.equal(calls.filter((c) => c.agent === "exercise").length, 1, "built only once");
  assert.equal(auth.legacyStore(), null);
});

test("a plan saved to the old data while it is being moved isn't lost", async () => {
  const { dir, file } = oldData();
  const auth = new AuthStore(dir, {
    now: clockAfterCopy(dir, () => new Store(dir).savePlan(planFor(DATE))),
  });
  const { user } = await auth.register("alice", PASSWORD);
  assert.equal(auth.storeFor(user.id).plan(DATE)?.date, DATE);
  assert.equal(auth.storeFor(user.id).profile?.name, "Old Sam");
  assert.equal(existsSync(file), false);
});

test("a save that finds the data moved once it has its turn goes to where the data is now", () => {
  const { dir, file } = oldData();
  const to = path.join(dir, "users", "new");
  new Store(to).saveProfile(profile({ name: "Moved Sam" }));
  let asked = 0;
  // Not moved yet when the save starts, moved by the time it has the lock.
  const store = new Store(dir, () => (asked++ ? to : null));
  store.savePlan(planFor(DATE));
  assert.equal(new Store(to).plan(DATE)?.date, DATE);
  assert.equal(new Store(to).profile?.name, "Moved Sam");
  assert.equal(new Store(dir).plan(DATE), null);
  assert.deepEqual(readdirSync(dir).sort(), ["coach.json", "users"], "no lock is left");
  assert.ok(existsSync(file));
});

test("a read that finds the data moved once it has looked reads it where it is now", () => {
  const dir = mkdtempSync(path.join(tempRoot, "read-"));
  const to = path.join(dir, "users", "new");
  new Store(to).saveProfile(profile({ name: "Moved Sam" }));
  let asked = 0;
  const store = new Store(dir, () => (asked++ ? to : null));
  assert.equal(store.profile?.name, "Moved Sam");
});

test("another process that keeps saving during the first sign-up loses nothing", async () => {
  const { dir, file } = oldData();
  const auth = new AuthStore(dir);
  const each = 60;
  const child = spawn(
    process.execPath,
    [path.join(import.meta.dirname, "save-worker.ts"), "save-old", dir, "a", `${each}`],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  let errors = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => (errors += text));
  const closed = once(child, "close");
  await Promise.race([once(child.stdout, "data"), closed]);
  child.stdin.end();
  // Sign up in the middle of the saves.
  const before = new Store(dir);
  while (child.exitCode === null && !before.plan("a-5")) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const { user } = await auth.register("alice", PASSWORD);
  const [code] = (await closed) as [number | null];
  assert.equal(code, 0, errors);
  assert.equal(auth.storeFor(user.id).plans("", "~").length, each);
  assert.equal(existsSync(file), false);
});

test("a first sign-up that fails keeps the old data, and plans are still saved there", async () => {
  const { dir, file } = oldData();
  const before = readFileSync(file, "utf8");
  const auth = new AuthStore(dir, {
    now: clockAfterCopy(dir, () => {
      throw new Error("disk full");
    }),
  });
  const store = oldStore(auth);
  await assert.rejects(auth.register("alice", PASSWORD), /disk full/);
  assert.deepEqual(auth.listUsers(), []);
  assert.equal(readFileSync(file, "utf8"), before);
  store.savePlan(planFor(DATE));

  const { user } = await auth.register("alice", PASSWORD);
  assert.equal(auth.storeFor(user.id).plan(DATE)?.date, DATE);
  assert.equal(existsSync(file), false);
});

test("a first sign-up that fails after the copy leaves no copy behind", async () => {
  const { dir, file } = oldData();
  const before = readFileSync(file, "utf8");
  const failures: [string, () => void, RegExp][] = [
    [
      "before the account is written",
      () => {
        throw new Error("disk full");
      },
      /disk full/,
    ],
    [
      "while the account is written",
      () => rmSync(path.join(dir, "auth.json.lock"), { recursive: true }),
      /wasn't saved/,
    ],
  ];
  for (const [when, fail, expected] of failures) {
    let copies = 0;
    const now = clockAfterCopy(dir, () => {
      copies = copiesIn(dir).length;
      fail();
    });
    await assert.rejects(new AuthStore(dir, { now }).register("alice", PASSWORD), expected);
    assert.equal(copies, 1, when);
    assert.deepEqual(copiesIn(dir), [], when);
    assert.equal(readFileSync(file, "utf8"), before, when);
    assert.deepEqual(new AuthStore(dir).listUsers(), [], when);
    rmSync(path.join(dir, "users"), { recursive: true });
  }
});

test("a failed first sign-up only removes its own copy", async () => {
  const { dir } = oldData();
  const other = path.join(dir, "users", "other");
  const now = clockAfterCopy(dir, () => {
    new Store(other).saveProfile(profile({ name: "Other Sam" }));
    throw new Error("disk full");
  });
  await assert.rejects(new AuthStore(dir, { now }).register("alice", PASSWORD), /disk full/);
  assert.deepEqual(copiesIn(dir), ["other"]);
  assert.equal(new Store(other).profile?.name, "Other Sam");
});

test("a failed first sign-up keeps the copy unless the old data is still there to use", async () => {
  const changes: [string, (file: string) => void][] = [
    ["gone", (file) => renameSync(file, `${file}.moved`)],
    ["broken", (file) => writeFileSync(file, "{")],
  ];
  for (const [what, change] of changes) {
    const { dir, file } = oldData();
    const now = clockAfterCopy(dir, () => {
      change(file);
      throw new Error("disk full");
    });
    await assert.rejects(new AuthStore(dir, { now }).register("alice", PASSWORD), /disk full/);
    const [id = ""] = copiesIn(dir);
    assert.equal(new Store(path.join(dir, "users", id)).profile?.name, "Old Sam", what);
  }
});

test("a failed first sign-up keeps the copy if the account was saved or that can't be told", async () => {
  const accounts: [string, (id: string) => string][] = [
    ["saved", (id) => JSON.stringify({ users: { [id]: { id, username: "alice" } } })],
    ["unreadable", () => "{"],
  ];
  for (const [what, contents] of accounts) {
    const { dir, file } = oldData();
    const now = clockAfterCopy(dir, () => {
      const [id = ""] = copiesIn(dir);
      writeFileSync(path.join(dir, "auth.json"), contents(id));
      throw new Error("connection lost");
    });
    await assert.rejects(
      new AuthStore(dir, { now }).register("alice", PASSWORD),
      /connection lost/,
    );
    const [id = ""] = copiesIn(dir);
    assert.equal(new Store(path.join(dir, "users", id)).profile?.name, "Old Sam", what);
    assert.ok(existsSync(file), what);
  }
});

test("the first sign-up also moves old data that has no profile, such as a setup draft", async () => {
  const dir = mkdtempSync(path.join(tempRoot, "draft-"));
  new Store(dir).saveProfileDraft({ profile: profile(), step: 2 });
  const auth = new AuthStore(dir);
  const { user } = await auth.register("alice", PASSWORD);
  assert.equal(auth.storeFor(user.id).profileDraft?.step, 2);
  assert.equal(existsSync(path.join(dir, "coach.json")), false);
});
