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

const TINY_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

describe("Travel mode and Going out to eat", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function bootServer(mode: "openai" | "cli-only" = "openai") {
    const dir = await createTempDir();
    cleanups.push(() => removeTempDir(dir));

    const fakeModel: FakeModelServer = await startFakeModelServer((req) => {
      const text = JSON.stringify(req.body);
      if (/menu|restaurant|dining|recommend/i.test(text)) {
        return {
          meals: [
            {
              rank: 1,
              name: "Grilled Salmon & Steamed Greens",
              reason: "Gluten-free, fits remaining protein and calories",
            },
          ],
          drinks: [{ rank: 1, name: "Sparkling water with lime", reason: "Alcohol-free" }],
        };
      }
      if (/meal|diet|calories/i.test(text)) {
        return {
          meals: [
            {
              slot: "Breakfast",
              suggestedTime: "08:00",
              title: "Hotel Yogurt & Berries",
              ingredients: ["200 g Greek yogurt", "100 g berries"],
              instructions: "Combine in bowl.",
              prepMinutes: 5,
              calories: 400,
              proteinG: 30,
              carbsG: 40,
              fatG: 10,
            },
          ],
          hydration: "2.5 L water",
          groceryList: [],
          rationale: "Adapted for travel.",
        };
      }
      return {
        title: "Hotel Room Bodyweight & Bands",
        sessionType: "full_body",
        rest: false,
        durationMinutes: 30,
        warmup: ["Jumping jacks"],
        exercises: [
          {
            name: "Push-ups",
            sets: 3,
            reps: "12",
            rest: "60 s",
            intensity: "RPE 7",
            notes: "",
          },
        ],
        cooldown: ["Stretch"],
        cautions: [],
        rationale: "Adapted for travel equipment.",
      };
    });
    cleanups.push(() => fakeModel.close());

    const configFile = await writeTestConnections(dir, fakeModel.baseUrl, mode);
    const server: RunningCoachServer = await startCoachServer({ dataDir: dir, configFile });
    cleanups.push(() => server.close());

    return { server, fakeModel };
  }

  test("travel mode adapts plans without overwriting home profile settings", async () => {
    const { server, fakeModel } = await bootServer("openai");

    const html = await (await fetch(`${server.baseUrl}/`)).text();
    assert.match(html, /travel|trip/i, "UI should include Travel mode");

    const user = new SessionClient(server.baseUrl);
    await registerAndSignIn(user, "hana", "hana-pass-1234");
    await user.json("PUT", "/api/profile", {
      name: "Hana",
      age: 33,
      sex: "female",
      heightCm: 164,
      weightKg: 60,
      goal: "strength",
      experience: "intermediate",
      trainingDays: [1, 3, 5],
      equipment: "full_gym",
      dietStyle: "omnivore",
    });

    const tripRes = await postFirstAvailable(user, ["/api/travel", "/api/trips", "/api/trip"], {
      location: "Tokyo",
      durationDays: 5,
      equipment: "bands",
      primaryFoodSource: "restaurants_and_convenience",
    });
    assert.ok(tripRes && tripRes.status >= 200 && tripRes.status < 300, "Trip should start");

    const planRes = await user.json("POST", "/api/plan", { date: "2026-12-23" });
    assert.equal(planRes.status, 200);

    const prompts = fakeModel.requests.map((r) => JSON.stringify(r.body)).join("\n");
    assert.match(prompts, /Tokyo|bands|restaurants/i, "Plan should receive travel context");

    const stateRes = await user.json<{ profile?: { equipment?: string } }>("GET", "/api/state");
    assert.equal(stateRes.status, 200);
    assert.equal(
      stateRes.data?.profile?.equipment,
      "full_gym",
      "Home profile equipment must not be overwritten by travel mode",
    );
  });

  test("going out to eat recommends ranked meals and drinks from menu text and images", async () => {
    const { server, fakeModel } = await bootServer("openai");

    const html = await (await fetch(`${server.baseUrl}/`)).text();
    assert.match(html, /going out|menu|eat out|restaurant/i, "UI should include Going Out to Eat");

    const user = new SessionClient(server.baseUrl);
    await registerAndSignIn(user, "ivan", "ivan-pass-1234");
    await user.json("PUT", "/api/profile", {
      name: "Ivan",
      age: 37,
      sex: "male",
      heightCm: 179,
      weightKg: 82,
      goal: "lose_fat",
      experience: "intermediate",
      trainingDays: [1, 3, 5],
      equipment: "full_gym",
      constraints: ["gluten_free"],
      allergies: "peanuts",
      drinkingPreference: "none",
    });

    const textMenuRes = await postFirstAvailable(
      user,
      ["/api/dining", "/api/eat-out", "/api/menu", "/api/going-out"],
      {
        menuText:
          "1. Breaded Chicken Pasta ($18)\n2. Grilled Salmon with Steamed Broccoli ($24)\n3. Peanut Pad Thai ($17)\nDrinks: IPA Beer, Sparkling Water",
      },
    );
    assert.ok(
      textMenuRes && textMenuRes.status >= 200 && textMenuRes.status < 300,
      "Menu text recommendation should succeed",
    );
    const recText = JSON.stringify(textMenuRes.data);
    assert.match(recText, /Salmon|Water/i);

    const imgMenuRes = await postFirstAvailable(
      user,
      ["/api/dining", "/api/eat-out", "/api/menu", "/api/going-out"],
      {
        menuImage: TINY_PNG_DATA_URL,
      },
    );
    assert.ok(
      imgMenuRes && imgMenuRes.status >= 200 && imgMenuRes.status < 300,
      "Menu image recommendation should succeed via non-CLI backend",
    );
    const allPayloads = fakeModel.requests.map((r) => JSON.stringify(r.body)).join("\n");
    assert.match(allPayloads, /image_url|base64/i, "Image should be forwarded to model-backends");
  });

  test("going out to eat prompts to paste menu text when only CLI backends are available", async () => {
    const { server } = await bootServer("cli-only");
    const user = new SessionClient(server.baseUrl);
    await registerAndSignIn(user, "jules", "jules-pass-1234");
    await user.json("PUT", "/api/profile", {
      name: "Jules",
      age: 27,
      sex: "other",
      heightCm: 172,
      weightKg: 70,
      goal: "general_health",
      experience: "beginner",
      trainingDays: [1, 4],
      equipment: "bodyweight",
    });

    const imgMenuRes = await postFirstAvailable(
      user,
      ["/api/dining", "/api/eat-out", "/api/menu", "/api/going-out"],
      {
        menuImage: TINY_PNG_DATA_URL,
      },
    );
    assert.ok(imgMenuRes, "Dining endpoint should exist");
    const msg = JSON.stringify(imgMenuRes.data);
    assert.match(
      msg,
      /paste.*menu|menu text|image.*not supported|no image/i,
      "Should prompt user to paste menu text when only CLI backends are available",
    );
  });
});
