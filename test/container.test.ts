import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/app.ts";

test("Dockerfile configures Node 24+, 0.0.0.0 binding, APP_DATA_DIR, and healthcheck", async () => {
  const dockerfile = await fs.readFile(path.join(ROOT, "Dockerfile"), "utf8");
  assert.match(dockerfile, /^FROM node:24/m);
  assert.match(dockerfile, /HOST=0\.0\.0\.0/);
  assert.match(dockerfile, /APP_DATA_DIR=\/data/);
  assert.match(dockerfile, /HEALTHCHECK[\s\S]*\/health/);
  assert.match(dockerfile, /src\/main\.ts/);
  assert.doesNotMatch(dockerfile, /\btsc\b/);
});

test("docker-compose.yml binds 0.0.0.0 and persists APP_DATA_DIR via a volume", async () => {
  const compose = await fs.readFile(path.join(ROOT, "docker-compose.yml"), "utf8");
  assert.match(compose, /HOST:\s*0\.0\.0\.0/);
  assert.match(compose, /APP_DATA_DIR:\s*\/data/);
  assert.match(compose, /volumes:/);
  assert.match(compose, /:\/data/);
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
  assert.match(readme, /docker compose/i);
  assert.match(readme, /APP_DATA_DIR=\/data/);
});
