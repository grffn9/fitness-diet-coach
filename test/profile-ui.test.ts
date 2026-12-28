import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import vm from "node:vm";
import { mealGuidanceLines, ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import type { MealGuidance, Profile } from "../src/types.ts";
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
  disabled = false;
  className = "";
  textContent = "";
  hidden = false;
  style: { display?: string } = {};
  childNodes: Element[] = [];
  parent: Element | null = null;
  attrs: Record<string, string> = {};
  listeners: Record<string, (() => void)[]> = {};
  setAttribute(key: string, value: string) {
    this.attrs[key] = value;
    if (key === "value") this.value = value;
    if (key === "checked") this.checked = true;
  }
  get children() {
    return this.childNodes;
  }
  append(child: Element) {
    child.parent = this;
    this.childNodes.push(child);
  }
  replaceChildren(...children: Element[]) {
    for (const child of children) child.parent = this;
    this.childNodes = children;
  }
  remove() {
    if (this.parent) this.parent.childNodes = this.parent.childNodes.filter((c) => c !== this);
    this.parent = null;
  }
  querySelector(selector: string): Element | undefined {
    const name = /^\[name="([^"]+)"\]$/.exec(selector)?.[1];
    const attr = /^\[([\w-]+)\]$/.exec(selector)?.[1];
    return this.childNodes.find((c) =>
      name ? c.attrs.name === name : attr ? attr in c.attrs : false,
    );
  }
  addEventListener(type: string, listener: () => void) {
    (this.listeners[type] ??= []).push(listener);
  }
  click() {
    for (const listener of this.listeners.click ?? []) listener();
  }
  focus() {}
}

/** The named controls in a piece of the shipped HTML, with their default values. */
function controlsIn(html: string) {
  const controls: { name: string; value: string; checked: boolean }[] = [];
  for (const match of html.matchAll(
    /<(input|textarea|select)\b([^>]*)(?:>([\s\S]*?)<\/\1>|\/?>)/g,
  )) {
    const [, tag, attrs = "", content = ""] = match;
    const name = /\bname="([^"]+)"/.exec(attrs)?.[1];
    if (!name) continue;
    let value = /\bvalue="([^"]*)"/.exec(attrs)?.[1] ?? content;
    if (tag === "select") {
      const options = [...content.matchAll(/<option\b([^>]*)>/g)];
      const option = options.find((o) => /\bselected\b/.test(o[1]!)) ?? options[0];
      value = /\bvalue="([^"]*)"/.exec(option?.[1] ?? "")?.[1] ?? "";
    }
    controls.push({ name, value, checked: /\bchecked\b/.test(attrs) });
  }
  return controls;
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
  // Each program row is a clone of the shipped <template>: its named controls and remove button.
  const rowHtml = html.slice(
    html.indexOf('<template id="therapy-row">'),
    html.indexOf("</template>", html.indexOf('<template id="therapy-row">')),
  );
  assert.ok(rowHtml.includes("data-remove-therapy"), "therapy row template has a remove button");
  const therapyRow = {
    content: {
      firstElementChild: {
        cloneNode() {
          const row = new Element();
          for (const { name, value, checked } of controlsIn(rowHtml)) {
            const control = new Element();
            control.setAttribute("name", name);
            control.value = value;
            control.checked = checked;
            row.append(control);
          }
          const remove = new Element();
          remove.setAttribute("data-remove-therapy", "");
          row.append(remove);
          return row;
        },
      },
    },
  };
  const elements = new Map<string, unknown>([
    ["#training-days", new Element()],
    ["#conditions", new Element()],
    ["#due-date", new Element()],
    ["#constraints", new Element()],
    ["#profile-title", new Element()],
    ["#therapies", new Element()],
    ["#add-therapy", new Element()],
    ["#therapy-row", therapyRow],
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
      const containers = [...elements.values()].filter((e): e is Element => e instanceof Element);
      return containers.flatMap((container) =>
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
  vm.runInContext(
    "renderDashboard = () => {}; show = () => {}; loadDining = () => {}; loadShopping = () => {};",
    context,
  );
  const client = context as {
    addTherapyRow: () => void;
    fillProfile: (p: Partial<Profile> | null) => void;
    readProfile: () => Profile;
    saveProfile: (event: {
      preventDefault(): void;
      submitter: { disabled: boolean };
    }) => Promise<void>;
  };
  const rows = () => (elements.get("#therapies") as Element).childNodes;
  /** Sets a program row's controls, by the names the template gives them. */
  const setRow = (row: Element, values: Record<string, string | boolean>) => {
    for (const [name, value] of Object.entries(values)) {
      const control = row.querySelector(`[name="${name}"]`)!;
      if (typeof value === "boolean") control.checked = value;
      else control.value = value;
    }
  };
  const rowValues = (row: Element) =>
    Object.fromEntries(
      row.childNodes
        .filter((c) => c.attrs.name)
        .map((c) => [c.attrs.name, c.attrs.name === "therapyActive" ? c.checked : c.value]),
    );
  return {
    client,
    controls,
    elements: elements as Map<string, Element>,
    requests,
    context,
    rows,
    setRow,
    rowValues,
  };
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
    const { client, controls, elements, requests, context, rows, setRow } = profileClient(base);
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
    };
    for (const [name, value] of Object.entries(expanded)) controls[name]!.value = value;
    // Three programs: PT and OT for separate things, plus a past one kept on file.
    assert.equal(rows().length, 0);
    const programs = [
      {
        therapyKind: "pt",
        therapyActive: true,
        therapyCondition: "Shoulder rehabilitation\nImprove mobility",
        therapyExercises: "Band rotations 3x15\nWall slides 2x10",
        therapyRestrictions: "No overhead pressing\nStop if painful",
      },
      {
        therapyKind: "ot",
        therapyActive: true,
        therapyCondition: "Right hand tendon repair",
        therapyExercises: "Putty grip squeezes",
        therapyRestrictions: "No heavy gripping",
      },
      {
        therapyKind: "pt",
        therapyActive: false,
        therapyCondition: "Old ankle sprain",
        therapyExercises: "Calf raises",
        therapyRestrictions: "",
      },
    ];
    for (const program of programs) {
      client.addTherapyRow();
      // A new row starts as an attended program.
      assert.equal(rows().at(-1)!.querySelector('[name="therapyActive"]')!.checked, true);
      setRow(rows().at(-1)!, program);
    }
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
    assert.deepEqual(
      expected.therapies.map((t: { kind: string; active: boolean }) => [t.kind, t.active]),
      [
        ["pt", true],
        ["ot", true],
        ["pt", false],
      ],
    );

    const reload = profileClient(base);
    const state = await (await fetch(base + "/api/state")).json();
    assert.deepEqual(state.profile, expected);
    reload.client.fillProfile(state.profile);
    for (const [name, value] of Object.entries(expanded))
      assert.equal(reload.controls[name]!.value, value, name);
    assert.deepEqual(reload.rows().map(reload.rowValues), programs);
    assert.deepEqual(JSON.parse(JSON.stringify(reload.client.readProfile())), expected);

    // An unrelated update preserves every expanded value, including every program.
    vm.runInContext(`state = { profile: ${JSON.stringify(state.profile)} };`, reload.context);
    reload.controls.goalNotes!.value = "Updated goal";
    await reload.client.saveProfile({ preventDefault() {}, submitter: button });
    const updated = await (await fetch(base + "/api/state")).json();
    assert.deepEqual(updated.profile, { ...expected, goalNotes: "Updated goal" });
    assert.deepEqual(new Store(dir).profile, updated.profile);

    // Zero, blank optional numbers and a removed program must survive updates too.
    reload.controls.foodBudgetAmount!.value = "0";
    reload.controls.drinksPerWeek!.value = "";
    reload.rows()[1]!.querySelector("[data-remove-therapy]")!.click();
    await reload.client.saveProfile({ preventDefault() {}, submitter: button });
    const cleared = new Store(dir).profile!;
    assert.equal(cleared.foodBudgetAmount, 0);
    assert.equal(cleared.drinksPerWeek, null);
    assert.deepEqual(cleared.therapies, [expected.therapies[0], expected.therapies[2]]);
    reload.client.fillProfile(cleared);
    assert.equal(reload.controls.foodBudgetAmount!.value, "0");
    assert.equal(reload.controls.drinksPerWeek!.value, "");
    assert.equal(reload.rows().length, 2);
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
    // The place's own kitchen and food, sent only when set.
    vm.runInContext(
      `placeRows[0].cookingMinutes.value = "15";
       placeRows[0].foodSource.value = "kitchenette";`,
      context,
    );
    assert.deepEqual(JSON.parse(JSON.stringify(client.readProfile().otherPlaces[0])), {
      ...sent.otherPlaces[0],
      cookingMinutes: 15,
      foodSource: "kitchenette",
    });
    await client.saveProfile({ preventDefault() {}, submitter: { disabled: false } });
    const saved = new Store(dir).profile!;
    assert.equal(saved.placeName, "WPI apartment");
    assert.equal(saved.otherPlaces[0]?.name, "Parents' house");
    assert.equal(saved.otherPlaces[0]?.cookingMinutes, 15);
    assert.equal(saved.otherPlaces[0]?.foodSource, "kitchenette");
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

/** A real server on a store of its own, and the profile form part-way through its pages. */
async function pagedProfile(t: TestContext) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "coach-place-ids-"));
  const store = new Store(dir);
  const { asker } = scriptedAsker(() => WORKOUT);
  const server = createServer({
    app: { status: async () => [] },
    store,
    planner: new Planner(asker, store),
    publicDir: path.join(ROOT, "public"),
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });
  const page = profileClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  page.elements.set("#profile-step-count", new Element());
  // Three pages, so a save from the first or second one leaves the form open.
  vm.runInContext(
    `profilePages = [{}, {}, {}];
     showProfilePage = (index) => { profilePage = index; };
     loadModels = () => {};
     buildPlan = () => {};`,
    page.context,
  );
  const run = (code: string) => vm.runInContext(code, page.context);
  return {
    store,
    run,
    fill: (saved: Profile) => {
      page.client.fillProfile(saved);
    },
    addPlace: (name: string) => {
      run(`addPlaceRow(); placeRows.at(-1).name.value = ${JSON.stringify(name)};`);
    },
    removePlace: (name: string) => {
      run(`removePlaceRow(placeRows.find((row) => row.name.value === ${JSON.stringify(name)}))`);
    },
    save: async () => {
      const errors = page.elements.get("#profile-errors")!;
      await page.client.saveProfile({ preventDefault() {}, submitter: { disabled: false } });
      assert.equal(errors.hidden, true, "the profile saves");
    },
  };
}

/** Each saved location's id, by its name. */
const placeIds = (saved: Profile) =>
  Object.fromEntries(saved.otherPlaces.map((place) => [place.name, place.id]));

test("saving a finished profile again keeps a new location's id and its dates", async (t) => {
  const { store, run, fill, addPlace, save } = await pagedProfile(t);
  store.saveProfile(profile());
  run(`state = { profile: ${JSON.stringify(store.profile)} };`);
  fill(store.profile!);
  addPlace("Lake cabin");
  await save();
  const ids = placeIds(store.profile!);
  const stay = { placeId: ids["Lake cabin"]!, from: "2026-01-05" };
  store.setStay(stay, "2026-01-05");

  await save();
  assert.deepEqual(placeIds(store.profile!), ids);
  assert.deepEqual(store.stays, [stay]);
});

test("a location added during setup keeps its id through every page and the finish", async (t) => {
  const { store, run, fill, addPlace, save } = await pagedProfile(t);
  run("state = { profile: null };");
  fill(profile());
  addPlace("Lake cabin");
  await save();
  const ids = placeIds(store.profileDraft!.profile);
  assert.ok(ids["Lake cabin"]);
  await save();
  assert.deepEqual(placeIds(store.profileDraft!.profile), ids);
  await save();
  assert.deepEqual(placeIds(store.profile!), ids);
});

test("removing and adding locations around a save never swaps their ids", async (t) => {
  const { store, run, fill, addPlace, removePlace, save } = await pagedProfile(t);
  store.saveProfile(profile());
  run(`state = { profile: ${JSON.stringify(store.profile)} };`);
  fill(store.profile!);
  addPlace("Lake cabin");
  addPlace("Hotel");
  addPlace("Parents' house");
  // The rows change while the save is still on its way.
  const saving = save();
  removePlace("Lake cabin");
  addPlace("Office");
  await saving;
  const first = placeIds(store.profile!);

  await save();
  const second = placeIds(store.profile!);
  assert.deepEqual(Object.keys(second), ["Hotel", "Parents' house", "Office"]);
  assert.equal(second.Hotel, first.Hotel);
  assert.equal(second["Parents' house"], first["Parents' house"]);
  assert.ok(!Object.values(first).includes(second.Office!), "the new location gets its own id");

  // And between two saves.
  run("profilePage = 0;");
  removePlace("Hotel");
  addPlace("Gym in town");
  await save();
  const third = placeIds(store.profile!);
  assert.deepEqual(Object.keys(third), ["Parents' house", "Office", "Gym in town"]);
  assert.equal(third["Parents' house"], first["Parents' house"]);
  assert.equal(third.Office, second.Office);
});

test("the add button stops at 20 programs and a new profile starts with none", () => {
  const { client, elements, rows } = profileClient("");
  client.fillProfile(profile({ therapies: [{ kind: "ot" }] }));
  assert.equal(rows().length, 1);
  client.fillProfile(null);
  assert.equal(rows().length, 0);
  for (let i = 0; i < 19; i++) client.addTherapyRow();
  assert.equal(elements.get("#add-therapy")!.disabled, false);
  client.addTherapyRow();
  assert.equal(rows().length, 20);
  assert.equal(elements.get("#add-therapy")!.disabled, true);
  rows()[0]!.querySelector("[data-remove-therapy]")!.click();
  assert.equal(elements.get("#add-therapy")!.disabled, false);
});

test("each coach-decides box saves 'auto' and greys out its number", async () => {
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
  const fields = [
    "mealsPerDay",
    "sessionMinutes",
    "maxSessionsPerDay",
    "cookingMinutes",
    "eatingMinutes",
  ] as const;
  try {
    const { client, controls, context } = profileClient(base);
    const initial = profile({ mealsPerDay: 4, sessionMinutes: 50, maxSessionsPerDay: 2 });
    client.fillProfile(initial);
    vm.runInContext(`state = { profile: ${JSON.stringify(initial)} };`, context);
    for (const name of fields) {
      assert.equal(controls[`${name}Auto`]!.checked, false, name);
      assert.notEqual((controls[name] as unknown as { disabled?: boolean }).disabled, true, name);
      controls[`${name}Auto`]!.checked = true;
    }
    const read = client.readProfile();
    for (const name of fields) assert.equal(read[name], "auto", name);
    await client.saveProfile({ preventDefault() {}, submitter: { disabled: false } });
    const saved = new Store(dir).profile!;
    for (const name of fields) assert.equal(saved[name], "auto", name);

    const reload = profileClient(base);
    reload.client.fillProfile(saved);
    for (const name of fields) {
      assert.equal(reload.controls[`${name}Auto`]!.checked, true, name);
      const input = reload.controls[name] as unknown as { disabled?: boolean; value: string };
      assert.equal(input.disabled, true, name);
      assert.notEqual(input.value, "auto", `${name} keeps a number in the box`);
    }
    // A profile with numbers clears the boxes and turns the inputs back on.
    reload.client.fillProfile(initial);
    assert.equal(reload.controls.mealsPerDayAuto!.checked, false);
    assert.equal((reload.controls.mealsPerDay as unknown as { disabled: boolean }).disabled, false);
    assert.equal(reload.controls.mealsPerDay!.value, "4");
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the dashboard's Budget & time panel marks only a real limit as over", () => {
  const { context } = profileClient("");
  const base: MealGuidance = {
    dailyBudget: 12,
    budgetNote: "84 weekly ÷ 7",
    cookingMinutes: 45,
    eatingMinutes: 20,
    maxDrinks: 1,
    drinkingNote: "Up to one on a rest day.",
    estimatedCost: 11.5,
    totalPrepMinutes: 40,
    drinks: 0,
  };
  const text = (el: Element): string => el.textContent + el.childNodes.map(text).join("");
  /** Renders the panel through the real public/app.js code. */
  const panel = (g: MealGuidance) => {
    const el = vm.runInContext(`mealGuidance(${JSON.stringify(g)})`, context) as Element;
    const [eyebrow, items] = el.childNodes;
    assert.equal(text(eyebrow!), "Budget & time");
    const lines = items!.childNodes.map(text);
    // Same wording as the text plan, which puts cooking and eating on one line.
    assert.deepEqual(
      lines,
      mealGuidanceLines(g).flatMap((line) => line.split(" · ")),
    );
    return { over: el.className.split(" ").includes("over"), lines };
  };

  // Numeric limits: over only once the plan passes one of them.
  const within = panel(base);
  assert.equal(within.over, false);
  assert.ok(within.lines.includes("Cooking: 40 of 45 min today"));
  assert.ok(within.lines.includes("Eating: up to 20 min a meal"));
  assert.equal(panel({ ...base, totalPrepMinutes: 45 }).over, false, "cooking at the limit");
  assert.equal(panel({ ...base, totalPrepMinutes: 46 }).over, true, "cooking over the limit");
  assert.equal(panel({ ...base, estimatedCost: 12.5 }).over, false, "budget within 5%");
  assert.equal(panel({ ...base, estimatedCost: 12.7 }).over, true, "budget more than 5% over");
  assert.equal(panel({ ...base, drinks: 2 }).over, true, "drinks over the limit");

  // Cooking and eating left to the coach: no limit, so never over, however long the meals take.
  const coach = { ...base, cookingMinutes: null, eatingMinutes: null, totalPrepMinutes: 240 };
  const open = panel(coach);
  assert.equal(open.over, false);
  assert.ok(open.lines.includes("Cooking: 240 min today, left to the coach"));
  assert.ok(open.lines.includes("Eating: left to the coach"));
  // No budget set is no limit either.
  assert.equal(
    panel({ ...coach, dailyBudget: null, budgetNote: "", estimatedCost: 500 }).over,
    false,
    "no budget set",
  );
  // A null limit doesn't hide a real one that is exceeded.
  assert.equal(panel({ ...coach, estimatedCost: 20 }).over, true, "budget still counts");
  assert.equal(panel({ ...coach, drinks: 3 }).over, true, "drinks still count");
});

test("the due date is offered when the notes mention gestational diabetes in short", () => {
  const { client, elements } = profileClient("http://127.0.0.1");
  for (const [medicalNotes, hidden] of [
    ["GDM", false],
    ["gest. diabetes", false],
    ["type 2 diabetes", true],
  ] as const) {
    client.fillProfile(profile({ medicalNotes }));
    assert.equal(elements.get("#due-date")!.hidden, hidden, medicalNotes);
  }
});
