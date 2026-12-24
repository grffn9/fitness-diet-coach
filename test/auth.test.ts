import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { ROOT } from "../src/app.ts";
import { AuthError, AuthStore } from "../src/auth.ts";
import { ValidationError } from "../src/profile.ts";
import { createServer, isAllowedRequest, startScheduler } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

const execFileAsync = promisify(execFile);
const tempRoot = mkdtempSync(path.join(os.tmpdir(), "coach-auth-test-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

function extractCookie(res: Response): string {
  const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const raw = getSetCookie ? getSetCookie.call(res.headers) : [];
  for (const line of raw) {
    const pair = line.split(";")[0]?.trim() ?? "";
    if (pair.startsWith("fdc_session=")) return pair;
  }
  return "";
}

test("AuthStore registers, hashes passwords, authenticates sessions, and isolates user stores", () => {
  const dir = mkdtempSync(path.join(tempRoot, "store-"));
  let nowMs = Date.parse("2026-12-01T12:00:00Z");
  const auth = new AuthStore(dir, { now: () => nowMs, sessionTtlMs: 60_000 });

  assert.throws(() => auth.register("a", "short"), ValidationError);
  assert.throws(() => auth.register("../bad", "valid-password-123"), ValidationError);

  const alice = auth.register("Alice", "alice-password-123");
  assert.equal(alice.user.username, "Alice");
  assert.ok(alice.token.length >= 32);

  // Case-insensitive uniqueness check
  assert.throws(
    () => auth.register("alice", "another-password-123"),
    (err: unknown) => err instanceof AuthError && err.status === 409,
  );

  const bob = auth.register("bob", "bob-password-456");

  // Stored file must never contain plaintext passwords
  const authRaw = readFileSync(path.join(dir, "auth.json"), "utf8");
  assert.doesNotMatch(authRaw, /alice-password-123/);
  assert.doesNotMatch(authRaw, /bob-password-456/);
  assert.doesNotMatch(authRaw, new RegExp(alice.token));

  // Separate AuthStore instance on same directory reads persisted users and sessions
  const auth2 = new AuthStore(dir, { now: () => nowMs, sessionTtlMs: 60_000 });
  assert.equal(auth2.authenticate(alice.token)?.id, alice.user.id);
  assert.throws(
    () => auth2.login("alice", "wrong-password"),
    (err: unknown) => err instanceof AuthError && err.status === 401,
  );
  const relogin = auth2.login("alice", "alice-password-123");
  assert.equal(relogin.user.id, alice.user.id);

  // Per-user stores live in separate directories and stay isolated
  const aliceStore = auth2.storeFor(alice.user.id);
  const bobStore = auth2.storeFor(bob.user.id);
  aliceStore.saveProfile(profile({ name: "Alice", medicalNotes: "Asthma inhaler" }));
  aliceStore.saveCheckIn({ date: "2026-12-01", weightKg: 62 });

  assert.ok(existsSync(path.join(dir, "users", alice.user.id, "coach.json")));
  assert.equal(bobStore.profile, null);
  assert.equal(bobStore.checkIn("2026-12-01"), null);

  // Logout invalidates the session, and expired sessions are rejected
  auth2.logout(relogin.token);
  assert.equal(auth2.authenticate(relogin.token), null);

  nowMs += 120_000;
  assert.equal(auth2.authenticate(bob.token), null);
});

test("invalid auth.json fails fast with a clear message", () => {
  const bad = mkdtempSync(path.join(tempRoot, "bad-auth-"));
  writeFileSync(path.join(bad, "auth.json"), "{broken");
  assert.throws(() => new AuthStore(bad), /is not valid JSON/);
});

test("the session cookie is Secure over HTTPS, and still works on a plain HTTP LAN address", async () => {
  const { asker } = scriptedAsker(() => WORKOUT);
  const server = createServer({
    app: { status: async () => [] },
    auth: new AuthStore(":memory:"),
    asker,
    host: "0.0.0.0",
    publicDir: path.join(ROOT, "public"),
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const cookie = async (route: string, username: string, headers: Record<string, string>) => {
    const res = await fetch(`${base}/api/auth/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ username, password: "long-password-123" }),
    });
    return res.headers.get("set-cookie") ?? "";
  };
  try {
    const https = { "x-forwarded-proto": "https" };
    for (const route of ["register", "login", "logout"]) {
      assert.match(await cookie(route, "over-https", https), /; HttpOnly;.*; Secure$/, route);
      const plain = await cookie(route, "over-http", {});
      assert.match(plain, /; HttpOnly;/, route);
      assert.doesNotMatch(plain, /Secure/, route);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("multi-user server enforces session auth, isolates user data, and serves health check", async () => {
  const dir = mkdtempSync(path.join(tempRoot, "srv-"));
  const auth = new AuthStore(dir);
  const { asker } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2200, 140)));
  const logs: string[] = [];
  const server = createServer({
    app: { status: async () => [] },
    auth,
    asker,
    publicDir: path.join(ROOT, "public"),
    now: () => new Date(2026, 11, 1, 12),
    log: (m) => logs.push(m),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    // Health check works without authentication
    const health = await fetch(`${base}/health`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { ok: true, status: "ok" });

    const apiHealth = await fetch(`${base}/api/health`);
    assert.equal(apiHealth.status, 200);

    // UI includes auth controls and never uses innerHTML
    const html = await (await fetch(`${base}/`)).text();
    assert.match(html, /Sign in/i);
    assert.match(html, /Create account/i);
    assert.match(html, /type="password"/i);
    const appJs = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
    assert.doesNotMatch(appJs, /innerHTML/);

    // Session endpoint reports unauthenticated cleanly
    const anonSession = await (await fetch(`${base}/api/auth/session`)).json();
    assert.deepEqual(anonSession, { authenticated: false, user: null });

    // Protected endpoints reject unauthenticated requests
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    assert.equal(
      (
        await fetch(`${base}/api/profile`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ age: 30 }),
        })
      ).status,
      401,
    );
    assert.equal((await fetch(`${base}/api/models`)).status, 401);
    assert.equal((await fetch(`${base}/api/checkin`, { method: "POST" })).status, 401);

    // Register Alice
    const regAlice = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "alice-password-123" }),
    });
    assert.equal(regAlice.status, 201);
    const aliceCookie = extractCookie(regAlice);
    assert.ok(aliceCookie.startsWith("fdc_session="));

    // Save Alice's profile, check-in, and plan
    const aliceProfile = await fetch(`${base}/api/profile`, {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: aliceCookie },
      body: JSON.stringify({
        name: "Alice",
        age: 32,
        sex: "female",
        heightCm: 165,
        weightKg: 62,
        goal: "strength",
        experience: "intermediate",
        trainingDays: [1, 3, 5],
        equipment: "full_gym",
        medicalNotes: "SENSITIVE_ALICE_MEDICAL_NOTE",
      }),
    });
    assert.equal(aliceProfile.status, 200);
    const aliceState = await aliceProfile.json();
    assert.equal(aliceState.readiness.status, "unlogged");

    const soccer = { type: "Soccer", durationMinutes: 75, intensity: "high" };
    const saveAliceCheckIn = (body: object) =>
      fetch(`${base}/api/checkin`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: aliceCookie },
        body: JSON.stringify({ date: aliceState.today, ...body }),
      });
    const aliceCheckIn = await saveAliceCheckIn({
      weightKg: 61.5,
      sleepHours: 5.5,
      externalWorkouts: [soccer],
    });
    assert.equal(aliceCheckIn.status, 200);
    assert.equal((await saveAliceCheckIn({ externalWorkouts: [soccer] })).status, 200);
    assert.equal((await saveAliceCheckIn({ energy: 2 })).status, 200);
    assert.equal(
      (await saveAliceCheckIn({ externalWorkouts: [{ ...soccer, durationMinutes: -1 }] })).status,
      400,
    );

    const alicePlan = await fetch(`${base}/api/plan`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: aliceCookie },
      body: JSON.stringify({ date: aliceState.tomorrow }),
    });
    assert.equal(alicePlan.status, 200);

    // Register Bob in a separate session and confirm zero visibility of Alice's data
    const regBob = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "bob", password: "bob-password-456" }),
    });
    assert.equal(regBob.status, 201);
    const bobCookie = extractCookie(regBob);

    const bobStateRes = await fetch(`${base}/api/state`, { headers: { cookie: bobCookie } });
    assert.equal(bobStateRes.status, 200);
    const bobState = await bobStateRes.json();
    assert.equal(bobState.profile, null);
    assert.equal(bobState.user.username, "bob");
    const bobProfile = await fetch(`${base}/api/profile`, {
      method: "PUT",
      headers: { "content-type": "application/json", cookie: bobCookie },
      body: JSON.stringify(profile()),
    });
    assert.equal(bobProfile.status, 200);
    const bobWithProfile = await bobProfile.json();
    assert.equal(bobWithProfile.readiness.status, "unlogged");
    assert.deepEqual(bobWithProfile.checkIns, []);

    // Sign out Alice and confirm replaying old cookie fails with 401
    const logoutRes = await fetch(`${base}/api/auth/logout`, {
      method: "POST",
      headers: { cookie: aliceCookie },
    });
    assert.equal(logoutRes.status, 200);
    assert.equal(
      (await fetch(`${base}/api/state`, { headers: { cookie: aliceCookie } })).status,
      401,
    );

    // Sign Alice back in and confirm her data is intact
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "alice-password-123" }),
    });
    assert.equal(loginRes.status, 200);
    const aliceCookie2 = extractCookie(loginRes);
    const aliceReloaded = await (
      await fetch(`${base}/api/state`, { headers: { cookie: aliceCookie2 } })
    ).json();
    assert.equal(aliceReloaded.profile.name, "Alice");
    assert.equal(aliceReloaded.checkIns.at(-1).weightKg, 61.5);
    assert.equal(aliceReloaded.checkIns.at(-1).sleepHours, 5.5);
    assert.deepEqual(aliceReloaded.checkIns.at(-1).externalWorkouts, [soccer]);
    assert.equal(aliceReloaded.readiness.status, "recovery");
    assert.ok(
      aliceReloaded.targetsByDate[aliceState.today].calories >
        aliceState.targetsByDate[aliceState.today].calories,
    );
    assert.deepEqual(
      new AuthStore(dir).storeFor(aliceReloaded.user.id).checkIn(aliceState.today)
        ?.externalWorkouts,
      [soccer],
    );
    assert.ok(aliceReloaded.plans[aliceState.tomorrow]);

    // The readiness endpoint needs a session and reports each user's own logs
    const readinessFor = (cookie?: string, query = "") =>
      fetch(`${base}/api/readiness${query}`, cookie ? { headers: { cookie } } : {});
    assert.equal((await readinessFor()).status, 401);
    const aliceReadiness = await (await readinessFor(aliceCookie2)).json();
    assert.equal(aliceReadiness.date, aliceState.today);
    assert.equal(aliceReadiness.readiness.status, "recovery");
    assert.equal(aliceReadiness.readiness.latestSleep.hours, 5.5);
    assert.equal(aliceReadiness.readiness.externalWorkouts[0].type, "Soccer");
    assert.equal(
      aliceReadiness.targets.calories,
      aliceReloaded.targetsByDate[aliceState.today].calories,
    );
    const bobReadiness = await (await readinessFor(bobCookie)).json();
    assert.equal(bobReadiness.readiness.status, "unlogged");
    assert.deepEqual(bobReadiness.readiness.externalWorkouts, []);
    assert.equal((await readinessFor(aliceCookie2, "?date=soon")).status, 400);

    const removed = await fetch(`${base}/api/checkin`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: aliceCookie2 },
      body: JSON.stringify({ date: aliceState.today, externalWorkouts: [] }),
    });
    assert.equal(removed.status, 200);
    assert.deepEqual((await removed.json()).externalWorkouts, []);

    // Logs must never include passwords or medical notes
    const combinedLogs = logs.join("\n");
    assert.doesNotMatch(combinedLogs, /alice-password-123/);
    assert.doesNotMatch(combinedLogs, /SENSITIVE_ALICE_MEDICAL_NOTE/);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function rawGet(
  port: number,
  urlPath: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: urlPath, method: "GET", headers },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("host binding supports 0.0.0.0 behind session auth and rejects unauthenticated non-loopback servers", async () => {
  const store = new Store(":memory:");
  const { asker } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2200, 140)));

  assert.throws(
    () =>
      createServer({
        app: { status: async () => [] },
        store,
        planner: undefined,
        host: "0.0.0.0",
        publicDir: path.join(ROOT, "public"),
      }),
    /Non-loopback host binding requires session authentication/,
  );

  assert.equal(isAllowedRequest("lan-coach.local:4317", undefined, false), false);
  assert.equal(isAllowedRequest("lan-coach.local:4317", undefined, true), true);
  assert.equal(isAllowedRequest("lan-coach.local:4317", "http://lan-coach.local:4317", true), true);
  assert.equal(isAllowedRequest("lan-coach.local:4317", "http://evil.example", true), false);

  const auth = new AuthStore(":memory:");
  const server = createServer({
    app: { status: async () => [] },
    auth,
    asker,
    host: "0.0.0.0",
    publicDir: path.join(ROOT, "public"),
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    // Simulated LAN Host header with matching Origin succeeds for /health and requires auth for /api/state
    const health = await rawGet(port, "/health", { host: `192.168.1.50:${port}` });
    assert.equal(health.status, 200);

    const state = await rawGet(port, "/api/state", {
      host: `192.168.1.50:${port}`,
      origin: `http://192.168.1.50:${port}`,
    });
    assert.equal(state.status, 401);

    // Cross-origin request is blocked
    const crossOrigin = await rawGet(port, "/api/auth/session", {
      host: `192.168.1.50:${port}`,
      origin: "http://attacker.example",
    });
    assert.equal(crossOrigin.status, 403);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("scheduler plans independently per user with catch-up", async () => {
  const auth = new AuthStore(":memory:");
  const alice = auth.register("alice", "alice-password-123");
  const bob = auth.register("bob", "bob-password-456");

  // 2026-11-30 20:05: evening mode (20:00) for tomorrow is due; morning mode (06:30) for today is also due if unplanned.
  auth
    .storeFor(alice.user.id)
    .saveProfile(profile({ name: "Alice", planMode: "evening", planTime: "20:00" }));
  auth
    .storeFor(bob.user.id)
    .saveProfile(profile({ name: "Bob", planMode: "evening", planTime: "21:00" }));

  const { asker } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2600, 150)));
  const stop = startScheduler(
    {
      app: { status: async () => [] },
      auth,
      asker,
      publicDir: path.join(ROOT, "public"),
      now: () => new Date(2026, 10, 30, 20, 5),
      log: () => {},
    },
    60_000,
  );

  // Give async planner microtasks a moment to complete
  await new Promise((r) => setTimeout(r, 50));
  stop();

  assert.ok(auth.storeFor(alice.user.id).plan("2026-12-01"));
  assert.equal(auth.storeFor(bob.user.id).plan("2026-12-01"), null);
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as AddressInfo).port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

test("CLI status, plan error without profile, and serve with HOST=0.0.0.0 work end-to-end", async () => {
  const statusOut = await execFileAsync(
    process.execPath,
    [path.join(ROOT, "src", "main.ts"), "status"],
    {
      cwd: ROOT,
    },
  );
  assert.ok(statusOut.stdout.trim().length > 0);

  const dir = mkdtempSync(path.join(tempRoot, "cli-serve-"));
  await assert.rejects(
    execFileAsync(process.execPath, [path.join(ROOT, "src", "main.ts"), "plan"], {
      cwd: ROOT,
      env: { ...process.env, APP_DATA_DIR: dir },
    }),
    /No profile yet/,
  );

  const port = await freePort();
  const proc = spawn(
    process.execPath,
    [path.join(ROOT, "src", "main.ts"), "serve", "--host", "0.0.0.0", "--port", String(port)],
    {
      cwd: ROOT,
      env: { ...process.env, APP_DATA_DIR: dir },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  try {
    const deadline = Date.now() + 10_000;
    let healthy = false;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) throw new Error(`serve exited early (${proc.exitCode})`);
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        if (res.status === 200) {
          healthy = true;
          break;
        }
      } catch {
        // still starting
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(healthy, "server on 0.0.0.0 should respond on /health");
    const unauth = await fetch(`http://127.0.0.1:${port}/api/state`);
    assert.equal(unauth.status, 401);
  } finally {
    proc.kill();
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 2000);
      proc.once("exit", () => {
        clearTimeout(t);
        resolve();
      });
    });
  }
});

test("CLI plan --user targets the requested user's isolated store", async () => {
  const dir = mkdtempSync(path.join(tempRoot, "cli-plan-user-"));
  const auth = new AuthStore(dir);
  const alice = auth.register("alice", "alice-password-123");
  const bob = auth.register("bob", "bob-password-456");

  const aliceStore = auth.storeFor(alice.user.id);
  aliceStore.saveProfile(profile({ name: "Alice" }));
  aliceStore.savePlan({
    date: "2026-12-01",
    createdAt: "2026-12-01T00:00:00Z",
    split: { id: "full_body", label: "Full body", rotation: ["full_body_a"], why: "3 days" },
    flags: [],
    workout: WORKOUT,
    meals: {
      targets: { calories: 2200, proteinG: 140, carbsG: 240, fatG: 70, why: [] },
      meals: meals(2200, 140).meals,
      hydration: "2 L water",
      groceryList: [],
      rationale: "Balanced.",
      warnings: [],
    },
    models: { exercise: "Fake", diet: "Fake" },
  });

  auth.storeFor(bob.user.id).saveProfile(profile({ name: "Bob" }));

  const out = await execFileAsync(
    process.execPath,
    [path.join(ROOT, "src", "main.ts"), "plan", "--user", "alice", "--date", "2026-12-01"],
    { cwd: ROOT, env: { ...process.env, APP_DATA_DIR: dir } },
  );
  assert.match(out.stdout, /2026-12-01: Push day/);

  await assert.rejects(
    execFileAsync(
      process.execPath,
      [path.join(ROOT, "src", "main.ts"), "plan", "--user", "nobody"],
      { cwd: ROOT, env: { ...process.env, APP_DATA_DIR: dir } },
    ),
    /Unknown user "nobody"/,
  );
});

test("existing single-user coach.json works in scheduler/CLI before signup and migrates to first account", async () => {
  const dir = mkdtempSync(path.join(tempRoot, "upgrade-"));
  const legacyStore = new Store(dir);
  legacyStore.saveProfile(
    profile({
      name: "Legacy Sam",
      planMode: "evening",
      planTime: "20:00",
      trainingDays: [1, 3, 5],
    }),
  );
  legacyStore.saveCheckIn({ date: "2026-11-30", weightKg: 79.5, rpe: 7 });

  const auth = new AuthStore(dir);
  const { asker } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2600, 150)));

  // Before any user registers, startScheduler schedules for legacy coach.json.
  const stop = startScheduler(
    {
      app: { status: async () => [] },
      auth,
      asker,
      publicDir: path.join(ROOT, "public"),
      now: () => new Date(2026, 10, 30, 20, 5),
      log: () => {},
    },
    60_000,
  );
  await new Promise((r) => setTimeout(r, 50));
  stop();
  assert.ok(legacyStore.plan("2026-12-01"), "scheduler should build plan into legacy coach.json");

  // CLI `plan` without --user uses legacy coach.json before registration.
  const preSignupCli = await execFileAsync(
    process.execPath,
    [path.join(ROOT, "src", "main.ts"), "plan", "--date", "2026-12-01"],
    { cwd: ROOT, env: { ...process.env, APP_DATA_DIR: dir } },
  );
  assert.match(preSignupCli.stdout, /2026-12-01: Push day/);

  // Start multi-user HTTP server and register first user -> migrates coach.json to Alice.
  const server = createServer({
    app: { status: async () => [] },
    auth,
    asker,
    // The check-in above is from this day; a later one would age it out of the recent state.
    now: () => new Date(2026, 10, 30, 21, 0),
    publicDir: path.join(ROOT, "public"),
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  try {
    const regAlice = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "alice", password: "alice-password-123" }),
    });
    assert.equal(regAlice.status, 201);
    const aliceCookie = extractCookie(regAlice);
    assert.equal(
      existsSync(path.join(dir, "coach.json")),
      false,
      "legacy coach.json removed after migration",
    );

    const aliceState = await (
      await fetch(`${base}/api/state`, { headers: { cookie: aliceCookie } })
    ).json();
    assert.equal(aliceState.profile.name, "Legacy Sam");
    assert.equal(aliceState.checkIns.at(-1).weightKg, 79.5);
    assert.ok(auth.storeFor(aliceState.user.id).plan("2026-12-01"));

    // Second user registers and does NOT see Alice's migrated data.
    const regBob = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "bob", password: "bob-password-456" }),
    });
    assert.equal(regBob.status, 201);
    const bobCookie = extractCookie(regBob);
    const bobState = await (
      await fetch(`${base}/api/state`, { headers: { cookie: bobCookie } })
    ).json();
    assert.equal(bobState.profile, null);

    // Existing cron/launchd `plan` command (no --user) now writes to Alice's migrated store, visible in dashboard.
    const fakeModelServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req as AsyncIterable<Buffer>) chunks.push(c);
      const bodyText = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(bodyText) as { stream?: boolean };
      const content = JSON.stringify(
        /meal|diet|calories/i.test(bodyText) && !/exercise|split/i.test(bodyText)
          ? meals(2600, 150)
          : WORKOUT,
      );
      if (parsed.stream) {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-1",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });
    await new Promise<void>((resolve) => fakeModelServer.listen(0, "127.0.0.1", resolve));
    const modelPort = (fakeModelServer.address() as AddressInfo).port;
    const configPath = path.join(dir, "connections.yaml");
    writeFileSync(
      configPath,
      [
        "accounts:",
        "  test-openai:",
        "    label: Test OpenAI",
        "    kind: api",
        "backends:",
        "  - id: test-model",
        "    label: Test Model",
        "    account: test-openai",
        "    adapter: openai",
        `    baseUrl: http://127.0.0.1:${modelPort}/v1`,
        "    apiKeyEnv: TEST_OPENAI_KEY",
        "    model: fake-model",
        "",
      ].join("\n"),
    );

    try {
      const postSignupCli = await execFileAsync(
        process.execPath,
        [path.join(ROOT, "src", "main.ts"), "plan", "--date", "2026-12-03"],
        {
          cwd: ROOT,
          env: {
            ...process.env,
            APP_DATA_DIR: dir,
            APP_CONFIG: configPath,
            TEST_OPENAI_KEY: "fake-key",
          },
        },
      );
      assert.match(postSignupCli.stdout, /2026-12-03: Push day/);
      assert.ok(
        auth.storeFor(aliceState.user.id).plan("2026-12-03"),
        "CLI plan without --user must write into migrated user store",
      );
    } finally {
      await new Promise<void>((resolve) => fakeModelServer.close(() => resolve()));
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("corrupt legacy coach.json fails first registration without creating a partial user", () => {
  const dir = mkdtempSync(path.join(tempRoot, "bad-upgrade-"));
  writeFileSync(path.join(dir, "coach.json"), "{broken");
  const auth = new AuthStore(dir);
  assert.throws(() => auth.register("alice", "alice-password-123"), /is not valid JSON/);
  assert.equal(auth.listUsers().length, 0);
  assert.equal(existsSync(path.join(dir, "coach.json")), true);
});
