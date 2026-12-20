import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, test } from "node:test";
import type { TestContext } from "node:test";
import { inspect, promisify } from "node:util";
import vm from "node:vm";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { BackendError, UsageLedger } from "model-backends";
import type { Adapter } from "model-backends";
import { ACCESS_HEADER, accessSettings, AccessVerifier } from "../src/access.ts";
import { EXERCISE_INSTRUCTIONS } from "../src/agents.ts";
import { AiProfiles } from "../src/ai-profiles.ts";
import { App, ROOT } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { createServer, startScheduler } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { isoDate } from "../src/training.ts";
import {
  anthropicKey,
  copilotToken,
  failing,
  fakeProfileService,
  geminiKey,
  openaiKey,
  openrouterKey,
  PROFILE_TOKEN,
} from "./fake-profiles.ts";
import { meals, profile, WORKOUT } from "./helpers.ts";

// Alice is on the owner's AI list and Bob isn't.
const ALICE = "alice@example.com";
const BOB = "bob@example.com";
const OWNER_KEY = anthropicKey("owner");
const PAGE = "https://portal.example.com/profile";
const NO_AI = /Connect Anthropic, OpenRouter, OpenAI, or Google Gemini there/;
const OUTAGE = /AI profile can't be reached right now/;
const MINUTE = 60_000;
const IMAGE = { name: "menu.png", mime: "image/png", data: "iVBORw0KGgo=" };

const ISSUER = "https://example-team.cloudflareaccess.com";
const team = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(team.publicKey)), kid: "k", alg: "RS256", use: "sig" };
const ACCESS_ENV = {
  CF_ACCESS_TEAM_DOMAIN: ISSUER,
  CF_ACCESS_AUD: "aud",
  ALLOWED_EMAILS: `${ALICE},${BOB}`,
  AI_ALLOWED_EMAILS: ALICE,
};
const access = new AccessVerifier(accessSettings(ACCESS_ENV)!, createLocalJWKSet({ keys: [jwk] }));

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "coach-own-ai-test-"));
const service = await fakeProfileService();

/** Which model each call went to, and on whose key. Undefined is the server's own. */
let calls: { backend: string; key?: string }[] = [];
/** Input tokens each call reports. Two million cost $4 on the Claude API. */
let tokens = 1000;
/** Backends whose provider refuses the key. */
let refused: string[] = [];
/** Keys that have hit their provider's limit, for 20 minutes. */
let limited: string[] = [];
const answer: Adapter = async function* (backend, input) {
  calls.push({ backend: backend.id, key: backend.apiKey });
  if (refused.includes(backend.id)) throw new BackendError("auth", "That key was refused");
  if (limited.includes(backend.apiKey ?? "")) {
    throw new BackendError("rate_limit", `No quota for ${backend.apiKey}`, 20 * MINUTE);
  }
  const exercise = input.instructions === EXERCISE_INSTRUCTIONS;
  const dining = !exercise && input.messages[0]?.content.includes("Grilled salmon");
  const dish = { name: "Grilled salmon", category: "meal", estimatedCalories: 600, proteinG: 40 };
  const value = exercise
    ? WORKOUT
    : dining
      ? { meals: [{ ...dish, rank: 1 }], drinks: [], notes: "" }
      : meals(2200, 140);
  yield { type: "text", text: JSON.stringify(value) };
  yield { type: "usage", inputTokens: tokens, outputTokens: 0 };
};

let clock = 0;
let logs: string[] = [];
const opened: (() => void)[] = [];

interface StartOptions {
  /** A data folder to go on with, as after a restart. */
  dir?: string;
  /** The server's own keys. */
  env?: Record<string, string>;
  /** The scripted models, or {} for the real adapters. */
  adapters?: Record<string, Adapter>;
  /** Who has filled in their coach profile. */
  people?: string[];
}

/** A server with its own data folder, on the shipped connections file and the owner's one key. */
async function start(options: StartOptions = {}) {
  const dir = options.dir ?? mkdtempSync(path.join(tempRoot, "data-"));
  const auth = new AuthStore(dir);
  const app = new App({
    configFile: path.join(ROOT, "config", "connections.yaml"),
    dataDir: dir,
    env: options.env ?? { ANTHROPIC_API_KEY: OWNER_KEY },
    adapters: options.adapters ?? { anthropic: answer, gemini: answer, openai: answer },
    readers: {},
    hasCommand: () => false,
  });
  const log = (m: string) => logs.push(m);
  const profiles = new AiProfiles(
    { url: service.url, token: PROFILE_TOKEN, page: PAGE },
    { now: () => clock, log },
  );
  const deps = { app, auth, access, profiles, asker: app, log };
  const server = createServer({
    ...deps,
    host: "0.0.0.0",
    publicDir: path.join(ROOT, "public"),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  opened.push(() => {
    server.close();
    app.close();
  });

  const as = async (email: string, method: string, url: string, body?: unknown) => {
    const token = await new SignJWT({ email })
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer(ISSUER)
      .setAudience("aud")
      .setExpirationTime("1h")
      .sign(team.privateKey);
    const res = await fetch(base + url, {
      method,
      headers: {
        [ACCESS_HEADER]: token,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text) };
  };
  const plan = (email: string) => as(email, "POST", "/api/plan", { date: isoDate(new Date()) });
  for (const email of options.people ?? [ALICE, BOB]) {
    const saved = await as(email, "PUT", "/api/profile", profile({ medicalNotes: "PRIVATE_NOTE" }));
    assert.equal(saved.status, 200);
  }
  const idOf = (email: string) => auth.findUser(email)!.id;
  return { dir, auth, deps, as, plan, idOf };
}

/** Waits for something the server does on its own. */
async function until(done: () => boolean) {
  const deadline = performance.now() + 10_000;
  while (!done()) {
    assert.ok(performance.now() < deadline, `gave up waiting:\n${logs.join("\n")}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** Every file in a data folder, as text. */
function filesIn(dir: string) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => ({ name: f.name, text: readFileSync(path.join(f.parentPath, f.name), "latin1") }));
}

/** The calls recorded in a usage.db, oldest first. */
function recorded(...file: string[]) {
  const ledger = new UsageLedger(path.join(...file, "usage.db"));
  const rows = ledger.recent(100).reverse();
  ledger.close();
  return rows;
}

beforeEach(() => {
  service.people.clear();
  service.broken = null;
  service.requests.length = 0;
  calls = [];
  logs = [];
  tokens = 1000;
  refused = [];
  limited = [];
  clock = 0;
});
after(() => {
  for (const close of opened) close();
  service.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

test("a person's own keys answer them, whether or not the owner lends them the server's", async () => {
  const { as, plan, dir, idOf } = await start();
  for (const email of [BOB, ALICE]) {
    const key = anthropicKey(email.split("@")[0]!);
    service.people.set(email, [{ env: "ANTHROPIC_API_KEY", key }]);
    calls = [];
    const planned = await plan(email);
    assert.equal(planned.status, 200, planned.text);
    assert.ok(calls.length >= 2);
    assert.ok(
      calls.every((c) => c.key === key),
      `${email} must never reach another key`,
    );

    const session = (await as(email, "GET", "/api/auth/session")).json;
    assert.equal(session.aiOff, false);
    assert.equal(session.aiPage, PAGE);
    assert.deepEqual((await as(email, "GET", "/api/models")).json, [
      { label: "Anthropic", linked: true, reason: null, own: true },
    ]);
    assert.equal((await as(email, "GET", "/api/dining")).json.imageCapable, true);
    assert.ok(recorded(dir, "users", idOf(email)).length >= 2, "counted in their own file");
  }
  assert.deepEqual(recorded(dir), [], "nothing is counted as the server's");
});

test("their first choice is tried first, then their others, and never the server's", async () => {
  const { as, plan } = await start();
  service.people.set(BOB, [
    { env: "GEMINI_API_KEY", key: geminiKey("bob") },
    { env: "ANTHROPIC_API_KEY", key: anthropicKey("bob") },
  ]);
  assert.equal((await plan(BOB)).status, 200);
  assert.deepEqual([...new Set(calls.map((c) => c.backend))], ["gemini-api-3.8-flash"]);
  const models = (await as(BOB, "GET", "/api/models")).json as { label: string }[];
  assert.deepEqual(
    models.map((m) => m.label),
    ["Google Gemini", "Anthropic"],
  );

  calls = [];
  refused = ["gemini-api-3.8-flash"];
  assert.equal((await plan(BOB)).status, 200);
  assert.equal(calls.at(-1)?.key, anthropicKey("bob"));

  // Alice may use the server's AI, but not as a way around her own key failing.
  service.people.set(ALICE, [{ env: "GEMINI_API_KEY", key: geminiKey("alice") }]);
  calls = [];
  assert.match((await plan(ALICE)).json.error, /^Google Gemini refused your key\./);
  assert.ok(calls.length && calls.every((c) => c.key === geminiKey("alice")));
});

test("with no AI in their profile, only people the owner lists get the server's", async () => {
  const { as, plan, dir } = await start();
  const listed = await plan(ALICE);
  assert.equal(listed.status, 200, listed.text);
  assert.ok(calls.length && calls.every((c) => c.key === undefined));
  assert.ok(recorded(dir).length > 0);
  assert.equal((await as(ALICE, "GET", "/api/auth/session")).json.aiOff, false);
  const models = (await as(ALICE, "GET", "/api/models")).json as { label: string; own?: true }[];
  assert.ok(models.some((m) => m.label === "Claude API"));
  assert.ok(models.every((m) => m.own === undefined));

  calls = [];
  const off = await plan(BOB);
  assert.equal(off.status, 403);
  assert.match(off.json.error, NO_AI);
  const session = (await as(BOB, "GET", "/api/auth/session")).json;
  assert.equal(session.aiOff, true);
  assert.match(session.aiMessage, NO_AI);
  const list = await as(BOB, "GET", "/api/models");
  assert.equal(list.status, 403);
  assert.match(list.json.error, NO_AI);
  assert.doesNotMatch(list.text, /Claude API/);
  assert.equal((await as(BOB, "GET", "/api/dining")).json.imageCapable, null);
  assert.equal(calls.length, 0);
});

test("a key for a provider the coach has no model for is the same as no AI", async () => {
  const { plan } = await start();
  // Copilot is reached through its CLI sign-in, so the coach has no backend that takes its token.
  service.people.set(BOB, [{ env: "COPILOT_GITHUB_TOKEN", key: copilotToken("bob") }]);
  assert.match((await plan(BOB)).json.error, NO_AI);
  assert.equal(calls.length, 0);
});

test("someone with only an OpenAI or only an OpenRouter key builds plans on it", async () => {
  const { as, plan } = await start();
  for (const [env, key, backend, label] of [
    ["OPENAI_API_KEY", openaiKey("bob"), "openai-api-gpt-6.2-sol", "OpenAI"],
    ["OPENROUTER_API_KEY", openrouterKey("bob"), "openrouter-gpt-6.2-sol", "OpenRouter"],
  ] as const) {
    service.people.set(BOB, [{ env, key }]);
    clock += 2 * MINUTE; // Past the copy of the profile kept from the last turn.
    calls = [];
    const planned = await plan(BOB);
    assert.equal(planned.status, 200, planned.text);
    assert.ok(calls.length >= 2);
    assert.ok(
      calls.every((c) => c.backend === backend && c.key === key),
      `${label}: ${inspect(calls)}`,
    );
    assert.deepEqual((await as(BOB, "GET", "/api/models")).json, [
      { label, linked: true, reason: null, own: true },
    ]);
    assert.equal((await as(BOB, "GET", "/api/dining")).json.imageCapable, true);
  }
});

test("a host's Anthropic or Gemini key is used before its OpenAI or OpenRouter key", async () => {
  const both = { OPENAI_API_KEY: openaiKey("owner"), OPENROUTER_API_KEY: openrouterKey("owner") };
  for (const [env, backend] of [
    [{ ANTHROPIC_API_KEY: OWNER_KEY, ...both }, "claude-api-sonnet-5-5"],
    [{ GEMINI_API_KEY: geminiKey("owner"), ...both }, "gemini-api-3.8-flash"],
    [both, "openai-api-gpt-6.2-sol"],
    [{ OPENROUTER_API_KEY: openrouterKey("owner") }, "openrouter-gpt-6.2-sol"],
  ] as const) {
    const { plan } = await start({ env });
    calls = [];
    const planned = await plan(ALICE);
    assert.equal(planned.status, 200, planned.text);
    assert.deepEqual([...new Set(calls.map((c) => c.backend))], [backend]);
  }
});

test("an outage is an error on every route that needs AI, even for someone on the list", async () => {
  const { as } = await start();
  const date = isoDate(new Date());
  const trip = { location: "Denver", durationDays: 3, equipment: "bodyweight" };
  const menuText = "Grilled salmon with rice 24";
  service.broken = failing(503);
  for (const email of [ALICE, BOB]) {
    const body = { ...trip, primaryFoodSource: "restaurants" };
    assert.equal((await as(email, "POST", "/api/travel", body)).status, 201);
    for (const [url, body] of [
      ["/api/plan", { date }],
      ["/api/travel/plan", { date }],
      ["/api/shopping-list", { startDate: date, days: 1 }],
      ["/api/dining", { menuText }],
      ["/api/dining", { menuImage: IMAGE }],
    ] as const) {
      const res = await as(email, "POST", url, body);
      assert.equal(res.status, 503, `${email} ${url}: ${res.text}`);
      assert.match(res.json.error, OUTAGE, url);
    }
    const models = await as(email, "GET", "/api/models");
    assert.equal(models.status, 503);
    assert.match(models.json.error, OUTAGE);
    const session = await as(email, "GET", "/api/auth/session");
    assert.equal(session.status, 200, "signing in still works");
    assert.equal(session.json.authenticated, true);
    assert.equal(session.json.aiOff, true);
    assert.match(session.json.aiMessage, OUTAGE);
    assert.equal((await as(email, "GET", "/api/dining")).json.imageCapable, null);
    assert.equal((await as(email, "GET", "/api/state")).status, 200);
  }
  assert.equal(calls.length, 0, "no AI may be used");
});

test("a planner kept for days uses the keys of the moment, and gets through a short outage", async () => {
  const { plan } = await start();
  const key = (name: string) => [{ env: "ANTHROPIC_API_KEY", key: anthropicKey(name) }];
  const used = async () => {
    calls = [];
    const res = await plan(BOB);
    return res.status === 200 ? [...new Set(calls.map((c) => c.key))] : res.status;
  };
  service.people.set(BOB, key("first"));
  assert.deepEqual(await used(), [anthropicKey("first")]);
  service.people.set(BOB, key("second"));
  clock = MINUTE;
  assert.deepEqual(await used(), [anthropicKey("second")]);

  service.broken = failing(503);
  clock = 10 * MINUTE;
  assert.deepEqual(await used(), [anthropicKey("second")], "a copy from 9 minutes ago");
  clock = 11 * MINUTE + 1;
  assert.equal(await used(), 503);

  service.broken = null;
  service.people.delete(BOB);
  clock += MINUTE;
  assert.equal(await used(), 403, "disconnecting takes effect");
});

test("a person's spend and the owner's monthly cap don't touch each other", async () => {
  const { plan, dir, idOf } = await start();
  service.people.set(BOB, [{ env: "ANTHROPIC_API_KEY", key: anthropicKey("bob") }]);
  tokens = 15_000_000; // $30 a call, over the $20 a month in config/connections.yaml
  for (const run of [1, 2]) {
    const res = await plan(BOB);
    assert.equal(res.status, 200, `the owner's cap must not stop Bob's own key, run ${run}`);
  }
  const spent = recorded(dir, "users", idOf(BOB)).reduce((sum, call) => sum + call.usd, 0);
  assert.ok(spent >= 120, `$${spent}`);

  tokens = 1000;
  assert.equal((await plan(ALICE)).status, 200, "Bob's spend must not use up the owner's cap");
  tokens = 15_000_000;
  await plan(ALICE);
  const capped = await plan(ALICE);
  assert.notEqual(capped.status, 200, "the owner's cap still works for the owner's key");
  assert.equal((await plan(BOB)).status, 200, "and doesn't stop anyone else's");
});

test("the nightly run plans for people with their own AI, and waits out an outage", async () => {
  const { deps, auth, dir } = await start();
  service.people.set(BOB, [{ env: "ANTHROPIC_API_KEY", key: anthropicKey("bob") }]);
  const carol = "carol@example.com";
  for (const email of [carol, "removed@example.com"]) {
    auth.storeFor(auth.accountForEmail(email).id).saveProfile(profile());
  }
  const people = new AccessVerifier(
    accessSettings({ ...ACCESS_ENV, ALLOWED_EMAILS: [ALICE, BOB, carol].join() })!,
  );
  const started = () => logs.filter((m) => m.startsWith("scheduled plan")).length;
  const finished = () => logs.filter((m) => /^plan for .* ready/.test(m)).length;

  service.broken = failing(503);
  const stop = startScheduler(
    { ...deps, access: people, publicDir: "", now: () => new Date(2026, 11, 1, 21) },
    20,
  );
  try {
    await until(() => service.requests.length >= 3);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(started(), 0, "an outage must not start a plan on the server's AI");
    assert.equal(calls.length, 0);

    // Back within a minute, not after the half hour a failed plan waits.
    service.broken = null;
    clock = 10_000;
    await until(() => finished() === 2);
    const asked = service.requests.length;
    clock = 2 * MINUTE;
    await until(() => service.requests.length > asked);
  } finally {
    stop();
  }
  assert.equal(started(), 2, "Alice and Bob, not Carol, who has no AI, or someone removed");
  assert.deepEqual(new Set(calls.map((c) => c.key)), new Set([undefined, anthropicKey("bob")]));
  const asked = new Set(
    service.requests.map((r) => (JSON.parse(r.body) as { email: string }).email),
  );
  assert.deepEqual(asked, new Set([ALICE, BOB, carol]));
  assert.doesNotMatch(
    logs.join("\n"),
    /@|failed/,
    "nobody is named, and a missing AI is no failure",
  );
  assert.ok(existsSync(dir));
});

test("keys, the token and medical notes reach neither the log nor a reply, and no key the disk", async () => {
  const { as, plan, dir } = await start();
  service.people.set(BOB, [{ env: "ANTHROPIC_API_KEY", key: anthropicKey("bob") }]);
  const replies = [await plan(BOB)];
  for (const url of ["/api/auth/session", "/api/models", "/api/dining"]) {
    replies.push(await as(BOB, "GET", url));
  }
  service.broken = failing(503);
  clock = 11 * MINUTE;
  replies.push(await plan(BOB));
  const secrets = new RegExp(`${anthropicKey("bob")}|${OWNER_KEY}|${PROFILE_TOKEN}`);
  assert.doesNotMatch(replies.map((r) => r.text).join("\n"), secrets);
  assert.doesNotMatch(logs.join("\n"), new RegExp(`${secrets.source}|PRIVATE_NOTE|@example`));
  const files = filesIn(dir);
  assert.ok(files.some((f) => f.name === "usage.db"));
  for (const { name, text } of files) assert.doesNotMatch(text, secrets, name);
});

const SAID = "ZEBRA-SAYS";
const json = (status: number, message: string, headers: Record<string, string> = {}) =>
  Response.json(
    { type: "error", error: { type: "some_error", code: status, message } },
    { status, headers: { "x-should-retry": "false", ...headers } },
  );
const stream = (...events: string[]) =>
  new Response(events.map((e) => `${e}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });

/** How a provider can fail while repeating the key, and what its owner must be told. */
const FAILURES: [string, (said: string, google: boolean) => Response, RegExp][] = [
  ["400", (said) => json(400, said), /^Your own AI \(.+\) couldn't handle this request\.$/],
  [
    "400 for a bad key",
    (said) => json(400, `API key not valid. Please pass a valid API key. ${said}`),
    /^.+ refused your key\. Check it in your AI profile/,
  ],
  [
    "400 for no credit",
    (said) => json(400, `Your credit balance is too low to access the API. ${said}`),
    /^Your .+ key has no credit left.* in your AI profile\.$/,
  ],
  ["401", (said) => json(401, said), /^.+ refused your key\. Check it in your AI profile/],
  [
    "402",
    (said) => json(402, said, { "retry-after": "1200" }),
    /^Your .+ key has no credit left, .* or connect another AI in your AI profile\./,
  ],
  [
    "403",
    (said) => json(403, `Permission denied: Consumer 'api_key:${said}' has been suspended.`),
    /^.+ refused your key\. Check it in your AI profile/,
  ],
  [
    "429",
    (said) => json(429, said, { "retry-after": "1200" }),
    /^Your .+ key has reached its limit.* Try again in about 20 minutes, or connect another AI/,
  ],
  ["500", (said) => json(500, said), /^Your own AI \(.+\) isn't answering right now\./],
  [
    "an error in the stream",
    (said, google) => {
      const error = JSON.stringify({ type: "error", error: { message: said } });
      return stream(google ? `data: ${error}` : `event: error\ndata: ${error}`);
    },
    /^Your own AI \(.+\) isn't answering right now\./,
  ],
  [
    "a stream that isn't JSON",
    (said, google) => stream(google ? `data: ${said}` : `event: message_start\ndata: ${said}`),
    /^Your own AI \(.+\) isn't answering right now\./,
  ],
  [
    "a dropped connection",
    (said) => {
      throw new TypeError(`fetch failed for ${said}`);
    },
    /^Your own AI \(.+\) isn't answering right now\./,
  ],
];

/** Answers for both providers in place of the network, with the owner's keys set. */
function fakeProviders(t: TestContext, reply: (key: string, google: boolean) => Response) {
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (async (input, init) => {
    const { hostname } = new URL(input instanceof Request ? input.url : input);
    const google = hostname === "generativelanguage.googleapis.com";
    if (!google && hostname !== "api.anthropic.com") return realFetch(input, init);
    const headers = new Headers(init?.headers);
    return reply(
      headers.get("x-goog-api-key") ?? headers.get("authorization")!.split(" ")[1]!,
      google,
    );
  }) as typeof fetch);
  // Without a key of their own in a call, the adapters read the server's from here.
  const owner = { ANTHROPIC_API_KEY: OWNER_KEY, GEMINI_API_KEY: geminiKey("owner") };
  const before = { ...process.env };
  Object.assign(process.env, owner);
  delete process.env.ANTHROPIC_BASE_URL;
  t.after(() => {
    for (const name of Object.keys(owner)) delete process.env[name];
    Object.assign(process.env, before);
  });
  return owner;
}

test("a provider that quotes the key in an error can't get it to a reply, the log or the disk", async (t) => {
  let fail = FAILURES[0]![1];
  const used = new Set<string>();
  const owner = fakeProviders(t, (key, google) => {
    used.add(key);
    return fail(`${SAID} ${key}`, google);
  });
  // What the process itself prints is in the container's log as well.
  const printed: string[] = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    t.mock.method(console, level, (...args: unknown[]) => printed.push(inspect(args)));
  }
  const own = { ANTHROPIC_API_KEY: anthropicKey("bob"), GEMINI_API_KEY: geminiKey("bob") };
  const secrets = new RegExp([SAID, ...Object.values(owner), ...Object.values(own)].join("|"));
  const date = isoDate(new Date());

  for (const [name, failure, told] of FAILURES) {
    fail = failure;
    for (const env of Object.keys(own) as (keyof typeof own)[]) {
      // Anthropic's client waits and tries again, and its error never has the reason.
      if (name === "a dropped connection" && env === "ANTHROPIC_API_KEY") continue;
      const where = `${name} from ${env}`;
      logs = [];
      used.clear();
      service.people.set(BOB, [{ env, key: own[env] }]);
      const { as, deps, dir } = await start({ adapters: {}, env: { [env]: owner[env] } });
      clock += MINUTE;
      const replies = [];
      for (const email of [BOB, ALICE]) {
        for (const [url, body] of [
          ["/api/plan", { date }],
          ["/api/dining", { menuText: "Grilled salmon" }],
          ["/api/dining", { menuImage: IMAGE }],
        ] as const) {
          const res = await as(email, "POST", url, body);
          assert.ok(res.status === 400 || res.status === 500, `${where}: ${res.text}`);
          replies.push(res.text);
          if (email === BOB) assert.match(res.json.error, told, where);
          else assert.doesNotMatch(res.json.error, /your (own|key)/i, where);
          // The page links to the profile exactly when the message sends them there.
          assert.equal(res.json.inProfile, /AI profile/.test(res.json.error) || undefined, where);
        }
        replies.push((await as(email, "GET", "/api/models")).text);
      }
      const evening = () => new Date(2026, 11, 1, 21);
      const stop = startScheduler({ ...deps, publicDir: "", now: evening }, 1000);
      await until(() => logs.filter((m) => /^plan for .* failed/.test(m)).length === 2);
      stop();

      assert.deepEqual(used, new Set([own[env], owner[env]]), `${where}: both were quoted`);
      assert.doesNotMatch(replies.join("\n"), secrets, where);
      assert.doesNotMatch([...logs, ...printed].join("\n"), secrets, where);
      const backend = env === "GEMINI_API_KEY" ? "gemini-api-3.8-flash" : "claude-api-sonnet-5-5";
      const failed = logs.filter((m) => /^error|failed: /.test(m));
      const status = /^\d+/.exec(name);
      for (const line of failed) {
        // A pause answers without a call, so without a status.
        const brief = `${backend}: [a-z_]+${status ? `( ${status[0]})?` : ""}`;
        assert.match(line, new RegExp(`^(error|plan for \\S+ failed): ${brief}$`));
      }
      if (status) assert.ok(failed.some((line) => line.endsWith(` ${status[0]}`)));
      const files = filesIn(dir);
      assert.equal(files.filter((f) => f.name === "usage.db").length, 2, where);
      for (const file of files) assert.doesNotMatch(file.text, secrets, `${where}: ${file.name}`);
    }
  }
});

test("each failure gets a sentence that fits, and its status in the log", async (t) => {
  const anthropic = (status: number, type: string, message: string, details?: object) =>
    Response.json(
      { type: "error", error: { type, message, details } },
      { status, headers: { "x-should-retry": "false" } },
    );
  const cutOff = (type: string, message: string) =>
    stream(`event: error\ndata: ${JSON.stringify({ type: "error", error: { type, message } })}`);
  const google = (status: number, message: string) =>
    Response.json({ error: { code: status, message } }, { status });
  const [own, gemini] = ["Your Anthropic key", "Your Google Gemini key"];
  const BILLING =
    "has no credit left, has reached its spending limit or has a payment problem. Check the billing with the provider, or connect another AI in your AI profile.";
  const NO_MODEL =
    "can't use the coach's model. Check the key's access with the provider, or connect another AI in your AI profile.";
  const PHOTO =
    "The menu photo could not be read. It may be a corrupt image, too large or an unsupported type. Try another photo, or paste the menu text.";
  const CAPPED = "You have reached your API usage limits: access resumes next month";
  const cases: [string, () => Response, string, string | null][] = [
    [
      "402",
      () => anthropic(402, "billing_error", "Payment failed"),
      `${own} ${BILLING}`,
      "no_credit 402",
    ],
    ["cut off", () => cutOff("billing_error", "Payment failed"), `${own} ${BILLING}`, "no_credit"],
    [
      "cut off, by its wording",
      () => cutOff("invalid_request_error", "Your credit balance is too low"),
      `${own} ${BILLING}`,
      "no_credit",
    ],
    [
      "spending cap",
      () =>
        anthropic(429, "rate_limit_error", CAPPED, { error_code: "enforced_spend_limit_reached" }),
      `${own} ${BILLING} The coach tries it again in about 15 minutes.`,
      "no_credit 429",
    ],
    [
      "404",
      () => anthropic(404, "not_found_error", "model: x"),
      `${own} ${NO_MODEL}`,
      "no_model 404",
    ],
    ["404", () => google(404, "models/x is not found"), `${gemini} ${NO_MODEL}`, "no_model 404"],
    [
      "an ordinary limit",
      () =>
        google(429, "You exceeded your current quota, please check your plan and billing details."),
      `${gemini} has reached its limit or run out of credit. Try again in about 15 minutes, or connect another AI in your AI profile.`,
      "rate_limit 429",
    ],
    ["a photo", () => google(400, "Provided image is not valid."), PHOTO, null],
    ["a photo", () => google(400, "Unable to process input image. Please retry"), PHOTO, null],
  ];
  let reply = cases[0]![1];
  let asked = 0;
  fakeProviders(t, () => {
    asked++;
    return reply();
  });
  for (const [name, response, told, logged] of cases) {
    reply = response;
    const env = told.startsWith(own) ? "ANTHROPIC_API_KEY" : "GEMINI_API_KEY";
    const backend = told.startsWith(own) ? "claude-api-sonnet-5-5" : "gemini-api-3.8-flash";
    service.people.set(BOB, [
      { env, key: env[0] === "A" ? anthropicKey("bob") : geminiKey("bob") },
    ]);
    const { as } = await start({ adapters: {} });
    clock += MINUTE;
    logs = [];
    const menu = logged ? { menuText: "Grilled salmon" } : { menuImage: IMAGE };
    const res = await as(BOB, "POST", "/api/dining", menu);
    assert.equal(res.json.error, told, name);
    assert.equal(res.status, logged ? 500 : 400, name);
    assert.equal(res.json.inProfile, logged ? true : undefined, name);
    const errors = () => logs.filter((line) => line.startsWith("error"));
    assert.deepEqual(errors(), logged ? [`error: ${backend}: ${logged}`] : [], name);
    if (!logged?.endsWith("429")) continue;
    // While it's paused nothing is asked, and the person reads the same.
    asked = 0;
    const again = await as(BOB, "POST", "/api/dining", menu);
    assert.equal(again.json.error, told, name);
    assert.equal(asked, 0);
    assert.equal(errors()[1], `error: ${backend}: ${logged.split(" ")[0]}`);
  }

  // On the server's own keys, whoever runs it is the one to look.
  const { as } = await start({ adapters: {} });
  for (const [response, told] of [
    [
      () => anthropic(401, "authentication_error", "invalid x-api-key"),
      /"npm start -- ask hello"\.$/,
    ],
    [
      () => anthropic(404, "not_found_error", "model: x"),
      /check the model in config\/connections\.yaml\.$/,
    ],
  ] as const) {
    reply = response;
    const res = await as(ALICE, "POST", "/api/dining", { menuText: "Grilled salmon" });
    assert.match(res.json.error, told);
    assert.equal(res.json.inProfile, undefined);
  }
});

/** A data folder in which an earlier version saved what a provider said, in everyone's usage.db. */
async function withOldPauses() {
  const { dir, idOf } = await start();
  const reason = `Limit reached: HTTP 429: ${SAID} ${OWNER_KEY} ${anthropicKey("bob")}`;
  const files = [[], ["users", idOf(ALICE)], ["users", idOf(BOB)]].map((folder) =>
    path.join(dir, ...folder, "usage.db"),
  );
  for (const file of files) {
    const ledger = new UsageLedger(file);
    // The second leaves some of the first in the file.
    for (const text of [reason.repeat(3), reason]) {
      ledger.setCooldown("claude-api", Date.now() + 60 * MINUTE, text);
      ledger.setCooldown("gone-from-the-config", 1, text);
      ledger.setModelCooldown("claude-api-sonnet-5-5", Date.now() + 60 * MINUTE, text);
    }
    ledger.close();
  }
  const left = () => files.filter((file) => readFileSync(file, "latin1").includes(SAID));
  assert.deepEqual(left(), files);
  return { dir, files, left };
}

test("text saved with a pause by an earlier version is cleared as the coach starts", async () => {
  const { dir, left } = await withOldPauses();
  // Nobody has asked for anything, and neither of them has a key of their own.
  const { plan } = await start({ dir, people: [] });
  assert.deepEqual(left(), []);
  service.people.set(BOB, [{ env: "ANTHROPIC_API_KEY", key: anthropicKey("bob") }]);
  for (const email of [ALICE, BOB]) {
    const planned = await plan(email);
    assert.equal(planned.status, 200, `nobody is held up by it: ${planned.text}`);
  }
});

test("a usage.db that can't be written keeps its old pauses for later and stops nothing", async () => {
  const { dir, files, left } = await withOldPauses();
  const others = files.map((file) => {
    const other = new DatabaseSync(file);
    other.exec("BEGIN IMMEDIATE");
    return other;
  });
  service.people.set(BOB, [{ env: "ANTHROPIC_API_KEY", key: anthropicKey("bob") }]);
  const { as, plan } = await start({ dir, people: [] });
  for (const url of ["/api/auth/session", "/api/models", "/api/dining"]) {
    const res = await as(BOB, "GET", url);
    assert.equal(res.status, 200, `${url}: ${res.text}`);
  }
  assert.deepEqual(left(), files);
  for (const other of others) other.close();

  // The next question finishes the job, text and all.
  for (const email of [ALICE, BOB]) assert.equal((await plan(email)).status, 200);
  assert.deepEqual(left(), [files[1]]);
  await start({ dir, people: [] });
  assert.deepEqual(left(), []);
});

test("clearing old pauses picks up where it was cut short", async (t) => {
  const exec = DatabaseSync.prototype.exec;
  for (const step of ["VACUUM", "DELETE", "COMMIT"]) {
    const { dir, files, left } = await withOldPauses();
    let cut = 0;
    const mocked = t.mock.method(
      DatabaseSync.prototype,
      "exec",
      function (this: DatabaseSync, sql: string) {
        if (sql.includes(step)) {
          cut++;
          throw new Error("cut short");
        }
        exec.call(this, sql);
      },
    );
    await start({ dir, people: [] });
    mocked.mock.restore();
    assert.ok(cut >= files.length, step);
    assert.deepEqual(left(), files, step);
    await start({ dir, people: [] });
    assert.deepEqual(left(), [], step);
  }
});

test("a pause goes with the key that hit its limit, and says when to try again", async () => {
  const { as, plan, dir, idOf } = await start();
  const connect = (name: string) =>
    service.people.set(BOB, [{ env: "GEMINI_API_KEY", key: geminiKey(name) }]);
  const PAUSED =
    /^Your Google Gemini key has reached its limit or run out of credit\. Try again in about (19|20) minutes, or connect another AI in your AI profile\.$/;
  connect("empty");
  limited = [geminiKey("empty")];
  assert.match((await plan(BOB)).json.error, PAUSED);

  // While it lasts, nothing calls the provider, and every route says the same.
  calls = [];
  const restarted = await start({ dir, people: [] });
  for (const request of [as, restarted.as]) {
    for (const [url, body] of [
      ["/api/plan", { date: isoDate(new Date()) }],
      ["/api/dining", { menuText: "Grilled salmon" }],
      ["/api/dining", { menuImage: IMAGE }],
    ] as const) {
      const res = await request(BOB, "POST", url, body);
      assert.equal(res.status, 500);
      assert.match(res.json.error, PAUSED, url);
      assert.equal(res.json.inProfile, true);
    }
  }
  assert.equal(calls.length, 0);

  connect("new");
  clock = MINUTE;
  const planned = await restarted.plan(BOB);
  assert.equal(planned.status, 200, planned.text);
  assert.deepEqual(new Set(calls.map((c) => c.key)), new Set([geminiKey("new")]));
  const usage = readFileSync(path.join(dir, "users", idOf(BOB), "usage.db"), "latin1");
  assert.ok(!usage.includes(geminiKey("empty")), "only a hash of the key is kept");
});

test("a pause on one model also goes with the key", async () => {
  const dir = mkdtempSync(path.join(tempRoot, "scope-"));
  const configFile = path.join(dir, "connections.yaml");
  writeFileSync(
    configFile,
    `accounts:
  g: { label: G, kind: free, limitScope: model }
backends:
  - { id: big, account: g, adapter: gemini, model: big, apiKeyEnv: GEMINI_API_KEY }
  - { id: small, account: g, adapter: gemini, model: small, apiKeyEnv: GEMINI_API_KEY }
`,
  );
  const tried: string[] = [];
  const app = new App({
    configFile,
    dataDir: dir,
    env: {},
    adapters: {
      gemini: async function* (backend) {
        tried.push(`${backend.id} ${backend.apiKey}`);
        if (backend.id === "big" && backend.apiKey === geminiKey("old")) {
          throw new BackendError("rate_limit", "No quota", 20 * MINUTE);
        }
        yield { type: "text", text: "hi" };
      },
    },
  });
  opened.push(() => app.close());
  const ask = async (name: string) => {
    tried.length = 0;
    const own = app.forPerson("bob", [{ env: "GEMINI_API_KEY", key: geminiKey(name) }])!;
    for await (const event of own.ask("hello")) assert.ok(event);
    return tried.map((t) => t.split(" ")[0]);
  };
  assert.deepEqual(await ask("old"), ["big", "small"]);
  assert.deepEqual(await ask("old"), ["small"], "only the model that hit it is paused");
  assert.deepEqual(await ask("new"), ["big"]);
});

test("profiles can't be turned on without a verified sign-in", () => {
  const auth = new AuthStore(":memory:");
  const profiles = new AiProfiles({ url: service.url, token: "t", page: null });
  const app = { status: async () => [] };
  const asker = { ask: answer as never };
  assert.throws(
    () => createServer({ app, auth, profiles, asker, publicDir: "" }),
    /AI profiles require Cloudflare Access/,
  );
});

/**
 * Runs `main.ts plan` for real behind Access, where only Alice is on the owner's AI list. The model
 * host is on this computer, so the test sees whose key it gets.
 */
async function runPlan(
  people: string[],
  options: {
    env?: Record<string, string>;
    args?: string[];
    /** Answers instead of a plan. */
    fail?: (res: http.ServerResponse, key: string) => void;
    /** Also leaves single-user data in the folder, as from before accounts. */
    legacy?: boolean;
  } = {},
) {
  const keys: string[] = [];
  const host = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      const key = req.headers.authorization?.replace("Bearer ", "") ?? "";
      keys.push(key);
      if (options.fail) return options.fail(res, key);
      const value = body.includes("strength and conditioning coach") ? WORKOUT : meals(2200, 140);
      const delta = { content: JSON.stringify(value) };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((resolve) => host.listen(0, "127.0.0.1", resolve));
  const dir = mkdtempSync(path.join(tempRoot, "cli-"));
  const config = path.join(dir, "connections.yaml");
  writeFileSync(
    config,
    `accounts:
  a: { label: A, kind: api }
backends:
  - { id: b, account: a, adapter: openai, model: m, apiKeyEnv: ANTHROPIC_API_KEY,
      baseUrl: "http://127.0.0.1:${(host.address() as AddressInfo).port}" }
`,
  );
  const auth = new AuthStore(dir);
  for (const email of people) {
    auth.storeFor(auth.accountForEmail(email).id).saveProfile(profile());
  }
  if (options.legacy) new Store(dir).saveProfile(profile());
  try {
    const run = await promisify(execFile)(
      process.execPath,
      [path.join(ROOT, "src", "main.ts"), "plan", ...(options.args ?? [])],
      {
        env: {
          ...process.env,
          ...ACCESS_ENV,
          ALLOWED_EMAILS: `${ALICE},${BOB},carol@example.com`,
          APP_CONFIG: config,
          APP_DATA_DIR: dir,
          ANTHROPIC_API_KEY: OWNER_KEY,
          AI_PROFILE_URL: "",
          AI_PROFILE_TOKEN: "",
          ...options.env,
        },
        timeout: 20_000,
      },
    ).then(
      (done) => ({ code: 0, ...done }),
      (error: { code: number; stdout: string; stderr: string }) => error,
    );
    const { code, stdout, stderr } = run;
    return { code, stdout, stderr, keys: new Set(keys), dir };
  } finally {
    host.close();
  }
}

test("`plan` on the command line also uses each person's own AI", async () => {
  const env = { AI_PROFILE_URL: service.url, AI_PROFILE_TOKEN: PROFILE_TOKEN };
  service.people.set(BOB, [{ env: "ANTHROPIC_API_KEY", key: anthropicKey("bob") }]);
  const people = [BOB, "carol@example.com", "removed@example.com"];
  const run = await runPlan(people, { env, legacy: true });
  assert.equal(run.code, 1, "Carol has no AI, so the command must not report success");
  assert.match(run.stdout, /Push day/, run.stderr);
  assert.match(run.stderr, /^carol@example\.com: Your AI profile has no AI the coach can use/m);
  assert.doesNotMatch(run.stderr, /removed@|legacy/);
  assert.deepEqual(run.keys, new Set([anthropicKey("bob")]));
});

test("`plan` follows the lists behind Access when there are no AI profiles", async () => {
  // With neither setting, then with the address but no token.
  for (const url of ["", service.url]) {
    const env = { AI_PROFILE_URL: url };
    const run = await runPlan([ALICE, BOB, "removed@example.com"], { env, legacy: true });
    assert.equal(run.code, 1, run.stdout);
    assert.equal(run.stdout.match(/^Written by/gm)?.length, 1, "only Alice gets a plan");
    assert.match(run.stdout, /^User: alice@example\.com$/m);
    assert.match(run.stderr, /^bob@example\.com: This server's AI isn't switched on for you/m);
    assert.doesNotMatch(run.stdout + run.stderr, /removed@|legacy/);
  }
  const named = await runPlan([BOB], { args: ["--user", BOB] });
  assert.equal(named.code, 1);
  assert.match(named.stderr, /This server's AI isn't switched on for you/);
  assert.equal(named.keys.size, 0, "the owner's key isn't used for Bob by name either");
  const single = await runPlan([], { legacy: true });
  assert.match(single.stderr, /^No profile yet/m);
  assert.equal(single.keys.size, 0);
});

test("`plan` on the command line doesn't print or store what a provider says", async () => {
  for (const status of [403, 429]) {
    const run = await runPlan([ALICE], {
      fail: (res, key) => res.writeHead(status).end(`${SAID} ${key}`),
    });
    assert.equal(run.code, 1);
    assert.deepEqual(run.keys, new Set([OWNER_KEY]));
    assert.match(run.stderr, /^alice@example\.com: A .+ \(b: [a-z_]+ \d{3}\)$/m);
    for (const text of [run.stdout, run.stderr, ...filesIn(run.dir).map((f) => f.text)]) {
      assert.ok(!text.includes(OWNER_KEY) && !text.includes(SAID), `${status}: ${run.stderr}`);
    }
  }
});

class El {
  textContent = "";
  className = "";
  value = "";
  hidden = false;
  disabled = false;
  attrs: Record<string, string> = {};
  childNodes: El[] = [];
  listeners: Record<string, (event?: unknown) => unknown> = {};
  classList = { toggle() {} };
  setAttribute(name: string, value: string) {
    this.attrs[name] = value;
  }
  addEventListener(name: string, listener: () => unknown) {
    this.listeners[name] = listener;
  }
  append(child: El) {
    this.childNodes.push(child);
  }
  /** No sections: the profile form saves as one page here. */
  querySelectorAll() {
    return [];
  }
  replaceChildren(...nodes: El[]) {
    this.childNodes = nodes;
    this.textContent = "";
  }
  get text(): string {
    return this.textContent + this.childNodes.map((n) => n.text).join("");
  }
  /** Where its link goes, if it has one. */
  get link(): string | undefined {
    return this.childNodes.find((n) => n.attrs.href)?.attrs.href;
  }
}

/** An element whose form controls exist as soon as the page asks for one. */
const element = (): El =>
  new Proxy(new El(), {
    get(el, name) {
      if (typeof name === "string" && !(name in el)) Object.assign(el, { [name]: element() });
      return Reflect.get(el, name, el);
    },
  });

/** The shipped page, really started, in front of a server as one person. */
async function openPage(as: Awaited<ReturnType<typeof start>>["as"], email: string) {
  const els = new Map<string, El>();
  const find = (selector: string) => {
    if (!els.has(selector)) els.set(selector, element());
    return els.get(selector)!;
  };
  const page = Object.assign(new El(), {
    querySelector: find,
    querySelectorAll: () => [],
    createElement: () => new El(),
    createTextNode: (text: string) => Object.assign(new El(), { textContent: text }),
  });
  const requests: string[] = [];
  let waiting = 0;
  const context = vm.createContext({
    URL,
    Node: El,
    window: { location: { protocol: "http:" }, scrollTo() {} },
    document: page,
    localStorage: { getItem: () => null },
    setInterval: () => 1,
    clearInterval() {},
    fetch: async (url: string, { method, body }: { method: string; body?: string }) => {
      requests.push(`${method} ${url}`);
      waiting++;
      try {
        const { status, json } = await as(email, method, url, body ? JSON.parse(body) : undefined);
        return Response.json(json, { status });
      } finally {
        waiting--;
      }
    },
  });
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  // The parts of the page that don't mention AI aren't drawn, and the form is filled in.
  const parts = "Workout,Meals,CheckIn,Weight,History,Shopping,Travel,Dining".split(",");
  vm.runInContext(
    `${parts.map((part) => `render${part} = () => {};`).join("")} fillProfile = () => {};
    readProfile = () => (${JSON.stringify(profile())});`,
    context,
  );
  /** Runs something the page does and waits for every request that follows from it. */
  const run = async (action: () => unknown) => {
    await action();
    let quiet = 0;
    while (quiet < 5) {
      await new Promise((r) => setTimeout(r, 1));
      quiet = waiting ? 0 : quiet + 1;
    }
  };
  await run(() => (context as { start(): Promise<void> }).start());
  return {
    requests,
    status: find("#plan-status"),
    models: find("#models-line"),
    build: () => run(() => find("#build-plan").listeners.click!()),
    save: () =>
      run(() =>
        find("#profile-form").listeners.submit!({ preventDefault() {}, submitter: { hidden: 0 } }),
      ),
    /** Leaves the tab and comes back. */
    comeBack: () =>
      run(() => {
        Object.assign(page, { hidden: true });
        page.listeners.visibilitychange!();
        Object.assign(page, { hidden: false });
        return page.listeners.visibilitychange!();
      }),
    show: (day: "today" | "tomorrow") =>
      vm.runInContext(`selectedDay = "${day}"; renderDashboard();`, context),
  };
}

test("the page says whose AI it is, why there is none, and when the profile is unreachable", async () => {
  const { as } = await start();
  const none = await openPage(as, BOB);
  assert.match(none.status.text, /^No plan yet\. Your AI profile has no AI.*Open your AI profile$/);
  assert.match(none.models.text, /has no AI the coach can use.*Open your AI profile$/);
  assert.equal(none.models.link, PAGE);

  const server = await openPage(as, ALICE);
  assert.match(server.status.text, /One is built automatically/);
  assert.equal(server.models.text, "Models: Claude API");
  assert.equal(server.models.link, undefined);

  service.broken = failing(503);
  clock = 20 * MINUTE;
  const outage = await openPage(as, ALICE);
  assert.match(outage.status.text, /^No plan yet\. Your AI profile can't be reached.*minutes\.$/);
  assert.match(outage.models.text, OUTAGE);
  assert.equal(outage.models.link, undefined);
});

test("someone new without an AI gets a link to their profile as soon as they save the form", async () => {
  const { as } = await start({ people: [] });
  const page = await openPage(as, BOB);
  assert.ok(!page.requests.includes("GET /api/models"));
  await page.save();
  const asked = page.requests.filter((r) => /models|plan/.test(r)).slice(0, 2);
  assert.deepEqual(asked, ["GET /api/models", "POST /api/plan"], "a first plan takes minutes");
  assert.match(page.status.text, /^Couldn't build the plan: Your AI profile has no AI/);
  assert.equal(page.status.className, "error");
  assert.equal(page.status.link, PAGE);
  assert.match(page.models.text, NO_AI);
  assert.equal(page.models.link, PAGE);

  // The same for someone new whose key doesn't work: the reason stays, with the link.
  service.people.set(ALICE, [{ env: "GEMINI_API_KEY", key: geminiKey("alice") }]);
  refused = ["gemini-api-3.8-flash"];
  const other = await openPage(as, ALICE);
  await other.save();
  assert.match(other.status.text, /^Couldn't build the plan: Google Gemini refused your key\./);
  assert.equal(other.status.link, PAGE);
  assert.match(other.models.text, /^Your own AI: Google Gemini\./);
});

test("the page checks whose AI it is on every return to the tab, and after a build", async () => {
  const { as } = await start();
  const key = (name: string) => [{ env: "GEMINI_API_KEY", key: geminiKey(name) }];
  service.people.set(BOB, key("bob"));
  const page = await openPage(as, BOB);
  const OWN = "Your own AI: Google Gemini. Change it in your AI profile";
  assert.equal(page.models.text, OWN);
  assert.equal(page.models.link, PAGE);

  service.people.delete(BOB);
  clock = MINUTE;
  await page.comeBack();
  assert.match(page.models.text, NO_AI, "they disconnected it");
  assert.match(page.status.text, /^No plan yet\. Your AI profile has no AI/);

  // A failure for want of an AI is out of date once there is one.
  await page.build();
  assert.match(page.status.text, /^Couldn't build the plan: Your AI profile has no AI/);
  service.people.set(BOB, key("bob"));
  clock += 5000;
  await page.comeBack();
  assert.equal(page.models.text, OWN);
  assert.match(page.status.text, /^No plan yet\. One is built automatically.*build it now\.$/);
  assert.equal(page.status.className, "muted");

  // Connected on another device, so the first this page knows of it is that the build works.
  service.people.delete(BOB);
  clock += MINUTE;
  await page.comeBack();
  assert.match(page.models.text, NO_AI);
  service.people.set(BOB, key("bob"));
  clock += 5000;
  page.show("today");
  await page.build();
  assert.match(page.status.text, /^Planned /);
  assert.equal(page.models.text, OWN);
  page.show("tomorrow");
  assert.match(page.status.text, /^No plan yet\. One is built automatically/);

  // And the other way round, from a build that fails.
  service.people.delete(BOB);
  clock += MINUTE;
  await page.build();
  assert.match(page.status.text, /^Couldn't build the plan: Your AI profile has no AI/);
  assert.match(page.models.text, NO_AI);
});

test("a build that fails for another reason stays on the page when there's an AI again", async () => {
  const { as } = await start();
  refused = ["gemini-api-3.8-flash"];
  for (const before of ["no AI", "an outage"]) {
    clock += 20 * MINUTE;
    service.people.clear();
    service.broken = before === "an outage" ? failing(503) : null;
    const page = await openPage(as, BOB);
    assert.match(page.status.text, before === "no AI" ? NO_AI : OUTAGE);

    // Put right in another window, so this page learns of it from the build.
    service.broken = null;
    service.people.set(BOB, [{ env: "GEMINI_API_KEY", key: geminiKey("bob") }]);
    clock += 20 * MINUTE;
    await page.build();
    assert.match(page.models.text, /^Your own AI: Google Gemini\./, before);
    assert.match(page.status.text, /^Couldn't build the plan: Google Gemini refused your key\./);
    assert.equal(page.status.link, PAGE);
    await page.comeBack();
    assert.match(page.status.text, /^Couldn't build the plan: Google Gemini refused your key\./);
  }
});
