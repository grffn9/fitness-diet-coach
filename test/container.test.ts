import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { loadConnections } from "model-backends";
import { accessSettings } from "../src/access.ts";
import { takeAiProfileSettings } from "../src/ai-profiles.ts";
import { resolveDataDir, ROOT } from "../src/app.ts";
import { parseAllowedOrigins } from "../src/server.ts";

/** Every variable in .env.example, including one left commented out, such as `# TZ=`. */
async function documentedVariables(): Promise<string[]> {
  const envExample = await fs.readFile(path.join(ROOT, ".env.example"), "utf8");
  const names = [...envExample.matchAll(/^(?:# )?([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]!);
  return [...new Set(names)];
}

test("Dockerfile configures Node 24+, 0.0.0.0 binding, APP_DATA_DIR, and healthcheck", async () => {
  const dockerfile = await fs.readFile(path.join(ROOT, "Dockerfile"), "utf8");
  assert.match(dockerfile, /^FROM node:24/m);
  assert.match(dockerfile, /HOST=0\.0\.0\.0/);
  assert.match(dockerfile, /APP_DATA_DIR=\/data/);
  assert.match(dockerfile, /HEALTHCHECK[\s\S]*\/health/);
  assert.match(dockerfile, /src\/main\.ts/);
  assert.doesNotMatch(dockerfile, /\btsc\b/);
});

test("the container runs unprivileged, with a read-only root filesystem and no capabilities", async () => {
  const dockerfile = await fs.readFile(path.join(ROOT, "Dockerfile"), "utf8");
  assert.match(dockerfile, /chown node:node \/data\nUSER node$/m);
  const compose = await fs.readFile(path.join(ROOT, "docker-compose.yml"), "utf8");
  for (const line of [
    /read_only: true/,
    /tmpfs: \[\/tmp\]/,
    /cap_drop: \[ALL\]/,
    /no-new-privileges:true/,
  ]) {
    assert.match(compose, line);
  }
});

test("the image workflow publishes only from main, and only to a private package", async () => {
  const workflow = await fs.readFile(path.join(ROOT, ".github/workflows/image.yml"), "utf8");
  assert.match(workflow, /PUBLISH: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}/);
  const push = workflow.indexOf("push: true");
  assert.ok(push > 0 && push === workflow.lastIndexOf("push: true"));
  const step = workflow.slice(workflow.lastIndexOf("\n      - ", push), push);
  assert.match(step, /if: env\.PUBLISH == 'true'/);
  const guard = workflow.indexOf("name: Check that the package is private");
  assert.ok(guard > 0 && guard < workflow.indexOf("uses: docker/build-push-action"));
});

test("the image workflow starts the image on every run, before it signs in or publishes", async () => {
  const workflow = await fs.readFile(path.join(ROOT, ".github/workflows/image.yml"), "utf8");
  const start = workflow.indexOf("name: Check that accounts survive a new container");
  assert.ok(start > 0, "the workflow should start the image");
  assert.ok(start < workflow.indexOf("uses: docker/login-action"));
  assert.ok(start < workflow.indexOf("push: true"));
  const step = workflow.slice(start, workflow.indexOf("\n      - ", start));
  assert.doesNotMatch(step, /^ {8}(if|continue-on-error):/m);
});

test("docker-compose.yml binds 0.0.0.0 and persists APP_DATA_DIR via a volume", async () => {
  const compose = await fs.readFile(path.join(ROOT, "docker-compose.yml"), "utf8");
  assert.match(compose, /HOST:\s*0\.0\.0\.0/);
  assert.match(compose, /APP_DATA_DIR:\s*\/data/);
  assert.match(compose, /volumes:/);
  assert.match(compose, /:\/data/);
});

test("docker-compose.yml passes every variable in .env.example to the container", async () => {
  const compose = await fs.readFile(path.join(ROOT, "docker-compose.yml"), "utf8");
  const block = /^ {4}environment:\r?\n((?: {6}.*\r?\n)+)/m.exec(compose)?.[1] ?? "";
  const passed = Object.fromEntries(
    [...block.matchAll(/^ {6}(\w+): (.*?)\r?$/gm)].map((match) => [match[1], match[2]]),
  );
  // The container needs its own values for these three. Anything else comes from .env as it is.
  const own: Record<string, string> = {
    HOST: "0.0.0.0",
    PORT: "${PORT:-4317}",
    APP_DATA_DIR: "/data",
  };
  const names = await documentedVariables();
  assert.ok(names.includes("TZ"), "a commented-out variable counts as documented");
  assert.deepEqual(
    passed,
    Object.fromEntries(names.map((name) => [name, own[name] ?? `\${${name}:-}`])),
  );
});

test("a variable left out of .env, which compose passes empty, means the same as an unset one", async () => {
  const empty = Object.fromEntries((await documentedVariables()).map((name) => [name, ""]));
  const connections = path.join(ROOT, "config", "connections.yaml");
  assert.deepEqual(parseAllowedOrigins(empty.CORS_ORIGINS), parseAllowedOrigins(undefined));
  assert.deepEqual(loadConnections(connections, empty), loadConnections(connections, {}));
  assert.equal(resolveDataDir(empty), resolveDataDir({}));
  assert.equal(accessSettings(empty), accessSettings({}));
  assert.equal(takeAiProfileSettings({ ...empty }), takeAiProfileSettings({}));
});

test("the README's docker run command works with an unedited copy of .env.example", async () => {
  const readme = await fs.readFile(path.join(ROOT, "README.md"), "utf8");
  const command = /^docker run .*/m.exec(readme)?.[0] ?? "";
  assert.match(command, /--env-file \.env\b/);
  assert.match(command, /-p 4317:4317\b/);
  assert.match(command, /-v \w+:\/data\b/);
  // Docker passes an empty line in --env-file on as an empty value, which replaces the image's own.
  // Only -e wins over it.
  const envExample = await fs.readFile(path.join(ROOT, ".env.example"), "utf8");
  const env = Object.fromEntries([
    ...[...envExample.matchAll(/^(\w+)=(.*?)\r?$/gm)].map((match) => [match[1], match[2]]),
    ...[...command.matchAll(/ -e (\w+)=(\S*)/g)].map((match) => [match[1], match[2]]),
  ]) as Record<string, string>;
  assert.equal(env.HOST, "0.0.0.0");
  assert.equal(resolveDataDir(env), resolveDataDir({ APP_DATA_DIR: "/data" }));
  // Empty means 4317, the port the command publishes.
  assert.equal(env.PORT, "");
});

test(".dockerignore excludes secrets, local data, and node_modules", async () => {
  const dockerignore = await fs.readFile(path.join(ROOT, ".dockerignore"), "utf8");
  const lines = new Set(dockerignore.split(/\r?\n/).map((line) => line.trim()));
  for (const entry of [".env", "node_modules", "data", ".git", "test"]) {
    assert.ok(lines.has(entry), `.dockerignore should exclude ${entry}`);
  }
});

test(".env.example and README.md document container environment variables and setup", async () => {
  const envExample = await fs.readFile(path.join(ROOT, ".env.example"), "utf8");
  const readme = await fs.readFile(path.join(ROOT, "README.md"), "utf8");
  assert.match(envExample, /APP_DATA_DIR=/);
  assert.match(envExample, /HOST=/);
  assert.match(envExample, /PORT=/);
  assert.match(envExample, /docker-compose\.yml/i);
  for (const name of [
    "APP_ENV",
    "CF_ACCESS_TEAM_DOMAIN",
    "CF_ACCESS_AUD",
    "ALLOWED_EMAILS",
    "AI_ALLOWED_EMAILS",
    "AI_PROFILE_URL",
    "AI_PROFILE_TOKEN",
    "AI_PROFILE_PAGE",
  ]) {
    assert.match(envExample, new RegExp(`^${name}=$`, "m"));
    assert.ok(readme.includes(name), `README.md should document ${name}`);
  }
  // Copied to .env, an empty TZ would move a laptop to UTC.
  assert.doesNotMatch(envExample, /^TZ=/m);
  assert.match(readme, /docker compose/i);
  assert.match(readme, /APP_DATA_DIR=\/data/);
});
