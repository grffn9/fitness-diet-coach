import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import type { Profile } from "../src/types.ts";
import { profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { openPage } from "./page-harness.ts";

// Weights and heights are typed under a label that names their units. The shipped public/app.js
// runs in front of a real server, so what is checked is the weight that ends up stored.

const TODAY = "2026-12-21";
type Units = Profile["units"];

let store: Store;
let server: ReturnType<typeof createServer>;

beforeEach(async () => {
  store = new Store(":memory:");
  const { asker } = scriptedAsker(() => WORKOUT);
  server = createServer({
    app: { status: async () => [] },
    store,
    planner: new Planner(asker, store),
    publicDir: path.join(ROOT, "public"),
    log: () => {},
    now: () => new Date(`${TODAY}T09:00:00`),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});
afterEach(() => server.close());

/** Opens the page for someone whose saved profile is in these units, 80 kg and 180 cm. */
async function open(units: Units) {
  store.saveProfile(
    profile({ units, weightKg: 80, heightCm: 180, targetWeightKg: 75, trainingDaysMode: "coach" }),
  );
  const page = await openPage(`http://localhost:${(server.address() as AddressInfo).port}`);
  const form = page.$("#profile-form");
  const label = (unit: string) => page.$(`[data-unit="${unit}"]`).textContent;
  return {
    ...page,
    profileForm: form,
    profileLabels: () => ["height", "weight", "target"].map(label),
    checkInLabel: () => label("checkin-weight"),
    openProfile: () => page.run(() => page.eval("openProfile()")),
    async pickUnits(to: Units) {
      form.units!.value = to;
      await page.fire(form.units!, "change");
    },
    saveProfile: () => page.fire(form, "submit"),
    /** Changes the units on the profile form and saves, which goes back to the dashboard. */
    async switchTo(to: Units) {
      await this.openProfile();
      await this.pickUnits(to);
      await this.saveProfile();
      assert.equal(store.profile?.units, to, page.$("#profile-errors").textContent);
    },
  };
}

const METRIC = ["Height (cm)", "Weight (kg)", "Target weight (kg, optional)"];
const IMPERIAL = ["Height (in)", "Weight (lb)", "Target weight (lb, optional)"];

test("each unit label is on the form it describes", () => {
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const labelsIn = (id: string) => {
    const from = html.indexOf(`<form id="${id}"`);
    const form = html.slice(from, html.indexOf("</form>", from));
    return [...form.matchAll(/data-unit="([^"]+)"/g)].map((m) => m[1]);
  };
  assert.deepEqual(labelsIn("profile-form"), ["height", "weight", "target"]);
  assert.deepEqual(labelsIn("checkin-form"), ["checkin-weight"]);
});

test("switching a saved metric profile to imperial relabels the form and saves pounds", async () => {
  const page = await open("metric");
  await page.openProfile();
  assert.deepEqual(page.profileLabels(), METRIC);

  await page.pickUnits("imperial");
  assert.deepEqual(page.profileLabels(), IMPERIAL);
  assert.equal(page.profileForm.weight!.value, 176.4);
  assert.equal(page.checkInLabel(), "Weight (kg)", "the check-in waits for the change to be saved");

  page.profileForm.weight!.value = "180";
  await page.saveProfile();
  assert.equal(store.profile?.units, "imperial");
  assert.equal(store.profile?.weightKg, 81.6);
  assert.equal(page.checkInLabel(), "Weight (lb)");
});

test("switching a saved imperial profile to metric relabels the form and saves kilograms", async () => {
  const page = await open("imperial");
  await page.openProfile();
  assert.deepEqual(page.profileLabels(), IMPERIAL);

  await page.pickUnits("metric");
  assert.deepEqual(page.profileLabels(), METRIC);
  assert.equal(page.checkInLabel(), "Weight (lb)", "the check-in waits for the change to be saved");

  page.profileForm.weight!.value = "82";
  await page.saveProfile();
  assert.equal(store.profile?.units, "metric");
  assert.equal(store.profile?.weightKg, 82);
  assert.equal(page.checkInLabel(), "Weight (kg)");
});

test("units picked but not saved are gone from the labels when the profile opens again", async () => {
  const page = await open("metric");
  await page.openProfile();
  await page.pickUnits("imperial");
  await page.goToDashboard();
  assert.equal(page.checkInLabel(), "Weight (kg)");
  await page.openProfile();
  assert.deepEqual(page.profileLabels(), METRIC);
});

for (const [from, to, typed, shown, label, kg] of [
  ["metric", "imperial", "81.3", 179.2, "Weight (lb)", 81.3],
  ["imperial", "metric", "179.2", 81.3, "Weight (kg)", 81.3],
] as const) {
  test(`a check-in weight typed before going from ${from} to ${to} is still the same weight`, async () => {
    const page = await open(from);
    await page.type("weight", typed);
    await page.type("energy", "4");
    await page.switchTo(to);
    assert.equal(page.checkInLabel(), label);
    assert.equal(page.form.weight!.value, shown);
    assert.equal(page.form.energy!.value, "4", "the other answers are left alone");

    await page.goToDashboard();
    assert.equal(page.form.weight!.value, shown, "it is converted only once");

    await page.save();
    assert.match(page.message(), /^Saved/);
    assert.equal(store.checkIn(TODAY)?.weightKg, kg);
  });
}

test("a half-filled check-in with no weight yet takes one in the new units", async () => {
  const page = await open("metric");
  await page.type("energy", "4");
  await page.switchTo("imperial");
  assert.equal(page.form.weight!.value, "");
  assert.equal(page.checkInLabel(), "Weight (lb)");
  await page.type("weight", "180");
  await page.save();
  assert.equal(store.checkIn(TODAY)?.weightKg, 81.6);
});

test("switching units and back leaves a typed check-in weight as it was", async () => {
  const page = await open("metric");
  await page.type("weight", "81.3");
  await page.switchTo("imperial");
  await page.switchTo("metric");
  assert.equal(page.form.weight!.value, 81.3);
  assert.equal(page.checkInLabel(), "Weight (kg)");
});
