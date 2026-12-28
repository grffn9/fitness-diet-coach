import assert from "node:assert/strict";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { createServer, startScheduler } from "../src/server.ts";
import { type CoachData, loadCoachData, Store, updateJsonFile } from "../src/store.ts";
import { profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { planFor } from "./meal-fixtures.ts";

// The first sign-up moves the old single-user data into the account, then deletes the old file.
// When deleting it fails, the sign-up still counts and the file goes on a later start or sign-in.

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "coach-signup-cleanup-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const DATE = "2026-12-02";
const LATER = "2026-12-03";
const PASSWORD = "alice-password-123";
const SECRET = "invented-secret-condition";

function oldData() {
  const dir = mkdtempSync(path.join(tempRoot, "data-"));
  const store = new Store(dir);
  store.saveProfile(profile({ name: "Old Sam", medicalNotes: SECRET }));
  store.savePlan(planFor(DATE));
  store.saveCheckIn({ date: DATE, rpe: 5 });
  const logs: string[] = [];
  const open = () => new AuthStore(dir, { log: (line) => logs.push(line) });
  return { dir, file: path.join(dir, "coach.json"), logs, open };
}

/** Runs `action` while the file can't be deleted, as when a program without sharing has it open. */
async function whileStuck<T>(file: string, action: () => T | Promise<T>): Promise<T> {
  const original = fs.rmSync;
  fs.rmSync = (target, options) => {
    if (target === file) {
      throw Object.assign(new Error(`EIO: i/o error, unlink '${file}'`), { code: "EIO" });
    }
    original(target, options);
  };
  syncBuiltinESMExports();
  try {
    return await action();
  } finally {
    fs.rmSync = original;
    syncBuiltinESMExports();
  }
}

/** A first account whose old file is still there. */
async function stuckSignUp() {
  const data = oldData();
  const auth = data.open();
  const { user, token } = await whileStuck(data.file, () => auth.register("alice", PASSWORD));
  assert.ok(existsSync(data.file));
  return { ...data, auth, user, token, account: auth.storeFor(user.id) };
}

const change = (file: string, edit: (data: CoachData) => void) =>
  updateJsonFile(file, () => {
    const data = loadCoachData(file);
    edit(data);
    return data;
  });

/** Pretends the sign-up was made by a version that didn't keep what it had brought over. */
function forgetBrought(dir: string): void {
  const file = path.join(dir, "auth.json");
  const auth = JSON.parse(readFileSync(file, "utf8")) as {
    users: Record<string, { broughtFromSingleUser?: unknown }>;
  };
  for (const user of Object.values(auth.users)) delete user.broughtFromSingleUser;
  writeFileSync(file, JSON.stringify(auth));
}

test("a first sign-up works and signs in even if the old file can't be deleted", async () => {
  const { file, logs, open } = oldData();
  const server = createServer({
    app: { status: async () => [] },
    auth: open(),
    asker: scriptedAsker(() => WORKOUT).asker,
    publicDir: path.join(ROOT, "public"),
    log: (line) => logs.push(line),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const response = await whileStuck(file, () =>
      fetch(`${base}/api/auth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "alice", password: PASSWORD }),
      }),
    );
    assert.ok(response.ok, `status ${response.status}`);
    const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
    const state = await fetch(`${base}/api/state`, { headers: { cookie } });
    assert.equal(state.status, 200);
    assert.match(await state.text(), /Old Sam/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  assert.equal(logs.length, 1);
  assert.match(logs[0] ?? "", /coach\.json.*EIO/);
  assert.doesNotMatch(logs.join(), new RegExp(`${SECRET}|Old Sam|alice`));
});

test("a sign-up works while the old file's lock can't be had, and new data there isn't lost", async () => {
  const { dir, file, logs, open } = oldData();
  // A folder in the lock can't be cleared away, as if another program kept the lock.
  mkdirSync(path.join(`${file}.lock`, "stuck", "inside"), { recursive: true });
  const { user } = await open().register("alice", PASSWORD);
  assert.equal(logs.length, 1);
  rmSync(`${file}.lock`, { recursive: true });
  new Store(dir).savePlan(planFor(LATER));
  const auth = open();
  auth.finishFirstSignUp();
  assert.ok(auth.storeFor(user.id).plan(LATER));
  assert.equal(existsSync(file), false);
});

test("the old file is deleted when the person signs in, and not by another account", async () => {
  const { dir, file, auth, user } = await stuckSignUp();
  const bob = await auth.register("bob", "bob-password-456");
  await auth.login("bob", "bob-password-456");
  auth.accountForEmail("carol@example.com");
  assert.ok(existsSync(file));
  assert.equal(auth.storeFor(bob.user.id).profile, null);

  await auth.login("alice", PASSWORD);
  assert.equal(existsSync(file), false);
  assert.equal(auth.storeFor(user.id).profile?.name, "Old Sam");
  assert.equal(auth.storeFor(bob.user.id).profile, null);
  assert.doesNotMatch(readFileSync(path.join(dir, "auth.json"), "utf8"), /broughtFrom/);
});

test("the old file is deleted when the server starts", async () => {
  const { file, open } = await stuckSignUp();
  const stop = startScheduler({
    app: { status: async () => [] },
    auth: open(),
    publicDir: path.join(ROOT, "public"),
    log: () => {},
  });
  stop();
  assert.equal(existsSync(file), false);
});

test("a sign-in works while the old file still can't be deleted", async () => {
  const { file, auth, logs, account } = await stuckSignUp();
  await whileStuck(file, () => auth.login("alice", PASSWORD));
  assert.equal(logs.length, 2);
  assert.ok(existsSync(file));
  assert.equal(account.profile?.name, "Old Sam");
});

test("what was added to the old file is brought over, and the account's own changes stay", async () => {
  const { dir, file, auth, account } = await stuckSignUp();
  account.saveProfile(profile({ name: "New Sam", allergies: "peanut" }));
  account.saveCheckIn({ date: DATE, rpe: 9 });
  change(path.join(dir, "users", auth.findUser("alice")?.id ?? "", "coach.json"), (data) => {
    delete data.plans[DATE];
  });
  change(file, (data) => {
    data.plans[LATER] = planFor(LATER);
    data.checkIns[LATER] = { date: LATER, rpe: 3 };
  });

  // Brought over even if the file is still stuck, and only once.
  await whileStuck(file, () => auth.login("alice", PASSWORD));
  assert.ok(account.plan(LATER));
  assert.equal(account.checkIn(LATER)?.rpe, 3);
  account.saveCheckIn({ date: LATER, rpe: 4 });

  await auth.login("alice", PASSWORD);
  assert.equal(existsSync(file), false);
  assert.equal(account.checkIn(LATER)?.rpe, 4);
  assert.equal(account.profile?.name, "New Sam");
  assert.equal(account.profile?.allergies, "peanut");
  assert.equal(account.checkIn(DATE)?.rpe, 9);
  assert.equal(account.plan(DATE), null, "a plan dropped since doesn't come back");
});

test("the old file stays when both it and the account have changed the same thing", async () => {
  const { file, auth, account, logs } = await stuckSignUp();
  account.saveProfile(profile({ name: "New Sam" }));
  change(file, (data) => {
    data.profile = profile({ name: "Other Sam" });
    data.plans[LATER] = planFor(LATER);
  });
  for (let i = 0; i < 2; i++) {
    await auth.login("alice", PASSWORD);
    assert.equal(loadCoachData(file).profile?.name, "Other Sam");
    assert.equal(account.profile?.name, "New Sam");
    assert.ok(account.plan(LATER));
  }
  assert.match(logs.at(-1) ?? "", /differs from the account/);
  assert.doesNotMatch(logs.join(), /Sam\b/);

  account.saveProfile(profile({ name: "Other Sam" }));
  await auth.login("alice", PASSWORD);
  assert.equal(existsSync(file), false);
});

test("a file left by an earlier version goes only if the account has all of it", async () => {
  const same = await stuckSignUp();
  forgetBrought(same.dir);
  same.account.savePlan({ ...planFor(DATE), createdAt: "2026-12-02T10:00:00.000Z" });
  same.account.saveCheckIn({ date: LATER, rpe: 2 });
  await same.auth.login("alice", PASSWORD);
  assert.equal(existsSync(same.file), false);
  assert.equal(same.account.plan(DATE)?.createdAt, "2026-12-02T10:00:00.000Z");
  assert.equal(same.account.checkIn(LATER)?.rpe, 2);

  const edited = await stuckSignUp();
  forgetBrought(edited.dir);
  edited.account.saveProfile(profile({ name: "New Sam" }));
  for (let i = 0; i < 2; i++) {
    await edited.auth.login("alice", PASSWORD);
    assert.equal(loadCoachData(edited.file).profile?.name, "Old Sam");
    assert.equal(edited.account.profile?.name, "New Sam");
  }
});

test("the account gets everything again if its own file is gone", async () => {
  const { dir, file, auth, user, account } = await stuckSignUp();
  rmSync(path.join(dir, "users", user.id, "coach.json"));
  await auth.login("alice", PASSWORD);
  assert.equal(existsSync(file), false);
  assert.equal(account.profile?.name, "Old Sam");
  assert.ok(account.plan(DATE));
});

test("nothing is deleted while either file is broken", async () => {
  for (const which of ["old", "account"]) {
    const { dir, file, auth, user, logs } = await stuckSignUp();
    const own = path.join(dir, "users", user.id, "coach.json");
    const broken = which === "old" ? file : own;
    const other = which === "old" ? own : file;
    const before = readFileSync(other, "utf8");
    writeFileSync(broken, `{"profile": "${SECRET}`);
    await auth.login("alice", PASSWORD);
    assert.equal(readFileSync(broken, "utf8"), `{"profile": "${SECRET}`, which);
    assert.equal(readFileSync(other, "utf8"), before, which);
    assert.doesNotMatch(logs.join(), new RegExp(SECRET));
  }
});

test("an old file that has become empty takes nothing from the account", async () => {
  const { file, auth, account } = await stuckSignUp();
  writeFileSync(file, "{}");
  await auth.login("alice", PASSWORD);
  assert.equal(account.profile?.name, "Old Sam");
  assert.ok(account.plan(DATE));
});

test("a finished setup, an ended trip and a longer list aren't undone by the old file", async () => {
  const { dir, file, auth, user, account } = await stuckSignUp();
  forgetBrought(dir);
  const trip = { id: "trip-1", active: true } as unknown as NonNullable<CoachData["trip"]>;
  const ended = (id: string) => ({ ...trip, id, active: false });
  change(file, (data) => {
    data.profileDraft = { profile: profile({ name: "Draft Sam" }), step: 2 };
    data.trip = trip;
    data.pastTrips = [ended("trip-0")];
  });
  change(path.join(dir, "users", user.id, "coach.json"), (data) => {
    data.pastTrips = [ended("trip-0"), ended("trip-1")];
  });
  await auth.login("alice", PASSWORD);
  assert.equal(existsSync(file), false);
  assert.equal(account.profileDraft, null);
  assert.equal(account.pastTrips.length, 2);
  assert.equal(account.activeTrip("2026-01-01"), null);
});
