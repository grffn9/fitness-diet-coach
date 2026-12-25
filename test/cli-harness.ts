import { execFile, spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { ROOT } from "../src/app.ts";

// Shared by the tests that run the real command line: each process gets a data folder, a home
// folder, a connections file and an environment of its own, so no test reads this computer's
// profile or asks one of its signed-in accounts for anything.

const MAIN = path.join(ROOT, "src", "main.ts");

/** Starting a process can take half a minute on a busy Windows machine, so only a hang gets here. */
const TIMEOUT_MS = 180_000;

/** The only account the command line sees unless a test passes its own APP_CONFIG. It has no key. */
const CONNECTIONS = `accounts:
  test: { label: Test account, kind: api }
backends:
  - { id: test, account: test, adapter: openai, model: test, apiKeyEnv: TEST_MODEL_KEY,
      baseUrl: "http://127.0.0.1:9/v1" }
`;

/**
 * Everything the process gets to see. Nothing is copied from process.env. On Windows Node itself
 * adds back a few variables that are missing here, such as SystemRoot, and would add the real PATH
 * and USERPROFILE too, which is why those are set.
 */
export function cliEnv(dataDir: string, extra: Record<string, string>): Record<string, string> {
  const home = path.join(dataDir, "cli-home");
  mkdirSync(home, { recursive: true });
  const config = path.join(home, "connections.yaml");
  writeFileSync(config, CONNECTIONS);
  return {
    PATH: "",
    HOME: home,
    USERPROFILE: home,
    APP_DATA_DIR: dataDir,
    APP_CONFIG: config,
    ...extra,
  };
}

/** Runs one command to its end. Rejects, with what it printed to stderr, if it exits with an error. */
export function runCli(
  args: string[],
  dataDir: string,
  env: Record<string, string> = {},
): Promise<{ stdout: string; stderr: string }> {
  return promisify(execFile)(process.execPath, [MAIN, ...args], {
    cwd: ROOT,
    env: cliEnv(dataDir, env),
    timeout: TIMEOUT_MS,
  });
}

/**
 * Starts `serve` and resolves once it says it's listening. Rejects, with what it printed, as soon
 * as it exits instead.
 */
export async function startCliServer(
  args: string[],
  dataDir: string,
): Promise<{ stop: () => Promise<void> }> {
  const proc = spawn(process.execPath, [MAIN, "serve", ...args], {
    cwd: ROOT,
    env: cliEnv(dataDir, {}),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const closed = new Promise<void>((resolve) => proc.once("close", () => resolve()));
  const stop = async () => {
    proc.kill();
    const force = setTimeout(() => proc.kill("SIGKILL"), 10_000);
    await closed;
    clearTimeout(force);
  };

  let output = "";
  let timer: NodeJS.Timeout | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = (what: string) => reject(new Error(`serve ${what}. It printed:\n${output}`));
      const read = (chunk: string) => {
        output += chunk;
        if (/^Fitness & diet coach on http:/m.test(output)) resolve();
      };
      proc.stdout.setEncoding("utf8").on("data", read);
      proc.stderr.setEncoding("utf8").on("data", read);
      proc.once("error", reject);
      proc.once("close", (code) => fail(`exited (${code}) before it was ready`));
      timer = setTimeout(() => fail(`wasn't ready after ${TIMEOUT_MS / 1000} s`), TIMEOUT_MS);
    });
  } catch (error) {
    await stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
  return { stop };
}
