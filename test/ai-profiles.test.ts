import assert from "node:assert/strict";
import { after, beforeEach, test } from "node:test";
import { inspect } from "node:util";
import { AiProfiles, ProfileUnreachableError, takeAiProfileSettings } from "../src/ai-profiles.ts";
import {
  anthropicKey,
  failing,
  fakeProfileService,
  geminiKey,
  plansToken,
  PROFILE_TOKEN,
} from "./fake-profiles.ts";

const EMAIL = "alice@example.com";
const KEYS = [
  { env: "GEMINI_API_KEY", key: geminiKey("alice") },
  { env: "ANTHROPIC_API_KEY", key: anthropicKey("alice") },
];
const SECOND = 1000;
const MINUTE = 60 * SECOND;

const service = await fakeProfileService();
after(() => service.close());

let clock = 0;
let logs: string[] = [];
const client = (url = service.url) =>
  new AiProfiles(
    { url, token: PROFILE_TOKEN, page: null },
    { now: () => clock, log: (m) => logs.push(m) },
  );

beforeEach(() => {
  service.people.clear();
  service.people.set(EMAIL, KEYS);
  service.requests.length = 0;
  service.broken = null;
  clock = 0;
  logs = [];
});

test("profiles are on only with both the address and the token", () => {
  const url = "http://ai-profiles:8091";
  assert.equal(takeAiProfileSettings({}), null);
  assert.equal(takeAiProfileSettings({ AI_PROFILE_URL: url, AI_PROFILE_TOKEN: " " }), null);
  assert.equal(takeAiProfileSettings({ AI_PROFILE_URL: "", AI_PROFILE_TOKEN: "t" }), null);
  assert.deepEqual(takeAiProfileSettings({ AI_PROFILE_URL: url, AI_PROFILE_TOKEN: " t " }), {
    url,
    token: "t",
    page: null,
  });
  assert.throws(
    () => takeAiProfileSettings({ AI_PROFILE_URL: "ai-profiles:8091", AI_PROFILE_TOKEN: "t" }),
    /AI_PROFILE_URL must be/,
  );
});

test("the token leaves the environment, so no model CLI inherits it", () => {
  for (const AI_PROFILE_URL of ["http://ai-profiles:8091", "", "not an address"]) {
    const env: Record<string, string | undefined> = { AI_PROFILE_URL, AI_PROFILE_TOKEN: "t" };
    try {
      takeAiProfileSettings(env);
    } catch {
      // A bad address is an error, but the token still has to go.
    }
    assert.equal("AI_PROFILE_TOKEN" in env, false, AI_PROFILE_URL);
  }
});

test("the profile page is only ever a web address, because it becomes a link", () => {
  const page = (AI_PROFILE_PAGE: string) =>
    takeAiProfileSettings({
      AI_PROFILE_URL: "http://ai-profiles:8091",
      AI_PROFILE_TOKEN: "t",
      AI_PROFILE_PAGE,
    })?.page;
  assert.equal(page("https://portal.example.com/profile"), "https://portal.example.com/profile");
  assert.equal(page("javascript:alert(1)"), null);
  assert.equal(page(""), null);
});

test("it asks with the token, and puts the email in the body and nowhere else", async () => {
  assert.deepEqual(await client(`${service.url}/`).keysFor(EMAIL), KEYS, "first choice first");
  const [request] = service.requests;
  assert.equal(request?.method, "POST");
  assert.equal(request?.url, "/v1/ai");
  assert.equal(request?.headers.authorization, `Bearer ${PROFILE_TOKEN}`);
  assert.deepEqual(JSON.parse(request?.body ?? ""), { email: EMAIL });
  assert.doesNotMatch(JSON.stringify(request?.headers), /alice/);
});

test("providers it doesn't know and malformed entries are left out", async () => {
  const good = { provider: "anthropic", env: "ANTHROPIC_API_KEY", key: anthropicKey("alice") };
  service.broken = (res) =>
    res.end(
      JSON.stringify({
        connections: [
          null,
          "text",
          { provider: "new-provider", env: "NEW_API_KEY", key: "k".repeat(40) },
          { provider: "gemini", env: "PATH", key: geminiKey("alice") },
          { provider: "gemini", env: "GEMINI_API_KEY", key: "line\nbreak" },
          { provider: "gemini", env: "GEMINI_API_KEY" },
          good,
          { ...good, key: anthropicKey("second") },
        ],
      }),
    );
  assert.deepEqual(await client().keysFor(EMAIL), [{ env: good.env, key: good.key }]);
});

test("an answer is used for a minute, and requests at the same time share one", async () => {
  const profiles = client();
  await Promise.all([profiles.keysFor(EMAIL), profiles.keysFor(EMAIL), profiles.keysFor(EMAIL)]);
  clock = MINUTE - 1;
  await profiles.keysFor(EMAIL);
  assert.equal(service.requests.length, 1);

  const changed = [{ env: "ANTHROPIC_API_KEY", key: anthropicKey("changed") }];
  service.people.set(EMAIL, changed);
  clock = MINUTE;
  assert.deepEqual(await profiles.keysFor(EMAIL), changed);
  assert.equal(service.requests.length, 2);
});

test("someone who has just connected an AI isn't kept waiting for a minute", async () => {
  const profiles = client();
  service.people.delete(EMAIL);
  assert.deepEqual(await profiles.keysFor(EMAIL), []);
  service.people.set(EMAIL, KEYS);
  clock = 5 * SECOND;
  assert.deepEqual(await profiles.keysFor(EMAIL), KEYS);
});

test("any failure is an outage, never an empty profile, and the log says why without secrets", async () => {
  const elsewhere = await fakeProfileService();
  const cases: [string, NonNullable<typeof service.broken>, RegExp][] = [
    ["400", failing(400), /HTTP 400/],
    ["401", failing(401), /HTTP 401/],
    ["403", failing(403), /HTTP 403/],
    ["503", failing(503), /HTTP 503/],
    ["204", (res) => res.writeHead(204).end(), /HTTP 204/],
    ["redirect", (res) => res.writeHead(307, { location: elsewhere.url }).end(), /TypeError/],
    ["not JSON", (res) => res.end(`{"connections": ${KEYS[0]?.key}`), /SyntaxError/],
    ["no list", (res) => res.end('{"version":2}'), /not a profile/],
    ["null", (res) => res.end("null"), /not a profile/],
    ["too large", (res) => res.end(`"${"x".repeat(70_000)}"`), /too large/],
    ["hung up", (res) => res.destroy(), /couldn't read an AI profile: \w+$/],
  ];
  for (const [name, broken, why] of cases) {
    service.broken = broken;
    logs = [];
    await assert.rejects(client().keysFor(EMAIL), ProfileUnreachableError, name);
    assert.equal(logs.length, 1, name);
    assert.match(logs[0] ?? "", why, name);
    assert.doesNotMatch(logs[0] ?? "", /fake|alice|AIza|sk-ant/, name);
  }
  assert.equal(elsewhere.requests.length, 0, "a redirect must not be followed");
  elsewhere.close();

  logs = [];
  await assert.rejects(client(elsewhere.url).keysFor(EMAIL), ProfileUnreachableError);
  assert.deepEqual(logs, ["couldn't read an AI profile: ECONNREFUSED"]);
});

test("a token that can't be sent isn't quoted in the log", async () => {
  const token = "bad\ntoken-fake";
  const profiles = new AiProfiles(
    { url: service.url, token, page: null },
    { log: (m) => logs.push(m) },
  );
  await assert.rejects(profiles.keysFor(EMAIL), ProfileUnreachableError);
  assert.deepEqual(logs, ["couldn't read an AI profile: TypeError"]);
  assert.doesNotMatch(inspect(profiles, { depth: 5, showHidden: true }), /token-fake/);
});

test("an outage uses a copy for at most 10 minutes, then says so, then recovers", async () => {
  const profiles = client();
  await profiles.keysFor(EMAIL);
  service.broken = failing(503);
  for (const at of [MINUTE, 5 * MINUTE, 10 * MINUTE]) {
    clock = at;
    assert.deepEqual(await profiles.keysFor(EMAIL), KEYS, `${at / MINUTE} minutes`);
  }
  assert.equal(logs.length, 1, "one line for the outage, not one for every try");

  clock = 10 * MINUTE + 1;
  await assert.rejects(profiles.keysFor(EMAIL), /can't be reached right now/);

  service.broken = null;
  clock += 10 * SECOND;
  assert.deepEqual(await profiles.keysFor(EMAIL), KEYS);
});

test("after a failure it waits 10 seconds, so one page view isn't held up several times", async () => {
  const profiles = client();
  service.broken = failing(503);
  for (const at of [0, 1 * SECOND, 9 * SECOND]) {
    clock = at;
    await assert.rejects(profiles.keysFor(EMAIL), ProfileUnreachableError);
  }
  assert.equal(service.requests.length, 1);
  clock = 10 * SECOND;
  await assert.rejects(profiles.keysFor(EMAIL), ProfileUnreachableError);
  assert.equal(service.requests.length, 2);
});

test("it gives up after 3 seconds in all, even when the reply trickles in", async () => {
  const started = performance.now();
  service.broken = () => {};
  const silent = assert.rejects(client().keysFor(EMAIL), ProfileUnreachableError);
  while (!service.requests.length) await new Promise((r) => setTimeout(r, 5));
  service.broken = (res) => {
    const timer = setInterval(() => res.write(" "), 200);
    res.on("close", () => clearInterval(timer));
  };
  const trickling = assert.rejects(client().keysFor("bob@example.com"), ProfileUnreachableError);
  await Promise.all([silent, trickling]);
  const took = performance.now() - started;
  assert.ok(took > 2_500 && took < 4_500, `took ${Math.round(took)} ms`);
  assert.deepEqual(logs, Array(2).fill("couldn't read an AI profile: TimeoutError"));
});

test("the owner's plans come as a token, and only one shaped like ai-profiles makes them", async () => {
  const plans = { provider: "plans", env: "AI_PLANS_KEY", key: plansToken("owner") };
  service.broken = (res) =>
    res.end(
      JSON.stringify({
        connections: [
          { ...plans, env: "OPENAI_API_KEY" },
          { ...plans, key: "plans.short.abc" },
          { ...plans, key: `${plansToken("owner")}\n` },
          plans,
        ],
      }),
    );
  assert.deepEqual(await client().keysFor(EMAIL), [{ env: "AI_PLANS_KEY", key: plans.key }]);
});
