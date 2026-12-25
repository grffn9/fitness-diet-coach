import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { createServer, startScheduler } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "coach-unreadable-test-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const TOMORROW = "2026-12-02";
/** What a half-written file could hold. Neither the log nor a reply may quote it. */
const BROKEN = '{"profile": {"allergies": ["peanut"';

/** Two accounts with a profile each. Alice comes first in the scheduler's order. */
async function twoAccounts() {
  const dir = mkdtempSync(path.join(tempRoot, "data-"));
  const auth = new AuthStore(dir);
  const account = async (name: string) => {
    const { user, token } = await auth.register(name, `${name}-password-123`);
    auth.storeFor(user.id).saveProfile(profile({ planMode: "evening", planTime: "20:00" }));
    const file = path.join(dir, "users", user.id, "coach.json");
    return { id: user.id, token, file };
  };
  const alice = await account("alice");
  const bob = await account("bob");
  const clock = { now: new Date(2026, 11, 1, 21) };
  const logs: string[] = [];
  const deps = {
    app: { status: async () => [] },
    auth,
    asker: scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2600, 150))).asker,
    publicDir: path.join(ROOT, "public"),
    now: () => clock.now,
    log: (message: string) => logs.push(message),
  };
  return { dir, auth, alice, bob, clock, logs, deps };
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!done()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** Long enough for a scheduler that checks every 10 ms to have checked several times. */
const severalChecks = () => new Promise((r) => setTimeout(r, 150));

const planned = (auth: AuthStore, id: string) => Boolean(auth.storeFor(id).plan(TOMORROW));

test("an account whose file is broken at startup doesn't stop the other's plan", async () => {
  const { auth, alice, bob, clock, logs, deps } = await twoAccounts();
  writeFileSync(alice.file, BROKEN);
  const failures = () => logs.filter((m) => m.includes("not started"));

  const stop = startScheduler(deps, 10);
  try {
    await until(() => planned(auth, bob.id));
    await severalChecks();
    assert.equal(failures().length, 1, "logged once, not on every check");
    assert.ok(failures()[0]!.includes(alice.file), "the log says which file to look at");
    assert.doesNotMatch(logs.join("\n"), /peanut/);

    clock.now = new Date(2026, 11, 1, 22, 1);
    await until(() => failures().length === 2);
    await severalChecks();
    assert.equal(failures().length, 2, "a reminder an hour later");
  } finally {
    stop();
  }
  assert.equal(readFileSync(alice.file, "utf8"), BROKEN, "the broken file is left alone");
});

test("a file that breaks while the server runs stops only its own account, until it's fixed", async () => {
  const { auth, alice, bob, clock, logs, deps } = await twoAccounts();
  const good = readFileSync(alice.file, "utf8");
  clock.now = new Date(2026, 11, 1, 19);

  const stop = startScheduler(deps, 10);
  try {
    writeFileSync(alice.file, BROKEN);
    await until(() => logs.some((m) => m.includes("not started")));
    clock.now = new Date(2026, 11, 1, 20, 1);
    await until(() => planned(auth, bob.id));

    writeFileSync(alice.file, good);
    await until(() => planned(auth, alice.id));
  } finally {
    stop();
  }
});

test("broken single-user data and a broken account list don't end the scheduler", async () => {
  const { dir, auth, bob, logs, deps } = await twoAccounts();
  const accounts = path.join(dir, "auth.json");
  const good = readFileSync(accounts, "utf8");
  writeFileSync(path.join(dir, "coach.json"), BROKEN);
  writeFileSync(accounts, BROKEN);
  const failures = (file: string) => logs.filter((m) => m.includes(path.join(dir, file)));

  const stop = startScheduler(deps, 10);
  try {
    await severalChecks();
    assert.equal(failures("auth.json").length, 1);
    assert.equal(failures("coach.json").length, 1);
    writeFileSync(accounts, good);
    await until(() => planned(auth, bob.id));
  } finally {
    stop();
  }
});

test("a reply about a file that can't be read has no path or id, and is logged once an hour", async () => {
  const { dir, alice, bob, clock, logs, deps } = await twoAccounts();
  const server = createServer({ ...deps, publicDir: path.join(dir, "missing") });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const get = async (route: string, token: string) => {
    const res = await fetch(base + route, { headers: { authorization: `Bearer ${token}` } });
    return { status: res.status, text: await res.text() };
  };
  const refused = async (route: string, token: string) => {
    const { status, text } = await get(route, token);
    assert.equal(status, 500);
    const { error } = JSON.parse(text) as { error: string };
    assert.match(error, /^The server can't read or save .* Whoever runs it can check its log\.$/);
    assert.ok(!text.includes(alice.id) && !text.includes(path.basename(dir)), text);
  };

  try {
    writeFileSync(alice.file, BROKEN);
    // An open page asks again every minute.
    for (let i = 0; i < 3; i++) await refused("/api/state", alice.token);
    assert.equal(logs.length, 1);
    assert.ok(logs[0]!.includes(alice.file));
    assert.doesNotMatch(logs[0]!, /peanut/);
    assert.equal((await get("/api/state", bob.token)).status, 200);
    clock.now = new Date(2026, 11, 1, 22, 1);
    await refused("/api/state", alice.token);
    assert.equal(logs.length, 2);

    // Any other file the server can't open is kept from the reply too.
    await refused("/", bob.token);
    assert.ok(logs[2]!.includes("index.html"));

    writeFileSync(path.join(dir, "auth.json"), BROKEN);
    await refused("/api/state", bob.token);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a data file the system won't read is named in the error", () => {
  const dir = mkdtempSync(path.join(tempRoot, "folder-"));
  mkdirSync(path.join(dir, "coach.json"));
  assert.throws(
    () => new Store(dir),
    (error: Error) => error.message.startsWith(`${path.join(dir, "coach.json")} can't be read (`),
  );
});
