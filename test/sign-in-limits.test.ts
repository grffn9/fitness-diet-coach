import assert from "node:assert/strict";
import { scryptSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { AuthError, AuthStore } from "../src/auth.ts";
import { createServer } from "../src/server.ts";
import { SignInLimiter } from "../src/sign-in-limits.ts";
import { scriptedAsker, WORKOUT } from "./helpers.ts";

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "coach-sign-in-test-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const PASSWORD = "long-password-123";
const HOME = "192.0.2.1";
const ELSEWHERE = "192.0.2.2";

const status = (code: number) => (error: unknown) =>
  error instanceof AuthError && error.status === code;

/** Signs in with a wrong password, and gives the status it was refused with. */
async function fail(auth: AuthStore, username: string, address: string): Promise<number> {
  try {
    await auth.login(username, "wrong-password", { address });
  } catch (error) {
    if (error instanceof AuthError) return error.status;
    throw error;
  }
  throw new Error("The wrong password was accepted");
}

async function failTimes(auth: AuthStore, username: string, address: string, times: number) {
  for (let i = 0; i < times; i++) assert.equal(await fail(auth, username, address), 401);
}

async function withServer(
  auth: AuthStore,
  options: { trustProxy?: boolean },
  run: (base: string) => Promise<void>,
) {
  const { asker } = scriptedAsker(() => WORKOUT);
  const server = createServer({
    app: { status: async () => [] },
    auth,
    asker,
    ...options,
    publicDir: path.join(ROOT, "public"),
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function signIn(base: string, password: string, forwardedFor?: string): Promise<Response> {
  return fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(forwardedFor ? { "x-forwarded-for": forwardedFor } : {}),
    },
    body: JSON.stringify({ username: "alice", password }),
  });
}

test("after five wrong passwords, sign-in is refused until the window ends", async () => {
  let now = Date.parse("2026-12-01T12:00:00Z");
  const auth = new AuthStore(":memory:", { now: () => now });
  await auth.register("alice", PASSWORD);
  await failTimes(auth, "alice", HOME, 5);

  now += 5 * 60_000;
  // Even the right password, or a refused guess would look different from a right one.
  await assert.rejects(auth.login(" ALICE ", PASSWORD, { address: HOME }), (error: unknown) => {
    assert.ok(error instanceof AuthError);
    assert.equal(error.status, 429);
    assert.equal(error.message, "Too many failed sign-ins. Try again in 10 minutes.");
    assert.equal(error.retryAfterSeconds, 600);
    return true;
  });
  now += 9.5 * 60_000;
  await assert.rejects(auth.login("alice", PASSWORD, { address: HOME }), /in 1 minute\.$/);

  now += 30_000;
  assert.ok(await auth.login("alice", PASSWORD, { address: HOME }));
});

test("an unknown username is limited like a real one", async () => {
  const auth = new AuthStore(":memory:");
  await failTimes(auth, "nobody", HOME, 5);
  assert.equal(await fail(auth, "nobody", HOME), 429);
});

test("one person's failures don't lock out others, or the same account elsewhere", async () => {
  const auth = new AuthStore(":memory:");
  await auth.register("alice", PASSWORD);
  await auth.register("bob", PASSWORD);
  await failTimes(auth, "alice", HOME, 5);
  assert.equal(await fail(auth, "alice", HOME), 429);

  assert.ok(await auth.login("bob", PASSWORD, { address: HOME }));
  assert.ok(await auth.login("alice", PASSWORD, { address: ELSEWHERE }));
});

test("guessing across many usernames stops at twenty failures for the address", async () => {
  const auth = new AuthStore(":memory:");
  await auth.register("alice", PASSWORD);
  for (let i = 0; i < 19; i++) assert.equal(await fail(auth, `guess-${i}`, HOME), 401);
  // A guesser can make an account too, so signing in to one doesn't clear the address.
  assert.ok(await auth.login("alice", PASSWORD, { address: HOME }));
  assert.equal(await fail(auth, "guess-19", HOME), 401);
  await assert.rejects(auth.login("alice", PASSWORD, { address: HOME }), status(429));
  assert.ok(await auth.login("alice", PASSWORD, { address: ELSEWHERE }));
});

test("signing in clears earlier typos, and right passwords never count", async () => {
  const auth = new AuthStore(":memory:");
  await auth.register("alice", PASSWORD);
  await failTimes(auth, "alice", HOME, 4);
  for (let i = 0; i < 25; i++) assert.ok(await auth.login("alice", PASSWORD, { address: HOME }));
  await failTimes(auth, "alice", HOME, 5);
  assert.equal(await fail(auth, "alice", HOME), 429);
});

test("a burst of guesses at once can't get past the limit", async () => {
  const auth = new AuthStore(":memory:");
  await auth.register("alice", PASSWORD);
  const replies = await Promise.all(Array.from({ length: 30 }, () => fail(auth, "alice", HOME)));
  assert.equal(replies.filter((code) => code === 401).length, 5);
  assert.equal(replies.filter((code) => code === 429).length, 25);
});

test("the failure records stay bounded, dropping the oldest first", () => {
  const limiter = new SignInLimiter({ now: () => 0, maxRecords: 10 });
  for (let i = 0; i < 100; i++) limiter.start(`192.0.2.${i}`, "alice");
  assert.equal(limiter.size, 10);
  for (let i = 0; i < 4; i++) limiter.start("192.0.2.99", "alice");
  assert.ok(limiter.start("192.0.2.99", "alice") > 0, "the newest records are kept");
});

test("records are dropped once their window has passed", () => {
  let now = 0;
  const limiter = new SignInLimiter({ now: () => now });
  for (let i = 0; i < 50; i++) limiter.start(`192.0.2.${i}`, "alice");
  now += 15 * 60_000;
  limiter.start(ELSEWHERE, "alice");
  assert.equal(limiter.size, 2);
});

test("IPv6 addresses count by network, except on a local network", () => {
  const limited = (first: string, second: string) => {
    const limiter = new SignInLimiter({ now: () => 0 });
    for (let i = 0; i < 5; i++) limiter.start(first, "alice");
    return limiter.start(second, "alice") > 0;
  };
  // One connection usually has a whole /64 to pick addresses from.
  assert.equal(limited("2001:db8:1:2::1", "2001:0db8:1:2:aaaa:bbbb:cccc:dddd"), true);
  assert.equal(limited("2001:db8::1", "2001:db8:0:0:5::"), true);
  assert.equal(limited("2001:db8:1:2::1", "2001:db8:1:3::1"), false);
  assert.equal(limited("fe80::1", "fe80::2"), false);
  assert.equal(limited("fd00::1", "fd00::2"), false);
  assert.equal(limited("::ffff:192.0.2.1", "192.0.2.1"), true);
  assert.equal(limited("::ffff:192.0.2.1", "::ffff:192.0.2.2"), false);
});

test("the server answers 429 with when to retry, and ignores a forwarded address", async () => {
  const auth = new AuthStore(":memory:");
  await auth.register("alice", PASSWORD);
  await withServer(auth, {}, async (base) => {
    for (let i = 0; i < 5; i++) {
      assert.equal((await signIn(base, "wrong-password", `192.0.2.${i}`)).status, 401);
    }
    const refused = await signIn(base, PASSWORD, "192.0.2.50");
    assert.equal(refused.status, 429);
    const seconds = Number(refused.headers.get("retry-after"));
    assert.ok(seconds > 0 && seconds <= 900, String(seconds));
    assert.deepEqual(await refused.json(), {
      error: "Too many failed sign-ins. Try again in 15 minutes.",
    });
  });
});

test("behind a trusted proxy, the address is the last one forwarded", async () => {
  const auth = new AuthStore(":memory:");
  await auth.register("alice", PASSWORD);
  await withServer(auth, { trustProxy: true }, async (base) => {
    // The proxy adds the address it saw to the end. Anything before it came from the client.
    for (let i = 0; i < 5; i++) {
      assert.equal((await signIn(base, "wrong", `198.51.100.${i}, ${HOME}`)).status, 401);
    }
    assert.equal((await signIn(base, PASSWORD, `198.51.100.9, ${HOME}`)).status, 429);
    assert.equal((await signIn(base, PASSWORD, `${HOME}, ${ELSEWHERE}`)).status, 200);
    // Without a usable address there, it falls back to the connection's own.
    for (let i = 0; i < 5; i++) {
      assert.equal((await signIn(base, "wrong", `not-an-address-${i}`)).status, 401);
    }
    assert.equal((await signIn(base, PASSWORD)).status, 429);
  });
});

function signUp(base: string, username: string, forwardedFor?: string): Promise<Response> {
  return fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(forwardedFor ? { "x-forwarded-for": forwardedFor } : {}),
    },
    body: JSON.stringify({ username, password: PASSWORD }),
  });
}

test("after ten sign-ups from one address, more are refused until the window ends", async () => {
  let now = Date.parse("2026-12-01T12:00:00Z");
  const auth = new AuthStore(":memory:", { now: () => now });
  for (let i = 0; i < 10; i++) {
    await auth.register(`user-${i}`, PASSWORD, { address: HOME });
  }

  now += 5 * 60_000;
  await assert.rejects(auth.register("late", PASSWORD, { address: HOME }), (error: unknown) => {
    assert.ok(error instanceof AuthError);
    assert.equal(error.status, 429);
    assert.equal(error.message, "Too many sign-ups. Try again in 10 minutes.");
    assert.equal(error.retryAfterSeconds, 600);
    return true;
  });
  assert.equal(auth.findUser("late"), null);
  assert.ok(await auth.register("neighbor", PASSWORD, { address: ELSEWHERE }));
  assert.ok(await auth.login("user-0", PASSWORD, { address: HOME }), "sign-in still works");

  now += 10 * 60_000;
  assert.ok(await auth.register("late", PASSWORD, { address: HOME }));
});

test("sign-ups refused for their username or password don't count", async () => {
  const auth = new AuthStore(":memory:");
  await auth.register("alice", PASSWORD, { address: HOME });
  for (let i = 0; i < 15; i++) {
    await assert.rejects(auth.register("alice", PASSWORD, { address: HOME }), status(409));
    await assert.rejects(auth.register("bob", "short", { address: HOME }), /8–200 characters/);
  }
  assert.ok(await auth.register("bob", PASSWORD, { address: HOME }));
});

test("a burst of sign-ups can't get past the limit, and a refused one isn't hashed", async () => {
  const auth = new AuthStore(":memory:");
  let hashed = 0;
  const signUps = Array.from({ length: 10 }, async (_, i) => {
    await auth.register(`user-${i}`, PASSWORD, { address: HOME });
    hashed++;
  });
  // Hashes wait in line, so a refusal that comes before the first is done didn't join it.
  await assert.rejects(auth.register("late", PASSWORD, { address: HOME }), status(429));
  assert.equal(hashed, 0);
  await Promise.all(signUps);
  assert.equal(auth.listUsers().length, 10);
});

test("the server limits sign-ups by the connection's address, not a forwarded one", async () => {
  await withServer(new AuthStore(":memory:"), {}, async (base) => {
    for (let i = 0; i < 10; i++) {
      assert.equal((await signUp(base, `user-${i}`, `192.0.2.${i}`)).status, 201);
    }
    const refused = await signUp(base, "late", "192.0.2.50");
    assert.equal(refused.status, 429);
    const seconds = Number(refused.headers.get("retry-after"));
    assert.ok(seconds > 0 && seconds <= 900, String(seconds));
    assert.match(
      ((await refused.json()) as { error: string }).error,
      /^Too many sign-ups\. Try again in \d+ minutes?\.$/,
    );
  });
});

test("behind a trusted proxy, sign-ups are limited by the last address forwarded", async () => {
  await withServer(new AuthStore(":memory:"), { trustProxy: true }, async (base) => {
    for (let i = 0; i < 10; i++) {
      assert.equal((await signUp(base, `user-${i}`, `198.51.100.${i}, ${HOME}`)).status, 201);
    }
    assert.equal((await signUp(base, "late", HOME)).status, 429);
    assert.equal((await signUp(base, "late", `${HOME}, ${ELSEWHERE}`)).status, 201);
  });
});

test("other requests are answered while passwords are hashed", async () => {
  const auth = new AuthStore(":memory:");
  await withServer(auth, {}, async (base) => {
    await fetch(`${base}/health`);
    let saved = 0;
    const signUps = Array.from({ length: 24 }, async (_, i) => {
      await auth.register(`user-${i}`, PASSWORD, { address: `192.0.2.${i}` });
      saved++;
    });
    assert.equal((await fetch(`${base}/health`)).status, 200);
    // Reading a file needs the same threads as hashing, so hashing can't take all of them.
    assert.equal((await fetch(`${base}/`)).status, 200);
    assert.ok(saved < 24, "the page should not wait for every sign-up");
    await Promise.all(signUps);
  });
});

test("two sign-ups at the same moment are both saved, and only one gets a shared name", async () => {
  const dir = mkdtempSync(path.join(tempRoot, "together-"));
  const auth = new AuthStore(dir);
  await Promise.all([auth.register("alice", PASSWORD), auth.register("bob", PASSWORD)]);
  const same = await Promise.allSettled([
    auth.register("carol", PASSWORD),
    auth.register("Carol", PASSWORD),
  ]);
  const refused = same.filter((r) => r.status === "rejected");
  assert.equal(refused.length, 1);
  assert.ok(status(409)(refused[0]?.reason));

  const reopened = new AuthStore(dir);
  assert.deepEqual(
    reopened.listUsers().map((u) => u.username.toLowerCase()),
    ["alice", "bob", "carol"],
  );
  assert.ok(await reopened.login("alice", PASSWORD));
  assert.ok(await reopened.login("bob", PASSWORD));
});

test("a password saved before this change still works", async () => {
  const dir = mkdtempSync(path.join(tempRoot, "existing-"));
  const salt = "0123456789abcdef0123456789abcdef";
  const passwordHash = `${salt}:${scryptSync(PASSWORD, salt, 64).toString("hex")}`;
  const createdAt = "2026-01-01T00:00:00.000Z";
  const users = { a1: { id: "a1", username: "alice", passwordHash, createdAt } };
  writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ version: 1, users, sessions: {} }));

  const auth = new AuthStore(dir);
  assert.equal((await auth.login("alice", PASSWORD)).user.id, "a1");
  await assert.rejects(auth.login("alice", "wrong-password"), status(401));
  assert.match(readFileSync(path.join(dir, "auth.json"), "utf8"), new RegExp(passwordHash));
});

test("an unknown username takes as long to refuse as a wrong password", async () => {
  const auth = new AuthStore(":memory:");
  await auth.register("alice", PASSWORD);
  const fastest = async (username: string) => {
    let best = Infinity;
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      await fail(auth, username, HOME);
      best = Math.min(best, performance.now() - start);
    }
    return best;
  };
  const wrong = await fastest("alice");
  const unknown = await fastest("nobody");
  // Skipping the hash would take well under a hundredth of the time.
  assert.ok(unknown > wrong / 3, `unknown ${unknown} ms, wrong password ${wrong} ms`);
});
