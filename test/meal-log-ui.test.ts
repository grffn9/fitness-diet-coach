import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { ROOT } from "../src/app.ts";
import { dayIntake } from "../src/meal-log.ts";
import type { DayPlan, LoggedMeal } from "../src/types.ts";
import { profile } from "./helpers.ts";
import { burritoEstimate, logged, planFor, TODAY } from "./meal-fixtures.ts";

// A small DOM: enough for h(), fill() and the meals card, with listeners that tests can fire.
class Node {
  tagName = "";
  className = "";
  textContent = "";
  hidden = false;
  disabled = false;
  checked = false;
  value = "";
  attrs: Record<string, string> = {};
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  childNodes: Node[] = [];
  listeners: Record<string, ((event: unknown) => unknown)[]> = {};
  files?: { name: string; type: string; size: number }[];
  setAttribute(key: string, value: string) {
    this.attrs[key] = value;
    if (key === "value") this.value = value;
    if (key === "checked") this.checked = true;
    if (key === "disabled") this.disabled = true;
  }
  append(...children: Node[]) {
    this.childNodes.push(...children);
  }
  replaceChildren(...children: Node[]) {
    this.childNodes = children;
  }
  addEventListener(type: string, listener: (event: unknown) => unknown) {
    (this.listeners[type] ??= []).push(listener);
  }
  async fire(type: string, event: Record<string, unknown> = {}) {
    for (const listener of this.listeners[type] ?? []) {
      await listener({ target: this, preventDefault() {}, ...event });
    }
  }
  focus() {}
  scrollIntoView() {}
  querySelectorAll() {
    return [];
  }
  classList = { toggle() {} };
}

const text = (node: Node): string =>
  [node.textContent, ...node.childNodes.map(text)].filter(Boolean).join(" ");

function all(node: Node, match: (n: Node) => boolean): Node[] {
  return [...(match(node) ? [node] : []), ...node.childNodes.flatMap((c) => all(c, match))];
}

function harness(fetcher: (url: string, body: Record<string, unknown>, method: string) => unknown) {
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  const elements = new Map<string, Node>();
  const requests: { url: string; method: string; body: Record<string, unknown> }[] = [];
  class FileReader {
    result = "";
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(file: { type: string; name: string }) {
      this.result = `data:${file.type};base64,${Buffer.from(file.name).toString("base64")}`;
      this.onload?.();
    }
  }
  const context = vm.createContext({
    URL,
    Node,
    FileReader,
    window: { location: { protocol: "http:" }, scrollTo() {} },
    document: {
      querySelector(selector: string) {
        if (!elements.has(selector)) elements.set(selector, new Node());
        return elements.get(selector);
      },
      querySelectorAll: () => [],
      createElement: (tag: string) => Object.assign(new Node(), { tagName: tag.toUpperCase() }),
      createTextNode: (value: string) => Object.assign(new Node(), { textContent: value }),
    },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    setInterval: () => 1,
    clearInterval() {},
    fetch: async (url: string, options: RequestInit = {}) => {
      const body = options.body
        ? (JSON.parse(String(options.body)) as Record<string, unknown>)
        : {};
      const method = options.method ?? "GET";
      requests.push({ url, method, body });
      const answer = (await fetcher(url, body, method)) as { status?: number; body: unknown };
      return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
    },
  });
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  const card = () => context.document.querySelector("#meals-card") as Node;
  return {
    context: context as unknown as Record<string, unknown> & {
      renderMeals: (plan: DayPlan | null) => void;
      readMealPhoto: (event: unknown) => Promise<void>;
      readSwapPhoto: (event: unknown) => Promise<void>;
    },
    requests,
    card,
    setState(value: unknown) {
      vm.runInContext(`state = ${JSON.stringify(value)}; selectedDay = "today";`, context);
    },
    render() {
      vm.runInContext("renderMeals(currentPlan())", context);
    },
    button(label: RegExp, within: Node = card()) {
      const found = all(within, (n) => n.tagName === "BUTTON" && label.test(text(n)));
      assert.ok(found.length, `no button matching ${label} in: ${text(within)}`);
      return found[0]!;
    },
    field(name: string) {
      const found = all(card(), (n) => n.attrs.name === name);
      assert.ok(found.length, `no field named ${name}`);
      return found[0]!;
    },
  };
}

function stateWith(plan: DayPlan, logs: LoggedMeal[] = []) {
  return {
    profile: profile(),
    today: TODAY,
    tomorrow: "2026-12-21",
    next: TODAY,
    plans: { [TODAY]: plan },
    planning: [],
    targets: plan.meals.targets,
    targetsByDate: { [TODAY]: plan.meals.targets },
    intake: { [TODAY]: dayIntake(TODAY, plan, logs) },
    checkIns: [],
    history: [],
  };
}

test("a photographed meal is estimated, edited, approved and shown in place of the planned one", async () => {
  const plan = planFor(TODAY);
  let saved: LoggedMeal | null = null;
  const ui = harness((url, body, method) => {
    if (url === "/api/meal-log/estimate") {
      return {
        body: {
          ...burritoEstimate(),
          date: TODAY,
          replaces: body.replaces,
          warnings: ["This meal: 'guacamole' (dislike: avocado)"],
          source: "photo",
          model: "Vision model",
        },
      };
    }
    if (url === "/api/meal-log" && method === "POST") {
      saved = logged({ ...body });
      return { body: { ...stateWith(plan, [saved]), logged: saved } };
    }
    return { body: {} };
  });
  ui.setState(stateWith(plan));
  ui.render();

  // Each planned meal offers to log what was eaten instead.
  const lunch = all(ui.card(), (n) => n.className.split(" ").includes("meal"))[1]!;
  await ui.button(/ate something else/i, lunch).fire("click");
  assert.equal(ui.field("mealReplaces").value, "1", "the lunch is chosen as the meal replaced");

  await ui.context.readMealPhoto({
    target: { files: [{ name: "IMG_0042.jpg", type: "image/jpeg", size: 300_000 }] },
  });
  ui.field("mealNote").value = "no sour cream";
  await ui.field("mealNote").fire("input");
  await ui.button(/^estimate/i).fire("click");

  const estimateCall = ui.requests.find((r) => r.url === "/api/meal-log/estimate");
  assert.ok(estimateCall);
  assert.equal((estimateCall.body.photo as { mime: string }).mime, "image/jpeg");
  assert.equal(estimateCall.body.description, "no sour cream");
  assert.deepEqual(estimateCall.body.replaces, { slot: "Lunch", title: "Lunch bowl" });
  assert.equal(
    ui.requests.some((r) => r.url === "/api/meal-log" && r.method === "POST"),
    false,
    "nothing is logged before approval",
  );
  assert.equal(ui.field("title").value, "Chicken burrito bowl", "the estimate is open for review");
  assert.match(text(ui.card()), /guacamole, 2 tbsp/, "the foods the model saw are listed");
  assert.match(text(ui.card()), /avocado/, "rule warnings are shown for review");

  // The person corrects the calories, then approves.
  const calories = ui.field("calories");
  calories.value = "680";
  await calories.fire("input");
  ui.render(); // A refresh while reviewing keeps the edit.
  assert.equal(ui.field("calories").value, "680");
  await ui.button(/log this meal/i).fire("click");

  const approve = ui.requests.find((r) => r.url === "/api/meal-log" && r.method === "POST");
  assert.ok(approve);
  assert.equal(approve.body.calories, 680);
  assert.equal(approve.body.edited, true);
  assert.deepEqual(approve.body.replaces, { slot: "Lunch", title: "Lunch bowl" });
  assert.equal(approve.body.photo, undefined, "the photo is not sent again to be stored");

  const shown = text(ui.card());
  assert.match(shown, /Replaced by Chicken burrito bowl/);
  assert.match(shown, /2080/, "the calorie bar counts the logged meal, not the lunch bowl");
});

test("with no model that reads photos the user is asked to describe the meal", async () => {
  const plan = planFor(TODAY);
  const ui = harness((url) =>
    url === "/api/meal-log/estimate"
      ? {
          status: 422,
          body: {
            error:
              "No model that can read photos is available. Describe the meal in words instead.",
            code: "MEAL_TEXT_REQUIRED",
            requiresDescription: true,
          },
        }
      : { body: {} },
  );
  ui.setState(stateWith(plan));
  ui.render();
  await ui.button(/log a meal/i).fire("click");
  await ui.context.readMealPhoto({
    target: { files: [{ name: "IMG_0042.jpg", type: "image/jpeg", size: 300_000 }] },
  });
  await ui.button(/^estimate/i).fire("click");
  assert.match(text(ui.card()), /describe the meal/i);
  assert.doesNotMatch(text(ui.card()), /IMG_0042/, "the photo no model can read is dropped");
});

test("a logged meal can be removed, and tomorrow's plan can't be logged against", async () => {
  const plan = planFor(TODAY);
  const meal = logged({ title: "Latte", calories: 190 });
  const ui = harness((url, _body, method) =>
    method === "DELETE" ? { body: stateWith(plan) } : { body: {} },
  );
  ui.setState(stateWith(plan, [meal]));
  ui.render();
  assert.match(text(ui.card()), /Latte/);
  await ui.button(/remove/i).fire("click");
  const removal = ui.requests.find((r) => r.method === "DELETE");
  assert.equal(removal?.url, `/api/meal-log?date=${TODAY}&id=${meal.id}`);
  assert.doesNotMatch(text(ui.card()), /Latte/);

  ui.setState({ ...stateWith(plan), plans: { "2026-12-21": plan } });
  vm.runInContext('selectedDay = "tomorrow"', ui.context as vm.Context);
  ui.render();
  assert.equal(
    all(ui.card(), (n) => n.tagName === "BUTTON" && /ate something else|log a meal/i.test(text(n)))
      .length,
    0,
  );
});

test("a logged meal opens in the review fields with its saved values and is saved in place", async () => {
  const plan = planFor(TODAY);
  const meal = logged({
    title: "Chicken burrito bowl",
    replaces: { slot: "Lunch", title: "Lunch bowl" },
    sodiumMg: 900,
  });
  const ui = harness((url, body, method) => {
    if (method === "PUT") {
      const changed = { ...meal, ...body, edited: true };
      return { body: { ...stateWith(plan, [changed]), logged: changed } };
    }
    return { body: {} };
  });
  ui.setState(stateWith(plan, [meal]));
  ui.render();

  await ui.button(/^edit$/i).fire("click");
  assert.equal(ui.field("title").value, "Chicken burrito bowl");
  assert.equal(ui.field("calories").value, "620");
  assert.equal(ui.field("proteinG").value, "50");
  assert.equal(ui.field("sodiumMg").value, "900");
  assert.equal(ui.field("alcoholDrinks").value, "0");

  // Cancel leaves the meal as it was.
  await ui.button(/cancel/i).fire("click");
  assert.equal(all(ui.card(), (n) => n.attrs.name === "calories").length, 0);
  assert.match(text(ui.card()), /620 kcal/);

  await ui.button(/^edit$/i).fire("click");
  ui.field("calories").value = "720";
  await ui.field("calories").fire("input");
  ui.render(); // A refresh while editing keeps the change.
  assert.equal(ui.field("calories").value, "720");
  ui.field("title").value = "Burrito bowl, extra rice ";
  await ui.field("title").fire("input");
  await ui.button(/save changes/i).fire("click");

  const put = ui.requests.find((r) => r.method === "PUT");
  assert.equal(put?.url, `/api/meal-log?date=${TODAY}&id=${meal.id}`);
  assert.equal(put?.body.calories, 720);
  assert.equal(put?.body.title, "Burrito bowl, extra rice");
  assert.equal(put?.body.sodiumMg, 900, "unchanged numbers are sent as saved");
  assert.equal(
    ui.requests.some((r) => r.url.includes("estimate")),
    false,
    "the model isn't asked again",
  );

  const line = text(all(ui.card(), (n) => n.className === "logged-meal")[0]!);
  assert.match(line, /Burrito bowl, extra rice/);
  assert.match(line, /720 kcal/);
  assert.match(line, /instead of Lunch bowl · edited/);
  assert.match(text(ui.card()), /2120/, "the calorie bar counts the corrected meal");
});

test("a failed edit stays open with the reason", async () => {
  const plan = planFor(TODAY);
  const meal = logged({ title: "Latte", calories: 190 });
  const ui = harness(() => ({ status: 404, body: { error: "No such logged meal" } }));
  ui.setState(stateWith(plan, [meal]));
  ui.render();
  await ui.button(/^edit$/i).fire("click");
  await ui.button(/save changes/i).fire("click");
  assert.match(text(ui.card()), /No such logged meal/);
  assert.equal(ui.field("title").value, "Latte", "the form stays open to try again");
});

test("a caution on the day's targets shows above the meals, outside the folded reasons", () => {
  const caution = "Keto with diabetes: check with your clinician first.";
  const ui = harness(() => ({ body: {} }));
  const banners = () => all(ui.card(), (n) => n.className === "banner warn").map((n) => text(n));
  const plan = planFor(TODAY);
  ui.setState(stateWith(plan));
  ui.render();
  assert.deepEqual(banners(), []);
  plan.meals.targets = { ...plan.meals.targets, why: [caution], caution };
  ui.setState(stateWith(plan));
  ui.render();
  assert.deepEqual(banners(), [caution]);
  const targetsNote = "Your targets have changed since this day was planned.";
  ui.setState(stateWith({ ...plan, meals: { ...plan.meals, targetsNote } }));
  ui.render();
  assert.deepEqual(banners(), [caution, targetsNote]);
});

/** A saved Going out to eat record with one recommended dish and one beer. */
function diningRecord() {
  const item = (fields: Record<string, unknown>) => ({
    description: "",
    modifications: [],
    ingredients: [],
    proteinG: 0,
    carbsG: 0,
    fatG: 0,
    alcoholDrinks: 0,
    why: "",
    warnings: [],
    ...fields,
  });
  return {
    id: "d1",
    date: TODAY,
    createdAt: `${TODAY}T18:00:00Z`,
    venue: "Harbor Grill",
    sourceType: "text",
    menuSummary: "",
    remainingMacros: { calories: 900, proteinG: 60, carbsG: 80, fatG: 30 },
    maxDrinksToday: 2,
    drinkingNote: "",
    recommendations: {
      meals: [
        item({
          rank: 1,
          name: "Grilled salmon and greens",
          category: "meal",
          calories: 560,
          proteinG: 46,
          carbsG: 38,
          fatG: 22,
        }),
      ],
      drinks: [
        item({
          rank: 1,
          name: "Pale ale",
          category: "drink",
          calories: 180,
          carbsG: 15,
          alcoholDrinks: 1.2,
          warnings: ["near today's drinking limit"],
        }),
      ],
      warnings: [],
      notes: "",
    },
    model: "Menu model",
  };
}

test("a dining recommendation opens the meal log review and is logged only once approved", async () => {
  const plan = planFor(TODAY);
  const ui = harness((url, body, method) => {
    if (url === "/api/meal-log" && method === "POST") {
      const saved = logged({ ...body });
      return { body: { ...stateWith(plan, [saved]), logged: saved } };
    }
    return { body: {} };
  });
  ui.setState(stateWith(plan));
  ui.render();
  vm.runInContext(
    `activeDiningRecord = ${JSON.stringify(diningRecord())}; renderDiningResults(activeDiningRecord);`,
    ui.context as vm.Context,
  );
  const results = vm.runInContext('$("#dining-results")', ui.context as vm.Context) as Node;
  const ordered = all(results, (n) => n.tagName === "BUTTON" && /i ordered this/i.test(text(n)));
  assert.equal(ordered.length, 2, "each recommended meal and drink has the action");

  // Discarding the review logs nothing.
  await ordered[0]!.fire("click");
  assert.equal(ui.field("title").value, "Grilled salmon and greens");
  await ui.button(/discard/i).fire("click");
  assert.equal(all(ui.card(), (n) => n.attrs.name === "title").length, 0);

  await ordered[1]!.fire("click");
  const shown = text(ui.card());
  assert.match(shown, /Log what you ordered/);
  assert.match(shown, /Harbor Grill by Menu model/);
  assert.match(shown, /near today's drinking limit/, "the dish's warnings are shown for review");
  assert.equal(ui.field("title").value, "Pale ale");
  assert.equal(ui.field("calories").value, "180");
  assert.equal(ui.field("carbsG").value, "15");
  assert.equal(ui.field("alcoholDrinks").value, "1.2");
  assert.equal(ui.field("sodiumMg").value, "", "numbers the menu doesn't give are left to fill");
  assert.equal(ui.field("mealReplaces").value, "extra");
  assert.equal(
    ui.requests.some((r) => r.method === "POST"),
    false,
    "nothing is logged or estimated before approval",
  );

  // The person says it was in place of dinner.
  const replaces = ui.field("mealReplaces");
  replaces.value = "2";
  await replaces.fire("change");
  ui.render();
  assert.equal(ui.field("mealReplaces").value, "2", "the choice survives a refresh");
  await ui.button(/log this meal/i).fire("click");

  const approve = ui.requests.find((r) => r.url === "/api/meal-log" && r.method === "POST");
  assert.ok(approve);
  assert.equal(approve.body.source, "menu");
  assert.equal(approve.body.title, "Pale ale");
  assert.equal(approve.body.calories, 180);
  assert.equal(approve.body.alcoholDrinks, 1.2);
  assert.equal(approve.body.sodiumMg, 0);
  assert.equal(approve.body.model, "Menu model");
  assert.equal(approve.body.edited, false);
  assert.deepEqual(approve.body.replaces, { slot: "Dinner", title: "Dinner bowl" });
  assert.equal(
    ui.requests.some((r) => r.url.includes("estimate")),
    false,
    "the model isn't asked again",
  );
  assert.match(text(ui.card()), /Replaced by Pale ale/);
});

test("the meal log UI sets text safely and has no inline styles", () => {
  const js = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  assert.doesNotMatch(js, /innerHTML/);
  assert.match(js, /"\/api\/meal-log\/estimate"/);
  assert.match(js, /requiresDescription/);
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  assert.equal(/\sstyle=/.test(html), false);
});

test("a logged meal says what it replaced only when it was counted in that meal's place", () => {
  const plan = planFor(TODAY);
  const first = logged({ title: "Burrito", replaces: { slot: "Lunch", title: "Lunch bowl" } });
  const second = logged({
    title: "Second burrito",
    replaces: { slot: "Lunch", title: "Lunch bowl" },
  });
  const ui = harness(() => ({ body: {} }));
  ui.setState(stateWith(plan, [first, second]));
  ui.render();
  const lines = all(ui.card(), (n) => n.className === "logged-meal").map(text);
  assert.match(lines[0]!, /instead of Lunch bowl/);
  assert.match(lines[1]!, /· extra/, "the lunch was already replaced, so this one is extra");
  assert.doesNotMatch(lines[1]!, /instead of/);
});

/** What the server previews for a rebalance of today's dinner after a pizza lunch. */
function proposalFor(id = "rb-1") {
  return {
    id,
    date: TODAY,
    createdAt: `${TODAY}T13:00:00Z`,
    model: "Diet model",
    now: "13:00",
    replaces: [{ slot: "Dinner", title: "Dinner bowl" }],
    left: { calories: 300, proteinG: 55, carbsG: 34, fatG: -2 },
    aim: { calories: 300, proteinG: 37, carbsG: 20, fatG: 8 },
    note: "",
    meals: [
      {
        slot: "Dinner",
        suggestedTime: "19:00",
        title: "Turkey lettuce cups",
        ingredients: ["150 g turkey mince", "lettuce"],
        instructions: "",
        recipe: ["Brown the turkey.", "Spoon it into the lettuce."],
        prepMinutes: 12,
        eatingMinutes: 15,
        estimatedCost: 3,
        drink: "Water",
        alcoholDrinks: 0,
        calories: 300,
        proteinG: 37,
        carbsG: 20,
        fatG: 8,
      },
    ],
    rationale: "A lighter dinner after the pizza.",
    warnings: [],
    issues: [],
  };
}

test("after a logged meal the meals card offers a rebalance, shows it, and changes nothing until accepted", async () => {
  const plan = planFor(TODAY);
  const pizza = logged({
    title: "Pizza",
    calories: 1100,
    replaces: { slot: "Lunch", title: "Lunch bowl" },
  });
  const offered = {
    ...stateWith(plan, [pizza]),
    rebalance: { mealsToCome: [{ slot: "Dinner", title: "Dinner bowl" }] },
  };
  const proposal = proposalFor();
  const rebalanced = planFor(TODAY);
  rebalanced.meals.meals[2] = { ...rebalanced.meals.meals[2]!, ...proposal.meals[0]! };
  const ui = harness((url) => {
    if (url === "/api/meals/rebalance") return { body: proposal };
    if (url === "/api/meals/rebalance/accept") {
      return { body: { ...stateWith(rebalanced, [pizza]), rebalance: null } };
    }
    return { body: {} };
  });

  ui.setState(stateWith(plan));
  ui.render();
  assert.doesNotMatch(
    text(ui.card()),
    /rebalance/i,
    "nothing to rebalance before a meal is logged",
  );

  ui.setState(offered);
  ui.render();
  assert.match(text(ui.card()), /Dinner bowl was planned before that/);
  await ui.button(/rebalance the rest of today/i).fire("click");
  assert.equal(ui.requests.filter((r) => r.url === "/api/meals/rebalance").length, 1);
  const shown = text(ui.card());
  assert.match(shown, /Check the rebalanced meals/);
  assert.match(shown, /Turkey lettuce cups/);
  assert.match(shown, /In place of Dinner bowl/);
  assert.match(shown, /300 kcal/);
  assert.equal(
    ui.requests.some((r) => r.url === "/api/meals/rebalance/accept"),
    false,
    "nothing is saved before it's accepted",
  );

  ui.render(); // A refresh while reviewing keeps the preview.
  assert.match(text(ui.card()), /Check the rebalanced meals/);

  await ui.button(/use these meals/i).fire("click");
  const accept = ui.requests.find((r) => r.url === "/api/meals/rebalance/accept");
  assert.deepEqual(accept?.body, { id: "rb-1" });
  const after = text(ui.card());
  assert.doesNotMatch(after, /Check the rebalanced meals/);
  assert.match(after, /Turkey lettuce cups/, "the day now shows the rebalanced dinner");
  assert.doesNotMatch(after, /rebalance the rest of today/i, "and doesn't offer it again");
});

test("the rebalanced meals say which of the person's own meals were kept", async () => {
  const offered = {
    ...stateWith(planFor(TODAY), [logged({ title: "Pizza", calories: 1100 })]),
    rebalance: { mealsToCome: [{ slot: "Dinner", title: "Dinner bowl" }] },
  };
  const proposal = {
    ...proposalFor(),
    keeps: [{ slot: "Snack", title: "Homemade flapjack" }],
    left: { calories: -120, proteinG: 5, carbsG: -10, fatG: -2 },
  };
  const ui = harness(() => ({ body: proposal }));
  ui.setState(offered);
  ui.render();
  await ui.button(/rebalance the rest of today/i).fire("click");
  const shown = text(ui.card());
  assert.match(shown, /Kept, because you chose it: Homemade flapjack\./);
  assert.match(shown, /already 120 kcal over its target with what you chose/);
});

test("rebalanced meals can be discarded, and a refused rebalance says why", async () => {
  const plan = planFor(TODAY);
  const pizza = logged({ title: "Pizza", calories: 1100 });
  const offered = {
    ...stateWith(plan, [pizza]),
    rebalance: { mealsToCome: [{ slot: "Dinner", title: "Dinner bowl" }] },
  };
  let refuse = false;
  const ui = harness((url) => {
    if (url === "/api/meals/rebalance" && refuse) {
      return { status: 409, body: { error: "There are no meals left to rebalance today." } };
    }
    if (url === "/api/meals/rebalance") return { body: proposalFor("rb-2") };
    return { body: { discarded: true } };
  });
  ui.setState(offered);
  ui.render();
  await ui.button(/rebalance the rest of today/i).fire("click");
  await ui.button(/keep today's plan/i).fire("click");
  const discard = ui.requests.find((r) => r.method === "DELETE");
  assert.equal(discard?.url, "/api/meals/rebalance?id=rb-2");
  assert.doesNotMatch(text(ui.card()), /Turkey lettuce cups/);
  assert.match(text(ui.card()), /Dinner bowl/, "the planned dinner is unchanged");

  refuse = true;
  await ui.button(/rebalance the rest of today/i).fire("click");
  assert.match(text(ui.card()), /no meals left to rebalance/);
});

test("correcting a logged meal drops the rebalanced meals made before it", async () => {
  const plan = planFor(TODAY);
  const burrito = logged({ calories: 500, replaces: { slot: "Lunch", title: "Lunch bowl" } });
  const offer = { mealsToCome: [{ slot: "Dinner", title: "Dinner bowl" }] };
  const ui = harness((url, body, method) => {
    if (url === "/api/meals/rebalance") return { body: proposalFor() };
    if (method === "PUT") {
      const changed = { ...burrito, ...body, edited: true };
      return { body: { ...stateWith(plan, [changed]), rebalance: offer, logged: changed } };
    }
    return { body: {} };
  });
  ui.setState({ ...stateWith(plan, [burrito]), rebalance: offer });
  ui.render();
  await ui.button(/rebalance the rest of today/i).fire("click");
  assert.match(text(ui.card()), /Check the rebalanced meals/);

  await ui.button(/^edit$/i).fire("click");
  ui.field("calories").value = "1500";
  await ui.field("calories").fire("input");
  assert.match(
    text(ui.card()),
    /Check the rebalanced meals/,
    "nothing is dropped until it's saved",
  );
  await ui.button(/save changes/i).fire("click");

  const shown = text(ui.card());
  assert.match(shown, /1500 kcal/);
  assert.doesNotMatch(shown, /Check the rebalanced meals/);
  assert.doesNotMatch(shown, /Turkey lettuce cups/);
  assert.ok(ui.button(/rebalance the rest of today/i), "a new rebalance is offered instead");
});

// ---------- Changing a planned meal ----------

/** The plan with `meal` swapped in for the lunch, as the server saves it. */
function withLunch(plan: DayPlan, meal: Record<string, unknown>): DayPlan {
  const next = structuredClone(plan);
  next.meals.meals[1] = { ...next.meals.meals[1]!, ...meal } as DayPlan["meals"]["meals"][number];
  return next;
}

test("the person's own meal is swapped in for a planned one and can be undone", async () => {
  const plan = planFor(TODAY);
  const swapped = withLunch(plan, {
    title: "Leftover lasagne",
    calories: 900,
    swap: {
      kind: "own",
      at: "",
      original: plan.meals.meals[1],
      model: "",
      have: [],
      alsoNeeds: [],
    },
  });
  const ui = harness((url, _body, method) => {
    if (url === "/api/meals/swap" && method === "POST") return { body: stateWith(swapped) };
    if (url.startsWith("/api/meals/swap?")) return { body: stateWith(plan) };
    return { body: {} };
  });
  ui.setState(stateWith(plan));
  ui.render();

  const lunch = () => all(ui.card(), (n) => n.className.split(" ").includes("meal"))[1]!;
  await ui.button(/change this meal/i, lunch()).fire("click");
  await ui.button(/swap in my own meal/i).fire("click");
  assert.equal(ui.field("swapTarget").value, "1", "the lunch is chosen as the meal to replace");

  // A name and calories are needed before anything is sent.
  await ui.button(/save swap/i).fire("click");
  assert.match(text(ui.card()), /name and its calories/);
  assert.equal(ui.requests.length, 0);

  for (const [name, value] of [
    ["own-title", "Leftover lasagne"],
    ["own-calories", "900"],
    ["own-proteinG", "40"],
    ["own-ingredients", "lasagne, salad"],
  ]) {
    ui.field(name!).value = value!;
    await ui.field(name!).fire("input");
  }
  ui.render(); // A refresh keeps what was typed.
  assert.equal(ui.field("own-title").value, "Leftover lasagne");
  await ui.button(/save swap/i).fire("click");

  const save = ui.requests.find((r) => r.url === "/api/meals/swap");
  assert.deepEqual(save?.body, {
    date: TODAY,
    replaces: { index: 1, title: "Lunch bowl" },
    title: "Leftover lasagne",
    calories: 900,
    proteinG: 40,
    ingredients: "lasagne, salad",
  });
  assert.match(text(lunch()), /Your own meal, in place of Lunch bowl/);
  assert.doesNotMatch(text(ui.card()), /Save swap/, "the form closes");

  await ui.button(/undo swap/i, lunch()).fire("click");
  const undo = ui.requests.find((r) => r.method === "DELETE");
  assert.equal(undo?.url, `/api/meals/swap?date=${TODAY}&index=1&title=Leftover%20lasagne`);
  assert.match(text(lunch()), /Lunch bowl/);
});

test("a meal from what the person has is previewed, then added to the day only when they say so", async () => {
  const plan = planFor(TODAY);
  const meal = {
    ...plan.meals.meals[1]!,
    title: "Spinach and feta chicken rice",
    ingredients: ["150 g chicken thighs", "1 cup cooked rice", "2 handfuls spinach"],
  };
  const proposal = {
    id: "pm-1",
    date: TODAY,
    createdAt: "",
    model: "Diet model",
    replaces: { index: 1, title: "Lunch bowl", slot: "Lunch" },
    have: ["chicken thighs", "spinach", "rice"],
    aim: { calories: 700, proteinG: 50, carbsG: 76, fatG: 22 },
    note: "",
    meal,
    alsoNeeds: ["1 lemon"],
    notes: "Uses the chicken, spinach and rice you have.",
    warnings: ["Lunch: 'feta' (dislike: feta)"],
    issues: [],
  };
  const added = withLunch(plan, {
    ...meal,
    swap: {
      kind: "pantry",
      at: "",
      original: plan.meals.meals[1],
      model: "Diet model",
      have: proposal.have,
      alsoNeeds: ["1 lemon"],
    },
  });
  const ui = harness((url) => {
    if (url === "/api/meals/pantry") return { body: proposal };
    if (url === "/api/meals/pantry/accept") return { body: stateWith(added) };
    return { body: {} };
  });
  ui.setState(stateWith(plan));
  ui.render();

  await ui.button(/cook from what i have/i).fire("click");
  assert.equal(ui.field("swapTarget").value, "extra", "opened from the section, it's an extra");
  ui.field("swapTarget").value = "1";
  await ui.field("swapTarget").fire("change");
  await ui.button(/write a meal/i).fire("click");
  assert.match(text(ui.card()), /List the ingredients/);
  ui.field("pantryIngredients").value = "chicken thighs\nspinach, rice";
  await ui.field("pantryIngredients").fire("input");
  await ui.button(/write a meal/i).fire("click");

  const ask = ui.requests.find((r) => r.url === "/api/meals/pantry");
  assert.deepEqual(ask?.body, {
    date: TODAY,
    replaces: { index: 1, title: "Lunch bowl" },
    ingredients: "chicken thighs\nspinach, rice",
  });
  const shown = text(ui.card());
  assert.match(shown, /Check the meal/);
  assert.match(shown, /In place of Lunch bowl/);
  assert.match(shown, /Also needs: 1 lemon/);
  assert.match(shown, /dislike: feta/, "rule warnings are shown before it's added");
  assert.equal(
    ui.requests.some((r) => r.url === "/api/meals/pantry/accept"),
    false,
    "nothing is saved before it's added",
  );

  await ui.button(/add to my day/i).fire("click");
  assert.deepEqual(ui.requests.find((r) => r.url === "/api/meals/pantry/accept")?.body, {
    id: "pm-1",
  });
  const after = text(ui.card());
  assert.doesNotMatch(after, /Check the meal/);
  assert.match(after, /Cooked from what you had, in place of Lunch bowl\. Written by Diet model\./);
});

test("a pantry meal can be discarded, and a meal logged over can't be changed", async () => {
  const plan = planFor(TODAY);
  const pizza = logged({ title: "Pizza", replaces: { slot: "Lunch", title: "Lunch bowl" } });
  const ui = harness((url) =>
    url === "/api/meals/pantry"
      ? {
          body: {
            id: "pm-2",
            replaces: null,
            aim: { calories: 200, proteinG: 10, carbsG: 15, fatG: 7 },
            note: "",
            meal: plan.meals.meals[0],
            alsoNeeds: [],
            notes: "",
            warnings: [],
            issues: [],
            model: "Diet model",
          },
        }
      : { body: { discarded: true } },
  );
  ui.setState(stateWith(plan, [pizza]));
  ui.render();
  const meals = all(ui.card(), (n) => n.className.split(" ").includes("meal"));
  assert.doesNotMatch(text(meals[1]!), /change this meal/i, "the lunch was logged over");
  assert.match(text(meals[2]!), /change this meal/i);

  await ui.button(/cook from what i have/i).fire("click");
  const options = all(ui.field("swapTarget"), (n) => n.tagName === "OPTION").map(text);
  assert.ok(!options.some((o) => /Lunch bowl/.test(o)), "the logged-over lunch isn't offered");
  ui.field("pantryIngredients").value = "apple";
  await ui.field("pantryIngredients").fire("input");
  await ui.button(/write a meal/i).fire("click");
  assert.match(text(ui.card()), /As an extra meal/);
  assert.match(text(ui.card()), /Needs nothing you didn't list/);
  await ui.button(/discard/i).fire("click");
  assert.equal(ui.requests.find((r) => r.method === "DELETE")?.url, "/api/meals/pantry?id=pm-2");
  assert.doesNotMatch(text(ui.card()), /Check the meal/);
});

test("tomorrow's meals can be changed but not logged against", () => {
  const plan = planFor("2026-12-21");
  const ui = harness(() => ({ body: {} }));
  ui.setState({
    ...stateWith(planFor(TODAY)),
    plans: { [TODAY]: planFor(TODAY), "2026-12-21": plan },
  });
  vm.runInContext('selectedDay = "tomorrow"; renderMeals(currentPlan())', ui.context);
  const shown = text(ui.card());
  assert.match(shown, /Change this meal/);
  assert.doesNotMatch(shown, /Ate something else/);
});

test("a photo and what's in it fill in tomorrow's swapped meal, saved only on Save swap", async () => {
  const tomorrow = "2026-12-21";
  const plan = planFor(tomorrow);
  const days = {
    ...stateWith(planFor(TODAY)),
    plans: { [TODAY]: planFor(TODAY), [tomorrow]: plan },
  };
  const ui = harness((url) =>
    url === "/api/meals/swap"
      ? { body: days }
      : url === "/api/meal-log/estimate"
        ? {
            body: {
              ...burritoEstimate({ calories: 612.6, proteinG: 49.5 }),
              date: TODAY,
              replaces: null,
              warnings: ["This meal: 'guacamole' (dislike: avocado)"],
              source: "photo",
              model: "Vision model",
            },
          }
        : { body: {} },
  );
  ui.setState(days);
  vm.runInContext('selectedDay = "tomorrow"; renderMeals(currentPlan())', ui.context);

  const lunch = all(ui.card(), (n) => n.className.split(" ").includes("meal"))[1]!;
  await ui.button(/change this meal/i, lunch).fire("click");
  await ui.button(/swap in my own meal/i).fire("click");

  // Nothing to go on yet.
  await ui.button(/estimate calories and macros/i).fire("click");
  assert.match(text(ui.card()), /photo of the meal or list what's in it/);
  assert.equal(ui.requests.length, 0);

  await ui.context.readSwapPhoto({
    target: { files: [{ name: "IMG_0101.jpg", type: "image/jpeg", size: 300_000 }] },
  });
  assert.match(text(ui.card()), /IMG_0101\.jpg/);
  ui.field("own-ingredients").value = "chicken, rice, black beans, guacamole";
  await ui.field("own-ingredients").fire("input");
  await ui.button(/estimate calories and macros/i).fire("click");

  const estimateCall = ui.requests.find((r) => r.url === "/api/meal-log/estimate");
  assert.ok(estimateCall);
  assert.equal((estimateCall.body.photo as { mime: string }).mime, "image/jpeg");
  assert.equal(
    estimateCall.body.description,
    "What's in it: chicken, rice, black beans, guacamole",
  );
  assert.equal(estimateCall.body.date, undefined, "tomorrow's meal isn't sent as a log date");

  // The form is filled for the person to check, and nothing is saved yet.
  assert.equal(ui.field("own-title").value, "Chicken burrito bowl");
  assert.equal(ui.field("own-calories").value, "613");
  assert.equal(ui.field("own-proteinG").value, "50");
  assert.equal(ui.field("own-carbsG").value, "70");
  assert.equal(ui.field("own-fatG").value, "14");
  assert.equal(
    ui.field("own-ingredients").value,
    "chicken, rice, black beans, guacamole",
    "what the person listed is kept as written",
  );
  const shown = text(ui.card());
  assert.match(shown, /medium confidence, from the photo and your list by Vision model/);
  assert.match(shown, /avocado/, "rule warnings are shown");
  assert.match(shown, /Estimate again/);
  assert.equal(
    ui.requests.some((r) => r.url === "/api/meals/swap"),
    false,
  );

  // The person corrects the calories, then saves.
  ui.field("own-calories").value = "650";
  await ui.field("own-calories").fire("input");
  vm.runInContext("renderMeals(currentPlan())", ui.context); // A refresh keeps the edit.
  assert.equal(ui.field("own-calories").value, "650");
  await ui.button(/save swap/i).fire("click");
  const save = ui.requests.find((r) => r.url === "/api/meals/swap");
  assert.deepEqual(save?.body, {
    date: tomorrow,
    replaces: { index: 1, title: "Lunch bowl" },
    title: "Chicken burrito bowl",
    calories: 650,
    proteinG: 50,
    carbsG: 70,
    fatG: 14,
    ingredients: "chicken, rice, black beans, guacamole",
  });
});

test("an estimate whose numbers don't add up warns before it's logged or saved as a swap", async () => {
  const doubt = "The calories (5000) don't add up with the macros (606 kcal).";
  const open = async (numberWarnings?: string[]) => {
    const ui = harness(() => ({
      body: {
        ...burritoEstimate({ confidence: "low" }),
        date: TODAY,
        replaces: null,
        warnings: [],
        numberWarnings,
        source: "description",
        model: "Vision model",
      },
    }));
    ui.setState(stateWith(planFor(TODAY)));
    ui.render();
    return ui;
  };
  const banners = (ui: Awaited<ReturnType<typeof open>>) =>
    all(ui.card(), (n) => n.className === "banner warn").map(text);

  for (const [warnings, shown] of [
    [[doubt], 1],
    [[], 0],
    [undefined, 0],
  ] as const) {
    const log = await open(warnings && [...warnings]);
    await log.button(/log a meal/i).fire("click");
    vm.runInContext('mealLog.note = "burrito bowl"', log.context);
    await vm.runInContext("estimateMealPhoto()", log.context);
    assert.match(text(log.card()), /low confidence/);
    assert.equal(banners(log).length, shown);

    const swap = await open(warnings && [...warnings]);
    await swap.button(/swap in my own meal/i).fire("click");
    swap.field("own-ingredients").value = "burrito bowl";
    await swap.field("own-ingredients").fire("input");
    await swap.button(/estimate calories and macros/i).fire("click");
    assert.match(text(swap.card()), /low confidence/);
    assert.equal(banners(swap).length, shown);

    for (const banner of [...banners(log), ...banners(swap)]) {
      assert.match(banner, /These numbers may be wrong/);
      assert.ok(banner.includes(doubt));
    }
  }
});

test("a photo alone fills the swap's name and foods, and a typed name is kept", async () => {
  const plan = planFor(TODAY);
  const ui = harness((url) =>
    url === "/api/meal-log/estimate"
      ? { body: { ...burritoEstimate(), warnings: [], source: "photo", model: "Vision model" } }
      : { body: {} },
  );
  ui.setState(stateWith(plan));
  ui.render();
  await ui.button(/swap in my own meal/i).fire("click");
  await ui.context.readSwapPhoto({
    target: { files: [{ name: "IMG_0102.jpg", type: "image/jpeg", size: 300_000 }] },
  });
  await ui.button(/estimate calories and macros/i).fire("click");
  assert.equal(ui.requests[0]?.body.description, "");
  assert.equal(ui.field("own-title").value, "Chicken burrito bowl");
  assert.equal(
    ui.field("own-ingredients").value,
    "grilled chicken (150 g)\nwhite rice (1 cup)\nblack beans (1/2 cup)\nguacamole (2 tbsp)",
  );
  assert.match(text(ui.card()), /from the photo by Vision model/);

  ui.field("own-title").value = "Gran's burrito bowl";
  await ui.field("own-title").fire("input");
  await ui.button(/estimate again/i).fire("click");
  assert.match(String(ui.requests[1]?.body.description), /^Meal: Gran's burrito bowl\n/);
  assert.equal(ui.field("own-title").value, "Gran's burrito bowl", "the person's name is kept");
});

test("with no model that reads photos the swap asks for what's in the meal", async () => {
  const plan = planFor(TODAY);
  const ui = harness((url) =>
    url === "/api/meal-log/estimate"
      ? {
          status: 422,
          body: {
            error:
              "No model that can read photos is available. Describe the meal in words instead.",
            code: "MEAL_TEXT_REQUIRED",
            requiresDescription: true,
          },
        }
      : { body: {} },
  );
  ui.setState(stateWith(plan));
  ui.render();
  await ui.button(/swap in my own meal/i).fire("click");
  await ui.context.readSwapPhoto({
    target: { files: [{ name: "IMG_0103.jpg", type: "image/jpeg", size: 300_000 }] },
  });
  await ui.button(/estimate calories and macros/i).fire("click");
  assert.match(text(ui.card()), /describe the meal/i);
  assert.doesNotMatch(text(ui.card()), /IMG_0103/, "the photo no model can read is dropped");
  assert.equal(ui.field("own-calories").value, "", "nothing is filled in");
});

// ---------- Choosing each meal ----------

/** A day that asks, with lunch and dinner still to choose. */
function askPlan(): DayPlan {
  const plan = planFor(TODAY);
  return {
    ...plan,
    models: { exercise: "Fake", diet: "" },
    meals: {
      ...plan.meals,
      meals: [
        {
          ...plan.meals.meals[0]!,
          swap: {
            kind: "coach",
            at: "",
            original: null,
            slot: { slot: "Breakfast", suggestedTime: "07:30" },
            model: "Fake",
            have: [],
            alsoNeeds: [],
          },
        },
      ],
      open: [
        { slot: "Lunch", suggestedTime: "12:30" },
        { slot: "Dinner", suggestedTime: "18:30" },
      ],
    },
  };
}

const openCards = (card: Node) => all(card, (n) => n.className.split(" ").includes("meal-ask"));

function askHarness(answer: Parameters<typeof harness>[0] = () => ({ body: {} })) {
  const ui = harness(answer);
  ui.setState(stateWith(askPlan()));
  ui.render();
  return ui;
}

test("each meal not chosen yet asks what the person wants, with three ways to answer", () => {
  const ui = askHarness();
  const cards = openCards(ui.card());
  assert.equal(cards.length, 2);
  assert.match(text(cards[0]!), /12:30.*Lunch.*What do you want/s);
  for (const label of [/from my ingredients/i, /any meal/i, /my own meal/i]) {
    ui.button(label, cards[0]!);
  }
  // A chosen meal goes back to the question, and nothing is credited to a model that wrote nothing.
  ui.button(/choose again/i);
  assert.match(text(ui.card()), /Picked for you by Fake/);
  assert.match(text(ui.card()), /Add an extra meal/);
  assert.doesNotMatch(text(ui.card()), /Written by\s*$/);
});

test("any meal is asked for in one tap, previewed in its slot, then added", async () => {
  const plan = askPlan();
  const ui = askHarness((url) =>
    url === "/api/meals/pantry"
      ? {
          body: {
            id: "p1",
            date: TODAY,
            kind: "coach",
            slot: "Dinner",
            replaces: null,
            have: [],
            aim: { calories: 700, proteinG: 50, carbsG: 76, fatG: 22 },
            note: "",
            meal: { ...planFor(TODAY).meals.meals[2]!, title: "Salmon and potatoes" },
            alsoNeeds: [],
            notes: "",
            warnings: [],
            issues: [],
            model: "Fake",
          },
        }
      : { body: stateWith(plan) },
  );
  await ui.button(/any meal/i, openCards(ui.card())[1]!).fire("click");
  const sent = ui.requests.find((r) => r.url === "/api/meals/pantry");
  assert.deepEqual(sent?.body, { date: TODAY, slot: "Dinner", any: true });
  const dinner = openCards(ui.card())[1]!;
  assert.match(text(dinner), /For dinner.*Salmon and potatoes/s);
  assert.doesNotMatch(text(dinner), /didn't list/);
  await ui.button(/add to my day/i, dinner).fire("click");
  assert.deepEqual(ui.requests.at(-1)?.body, { id: "p1" });
});

test("ingredients and the person's own meal are sent for the slot they were opened in", async () => {
  const ui = askHarness((url) =>
    url === "/api/meals/pantry"
      ? { status: 502, body: { error: "No model answered" } }
      : { body: stateWith(askPlan()) },
  );
  await ui.button(/from my ingredients/i, openCards(ui.card())[0]!).fire("click");
  assert.equal(all(ui.card(), (n) => n.attrs.name === "swapTarget").length, 0);
  ui.field("pantryIngredients").value = "eggs, rice";
  await ui.field("pantryIngredients").fire("input");
  await ui.button(/write a meal/i).fire("click");
  assert.deepEqual(ui.requests.at(-1)?.body, {
    date: TODAY,
    slot: "Lunch",
    ingredients: "eggs, rice",
  });
  assert.match(text(openCards(ui.card())[0]!), /No model answered/, "the error is in the slot");

  await ui.button(/my own meal/i, openCards(ui.card())[0]!).fire("click");
  ui.field("own-title").value = "Soup";
  await ui.field("own-title").fire("input");
  ui.field("own-calories").value = "400";
  await ui.field("own-calories").fire("input");
  await ui.button(/^save meal/i).fire("click");
  const saved = ui.requests.find((r) => r.url === "/api/meals/swap");
  assert.equal(saved?.body.slot, "Lunch");
  assert.equal(saved?.body.title, "Soup");
});

test("a past day's unchosen meals are named without asking", () => {
  const ui = askHarness();
  const past = { date: "2026-12-19", plan: { ...askPlan(), date: "2026-12-19" }, intake: null };
  vm.runInContext(
    `pastDay = ${JSON.stringify(past)}; selectedDay = "past"; renderMeals(currentPlan())`,
    ui.context as unknown as vm.Context,
  );
  assert.match(text(ui.card()), /Not chosen/);
  assert.equal(all(openCards(ui.card())[0]!, (n) => n.tagName === "BUTTON").length, 0);
});
