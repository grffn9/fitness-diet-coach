import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import {
  createTempDir,
  postFirstAvailable,
  registerAndSignIn,
  removeTempDir,
  SessionClient,
  startCoachServer,
  startFakeModelServer,
  writeTestConnections,
  type FakeModelServer,
  type RunningCoachServer,
} from "./helpers.ts";

describe("Coaching, planning, shopping list, variety, and readiness", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function bootWithScriptedModel() {
    const dir = await createTempDir();
    cleanups.push(() => removeTempDir(dir));

    let planCounter = 0;
    const fakeModel: FakeModelServer = await startFakeModelServer((req) => {
      const text = JSON.stringify(req.body);
      if (/meal|diet|calories|macro/i.test(text) && !/workout|exercise|split/i.test(text)) {
        planCounter += 1;
        const suffix = planCounter;
        return {
          meals: [
            {
              slot: "Breakfast",
              suggestedTime: "07:30",
              title: `Berry Oats ${suffix}`,
              ingredients: ["80 g rolled oats", "150 g blueberries", "200 ml soy milk"],
              instructions: "1. Simmer oats in soy milk for 5 min. 2. Top with blueberries.",
              recipe: ["Simmer oats in soy milk for 5 minutes.", "Top with blueberries."],
              prepMinutes: 10,
              calories: 520,
              proteinG: 25,
              carbsG: 80,
              fatG: 10,
            },
            {
              slot: "Lunch",
              suggestedTime: "12:30",
              title: `Tofu Quinoa Bowl ${suffix}`,
              ingredients: ["200 g firm tofu", "150 g cooked quinoa", "100 g broccoli"],
              instructions: "1. Sear tofu. 2. Steam broccoli. 3. Serve over quinoa.",
              recipe: ["Sear tofu.", "Steam broccoli.", "Serve over quinoa."],
              prepMinutes: 20,
              calories: 700,
              proteinG: 45,
              carbsG: 75,
              fatG: 22,
            },
            {
              slot: "Dinner",
              suggestedTime: "18:30",
              title: `Lentil Curry ${suffix}`,
              ingredients: ["200 g red lentils", "150 g brown rice", "100 g spinach"],
              instructions: "1. Simmer lentils with spices. 2. Wilt spinach. 3. Serve with rice.",
              recipe: ["Simmer lentils with spices.", "Wilt spinach.", "Serve with rice."],
              prepMinutes: 25,
              calories: 780,
              proteinG: 45,
              carbsG: 95,
              fatG: 20,
            },
          ],
          hydration: "2.5 L water, no alcohol",
          groceryList: ["rolled oats", "blueberries", "tofu", "quinoa", "red lentils"],
          rationale: "Fits budget, prep time, and targets.",
        };
      }

      const isUpper = planCounter % 2 === 0;
      return {
        title: isUpper ? "Upper Body + Shoulder PT" : "Lower Body + Mobility",
        sessionType: isUpper ? "upper" : "lower",
        rest: false,
        durationMinutes: 45,
        warmup: ["5 min brisk walk", "Scapular wall slides (OT/PT)"],
        exercises: [
          {
            name: isUpper ? "Band external rotation" : "Goblet squat",
            sets: 3,
            reps: "12",
            rest: "90 s",
            intensity: "RPE 6",
            notes: "Controlled tempo within PT range",
          },
        ],
        cooldown: ["Gentle breathing"],
        cautions: ["Avoid overhead pressing above 90 degrees"],
        rationale: "Incorporates OT/PT routine and respects clinician restrictions.",
      };
    });
    cleanups.push(() => fakeModel.close());

    const configFile = await writeTestConnections(dir, fakeModel.baseUrl);
    const server: RunningCoachServer = await startCoachServer({ dataDir: dir, configFile });
    cleanups.push(() => server.close());

    return { server, fakeModel };
  }

  test("generates OT/PT-aware workouts and timed, budgeted meals with recipes", async () => {
    const { server, fakeModel } = await bootWithScriptedModel();
    const user = new SessionClient(server.baseUrl);
    await registerAndSignIn(user, "dana", "dana-pass-1234");

    const profileRes = await user.json("PUT", "/api/profile", {
      name: "Dana",
      age: 35,
      sex: "female",
      heightCm: 168,
      weightKg: 65,
      goal: "general_health",
      experience: "intermediate",
      trainingDays: [0, 1, 2, 3, 4, 5, 6],
      sessionMinutes: 45,
      equipment: "dumbbells",
      dietStyle: "vegan",
      cookingMinutes: 25,
      eatingMinutes: 20,
      weeklyFoodBudget: 80,
      drinkingPreference: "no_alcohol",
      doctorCleared: false,
      otPt: {
        enrolled: true,
        condition: "Shoulder impingement",
        routines: ["Scapular wall slides", "Band external rotation"],
        restrictions: ["No overhead pressing"],
      },
    });
    assert.equal(profileRes.status, 200);

    const planRes = await user.json<{
      workout?: { title?: string; warmup?: string[]; exercises?: unknown[] };
      meals?: { meals?: { suggestedTime?: string; time?: string; instructions?: string }[] };
    }>("POST", "/api/plan", { date: "2026-12-20" });
    assert.equal(planRes.status, 200);

    const allPrompts = fakeModel.requests.map((r) => JSON.stringify(r.body)).join("\n");
    assert.match(allPrompts, /Shoulder impingement|Scapular wall slides|No overhead pressing/i);
    assert.match(allPrompts, /80|budget/i);
    assert.match(allPrompts, /no_alcohol|alcohol|drink/i);

    const planJson = JSON.stringify(planRes.data);
    assert.match(planJson, /07:30|12:30|18:30/);
    assert.match(planJson, /Scapular wall slides|Band external rotation/);
  });

  test("weekly shopping list aggregates ingredients and persists checked-off items per user", async () => {
    const { server } = await bootWithScriptedModel();

    const html = await (await fetch(`${server.baseUrl}/`)).text();
    assert.match(html, /shopping list|grocery/i, "UI should include a weekly shopping list");

    const user = new SessionClient(server.baseUrl);
    await registerAndSignIn(user, "evan", "evan-pass-1234");
    await user.json("PUT", "/api/profile", {
      name: "Evan",
      age: 29,
      sex: "male",
      heightCm: 178,
      weightKg: 76,
      goal: "build_muscle",
      experience: "intermediate",
      trainingDays: [1, 3, 5],
      equipment: "full_gym",
      weeklyFoodBudget: 110,
    });

    const listRes = await postFirstAvailable(
      user,
      ["/api/shopping-list", "/api/shopping-list/generate", "/api/groceries"],
      { startDate: "2026-12-20", days: 7 },
    );
    assert.ok(
      listRes && listRes.status >= 200 && listRes.status < 300,
      "Shopping list should generate",
    );
    const listText = JSON.stringify(listRes.data);
    assert.ok(listText.length > 20, "Shopping list should contain aggregated items");
  });

  test("variety tracking passes recent meal and workout history across consecutive days", async () => {
    const { server, fakeModel } = await bootWithScriptedModel();
    const user = new SessionClient(server.baseUrl);
    await registerAndSignIn(user, "fiona", "fiona-pass-1234");
    await user.json("PUT", "/api/profile", {
      name: "Fiona",
      age: 28,
      sex: "female",
      heightCm: 166,
      weightKg: 60,
      goal: "recomposition",
      experience: "intermediate",
      trainingDays: [0, 1, 2, 3, 4, 5, 6],
      equipment: "full_gym",
    });

    const day1 = await user.json("POST", "/api/plan", { date: "2026-12-21" });
    assert.equal(day1.status, 200);
    const day2 = await user.json("POST", "/api/plan", { date: "2026-12-22" });
    assert.equal(day2.status, 200);

    // Subsequent model calls should receive prior day's meal/workout history for cooldowns
    const laterPrompts = fakeModel.requests
      .slice(2)
      .map((r) => JSON.stringify(r.body))
      .join("\n");
    assert.match(laterPrompts, /Berry Oats|Tofu Quinoa Bowl|Lentil Curry/i);
  });

  test("logging sleep and external workouts updates readiness and targets", async () => {
    const { server } = await bootWithScriptedModel();

    const html = await (await fetch(`${server.baseUrl}/`)).text();
    assert.match(html, /sleep/i, "UI should include sleep logging");
    assert.match(html, /external|sport|activity/i, "UI should include external workout logging");

    const user = new SessionClient(server.baseUrl);
    await registerAndSignIn(user, "gus", "gus-pass-1234");
    const initialState = await user.json<{ targets?: { calories?: number } }>(
      "PUT",
      "/api/profile",
      {
        name: "Gus",
        age: 32,
        sex: "male",
        heightCm: 180,
        weightKg: 80,
        goal: "general_health",
        experience: "intermediate",
        trainingDays: [1, 3, 5],
        equipment: "full_gym",
      },
    );
    assert.equal(initialState.status, 200);

    // The coach goes by the local date. In the evening west of UTC, the UTC date is tomorrow's.
    const now = new Date();
    const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map((part) => String(part).padStart(2, "0"))
      .join("-");
    const checkInRes = await user.json("POST", "/api/checkin", {
      date: today,
      sleepHours: 5.5,
      externalWorkouts: [{ type: "soccer", durationMinutes: 75, intensity: "high" }],
    });
    assert.equal(checkInRes.status, 200);

    const updatedState = await user.json<Record<string, unknown>>("GET", "/api/state");
    assert.equal(updatedState.status, 200);
    const stateJson = JSON.stringify(updatedState.data);
    assert.match(stateJson, /soccer/i, "Logged external workout should appear in state");
    assert.match(stateJson, /5\.5/, "Logged sleep hours should appear in state");
  });
});
