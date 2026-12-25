import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import type { CryptoKey } from "jose";
import { ACCESS_HEADER, accessSettings, AccessVerifier } from "../src/access.ts";
import { ROOT } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { createServer, startScheduler } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { isoDate } from "../src/training.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

const ISSUER = "https://example-team.cloudflareaccess.com";
const AUDIENCE = "app-audience-tag";
const ENV = {
  CF_ACCESS_TEAM_DOMAIN: ISSUER,
  CF_ACCESS_AUD: AUDIENCE,
  ALLOWED_EMAILS: "alice@example.com, Bob@Example.com",
};
const AI_OFF = /AI isn't switched on for you/;

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "coach-access-test-"));
const logs: string[] = [];
const { asker, calls } = scriptedAsker((agent) =>
  agent === "exercise" ? WORKOUT : meals(2200, 140),
);
const auth = new AuthStore(tempRoot);
let teamKey: CryptoKey;
let strangerKey: CryptoKey;
let access: AccessVerifier;
let server: ReturnType<typeof createServer>;
let base = "";

interface TokenOptions {
  claims?: Record<string, unknown>;
  issuer?: string;
  audience?: string;
  expiresInSeconds?: number | null;
  key?: CryptoKey;
  kid?: string;
}

function token(options: TokenOptions = {}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const jwt = new SignJWT(options.claims ?? { email: "alice@example.com" })
    .setProtectedHeader({ alg: "RS256", kid: options.kid ?? "team-key" })
    .setIssuer(options.issuer ?? ISSUER)
    .setAudience([options.audience ?? AUDIENCE])
    .setIssuedAt(now - 7200);
  if (options.expiresInSeconds !== null) {
    jwt.setExpirationTime(now + (options.expiresInSeconds ?? 3600));
  }
  return jwt.sign(options.key ?? teamKey);
}

/** Sends a request with a token, or with none when it is null. */
async function send(
  method: string,
  url: string,
  accessToken: string | null,
  init: { body?: unknown; headers?: Record<string, string> } = {},
) {
  const res = await fetch(base + url, {
    method,
    headers: {
      ...(accessToken === null ? {} : { [ACCESS_HEADER]: accessToken }),
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
      ...init.headers,
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return { status: res.status, headers: res.headers, text: await res.text() };
}

before(async () => {
  const team = await generateKeyPair("RS256");
  teamKey = team.privateKey;
  strangerKey = (await generateKeyPair("RS256")).privateKey;
  const jwk = { ...(await exportJWK(team.publicKey)), kid: "team-key", alg: "RS256", use: "sig" };
  const settings = accessSettings({ ...ENV, AI_ALLOWED_EMAILS: "Alice@example.com" });
  assert.ok(settings);
  access = new AccessVerifier(settings, createLocalJWKSet({ keys: [jwk] }));
  server = createServer({
    app: { status: async () => [{ label: "OWNER_ACCOUNT", linked: true }] as never },
    auth,
    access,
    asker,
    host: "0.0.0.0",
    publicDir: path.join(ROOT, "public"),
    log: (m) => logs.push(m),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

test("no Access settings means the app's own accounts, as on a laptop or a LAN", () => {
  assert.equal(accessSettings({}), null);
  assert.equal(accessSettings({ CF_ACCESS_AUD: " ", ALLOWED_EMAILS: "", APP_ENV: "" }), null);
});

test("production without Access settings, or with only some, is an error naming what's missing", () => {
  assert.throws(
    () => accessSettings({ APP_ENV: "production" }),
    /missing CF_ACCESS_TEAM_DOMAIN, CF_ACCESS_AUD, ALLOWED_EMAILS\./,
  );
  for (const name of Object.keys(ENV)) {
    assert.throws(() => accessSettings({ ...ENV, [name]: "" }), new RegExp(`missing ${name}\\.`));
  }
});

test("the server exits instead of starting when it should be behind Access and isn't set up", async () => {
  const blank = { CF_ACCESS_TEAM_DOMAIN: "", CF_ACCESS_AUD: "", ALLOWED_EMAILS: "", APP_ENV: "" };
  for (const settings of [{ APP_ENV: "production" }, { CF_ACCESS_AUD: AUDIENCE }]) {
    await assert.rejects(
      promisify(execFile)(process.execPath, [path.join(ROOT, "src", "main.ts"), "serve"], {
        env: { ...process.env, ...blank, ...settings, APP_DATA_DIR: tempRoot, PORT: "1" },
        timeout: 20_000,
      }),
      (error: { code?: number; stderr?: string }) =>
        error.code === 1 && /sign-in is missing .*ALLOWED_EMAILS/.test(error.stderr ?? ""),
    );
  }
});

test("the team domain may be a name, a host or an address, and nothing else", () => {
  const issuer = (CF_ACCESS_TEAM_DOMAIN: string) =>
    accessSettings({ ...ENV, CF_ACCESS_TEAM_DOMAIN })?.issuer;
  for (const value of ["example-team", "example-team.cloudflareaccess.com", ISSUER, `${ISSUER}/`]) {
    assert.equal(issuer(value), ISSUER, value);
  }
  for (const value of ["http://example-team.cloudflareaccess.com", `${ISSUER}/path`, "a b.com"]) {
    assert.throws(() => issuer(value), /CF_ACCESS_TEAM_DOMAIN must look like/, value);
  }
});

test("a valid token signs in, and the first visit creates the account", async () => {
  assert.deepEqual(auth.listUsers(), []);
  assert.equal((await send("GET", "/", await token())).status, 200);
  assert.deepEqual(auth.listUsers(), [], "loading the page alone creates nothing");

  const first = await send("GET", "/api/auth/session", await token());
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("set-cookie"), null);
  const session = JSON.parse(first.text);
  assert.equal(session.authenticated, true);
  assert.equal(session.user.username, "alice@example.com");
  assert.equal(session.logoutUrl, "/cdn-cgi/access/logout");

  // The same person in another case is the same account.
  const again = await token({ claims: { email: "ALICE@example.com" } });
  assert.equal(JSON.parse((await send("GET", "/api/state", again)).text).user.id, session.user.id);
  assert.equal(auth.listUsers().length, 1);
});

test("each email has its own data", async () => {
  const bob = await token({ claims: { email: "bob@example.com" } });
  const saved = await send("PUT", "/api/profile", await token(), {
    body: profile({ name: "Alice", medicalNotes: "PRIVATE_NOTE" }),
  });
  assert.equal(saved.status, 200);
  const state = await send("GET", "/api/state", bob);
  assert.equal(JSON.parse(state.text).profile, null);
  assert.doesNotMatch(state.text, /PRIVATE_NOTE/);
});

test("only people on the AI list reach the server's AI, on every route that uses it", async () => {
  const bob = await token({ claims: { email: "bob@example.com" } });
  const date = isoDate(new Date());
  assert.equal((await send("PUT", "/api/profile", bob, { body: profile() })).status, 200);
  const trip = {
    location: "Denver",
    durationDays: 3,
    equipment: "bodyweight",
    primaryFoodSource: "restaurants",
  };
  assert.equal((await send("POST", "/api/travel", bob, { body: trip })).status, 201);
  calls.length = 0;
  for (const [url, body] of [
    ["/api/plan", { date }],
    ["/api/travel/plan", { date }],
    ["/api/shopping-list", { startDate: date, days: 1 }],
    ["/api/dining", { menuText: "Grilled salmon with rice 24" }],
  ] as const) {
    const res = await send("POST", url, bob, { body });
    assert.equal(res.status, 403, `${url}: ${res.text}`);
    assert.match(res.text, AI_OFF, url);
  }
  assert.equal(calls.length, 0, "no prompt may be sent");

  // The page uses this to stop promising this person automatic plans.
  const aiOff = async (accessToken: string) =>
    JSON.parse((await send("GET", "/api/auth/session", accessToken)).text).aiOff;
  assert.equal(await aiOff(bob), true);
  assert.equal(await aiOff(await token()), false);

  const models = await send("GET", "/api/models", bob);
  assert.equal(models.status, 403);
  assert.doesNotMatch(models.text, /OWNER_ACCOUNT/);

  assert.match((await send("GET", "/api/models", await token())).text, /OWNER_ACCOUNT/);
  assert.equal((await send("POST", "/api/plan", await token(), { body: { date } })).status, 200);
  assert.ok(calls.length > 0);
});

test("the AI list is empty unless set, and never reaches past who may sign in", () => {
  const verifier = (AI_ALLOWED_EMAILS?: string) => {
    const settings = accessSettings({ ...ENV, AI_ALLOWED_EMAILS });
    assert.ok(settings);
    return new AccessVerifier(settings);
  };
  for (const list of [undefined, "", " , "]) {
    assert.equal(verifier(list).mayUseAi("alice@example.com"), false, String(list));
  }
  assert.equal(verifier("ALICE@example.com").mayUseAi("alice@example.com"), true);
  assert.equal(verifier("alice@example.com").mayUseAi("bob@example.com"), false);
  assert.equal(verifier("*").mayUseAi("bob@example.com"), true);
  for (const list of ["*", "mallory@example.com"]) {
    assert.equal(verifier(list).mayUseAi("mallory@example.com"), false, list);
  }
});

test("a request with no token is refused everywhere but the health check, and isn't logged", async () => {
  logs.length = 0;
  const claimed = { "cf-access-authenticated-user-email": "alice@example.com" };
  for (const [method, url] of [
    ["GET", "/"],
    ["GET", "/app.js"],
    ["GET", "/api/auth/session"],
    ["GET", "/api/state"],
    ["POST", "/api/plan"],
    ["OPTIONS", "/api/state"],
    ["GET", "/no-such-page"],
  ] as const) {
    assert.equal((await send(method, url, null, { headers: claimed })).status, 403, url);
  }
  assert.match((await send("GET", "/", null)).headers.get("content-type") ?? "", /^text\/plain/);
  assert.deepEqual(logs, []);
  assert.equal((await send("GET", "/health", null)).status, 200);
});

test("a token that is expired, for another app, or not the team's is refused", async () => {
  const unsigned = `${(await token()).split(".").slice(0, 2).join(".")}.`;
  const cases: [string, string, RegExp][] = [
    ["expired", await token({ expiresInSeconds: -120 }), /"exp" claim/],
    ["without an expiry", await token({ expiresInSeconds: null }), /"exp" claim/],
    ["wrong audience", await token({ audience: "another-app" }), /"aud" claim/],
    ["wrong issuer", await token({ issuer: "https://evil.cloudflareaccess.com" }), /"iss" claim/],
    ["signed by another key", await token({ key: strangerKey }), /signature verification failed/],
    ["unknown key id", await token({ kid: "other" }), /no applicable key/],
    ["no signature", unsigned, /signature/],
    ["not a token", "nonsense", /Invalid Compact JWS/],
  ];
  for (const [name, value, reason] of cases) {
    logs.length = 0;
    const res = await send("GET", "/api/state", value);
    assert.equal(res.status, 403, name);
    assert.doesNotMatch(res.text, /profile/, name);
    assert.equal(logs.length, 1, name);
    assert.match(logs[0] ?? "", reason, name);
    assert.ok(!logs[0]?.includes(value), `${name}: the token must not be logged`);
  }
});

test("an email that isn't on the list, or no email, is refused and gets no account", async () => {
  const before = auth.listUsers().length;
  logs.length = 0;
  for (const claims of [
    { email: "mallory@example.com" },
    { common_name: "service-token.access" },
    { email: ["alice@example.com"] },
  ]) {
    assert.equal((await send("GET", "/api/state", await token({ claims }))).status, 403);
  }
  assert.equal(auth.listUsers().length, before);
  assert.doesNotMatch(logs.join("\n"), /mallory/);
});

test("passwords and registration are off, and password sessions don't count", async () => {
  const before = auth.listUsers().length;
  const body = { username: "eve", password: "eve-password-123" };
  for (const route of ["register", "login", "logout"]) {
    const res = await send("POST", `/api/auth/${route}`, await token(), { body });
    assert.equal(res.status, 404, route);
  }
  assert.equal(auth.listUsers().length, before);

  const { token: session } = await auth.register("eve", "eve-password-123");
  const headers = { cookie: `fdc_session=${session}`, authorization: `Bearer ${session}` };
  assert.equal((await send("GET", "/api/state", null, { headers })).status, 403);
  const state = JSON.parse((await send("GET", "/api/state", await token(), { headers })).text);
  assert.equal(state.user.username, "alice@example.com");
});

test("other origins are refused, including the phone app's", async () => {
  for (const origin of ["capacitor://localhost", "http://localhost", "https://evil.example"]) {
    const res = await send("GET", "/api/state", await token(), { headers: { origin } });
    assert.equal(res.status, 403, origin);
    assert.equal(res.headers.get("access-control-allow-origin"), null, origin);
  }
});

test("a malformed path gets an error, and the server stays up", async () => {
  assert.ok((await send("GET", "//", null)).status >= 400);
  assert.equal((await send("GET", "/health", null)).status, 200);
});

test("an Access account has no password, and never takes over a single-user coach.json", async () => {
  const dir = mkdtempSync(path.join(tempRoot, "legacy-"));
  new Store(dir).saveProfile(profile({ name: "Owner" }));
  const store = new AuthStore(dir);
  const user = store.accountForEmail("friend@example.com");
  assert.equal(store.accountForEmail("friend@example.com").id, user.id);
  assert.equal(store.storeFor(user.id).profile, null);
  assert.equal(store.legacyStore()?.profile?.name, "Owner");
  // A password account can't claim an email before its owner arrives, or sign in as them after.
  await assert.rejects(store.register("sam@example.com", "long-password-123"), /Username must be/);
  await assert.rejects(store.login("friend@example.com", "long-password-123"), /Username must be/);

  writeFileSync(
    path.join(dir, "auth.json"),
    JSON.stringify({ version: 1, users: { x: { id: "x", username: "x1", passwordHash: null } } }),
  );
  await assert.rejects(new AuthStore(dir).login("x1", "anything"), /Invalid username or password/);
});

test("the scheduler plans only for people on the AI list who are still allowed in", async () => {
  const dir = mkdtempSync(path.join(tempRoot, "schedule-"));
  new Store(dir).saveProfile(profile({ name: "Single-user data" }));
  const accounts = new AuthStore(dir);
  for (const email of ["alice@example.com", "bob@example.com", "removed@example.com"]) {
    accounts.storeFor(accounts.accountForEmail(email).id).saveProfile(profile({ name: email }));
  }
  const planned: string[] = [];
  const stop = startScheduler({
    app: { status: async () => [] },
    auth: accounts,
    access,
    asker,
    publicDir: path.join(ROOT, "public"),
    now: () => new Date(2026, 11, 1, 21),
    log: (m) => planned.push(m),
  });
  stop();
  assert.equal(planned.filter((m) => m.startsWith("scheduled plan")).length, 1);
  // Let the started plan finish before the folder is removed.
  while (!planned.some((m) => /ready|failed/.test(m))) await new Promise((r) => setTimeout(r, 10));
});
