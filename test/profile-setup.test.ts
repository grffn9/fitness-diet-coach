import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import vm from "node:vm";
import { ROOT } from "../src/app.ts";
import { Planner } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { profile, scriptedAsker, WORKOUT } from "./helpers.ts";

const dir = mkdtempSync(path.join(os.tmpdir(), "coach-setup-"));
after(() => rmSync(dir, { recursive: true, force: true }));

async function startServer(store: Store) {
  const { asker } = scriptedAsker(() => WORKOUT);
  const server = createServer({
    app: { status: async () => [] },
    store,
    planner: new Planner(asker, store),
    publicDir: path.join(ROOT, "public"),
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = (method: string, url: string, body?: unknown) =>
    fetch(base + url, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const close = () =>
    new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  return { base, send, close };
}

test("a setup draft persists on disk apart from the profile and is cleared once it is saved", () => {
  const draftDir = mkdtempSync(path.join(dir, "store-"));
  const store = new Store(draftDir);
  assert.equal(store.profileDraft, null);
  store.saveProfileDraft({ profile: profile({ name: "Draft" }), step: 2 });
  const reloaded = new Store(draftDir);
  assert.equal(reloaded.profile, null);
  assert.equal(reloaded.profileDraft?.step, 2);
  assert.equal(reloaded.profileDraft?.profile.name, "Draft");
  reloaded.saveProfile(profile());
  assert.equal(new Store(draftDir).profileDraft, null);
});

test("saving a setup page keeps a draft without creating the profile", async () => {
  const store = new Store(mkdtempSync(path.join(dir, "server-")));
  const { base, send, close } = await startServer(store);
  try {
    const bad = await send("PUT", "/api/profile/draft", { profile: { age: 5 }, step: 1 });
    assert.equal(bad.status, 400);
    assert.ok((await bad.json()).problems.includes("Age must be a number from 13 to 100"));
    assert.equal(store.profileDraft, null);

    const badStep = await send("PUT", "/api/profile/draft", { profile: profile(), step: -1 });
    assert.equal(badStep.status, 400);

    const ok = await send("PUT", "/api/profile/draft", {
      profile: profile({ name: "Half done" }),
      step: 1,
    });
    assert.equal(ok.status, 200);
    const state = await ok.json();
    assert.equal(state.profile, null);
    assert.equal(state.draft.step, 1);
    assert.equal(state.draft.profile.name, "Half done");
    assert.equal(store.profile, null);

    // A draft is not a profile, so nothing plans from it yet.
    const plan = await send("POST", "/api/plan", { date: state.today });
    assert.equal(plan.status, 409);

    const reloaded = await (await fetch(`${base}/api/state`)).json();
    assert.equal(reloaded.draft.profile.name, "Half done");

    const done = await send("PUT", "/api/profile", profile({ name: "Done" }));
    assert.equal(done.status, 200);
    assert.equal((await done.json()).draft, undefined);
    assert.equal(store.profileDraft, null);

    // Once set up, edits go straight to the profile.
    const late = await send("PUT", "/api/profile/draft", { profile: profile(), step: 0 });
    assert.equal(late.status, 409);
  } finally {
    await close();
  }
});

// ---------- The paged form in the browser ----------

/** Just enough DOM to run the page's own profile code against the shipped form. */
class FakeElement {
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
  disabled = false;
  className = "";
  style: Record<string, string> = {};
  dataset: Record<string, string> = {};
  attrs: Record<string, string> = {};
  childNodes: FakeElement[] = [];
  legend: FakeElement | undefined;
  id: string;
  private listeners: Record<string, ((event: unknown) => unknown)[]> = {};
  constructor(id = "") {
    this.id = id;
  }
  setAttribute(key: string, value: string) {
    this.attrs[key] = value;
    if (key === "value") this.value = value;
    if (key === "checked") this.checked = true;
  }
  removeAttribute(key: string) {
    delete this.attrs[key];
  }
  get children() {
    return this.childNodes;
  }
  append(child: FakeElement) {
    this.childNodes.push(child);
  }
  replaceChildren(...children: FakeElement[]) {
    this.childNodes = children;
  }
  addEventListener(type: string, listener: (event: unknown) => unknown) {
    (this.listeners[type] ??= []).push(listener);
  }
  click() {
    return Promise.all(
      (this.listeners.click ?? []).map((f) => f({ preventDefault() {}, target: this })),
    );
  }
  closest(): FakeElement | null {
    return null;
  }
  focus() {}
  scrollIntoView() {}
  querySelector(selector: string) {
    return selector === "legend" ? this.legend : undefined;
  }
  *walk(): Generator<FakeElement> {
    yield this;
    for (const child of this.childNodes) yield* child.walk();
  }
}

const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
const formStart = html.indexOf('<form id="profile-form"');
const formHtml = html.slice(formStart, html.indexOf("</form>", formStart));
const LEGENDS = [...formHtml.matchAll(/<fieldset\b[^>]*>\s*<legend>([\s\S]*?)<\/legend>/g)].map(
  (m) => m[1]!.replace(/&amp;/g, "&").trim(),
);

function setupClient(base: string) {
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  const controls: Record<string, FakeElement> = {};
  const defaults: Record<string, string> = {};
  for (const match of formHtml.matchAll(
    /<(input|textarea|select)\b([^>]*)(?:>([\s\S]*?)<\/\1>|\/?>)/g,
  )) {
    const [, tag, attrs = "", content = ""] = match;
    const name = /\bname="([^"]+)"/.exec(attrs)?.[1];
    if (!name) continue;
    const control = new FakeElement();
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
  const fieldsets = LEGENDS.map((text) => {
    const fieldset = new FakeElement();
    fieldset.legend = Object.assign(new FakeElement(), { textContent: text });
    return fieldset;
  });
  const elements = new Map<string, FakeElement>();
  const byId = (selector: string) => {
    if (!elements.has(selector)) elements.set(selector, new FakeElement(selector.slice(1)));
    return elements.get(selector)!;
  };
  const form = {
    ...controls,
    reset() {
      for (const [name, control] of Object.entries(controls)) {
        control.value = defaults[name]!;
        control.checked = false;
      }
    },
    querySelectorAll(selector: string) {
      if (selector === ":scope > fieldset") return fieldsets;
      const name = /name="([^"]+)"/.exec(selector)?.[1];
      return [...elements.values()]
        .flatMap((el) => [...el.walk()])
        .filter((el) => el.attrs.name === name && el.checked);
    },
  };
  const requests: { method: string; url: string; body: unknown }[] = [];
  const views: string[] = [];
  const context = vm.createContext({
    Node: FakeElement,
    URL,
    window: { location: { protocol: "http:" } },
    localStorage: { getItem: () => null },
    document: {
      querySelector: (selector: string) => (selector === "#profile-form" ? form : byId(selector)),
      querySelectorAll: () => [],
      createElement: () => new FakeElement(),
      createTextNode: (text: string) => Object.assign(new FakeElement(), { textContent: text }),
    },
    fetch: (url: string, options: RequestInit) => {
      requests.push({
        method: options.method ?? "GET",
        url,
        body: options.body ? JSON.parse(String(options.body)) : undefined,
      });
      return fetch(base + url, options);
    },
    views,
  });
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  vm.runInContext(
    "renderDashboard = () => {}; show = (v) => views.push(v); loadDining = () => {};" +
      "loadModels = () => {}; loadShopping = () => {}; buildPlan = () => {};",
    context,
  );
  vm.runInContext("setupProfilePages()", context);
  const run = <T>(code: string) => vm.runInContext(code, context) as T;
  const next = byId("#profile-next");
  const page = () => fieldsets.findIndex((f) => !f.hidden);
  const stepButtons = () => byId("#profile-steps").childNodes.map((li) => li.childNodes[0]!);
  const submit = (button = next) =>
    run<(e: unknown) => Promise<void>>("saveProfile")({ preventDefault() {}, submitter: button });
  return { controls, fieldsets, byId, requests, views, run, next, page, stepButtons, submit };
}

test("the page has the controls the paged profile needs", () => {
  for (const id of [
    "profile-steps",
    "profile-step-count",
    "profile-progress",
    "profile-back",
    "profile-next",
    "profile-done",
    "profile-setup-note",
  ]) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.ok(LEGENDS.length >= 5, "the form should have a fieldset per section");
});

test("diet questions are split over three shorter pages", () => {
  const pages = new Map(
    [...formHtml.matchAll(/<fieldset>\s*<legend>([\s\S]*?)<\/legend>([\s\S]*?)<\/fieldset>/g)].map(
      (m) => [
        m[1]!.replace(/&amp;/g, "&").trim(),
        [...m[2]!.matchAll(/\bname="([^"]+)"/g)].map((n) => n[1]),
      ],
    ),
  );
  assert.ok(!LEGENDS.includes("Diet, budget & drinking"), "the long page is gone");
  const want: Record<string, string[]> = {
    "Diet and meals": [
      "dietStyle",
      "mealsPerDayAuto",
      "mealsPerDay",
      "cookingMinutesAuto",
      "cookingMinutes",
      "eatingMinutesAuto",
      "eatingMinutes",
      "dietNotes",
    ],
    "Allergies and foods": ["allergies", "dislikes", "favoriteMeals"],
    "Budget and drinking": [
      "foodBudgetAmount",
      "foodBudgetPeriod",
      "foodBudgetNotes",
      "drinkingLevel",
      "drinksPerWeek",
      "drinkingNotes",
    ],
  };
  for (const [legend, names] of Object.entries(want)) {
    assert.deepEqual(pages.get(legend), names, legend);
  }
  // The constraint chips are drawn into this page's #constraints box.
  assert.match(
    formHtml,
    /<legend>Allergies and foods<\/legend>\s*<div class="field">\s*<span class="label">Constraints<\/span>\s*<div class="chips" id="constraints">/,
  );
  const order = Object.keys(want).map((legend) => LEGENDS.indexOf(legend));
  assert.deepEqual(
    order,
    [order[0], order[0]! + 1, order[0]! + 2],
    "the three pages follow each other",
  );
});

test("setup asks one section per page, saves each page as a draft and finishes on the last", async () => {
  const store = new Store(mkdtempSync(path.join(dir, "setup-ui-")));
  const { base, close } = await startServer(store);
  try {
    const ui = setupClient(base);
    const draft = () => store.profileDraft;
    const saved = () => store.profile;
    ui.run("state = { profile: null }; openProfile();");
    assert.equal(ui.page(), 0);
    assert.equal(ui.fieldsets.filter((f) => !f.hidden).length, 1);
    assert.equal(ui.byId("#profile-step-count").textContent, `Section 1 of ${LEGENDS.length}`);
    assert.equal(ui.byId("#profile-back").hidden, true);
    assert.equal(ui.byId("#profile-done").hidden, true);
    assert.equal(ui.byId("#profile-setup-note").hidden, false);
    assert.equal(ui.next.textContent, "Save and continue");
    assert.deepEqual(
      ui.stepButtons().map((b) => b.disabled),
      LEGENDS.map((_, i) => i > 0),
    );

    // A problem on this page keeps it open and saves nothing.
    ui.controls.age!.value = "5";
    await ui.submit();
    assert.equal(ui.page(), 0);
    assert.equal(ui.byId("#profile-errors").hidden, false);
    assert.equal(draft(), null);

    ui.controls.age!.value = "31";
    ui.controls.height!.value = "180";
    ui.controls.weight!.value = "80";
    await ui.submit();
    assert.deepEqual(ui.requests.at(-1)!.url, "/api/profile/draft");
    assert.equal((ui.requests.at(-1)!.body as { step: number }).step, 1);
    assert.equal(ui.page(), 1);
    assert.equal(ui.byId("#profile-errors").hidden, true);
    assert.equal(ui.byId("#profile-back").hidden, false);
    assert.equal(saved(), null);
    assert.equal(draft()?.profile.age, 31);
    assert.equal(draft()?.step, 1);

    // Back moves without saving; continuing saves again.
    const before = ui.requests.length;
    ui.run("profileBack()");
    assert.equal(ui.page(), 0);
    assert.equal(ui.requests.length, before);
    await ui.submit();
    assert.equal(ui.page(), 1);

    ui.controls.goalNotes!.value = "Run a 10K";
    for (let i = 1; i < LEGENDS.length - 1; i++) await ui.submit();
    assert.equal(ui.page(), LEGENDS.length - 1);
    assert.equal(draft()?.profile.goalNotes, "Run a 10K");
    assert.equal(ui.next.textContent, "Finish setup");

    await ui.submit();
    assert.equal(ui.requests.at(-1)!.url, "/api/profile");
    assert.equal(saved()?.age, 31);
    assert.equal(saved()?.goalNotes, "Run a 10K");
    assert.equal(draft(), null);
    assert.equal(ui.views.at(-1), "dashboard");
  } finally {
    await close();
  }
});

test("setup resumes on the furthest saved page with the saved answers", async () => {
  const store = new Store(mkdtempSync(path.join(dir, "resume-ui-")));
  store.saveProfileDraft({ profile: profile({ age: 44, goalNotes: "Hike" }), step: 2 });
  const { base, close } = await startServer(store);
  try {
    const ui = setupClient(base);
    await ui.run<() => Promise<void>>("loadInitialView")();
    assert.equal(ui.views.at(-1), "profile");
    assert.equal(ui.page(), 2);
    assert.equal(ui.controls.age!.value, "44");
    assert.equal(ui.controls.goalNotes!.value, "Hike");
    assert.equal(ui.byId("#profile-title").textContent, "Set up your profile");
    assert.deepEqual(
      ui.stepButtons().map((b) => b.disabled),
      LEGENDS.map((_, i) => i > 2),
    );

    // An earlier section opens from the list, saving this page on the way.
    await ui.stepButtons()[0]!.click();
    assert.equal(ui.page(), 0);
    assert.equal(ui.requests.at(-1)!.url, "/api/profile/draft");
    assert.equal(store.profileDraft?.step, 2, "the furthest page reached is kept");
  } finally {
    await close();
  }
});

test("editing a set-up profile saves each page to the profile and opens any section", async () => {
  const store = new Store(mkdtempSync(path.join(dir, "edit-ui-")));
  store.saveProfile(profile());
  const { base, close } = await startServer(store);
  try {
    const ui = setupClient(base);
    const state = await (await fetch(`${base}/api/state`)).json();
    ui.run(`state = ${JSON.stringify(state)}; openProfile();`);
    assert.equal(ui.page(), 0);
    assert.equal(ui.byId("#profile-title").textContent, "Your profile");
    assert.equal(ui.byId("#profile-setup-note").hidden, true);
    assert.equal(ui.byId("#profile-done").hidden, false);
    assert.deepEqual(
      ui.stepButtons().map((b) => b.disabled),
      LEGENDS.map(() => false),
    );

    ui.controls.goalNotes!.value = "Bench 100 kg";
    await ui.stepButtons()[3]!.click();
    assert.equal(ui.page(), 3);
    assert.equal(ui.requests.at(-1)!.url, "/api/profile");
    assert.equal(store.profile?.goalNotes, "Bench 100 kg");
    assert.equal(store.profileDraft, null);
    assert.equal(ui.views.length, 0, "saving a page stays on the profile");

    // A new planning time can bring in another shopping list, so it's read again.
    ui.run('loadShopping = () => views.push("shopping read")');
    await ui.submit(ui.byId("#profile-done"));
    assert.deepEqual(ui.views, ["dashboard", "shopping read"]);

    // The dashboard's "manage locations" link opens the page that holds them.
    const places = LEGENDS.indexOf("Where you train and eat");
    assert.ok(places > 0, "the form has a Where you train and eat section");
    ui.byId("#other-places").closest = () => ui.fieldsets[places]!;
    ui.run("showProfilePage(0); openPlacesOnProfile(false)");
    assert.equal(ui.page(), places);
    assert.equal(ui.views.at(-1), "profile");

    ui.run("openProfile(); showProfilePage(profilePages.length - 1);");
    assert.equal(ui.next.textContent, "Save and go to dashboard");
    assert.equal(ui.byId("#profile-done").hidden, true);
  } finally {
    await close();
  }
});
