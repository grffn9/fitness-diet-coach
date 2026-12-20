import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { Adapter, Backend } from "model-backends";
import { App } from "../src/app.ts";
import { anthropicKey, plansToken } from "./fake-profiles.ts";

const dir = mkdtempSync(path.join(os.tmpdir(), "coach-plans-test-"));
const opened: App[] = [];
after(() => {
  for (const app of opened) app.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The shipped config, with every adapter faked so nothing leaves the test. */
function shipped(env: Record<string, string> = {}) {
  const seen: Backend[] = [];
  const fake: Adapter = async function* (backend) {
    seen.push(backend);
    yield { type: "text", text: "ok" };
  };
  const adapters = Object.fromEntries(
    ["openai", "anthropic", "gemini", "claude-cli", "codex", "agy", "copilot"].map((a) => [
      a,
      fake,
    ]),
  );
  const app = new App({ dataDir: dir, env, adapters, hasCommand: () => false });
  opened.push(app);
  return { app, seen };
}

test("the owner's plans token opens the plans backend, on ai-plans, before their other keys", async () => {
  const { app, seen } = shipped();
  const own = app.forPerson("owner", [
    { env: "AI_PLANS_KEY", key: plansToken("owner") },
    { env: "ANTHROPIC_API_KEY", key: anthropicKey("owner") },
  ])!;
  assert.equal(own.candidates()[0]?.id, "plans");
  for await (const event of own.ask("hello")) assert.ok(event);
  const [backend] = seen;
  assert.equal(backend?.adapter, "openai");
  assert.equal(backend?.baseUrl, "http://ai-plans:8092/v1");
  assert.equal(backend?.model, "plans");
  assert.equal(backend?.apiKey, plansToken("owner"));
});

test("AI_PLANS_URL moves it, and the server's own AI never includes it", () => {
  const { app } = shipped({ AI_PLANS_URL: "http://plans.internal:9000/v1" });
  const own = app.forPerson("owner", [{ env: "AI_PLANS_KEY", key: plansToken("owner") }])!;
  assert.equal(own.candidates()[0]?.baseUrl, "http://plans.internal:9000/v1");
  assert.ok(
    app.candidates().some((b) => b.id === "plans"),
    "listed in the config",
  );
  assert.equal(
    app
      .forPerson("bob", [{ env: "ANTHROPIC_API_KEY", key: anthropicKey("bob") }])!
      .candidates()
      .some((b) => b.id === "plans"),
    false,
    "nobody without the token gets it",
  );
});
