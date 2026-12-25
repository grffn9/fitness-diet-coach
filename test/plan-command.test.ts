import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { AuthStore } from "../src/auth.ts";
import { Store } from "../src/store.ts";
import { runCli } from "./cli-harness.ts";
import { profile } from "./helpers.ts";
import { planFor } from "./meal-fixtures.ts";

const tempRoot = mkdtempSync(path.join(os.tmpdir(), "coach-plan-command-test-"));
after(() => rmSync(tempRoot, { recursive: true, force: true }));

const DATE = "2026-12-02";
/** What a half-written file could hold, which no message may quote. */
const BROKEN = '{"profile": {"allergies": ["peanut"';

/**
 * Local accounts that each have a profile. The command line has no AI to use here, so it fails for
 * anyone without a saved plan and prints the plan of anyone who has one.
 */
async function accounts(people: Record<string, "saved plan" | "no plan" | "broken file">) {
  const dir = mkdtempSync(path.join(tempRoot, "data-"));
  const auth = new AuthStore(dir);
  for (const [name, state] of Object.entries(people)) {
    const { user } = await auth.register(name, `${name}-password-123`);
    const store = auth.storeFor(user.id);
    store.saveProfile(profile());
    if (state === "saved plan") store.savePlan(planFor(DATE));
    if (state === "broken file") {
      writeFileSync(path.join(dir, "users", user.id, "coach.json"), BROKEN);
    }
  }
  return dir;
}

const plan = (dir: string, ...args: string[]) =>
  runCli(["plan", "--date", DATE, ...args], dir).then(
    (done) => ({ code: 0, ...done }),
    (error: { code: number; stdout: string; stderr: string }) => error,
  );

const plansIn = (stdout: string) => stdout.match(/^Written by/gm)?.length ?? 0;

test("`plan` goes on to the next local account when the first one's plan fails", async () => {
  const run = await plan(
    await accounts({ alice: "no plan", bob: "saved plan", carol: "saved plan" }),
  );
  assert.equal(run.code, 1, "a failed plan is never reported as success");
  assert.match(run.stderr, /^alice: No AI is ready/m);
  assert.doesNotMatch(run.stderr, /^(bob|carol):/m);
  assert.match(run.stdout, /^User: bob\n/, "no divider above the first plan printed");
  assert.match(run.stdout, /^User: bob\n[^]*\n---\n\nUser: carol\n/);
  assert.equal(plansIn(run.stdout), 2);
});

test("`plan` goes on when an account's data file can't be read", async () => {
  const dir = await accounts({ alice: "broken file", bob: "saved plan" });
  const run = await plan(dir);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /^alice: .*coach\.json is not valid JSON/m);
  assert.doesNotMatch(run.stderr, /peanut/);
  assert.match(run.stdout, /^User: bob\n/);
  assert.equal(plansIn(run.stdout), 1);

  const named = await plan(dir, "--user", "alice");
  assert.equal(named.code, 1);
  assert.match(named.stderr, /coach\.json is not valid JSON/);
});

test("`plan` goes on when the single-user data can't be read", async () => {
  const dir = await accounts({ alice: "saved plan" });
  writeFileSync(path.join(dir, "coach.json"), BROKEN);
  const run = await plan(dir);
  assert.equal(run.code, 1);
  assert.match(run.stderr, /^legacy: .*coach\.json is not valid JSON/m);
  assert.equal(plansIn(run.stdout), 1);
});

test("`plan` says what is wrong, not that there's no profile, when no file can be read", async () => {
  const run = await plan(await accounts({ alice: "broken file" }));
  assert.equal(run.code, 1);
  assert.match(run.stderr, /coach\.json is not valid JSON/);
  assert.doesNotMatch(run.stderr, /No profile yet/);
});

test("`plan` succeeds when every account gets a plan, and a lone person isn't named", async () => {
  const both = await plan(await accounts({ alice: "saved plan", bob: "saved plan" }));
  assert.equal(both.code, 0, both.stderr);
  assert.equal(plansIn(both.stdout), 2);

  const dir = mkdtempSync(path.join(tempRoot, "single-"));
  const store = new Store(dir);
  store.saveProfile(profile());
  store.savePlan(planFor(DATE));
  const single = await plan(dir);
  assert.equal(single.code, 0, single.stderr);
  assert.match(single.stdout, new RegExp(`^# ${DATE}`));
});

test("`plan` refuses a --date that isn't on the calendar before asking for a plan", async () => {
  const dir = await accounts({ alice: "no plan", bob: "saved plan" });
  for (const date of ["2026-02-31", "2026-13-45"]) {
    // The last --date wins.
    const run = await plan(dir, "--date", date);
    assert.equal(run.code, 1);
    assert.equal(run.stderr.trim(), "--date must be a calendar day in YYYY-MM-DD format");
    assert.equal(run.stdout, "");
  }
});
