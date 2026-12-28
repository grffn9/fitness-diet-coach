import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/app.ts";
import { parseLoggedMeal } from "../src/meal-log.ts";
import { Planner } from "../src/planner.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { NOW, TODAY } from "./meal-fixtures.ts";

test("two overlapping edits of different fields of a meal both survive", async () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const meal = store.saveMealLog(parseLoggedMeal({ title: "Latte", calories: 190 }, TODAY, NOW));
  const { asker } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2200, 140)));
  const server = createServer({
    app: { status: () => Promise.resolve([]) },
    store,
    planner: new Planner(asker, store, () => NOW),
    publicDir: path.join(ROOT, "public"),
    now: () => NOW,
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  /** Starts an edit whose body stays unsent until `finish`. */
  const startEdit = async (body: unknown) => {
    const arrived = new Promise((resolve) => server.once("request", resolve));
    const req = http.request({
      host: "127.0.0.1",
      port: (server.address() as AddressInfo).port,
      path: `/api/meal-log?date=${TODAY}&id=${meal.id}`,
      method: "PUT",
      headers: { "content-type": "application/json" },
    });
    const status = new Promise<number | undefined>((resolve, reject) => {
      req.on("error", reject).on("response", (res) => {
        res.resume().on("end", () => resolve(res.statusCode));
      });
    });
    req.flushHeaders();
    await arrived;
    return () => {
      req.end(JSON.stringify(body));
      return status;
    };
  };

  try {
    const finishTitle = await startEdit({ title: "Oat latte" });
    const finishCalories = await startEdit({ calories: 240 });
    assert.equal(await finishTitle(), 200);
    assert.equal(await finishCalories(), 200);
    const saved = store.mealLogs(TODAY)[0];
    assert.equal(saved?.title, "Oat latte");
    assert.equal(saved?.calories, 240);

    // A meal removed while its edit was on the way stays removed.
    const finishLate = await startEdit({ calories: 300 });
    store.deleteMealLog(TODAY, meal.id);
    assert.equal(await finishLate(), 404);
    assert.deepEqual(store.mealLogs(TODAY), []);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
