import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import {
  createTempDir,
  registerAndSignIn,
  removeTempDir,
  SessionClient,
  signOut,
  startCoachServer,
  startFakeModelServer,
  writeTestConnections,
  type FakeModelServer,
  type RunningCoachServer,
} from "./helpers.ts";

describe("Multi-user accounts and expanded profile", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  async function bootApp() {
    const dir = await createTempDir();
    cleanups.push(() => removeTempDir(dir));

    const fakeModel: FakeModelServer = await startFakeModelServer(() => ({
      ok: true,
    }));
    cleanups.push(() => fakeModel.close());

    const configFile = await writeTestConnections(dir, fakeModel.baseUrl);
    const server: RunningCoachServer = await startCoachServer({ dataDir: dir, configFile });
    cleanups.push(() => server.close());

    return { server, fakeModel };
  }

  test("users can register, sign in, sign out, and data is isolated per user", async () => {
    const { server } = await bootApp();

    const htmlRes = await fetch(`${server.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /sign in|log in/i, "UI should present a sign-in option");
    assert.match(
      html,
      /register|sign up|create account/i,
      "UI should present a registration option",
    );
    assert.match(html, /password/i, "UI should include a password input");

    // Unauthenticated client cannot read or write another user's profile
    const anon = new SessionClient(server.baseUrl);
    const anonState = await anon.json<{ profile?: unknown }>("GET", "/api/state");
    assert.ok(
      anonState.status === 401 || anonState.status === 403 || !anonState.data?.profile,
      "Unauthenticated requests must not expose a user profile",
    );
    const anonPut = await anon.json("PUT", "/api/profile", {
      name: "Intruder",
      age: 30,
      sex: "male",
      heightCm: 175,
      weightKg: 75,
      goal: "general_health",
      experience: "beginner",
      trainingDays: [1, 3, 5],
      equipment: "bodyweight",
    });
    assert.ok(
      anonPut.status === 401 || anonPut.status === 403,
      `Unauthenticated PUT /api/profile should be rejected, got ${anonPut.status}`,
    );

    // Alice registers and saves her profile + check-in
    const alice = new SessionClient(server.baseUrl);
    await registerAndSignIn(alice, "alice", "alice-secret-pass-123");

    const aliceProfileRes = await alice.json("PUT", "/api/profile", {
      name: "Alice",
      age: 31,
      sex: "female",
      heightCm: 165,
      weightKg: 62,
      goal: "lose_fat",
      targetWeightKg: 58,
      experience: "intermediate",
      trainingDays: [1, 3, 5],
      equipment: "dumbbells",
      dietStyle: "vegetarian",
      constraints: ["gluten_free"],
    });
    assert.equal(aliceProfileRes.status, 200);

    // The coach goes by the local date. In the evening west of UTC, the UTC date is tomorrow's.
    const now = new Date();
    const today = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
      .map((part) => String(part).padStart(2, "0"))
      .join("-");
    const aliceCheckIn = await alice.json("POST", "/api/checkin", {
      date: today,
      weightKg: 61.8,
      rpe: 7,
    });
    assert.equal(aliceCheckIn.status, 200);

    // Bob registers in a separate session and must see zero data from Alice
    const bob = new SessionClient(server.baseUrl);
    await registerAndSignIn(bob, "bob", "bob-secret-pass-456");

    const bobInitial = await bob.json<{ profile?: unknown; checkIns?: unknown[] }>(
      "GET",
      "/api/state",
    );
    assert.equal(bobInitial.status, 200);
    assert.equal(bobInitial.data?.profile ?? null, null, "Bob must not see Alice's profile");
    assert.equal(bobInitial.data?.checkIns?.length ?? 0, 0, "Bob must not see Alice's check-ins");

    const bobProfileRes = await bob.json("PUT", "/api/profile", {
      name: "Bob",
      age: 40,
      sex: "male",
      heightCm: 182,
      weightKg: 88,
      goal: "strength",
      experience: "beginner",
      trainingDays: [2, 4, 6],
      equipment: "full_gym",
      dietStyle: "omnivore",
    });
    assert.equal(bobProfileRes.status, 200);

    // With a profile of his own, Bob's state lists check-ins, and none may be Alice's.
    const bobWithProfile = await bob.json<{ checkIns?: unknown[] }>("GET", "/api/state");
    assert.equal(bobWithProfile.status, 200);
    assert.equal(
      bobWithProfile.data?.checkIns?.length ?? 0,
      0,
      "Bob must not see Alice's check-ins",
    );

    // Alice signs out and cannot access protected state until signing back in
    await signOut(alice);
    const afterLogout = await alice.json<{ profile?: unknown }>("GET", "/api/state");
    assert.ok(
      afterLogout.status === 401 || afterLogout.status === 403 || !afterLogout.data?.profile,
      "Signed-out client must no longer access Alice's profile",
    );

    // Alice signs back in and sees her own profile, not Bob's
    const loginRes = await alice.json("POST", "/api/auth/login", {
      username: "alice",
      password: "alice-secret-pass-123",
    });
    if (loginRes.status === 404) {
      const altLogin = await alice.json("POST", "/api/login", {
        username: "alice",
        password: "alice-secret-pass-123",
      });
      assert.equal(altLogin.status, 200);
    } else {
      assert.equal(loginRes.status, 200);
    }

    const aliceReloaded = await alice.json<{ profile?: { name?: string } }>("GET", "/api/state");
    assert.equal(aliceReloaded.status, 200);
    assert.equal(aliceReloaded.data?.profile?.name, "Alice");
  });

  test("user can view and save expanded profile fields including budget, time limits, drinking, and OT/PT", async () => {
    const { server } = await bootApp();

    const html = await (await fetch(`${server.baseUrl}/`)).text();
    assert.match(html, /budget/i, "Profile UI should include food budget controls");
    assert.match(html, /drink|alcohol/i, "Profile UI should include drinking preferences");
    assert.match(html, /ot|pt|physical therapy|occupational therapy/i, "UI should include OT/PT");

    const user = new SessionClient(server.baseUrl);
    await registerAndSignIn(user, "carol", "carol-secret-pass-789");

    const expandedPayload = {
      name: "Carol",
      age: 36,
      sex: "female",
      heightCm: 170,
      weightKg: 68,
      goal: "general_health",
      targetWeightKg: 65,
      experience: "beginner",
      trainingDays: [1, 3, 5],
      sessionMinutes: 40,
      equipment: "dumbbells",
      cookingMinutes: 25,
      eatingMinutes: 20,
      foodBudgetAmount: 95,
      foodBudgetPeriod: "weekly",
      drinkingPreference: "none",
      injuries: "Left rotator cuff strain",
      otPt: {
        enrolled: true,
        condition: "Shoulder impingement",
        recommendedExercises: "Scapular wall slides\nExternal rotation with band",
        clinicianRestrictions: "No overhead pressing above 90 degrees",
      },
    };

    const saveRes = await user.json<{ profile?: Record<string, unknown> }>(
      "PUT",
      "/api/profile",
      expandedPayload,
    );
    assert.equal(saveRes.status, 200);

    const stateRes = await user.json<{ profile?: Record<string, unknown> }>("GET", "/api/state");
    assert.equal(stateRes.status, 200);
    const savedText = JSON.stringify(stateRes.data?.profile ?? {});
    assert.match(savedText, /Shoulder impingement/);
    assert.match(savedText, /Scapular wall slides/);
    assert.match(savedText, /No overhead pressing/);
    assert.match(savedText, /95/);
  });
});
