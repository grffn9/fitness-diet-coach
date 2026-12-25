import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT } from "../src/app.ts";
import { cliEnv } from "./cli-harness.ts";

// `npm run test:acceptance`. The files in acceptance/ can't be edited, and they pass the environment
// they get on to the servers and commands they start. So they run with a clean one: this computer's
// data, keys and signed-in accounts are out of reach, and everything they write goes in one folder
// that is deleted afterwards. PATH is empty too, which skips the part of
// packaging-and-mobile.test.ts that builds and runs a Docker image.

const args = process.argv.slice(2);
const files = args.length > 0 ? args : ["acceptance/**/*.test.ts"];

const scratch = mkdtempSync(path.join(os.tmpdir(), "fdc-acceptance-run-"));
try {
  const temp = path.join(scratch, "tmp");
  mkdirSync(temp);
  const env = cliEnv(path.join(scratch, "data"), {
    TMPDIR: temp,
    TEMP: temp,
    TMP: temp,
    PATH: process.env.PATH ?? "",
  });
  // One file at a time: each starts real servers and gives them 15 seconds to answer.
  const child = spawn(process.execPath, ["--test", "--test-concurrency=1", ...files], {
    cwd: ROOT,
    env,
    stdio: "inherit",
  });
  // Stopping the run stops the tests, then cleans up below.
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => child.kill(signal));
  process.exitCode = await new Promise<number>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code ?? 1));
  });
} finally {
  // Windows can hold on to a stopped server's files for a moment.
  rmSync(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
