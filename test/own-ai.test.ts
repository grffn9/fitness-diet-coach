import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { promisify } from "node:util";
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
import { isoDate } from "../src/training.ts";
import {
  anthropicKey,
  failing,
  fakeProfileService,
  geminiKey,
  PROFILE_TOKEN,
} from "./fake-profiles.ts";
import { meals, profile, WORKOUT } from "./helpers.ts";

// Alice is on the owner's AI list and Bob isn't.
const ALICE = "alice@example.com";
const BOB = "bob@example.com";
const OWNER_KEY = anthropicKey("owner");
const PAGE = "https://portal.example.com/profile";
const NO_AI = /Connect Anthropic or Google Gemini there/;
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
const answer: Adapter = async function* (backend, input) {
  calls.push({ backend: backend.id, key: backend.apiKey });
  if (refused.includes(backend.id)) throw new BackendError("auth", "That key was refused");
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

/** A server with its own data folder, on the shipped connections file and the owner's one key. */
async function start() {
  const dir = mkdtempSync(path.join(tempRoot, "data-"));
  const auth = new AuthStore(dir);
  const app = new App({
    configFile: path.join(ROOT, "config", "connections.yaml"),
    dataDir: dir,
    env: { ANTHROPIC_API_KEY: OWNER_KEY },
    adapters: { anthropic: answer, gemini: answer, openai: answer },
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
  for (const email of [ALICE, BOB]) {
    const saved = await as(email, "PUT", "/api/profile", profile({ medicalNotes: "PRIVATE_NOTE" }));
    assert.equal(saved.status, 200);
  }
  const idOf = (email: string) => auth.findUser(email)!.id;
  return { dir, auth, deps, as, plan, idOf };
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
  assert.match((await plan(ALICE)).json.error, /That key was refused/);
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
  const key = `sk-${"bob-fake-".repeat(4)}`;
  service.people.set(BOB, [{ env: "OPENAI_API_KEY", key }]);
  assert.match((await plan(BOB)).json.error, NO_AI);
  assert.equal(calls.length, 0);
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
  const until = async (done: () => boolean) => {
    const deadline = performance.now() + 10_000;
    while (!done()) {
      assert.ok(performance.now() < deadline, `gave up waiting:\n${logs.join("\n")}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  };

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
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) =>
    f.isFile(),
  );
  assert.ok(files.some((f) => f.name === "usage.db"));
  for (const file of files) {
    const text = readFileSync(path.join(file.parentPath, file.name), "latin1");
    assert.doesNotMatch(text, secrets, file.name);
  }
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

test("`plan` on the command line also uses each person's own AI", async () => {
  // A model host on this computer, so a real run of main.ts can be watched from outside.
  const authorized: (string | undefined)[] = [];
  const host = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      authorized.push(req.headers.authorization);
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
  for (const email of [BOB, "carol@example.com", "removed@example.com"]) {
    auth.storeFor(auth.accountForEmail(email).id).saveProfile(profile());
  }
  service.people.set(BOB, [{ env: "ANTHROPIC_API_KEY", key: anthropicKey("bob") }]);
  try {
    const run = await promisify(execFile)(
      process.execPath,
      [path.join(ROOT, "src", "main.ts"), "plan"],
      {
        env: {
          ...process.env,
          ...ACCESS_ENV,
          ALLOWED_EMAILS: `${BOB},carol@example.com`,
          APP_CONFIG: config,
          APP_DATA_DIR: dir,
          ANTHROPIC_API_KEY: OWNER_KEY,
          AI_PROFILE_URL: service.url,
          AI_PROFILE_TOKEN: PROFILE_TOKEN,
        },
        timeout: 20_000,
      },
    ).then(
      () => assert.fail("Carol has no AI, so the command must not report success"),
      (error: { code: number; stdout: string; stderr: string }) => error,
    );
    assert.equal(run.code, 1);
    assert.match(run.stdout, /Push day/, run.stderr);
    assert.match(run.stderr, /^carol@example\.com: Your AI profile has no AI the coach can use/m);
    assert.doesNotMatch(run.stderr, /removed@/);
    assert.deepEqual(new Set(authorized), new Set([`Bearer ${anthropicKey("bob")}`]));
  } finally {
    host.close();
  }
});

/** The shipped page script with stand-ins for the parts of the dashboard that mention AI. */
function page(respond: (url: string) => { status: number; body: unknown }) {
  class El {
    textContent = "";
    className = "";
    attrs: Record<string, string> = {};
    childNodes: El[] = [];
    setAttribute(name: string, value: string) {
      this.attrs[name] = value;
    }
    append(child: El) {
      this.childNodes.push(child);
    }
    replaceChildren(...nodes: El[]) {
      this.childNodes = nodes;
    }
    get text(): string {
      return this.textContent + this.childNodes.map((n) => n.text).join("");
    }
  }
  const els = { "#plan-status": new El(), "#models-line": new El() } as Record<string, El>;
  const context = vm.createContext({
    URL,
    Node: El,
    window: { location: { protocol: "http:" } },
    document: {
      querySelector: (selector: string) => els[selector],
      createElement: () => new El(),
      createTextNode: (text: string) => Object.assign(new El(), { textContent: text }),
    },
    localStorage: { getItem: () => null },
    fetch: async (url: string) => {
      const { status, body } = respond(url);
      return Response.json(body, { status });
    },
  });
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  vm.runInContext(
    `loadInitialView = async () => {
      state = { today: "2026-12-01", plans: {}, profile: { planMode: "evening", planTime: "20:00" } };
      renderPlanStatus();
      await loadModels();
    };`,
    context,
  );
  const client = context as { initializeSession(): Promise<void>; loadModels(): Promise<void> };
  const link = () => els["#models-line"]!.childNodes.find((n) => n.attrs.href)?.attrs.href;
  return {
    client,
    status: () => els["#plan-status"]!.text,
    models: () => els["#models-line"]!.text,
    link,
  };
}

test("the page says whose AI it is, why there is none, and when the profile is unreachable", async () => {
  const { as } = await start();
  const load = async (email: string) => {
    const replies = new Map<string, { status: number; body: unknown }>();
    const refresh = async () => {
      for (const url of ["/api/auth/session", "/api/models"]) {
        const { status, json } = await as(email, "GET", url);
        replies.set(url, { status, body: json });
      }
    };
    await refresh();
    const view = page((url) => replies.get(url)!);
    await view.client.initializeSession();
    return { ...view, refresh };
  };

  const none = await load(BOB);
  assert.match(none.status(), /^No plan yet\. Your AI profile has no AI.*Open your AI profile$/);
  assert.match(none.models(), /has no AI the coach can use.*Open your AI profile$/);
  assert.equal(none.link(), PAGE);

  // Coming back after connecting one.
  service.people.set(BOB, [{ env: "GEMINI_API_KEY", key: geminiKey("bob") }]);
  clock = 5000;
  await none.refresh();
  await none.client.loadModels();
  assert.match(none.status(), /One is built automatically each evening.*build it now\.$/);
  assert.equal(none.models(), "Your own AI: Google Gemini. Change it in your AI profile");
  assert.equal(none.link(), PAGE);

  const server = await load(ALICE);
  assert.match(server.status(), /One is built automatically/);
  assert.equal(server.models(), "Models: Claude API");
  assert.equal(server.link(), undefined);

  service.broken = failing(503);
  clock = 20 * MINUTE;
  const outage = await load(ALICE);
  assert.match(outage.status(), /^No plan yet\. Your AI profile can't be reached.*minutes\.$/);
  assert.match(outage.models(), OUTAGE);
  assert.equal(outage.link(), undefined);
});
