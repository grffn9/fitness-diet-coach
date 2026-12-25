import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { ROOT } from "../src/app.ts";

const RUNNER = path.join(ROOT, "test", "run-acceptance.ts");

/** Runs one test file through the runner, from a computer with a data folder and a key of its own. */
async function runProbe(
  t: TestContext,
  body: string,
): Promise<{ code: unknown; output: string; dir: string; seen: Record<string, string> }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fdc-runner-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const probe = path.join(dir, "probe.test.mjs");
  await fs.writeFile(
    probe,
    `import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
test("probe", async () => {
  const docker = await new Promise((resolve) =>
    execFile("docker", ["--version"], (error) => resolve(error ? String(error.code) : "ran")));
  fs.mkdtempSync(path.join(os.tmpdir(), "left-behind-"));
  fs.writeFileSync(path.join(import.meta.dirname, "seen.json"), JSON.stringify({
    data: process.env.APP_DATA_DIR,
    config: process.env.APP_CONFIG,
    key: process.env.OPENAI_API_KEY ?? "none",
    home: os.homedir(),
    temp: os.tmpdir(),
    docker,
  }));
  ${body}
});
`,
  );
  const { code, output } = await new Promise<{ code: unknown; output: string }>((resolve) => {
    execFile(
      process.execPath,
      [RUNNER, probe],
      {
        cwd: dir,
        env: { ...process.env, APP_DATA_DIR: dir, APP_CONFIG: "mine.yaml", OPENAI_API_KEY: "mine" },
        timeout: 180_000,
      },
      (error, stdout, stderr) => resolve({ code: error ? error.code : 0, output: stdout + stderr }),
    );
  });
  const seen = path.join(dir, "seen.json");
  assert.ok(existsSync(seen), `the probe didn't run:\n${output}`);
  return {
    code,
    output,
    dir,
    seen: JSON.parse(await fs.readFile(seen, "utf8")) as Record<string, string>,
  };
}

test("the acceptance tests get folders of their own, no keys and no Docker, and leave nothing", async (t) => {
  const { code, output, dir, seen } = await runProbe(t, "");
  assert.equal(code, 0, output);
  assert.equal(seen.key, "none");
  assert.equal(seen.docker, "ENOENT");
  assert.notEqual(seen.data, dir);
  assert.notEqual(seen.config, "mine.yaml");
  assert.notEqual(seen.home, os.homedir());
  for (const folder of [seen.data, seen.config, seen.home, seen.temp]) {
    assert.ok(folder && path.isAbsolute(folder), `${folder} should be a full path`);
    assert.equal(existsSync(folder), false, `${folder} should be gone`);
  }
});

test("a failing acceptance test fails the run, which still cleans up", async (t) => {
  const { code, output, seen } = await runProbe(t, `throw new Error("broken on purpose");`);
  assert.equal(code, 1, output);
  assert.match(output, /broken on purpose/);
  assert.equal(existsSync(seen.temp ?? ""), false);
});
