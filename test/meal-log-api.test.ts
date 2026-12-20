import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import type { RunEvent } from "model-backends";
import type { Asker } from "../src/agents.ts";
import { ImageBackendUnavailableError, ROOT, type AskOptions } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { Planner } from "../src/planner.ts";
import { createServer, type ServerDeps } from "../src/server.ts";
import { Store } from "../src/store.ts";
import type { DayIntake, DiningRecord, LoggedMeal, MealEstimate } from "../src/types.ts";
import { meals, profile, WORKOUT } from "./helpers.ts";
import { burritoEstimate, NOW, PHOTO, planFor, TODAY } from "./meal-fixtures.ts";

/** What Going out to eat's model might recommend from a menu. */
const DINING_PICKS = {
  meals: [
    {
      rank: 1,
      name: "Grilled salmon and greens",
      description: "Salmon fillet with broccoli and quinoa",
      modifications: ["Lemon on the side, no butter"],
      ingredients: ["salmon", "broccoli", "quinoa"],
      calories: 560,
      proteinG: 46,
      carbsG: 38,
      fatG: 22,
      why: "High protein, fits what's left today.",
    },
  ],
  drinks: [
    {
      rank: 1,
      name: "Sparkling water",
      description: "",
      modifications: [],
      ingredients: ["sparkling water"],
      calories: 0,
      proteinG: 0,
      carbsG: 0,
      fatG: 0,
      alcoholDrinks: 0,
      why: "Saves calories for the meal.",
    },
  ],
  notes: "",
};

/** Answers each agent by its task; `photos` false makes photo requests fail as on CLI-only setups. */
function taskAsker(options: { photos?: boolean } = {}) {
  const tasks: string[] = [];
  const asker: Asker = {
    async *ask(_prompt, opts: AskOptions = {}): AsyncGenerator<RunEvent> {
      tasks.push(opts.task ?? "");
      if (opts.attachments?.length && options.photos === false) {
        throw new ImageBackendUnavailableError();
      }
      const value =
        opts.task === "meal-estimate"
          ? burritoEstimate()
          : opts.task === "dining-menu"
            ? DINING_PICKS
            : opts.task === "diet-plan"
              ? meals(2100, 150)
              : WORKOUT;
      yield { type: "text", text: JSON.stringify(value) };
      yield {
        type: "done",
        backend: "fake",
        label: "Vision model",
        inputTokens: 1,
        outputTokens: 1,
        usd: 0,
        latencyMs: 1,
      };
    },
  };
  return { asker, tasks };
}

async function serve(deps: Omit<ServerDeps, "publicDir" | "app">) {
  const server = createServer({
    app: { status: async () => [] },
    publicDir: path.join(ROOT, "public"),
    now: () => NOW,
    log: () => {},
    ...deps,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, url: string, body?: unknown, token?: string) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  return { call, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

test("a photo is estimated, approved with an edit, counted in the day, and can be undone", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  store.savePlan(planFor(TODAY));
  const { asker, tasks } = taskAsker();
  const { call, close } = await serve({ store, planner: new Planner(asker, store, () => NOW) });
  try {
    const estimated = await call("POST", "/api/meal-log/estimate", {
      photo: PHOTO,
      replaces: { slot: "Lunch", title: "Lunch bowl" },
    });
    assert.equal(estimated.status, 200);
    const estimate = estimated.body as unknown as MealEstimate;
    assert.equal(estimate.title, "Chicken burrito bowl");
    assert.equal(estimate.calories, 620);
    assert.deepEqual(tasks, ["meal-estimate"]);
    assert.deepEqual(store.mealLogs(TODAY), [], "an estimate is not logged until approved");

    const approved = await call("POST", "/api/meal-log", {
      ...estimate,
      calories: 680,
      edited: true,
    });
    assert.equal(approved.status, 200);
    const log = approved.body.logged as LoggedMeal;
    assert.equal(log.calories, 680);
    const intake = (approved.body.intake as Record<string, DayIntake>)[TODAY]!;
    assert.equal(intake.totals.calories, 700 + 700 + 680, "the lunch bowl no longer counts");
    assert.equal(intake.planned[1]!.replacedBy, log.id);

    const state = (await call("GET", "/api/state")).body;
    assert.equal((state.intake as Record<string, DayIntake>)[TODAY]!.logged.length, 1);
    const day = (state.history as { date: string; eaten: { calories: number } | null }[]).find(
      (d) => d.date === TODAY,
    );
    assert.equal(day?.eaten?.calories, 2080, "history shows what the day really added up to");

    const dining = (await call("GET", "/api/dining")).body;
    assert.deepEqual(
      (dining.todayPlanMeals as { slot: string }[]).map((m) => m.slot),
      ["Breakfast", "Dinner"],
      "the replaced lunch isn't offered as eaten",
    );
    assert.equal((dining.loggedToday as { calories: number }).calories, 680);

    const removed = await call("DELETE", `/api/meal-log?date=${TODAY}&id=${log.id}`);
    assert.equal(removed.status, 200);
    assert.equal((removed.body.intake as Record<string, DayIntake>)[TODAY]!.totals.calories, 2100);
    assert.equal((await call("DELETE", `/api/meal-log?date=${TODAY}&id=${log.id}`)).status, 404);
  } finally {
    await close();
  }
});

test("a logged meal is edited in place without asking the model, and the day follows", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  store.savePlan(planFor(TODAY));
  const { asker, tasks } = taskAsker();
  const { call, close } = await serve({ store, planner: new Planner(asker, store, () => NOW) });
  try {
    const latte = (await call("POST", "/api/meal-log", { title: "Latte", calories: 190 })).body
      .logged as LoggedMeal;
    const lunch = (
      await call("POST", "/api/meal-log", {
        ...burritoEstimate(),
        replaces: { slot: "Lunch", title: "Lunch bowl" },
        source: "photo",
        model: "Vision model",
      })
    ).body.logged as LoggedMeal;

    const url = `/api/meal-log?date=${TODAY}&id=${lunch.id}`;
    const edited = await call("PUT", url, {
      title: "Chicken burrito bowl, extra rice",
      calories: 820,
      proteinG: 52,
      carbsG: 115,
      fatG: 15,
      fiberG: 12,
      sugarG: 3,
      sodiumMg: 950,
      alcoholDrinks: 0,
    });
    assert.equal(edited.status, 200);
    const log = edited.body.logged as LoggedMeal;
    assert.equal(log.id, lunch.id, "the same meal, not a new one");
    assert.equal(log.date, TODAY);
    assert.equal(log.createdAt, lunch.createdAt);
    assert.equal(log.title, "Chicken burrito bowl, extra rice");
    assert.equal(log.calories, 820);
    assert.equal(log.edited, true);
    assert.deepEqual(log.replaces, lunch.replaces, "what it replaced doesn't change");
    assert.deepEqual(log.items, lunch.items);
    assert.equal(log.source, "photo");
    assert.equal(log.model, "Vision model");
    assert.deepEqual(tasks, [], "editing never asks the model");
    assert.deepEqual(
      store.mealLogs(TODAY).map((m) => [m.id, m.calories]),
      [
        [latte.id, 190],
        [lunch.id, 820],
      ],
      "the meal keeps its place in the day",
    );

    const intake = (edited.body.intake as Record<string, DayIntake>)[TODAY]!;
    assert.equal(intake.totals.calories, 700 + 700 + 190 + 820);
    assert.equal(intake.planned[1]!.replacedBy, lunch.id, "it still stands in for the lunch");
    const day = (
      edited.body.history as { date: string; eaten: { calories: number } | null }[]
    ).find((d) => d.date === TODAY);
    assert.equal(day?.eaten?.calories, 2410, "the history shows the corrected day");
    const dining = (await call("GET", "/api/dining")).body;
    assert.equal((dining.loggedToday as { calories: number }).calories, 190 + 820);

    // A field left out keeps its value; a bad one changes nothing.
    const partial = await call("PUT", url, { fatG: 20 });
    assert.equal((partial.body.logged as LoggedMeal).calories, 820);
    assert.equal((partial.body.logged as LoggedMeal).fatG, 20);
    const bad = await call("PUT", url, { title: "", calories: -5 });
    assert.equal(bad.status, 400);
    assert.equal(store.mealLogs(TODAY)[1]!.title, "Chicken burrito bowl, extra rice");

    assert.equal(
      (await call("PUT", `/api/meal-log?date=${TODAY}&id=nope`, { calories: 1 })).status,
      404,
    );
    assert.equal(
      (await call("PUT", `/api/meal-log?date=2026-12-19&id=${lunch.id}`, { calories: 1 })).status,
      404,
      "a meal is found only on its own date",
    );
    assert.equal((await call("PUT", "/api/meal-log?date=bad&id=x", {})).status, 400);
    assert.deepEqual(tasks, []);
  } finally {
    await close();
  }
});

test("a dish recommended from a menu is logged as ordered, with no new model call", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  store.savePlan(planFor(TODAY));
  const { asker, tasks } = taskAsker();
  const { call, close } = await serve({ store, planner: new Planner(asker, store, () => NOW) });
  try {
    const record = (
      await call("POST", "/api/dining", {
        venue: "Harbor Grill",
        menuText: "Grilled salmon and greens 24\nSparkling water 3",
      })
    ).body as unknown as DiningRecord;
    const dish = record.recommendations.meals[0]!;
    assert.deepEqual(tasks, ["dining-menu"]);
    assert.deepEqual(store.mealLogs(TODAY), [], "recommending logs nothing");

    // What the meal log review sends once the person approves the dish in place of dinner.
    const approved = await call("POST", "/api/meal-log", {
      date: TODAY,
      title: dish.name,
      calories: dish.calories,
      proteinG: dish.proteinG,
      carbsG: dish.carbsG,
      fatG: dish.fatG,
      alcoholDrinks: dish.alcoholDrinks,
      replaces: { slot: "Dinner", title: "Dinner bowl" },
      items: [],
      source: "menu",
      model: record.model,
      edited: false,
    });
    assert.equal(approved.status, 200);
    const log = approved.body.logged as LoggedMeal;
    assert.equal(log.source, "menu", "the log says it came from a menu recommendation");
    assert.equal(log.title, "Grilled salmon and greens");
    assert.equal(log.model, record.model);
    assert.deepEqual(tasks, ["dining-menu"], "logging a dish doesn't ask the model again");

    const intake = (approved.body.intake as Record<string, DayIntake>)[TODAY]!;
    assert.equal(intake.planned[2]!.replacedBy, log.id, "it stands in for the dinner");
    assert.equal(intake.totals.calories, 700 + 700 + 560);
    const dining = (await call("GET", "/api/dining")).body;
    assert.equal((dining.loggedToday as { calories: number }).calories, 560);
    assert.deepEqual(store.mealLogs(TODAY)[0]!.source, "menu", "the source is stored");

    const bad = await call("POST", "/api/meal-log", { title: "Soup", source: "menu-photo" });
    assert.equal(bad.status, 400);
    assert.ok((bad.body.problems as string[]).some((p) => /photo, description or menu/.test(p)));
  } finally {
    await close();
  }
});

test("meal log requests are checked, and a photo with no reader asks for words", async () => {
  const store = new Store(":memory:");
  const { asker } = taskAsker({ photos: false });
  const { call, close } = await serve({ store, planner: new Planner(asker, store, () => NOW) });
  try {
    assert.equal((await call("POST", "/api/meal-log/estimate", { photo: PHOTO })).status, 409);
    store.saveProfile(profile());

    const textOnly = await call("POST", "/api/meal-log/estimate", { photo: PHOTO });
    assert.equal(textOnly.status, 422);
    assert.equal(textOnly.body.code, "MEAL_TEXT_REQUIRED");
    assert.equal(textOnly.body.requiresDescription, true);

    const described = await call("POST", "/api/meal-log/estimate", {
      description: "Chicken burrito bowl, no cheese",
    });
    assert.equal(described.status, 200);
    assert.equal(described.body.source, "description");

    const future = await call("POST", "/api/meal-log", {
      date: "2026-12-21",
      title: "Toast",
      calories: 100,
    });
    assert.equal(future.status, 400);
    assert.ok((future.body.problems as string[]).some((p) => /future/.test(p)));
    assert.equal((await call("DELETE", "/api/meal-log?date=bad&id=x")).status, 400);
  } finally {
    await close();
  }
});

test("each signed-in person sees only their own logged meals", async () => {
  const auth = new AuthStore(":memory:");
  const { asker } = taskAsker();
  const { call, close } = await serve({ auth, asker, host: "127.0.0.1" });
  try {
    const tokens: string[] = [];
    for (const username of ["alex", "blair"]) {
      const reg = await call("POST", "/api/auth/register", {
        username,
        password: `${username}-password-123`,
      });
      const token = reg.body.token as string;
      tokens.push(token);
      await call("PUT", "/api/profile", profile(), token);
    }
    const [alex, blair] = tokens as [string, string];
    const saved = await call("POST", "/api/meal-log", { title: "Ramen", calories: 900 }, alex);
    assert.equal(saved.status, 200);

    const mine = (await call("GET", "/api/state", undefined, alex)).body;
    const theirs = (await call("GET", "/api/state", undefined, blair)).body;
    assert.equal((mine.intake as Record<string, DayIntake>)[TODAY]!.logged.length, 1);
    assert.equal((theirs.intake as Record<string, DayIntake>)[TODAY]!.logged.length, 0);
    const id = (saved.body.logged as LoggedMeal).id;
    assert.equal(
      (await call("DELETE", `/api/meal-log?date=${TODAY}&id=${id}`, undefined, blair)).status,
      404,
    );
    assert.equal(
      (await call("PUT", `/api/meal-log?date=${TODAY}&id=${id}`, { calories: 1 }, blair)).status,
      404,
      "one person can't edit another's meal",
    );
    const own = (await call("GET", "/api/state", undefined, alex)).body;
    assert.equal(
      (own.intake as Record<string, DayIntake>)[TODAY]!.logged[0]!.calories,
      900,
      "and the attempt leaves it as it was",
    );
    assert.equal((await call("POST", "/api/meal-log", { title: "Ramen" })).status, 401);
  } finally {
    await close();
  }
});
