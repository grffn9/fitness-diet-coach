import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Store } from "../src/store.ts";
import { profile } from "./helpers.ts";

const dir = mkdtempSync(path.join(os.tmpdir(), "coach-store-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("two stores on one folder see each other's writes", () => {
  const server = new Store(dir);
  const cli = new Store(dir);
  server.saveProfile(profile());
  cli.saveCheckIn({ date: "2026-11-26", weightKg: 80 });
  server.saveCheckIn({ date: "2026-11-26", rpe: 7 });
  assert.equal(cli.profile?.name, "Sam");
  assert.deepEqual(cli.checkIn("2026-11-26"), { date: "2026-11-26", weightKg: 80, rpe: 7 });
});

test("a broken data file fails with a clear message", () => {
  const bad = mkdtempSync(path.join(dir, "bad-"));
  writeFileSync(path.join(bad, "coach.json"), "{not json");
  assert.throws(() => new Store(bad), /is not valid JSON/);
});
