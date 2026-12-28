import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { ACCESS_HEADER, AccessDenied, AccessVerifier } from "../src/access.ts";
import { ROOT } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { Planner } from "../src/planner.ts";
import { createServer, type ServerDeps } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { meals, scriptedAsker, WORKOUT } from "./helpers.ts";

const EMAIL = "alice@example.com";
const GOOD_TOKEN = "good-token";

/** Takes one made-up token. What makes a real one valid is tested in access.test.ts. */
class OneTokenVerifier extends AccessVerifier {
  override verify(token: string | string[] | undefined): Promise<string> {
    if (token === GOOD_TOKEN) return Promise.resolve(EMAIL);
    return Promise.reject(new AccessDenied("not the token", token !== undefined));
  }
}

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "coach-access-first-"));
const logs: string[] = [];
const { asker } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2200, 140)));
const servers: http.Server[] = [];
let openPort = 0;
let accessPort = 0;

async function listen(deps: Omit<ServerDeps, "app" | "publicDir" | "log">): Promise<number> {
  const server = createServer({
    app: { status: () => Promise.resolve([]) },
    publicDir: path.join(ROOT, "public"),
    log: (m) => logs.push(m),
    ...deps,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/** Sends the path exactly as written, which fetch wouldn't. */
function send(port: number, target: string, headers: Record<string, string> = {}, method = "GET") {
  return new Promise<{ status: number | undefined; type: string | undefined; text: string }>(
    (resolve, reject) => {
      http
        .request({ host: "127.0.0.1", port, path: target, method, headers }, (res) => {
          let text = "";
          res.setEncoding("utf8").on("data", (chunk: string) => (text += chunk));
          res.on("end", () => {
            resolve({ status: res.statusCode, type: res.headers["content-type"], text });
          });
        })
        .on("error", reject)
        .end();
    },
  );
}

before(async () => {
  const store = new Store(":memory:");
  openPort = await listen({ store, planner: new Planner(asker, store) });
  accessPort = await listen({
    auth: new AuthStore(tempRoot),
    access: new OneTokenVerifier({
      issuer: "https://example-team.cloudflareaccess.com",
      audience: "app-audience-tag",
      allowedEmails: new Set([EMAIL]),
      aiEmails: new Set(),
    }),
    asker,
    host: "0.0.0.0",
  });
});
after(() => {
  for (const server of servers) server.close();
  rmSync(tempRoot, { recursive: true, force: true });
});

/** Request targets that aren't an address. */
const BAD_PATHS = ["//", "///", "//?date=x", "http://", "//[", "//a:b/"];

test("a path that isn't an address is a 400, and isn't logged", async () => {
  logs.length = 0;
  for (const target of BAD_PATHS) {
    const res = await send(openPort, target);
    assert.equal(res.status, 400, target);
    assert.deepEqual(JSON.parse(res.text), { error: "That address isn't valid" }, target);
  }
  assert.deepEqual(logs, []);
  assert.equal((await send(openPort, "/")).status, 200);
  assert.equal((await send(openPort, "/no-such-page")).status, 404);
});

test("behind Access a bad path without a token is refused like any other", async () => {
  logs.length = 0;
  const usual = await send(accessPort, "/");
  assert.equal(usual.status, 403);
  for (const target of BAD_PATHS) {
    assert.deepEqual(await send(accessPort, target), usual, target);
  }
  assert.deepEqual(logs, []);
  for (const target of BAD_PATHS) {
    const res = await send(accessPort, target, { [ACCESS_HEADER]: GOOD_TOKEN });
    assert.equal(res.status, 400, target);
  }
  assert.deepEqual(logs, []);
});

test("behind Access only the health check is answered before the token is checked", async () => {
  const evil = { origin: "https://evil.example" };
  const usual = await send(accessPort, "/api/state");
  assert.equal(usual.status, 403);
  assert.match(usual.text, /You can't open this app/);
  for (const headers of [evil, { host: "bad host" }]) {
    assert.deepEqual(await send(accessPort, "/api/state", headers), usual);
    assert.deepEqual(await send(accessPort, "/api/state", headers, "OPTIONS"), usual);
  }
  // With a token, another site's request is still refused, for its own reason.
  const crossSite = await send(accessPort, "/api/state", { ...evil, [ACCESS_HEADER]: GOOD_TOKEN });
  assert.equal(crossSite.status, 403);
  assert.match(crossSite.text, /Cross-origin request rejected/);
  for (const target of ["/health", "/api/health"]) {
    assert.equal((await send(accessPort, target)).status, 200, target);
  }
  assert.equal((await send(accessPort, "/health", evil)).status, 403);
});
