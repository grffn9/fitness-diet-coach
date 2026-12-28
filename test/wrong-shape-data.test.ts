import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { AuthStore } from "../src/auth.ts";
import { DataFileError, Store } from "../src/store.ts";
import { profile } from "./helpers.ts";

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "coach-wrong-shape-test-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const PASSWORD = "alice-password-123";
const newDir = () => mkdtempSync(path.join(tempRoot, "data-"));

/** Valid JSON, but not the object a data file holds. */
const NOT_OBJECTS = ["[]", '[{"plans": {}}]', "0", "1", '"x"', '""', "true", "false", "null"];
const BY_DATE = [
  "plans",
  "checkIns",
  "shoppingLists",
  "trainingChoices",
  "choiceReplaced",
  "mealLogs",
];
/** What can't stand in for an object of entries. */
const NOT_ENTRIES = [[], [{ note: "peanut" }], "peanut", "", 0, false];

/** The error names the file, for the log, and quotes nothing from it. */
const refusal = (file: string) => (error: unknown) => {
  assert.ok(error instanceof DataFileError, String(error));
  assert.ok(error.message.startsWith(`${file} `), error.message);
  assert.match(error.message, /Fix or move it, then try again\.$/);
  assert.doesNotMatch(error.message, /peanut/);
  return true;
};

test("a coach.json that isn't an object, or has a list for a by-date one, is refused and kept", () => {
  const wrongEntries = BY_DATE.flatMap((key) =>
    NOT_ENTRIES.map((value) => JSON.stringify({ profile: null, [key]: value })),
  );
  for (const contents of [...NOT_OBJECTS, ...wrongEntries]) {
    const dir = newDir();
    const file = path.join(dir, "coach.json");
    const store = new Store(dir);
    writeFileSync(file, contents);
    assert.throws(() => new Store(dir), refusal(file), contents);
    // A store opened before the file was damaged.
    assert.throws(() => store.profile, refusal(file), contents);
    assert.throws(() => store.saveCheckIn({ date: "2026-12-01", rpe: 7 }), refusal(file), contents);
    assert.equal(readFileSync(file, "utf8"), contents);
    assert.deepEqual(readdirSync(dir), ["coach.json"], "no lock is left");
  }
});

test("an auth.json that isn't an object, or has a list of accounts, is refused and kept", async () => {
  const wrongEntries = ["users", "sessions"].flatMap((key) =>
    NOT_ENTRIES.map((value) => JSON.stringify({ [key]: value })),
  );
  for (const contents of [...NOT_OBJECTS, ...wrongEntries]) {
    const dir = newDir();
    const file = path.join(dir, "auth.json");
    const auth = new AuthStore(dir);
    writeFileSync(file, contents);
    assert.throws(() => new AuthStore(dir), refusal(file), contents);
    // The next sign-up would have counted as the first.
    await assert.rejects(auth.register("alice", PASSWORD), refusal(file), contents);
    assert.equal(readFileSync(file, "utf8"), contents);
    assert.deepEqual(readdirSync(dir), ["auth.json"]);
  }
});

test("missing files still start empty, and can be saved to", async () => {
  const dir = newDir();
  const store = new Store(dir);
  assert.equal(store.profile, null);
  assert.deepEqual(store.plans("2026-01-01", "2026-12-31"), []);
  store.saveCheckIn({ date: "2026-12-01", rpe: 7 });
  assert.equal(new Store(dir).checkIn("2026-12-01")?.rpe, 7);

  const accounts = newDir();
  const auth = new AuthStore(accounts);
  assert.equal(existsSync(path.join(accounts, "auth.json")), false);
  const { token } = await auth.register("alice", PASSWORD);
  assert.equal(new AuthStore(accounts).authenticate(token)?.username, "alice");
});

test("files from older versions, with keys missing or null, still load and keep their data", async () => {
  const day = "2026-12-01";
  const old = { version: 1, profile: profile(), plans: {}, checkIns: { [day]: { date: day } } };
  const nulls = Object.fromEntries(BY_DATE.map((key) => [key, null]));
  for (const contents of [{}, nulls, old, { ...nulls, ...old }]) {
    const dir = newDir();
    writeFileSync(path.join(dir, "coach.json"), JSON.stringify(contents));
    const store = new Store(dir);
    store.saveCheckIn({ date: day, rpe: 7 });
    const reopened = new Store(dir);
    assert.deepEqual(reopened.checkIn(day), { date: day, rpe: 7 });
    assert.equal(reopened.profile?.name, "profile" in contents ? "Sam" : undefined);
  }

  for (const contents of [{}, { users: null, sessions: null }, { version: 1, users: {} }]) {
    const dir = newDir();
    writeFileSync(path.join(dir, "auth.json"), JSON.stringify(contents));
    const { token } = await new AuthStore(dir).register("alice", PASSWORD);
    assert.equal(new AuthStore(dir).authenticate(token)?.username, "alice");
  }
});
