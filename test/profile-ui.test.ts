import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import type { Profile } from "../src/types.ts";
import { profile, scriptedAsker, WORKOUT } from "./helpers.ts";

// A small DOM for the profile controls, with defaults taken from the shipped HTML.
// Run the actual fill/read/submit handlers rather than checking for field-name strings.
class Element {
  private currentValue = "";
  get value() {
    return this.currentValue;
  }
  set value(value: string | number) {
    this.currentValue = String(value);
  }
  checked = false;
  textContent = "";
  hidden = false;
  style: { display?: string } = {};
  childNodes: Element[] = [];
  attrs: Record<string, string> = {};
  setAttribute(key: string, value: string) {
    this.attrs[key] = value;
    if (key === "value") this.value = value;
    if (key === "checked") this.checked = true;
  }
  append(child: Element) {
    this.childNodes.push(child);
  }
  replaceChildren(...children: Element[]) {
    this.childNodes = children;
  }
  addEventListener() {}
  focus() {}
  remove() {}
}

function profileClient(base: string) {
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  const formHtml = html.slice(
    html.indexOf('<form id="profile-form"'),
    html.indexOf("</form>", html.indexOf('<form id="profile-form"')),
  );
  const controls: Record<string, Element> = {};
  const defaults: Record<string, string> = {};
  for (const match of formHtml.matchAll(
    /<(input|textarea|select)\b([^>]*)(?:>([\s\S]*?)<\/\1>|\/?>)/g,
  )) {
    const [, tag, attrs = "", content = ""] = match;
    const name = /\bname="([^"]+)"/.exec(attrs)?.[1];
    if (!name) continue;
    const control = new Element();
    if (tag === "select") {
      const options = [...content.matchAll(/<option\b([^>]*)>/g)];
      const option = options.find((o) => /\bselected\b/.test(o[1]!)) ?? options[0];
      control.value = /\bvalue="([^"]*)"/.exec(option?.[1] ?? "")?.[1] ?? "";
    } else {
      control.value = /\bvalue="([^"]*)"/.exec(attrs)?.[1] ?? content;
    }
    controls[name] = control;
    defaults[name] = control.value;
  }
  const elements = new Map<string, Element>([
    ["#training-days", new Element()],
    ["#conditions", new Element()],
    ["#constraints", new Element()],
    ["#profile-title", new Element()],
    ["#ot-pt-details", new Element()],
    ["#profile-errors", new Element()],
    ["#other-places", new Element()],
    ["#add-place", new Element()],
    ["#coach-days-note", new Element()],
  ]);
  const form = {
    ...controls,
    reset() {
      for (const [name, control] of Object.entries(controls)) {
        control.value = defaults[name]!;
        control.checked = false;
      }
    },
    querySelectorAll(selector: string) {
      const name = /name="([^"]+)"/.exec(selector)?.[1];
      return [...elements.values()].flatMap((container) =>
        container.childNodes.flatMap((label) =>
          label.childNodes.filter((input) => input.attrs.name === name && input.checked),
        ),
      );
    },
  };
  const requests: string[] = [];
  const context = vm.createContext({
    Node: Element,
    URL,
    window: { location: { protocol: "http:" } },
    localStorage: { getItem: () => null },
    document: {
      querySelector: (selector: string) =>
        selector === "#profile-form" ? form : elements.get(selector),
      querySelectorAll: () => [],
      createElement: () => new Element(),
      createTextNode: (text: string) => Object.assign(new Element(), { textContent: text }),
    },
    fetch: (url: string, options: RequestInit) => {
      requests.push(url);
      return fetch(base + url, options);
    },
  });
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  vm.runInContext("renderDashboard = () => {}; show = () => {}; loadDining = () => {};", context);
  const client = context as {
    fillProfile: (p: Partial<Profile> | null) => void;
    readProfile: () => Profile;
    saveProfile: (event: {
      preventDefault(): void;
      submitter: { disabled: boolean };
    }) => Promise<void>;
  };
  return { client, controls, elements, requests, context };
}

test("expanded profile controls round trip multiline edits through the API and disk", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "coach-profile-ui-"));
  const store = new Store(dir);
  const { asker } = scriptedAsker(() => WORKOUT);
  const server = createServer({
    app: { status: async () => [] },
    store,
    planner: new Planner(asker, store),
    publicDir: path.join(ROOT, "public"),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const { client, controls, elements, requests, context } = profileClient(base);
    const initial = profile({ targetWeightKg: 75 });
    client.fillProfile(initial);
    vm.runInContext(`state = { profile: ${JSON.stringify(initial)} };`, context);
    const expanded = {
      trainingDaysMode: "coach",
      placeName: "WPI apartment",
      trainingLocation: "both",
      homeEquipment: "Dumbbells\nPull-up bar",
      gymEquipment: "Rack\nCable machine",
      cookingMinutes: "35.5",
      eatingMinutes: "20.5",
      foodBudgetAmount: "125.75",
      foodBudgetPeriod: "monthly",
      foodBudgetNotes: "Bulk staples\nStore brands <not markup>",
      drinkingLevel: "moderate",
      drinksPerWeek: "2.5",
      drinkingNotes: "Sparkling water\nUnsweetened tea",
      otPtCondition: "Shoulder rehabilitation\nImprove mobility",
      otPtRecommendedExercises: "Band rotations 3x15\nWall slides 2x10",
      otPtClinicianRestrictions: "No overhead pressing\nStop if painful",
    };
    for (const [name, value] of Object.entries(expanded)) controls[name]!.value = value;
    controls.otPtEnrolled!.checked = true;
    const expected = JSON.parse(JSON.stringify(client.readProfile()));
    const button = { disabled: false };
    await client.saveProfile({ preventDefault() {}, submitter: button });
    assert.deepEqual(requests, ["/api/profile"]);
    assert.equal(elements.get("#profile-errors")!.hidden, true);
    assert.equal(button.disabled, false);
    assert.deepEqual(
      JSON.parse(vm.runInContext("JSON.stringify(state.profile)", context)),
      expected,
    );
    assert.deepEqual(new Store(dir).profile, expected);

    const reload = profileClient(base);
    const state = await (await fetch(base + "/api/state")).json();
    assert.deepEqual(state.profile, expected);
    reload.client.fillProfile(state.profile);
    for (const [name, value] of Object.entries(expanded))
      assert.equal(reload.controls[name]!.value, value, name);
    assert.equal(reload.controls.otPtEnrolled!.checked, true);
    assert.deepEqual(JSON.parse(JSON.stringify(reload.client.readProfile())), expected);

    // An unrelated update preserves every expanded value, including nested OT/PT notes.
    vm.runInContext(`state = { profile: ${JSON.stringify(state.profile)} };`, reload.context);
    reload.controls.goalNotes!.value = "Updated goal";
    await reload.client.saveProfile({ preventDefault() {}, submitter: button });
    const updated = await (await fetch(base + "/api/state")).json();
    assert.deepEqual(updated.profile, { ...expected, goalNotes: "Updated goal" });
    assert.deepEqual(new Store(dir).profile, updated.profile);

    // Zero, blank optional numbers and inactive OT/PT notes must survive updates too.
    reload.controls.foodBudgetAmount!.value = "0";
    reload.controls.drinksPerWeek!.value = "";
    reload.controls.otPtEnrolled!.checked = false;
    await reload.client.saveProfile({ preventDefault() {}, submitter: button });
    const cleared = new Store(dir).profile!;
    assert.equal(cleared.foodBudgetAmount, 0);
    assert.equal(cleared.drinksPerWeek, null);
    assert.deepEqual(cleared.otPt, { ...expected.otPt, enrolled: false });
    reload.client.fillProfile(cleared);
    assert.equal(reload.controls.foodBudgetAmount!.value, "0");
    assert.equal(reload.controls.drinksPerWeek!.value, "");
    assert.equal(reload.elements.get("#ot-pt-details")!.style.display, "none");
    reload.controls.foodBudgetAmount!.value = "";
    reload.controls.drinksPerWeek!.value = "0";
    await reload.client.saveProfile({ preventDefault() {}, submitter: button });
    const optional = await (await fetch(base + "/api/state")).json();
    reload.client.fillProfile(optional.profile);
    assert.equal(optional.profile.foodBudgetAmount, null);
    assert.equal(optional.profile.drinksPerWeek, 0);
    assert.equal(reload.controls.foodBudgetAmount!.value, "");
    assert.equal(reload.controls.drinksPerWeek!.value, "0");
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loading a legacy profile resets expanded controls to form defaults", () => {
  const { client, controls } = profileClient("");
  client.fillProfile(
    profile({
      homeEquipment: "Old equipment",
      drinkingLevel: "regular",
      foodBudgetPeriod: "monthly",
    }),
  );
  client.fillProfile({ age: 30, units: "metric", heightCm: 180, weightKg: 80 });
  assert.equal(controls.homeEquipment!.value, "");
  assert.equal(controls.drinkingLevel!.value, "none");
  assert.equal(controls.foodBudgetPeriod!.value, "weekly");
  assert.equal(controls.eatingMinutes!.value, "30");
  assert.equal(controls.trainingDaysMode!.value, "fixed");
});

test("other locations are added, saved with an id, reloaded and removed on the profile page", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "coach-places-ui-"));
  const store = new Store(dir);
  const { asker } = scriptedAsker(() => WORKOUT);
  const server = createServer({
    app: { status: async () => [] },
    store,
    planner: new Planner(asker, store),
    publicDir: path.join(ROOT, "public"),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const { client, controls, elements, context } = profileClient(base);
    client.fillProfile(profile());
    vm.runInContext(`state = { profile: ${JSON.stringify(profile())} };`, context);
    controls.placeName!.value = "WPI apartment";
    vm.runInContext("addPlaceRow()", context);
    assert.equal(elements.get("#other-places")!.childNodes.length, 1);
    vm.runInContext(
      `placeRows[0].name.value = "Parents' house";
       placeRows[0].equipment.value = "dumbbells";
       placeRows[0].homeEquipment.value = "adjustable dumbbells";`,
      context,
    );
    const sent = client.readProfile();
    assert.deepEqual(JSON.parse(JSON.stringify(sent.otherPlaces)), [
      {
        id: "",
        name: "Parents' house",
        trainingLocation: "home",
        equipment: "dumbbells",
        homeEquipment: "adjustable dumbbells",
        gymEquipment: "",
      },
    ]);
    await client.saveProfile({ preventDefault() {}, submitter: { disabled: false } });
    const saved = new Store(dir).profile!;
    assert.equal(saved.placeName, "WPI apartment");
    assert.equal(saved.otherPlaces[0]?.name, "Parents' house");
    assert.ok(saved.otherPlaces[0]?.id, "the server gives a new place its id");

    // Opening the profile again shows the place with its id, so saving keeps the same place.
    const reload = profileClient(base);
    reload.client.fillProfile(saved);
    assert.equal(reload.controls.placeName!.value, "WPI apartment");
    assert.equal(reload.elements.get("#other-places")!.childNodes.length, 1);
    assert.deepEqual(
      JSON.parse(JSON.stringify(reload.client.readProfile().otherPlaces)),
      saved.otherPlaces,
    );
    vm.runInContext("removePlaceRow(placeRows[0])", reload.context);
    assert.deepEqual(JSON.parse(JSON.stringify(reload.client.readProfile().otherPlaces)), []);

    // A profile with no other places starts with none.
    reload.client.fillProfile(profile());
    assert.equal(reload.elements.get("#other-places")!.childNodes.length, 0);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    rmSync(dir, { recursive: true, force: true });
  }
});
