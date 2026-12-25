import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ROOT } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { dailyTargets } from "../src/nutrition.ts";
import { planDue, Planner } from "../src/planner.ts";
import { ValidationError } from "../src/profile.ts";
import { createServer } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { parseTrip, travelProfile } from "../src/travel.ts";
import type { DayPlan, Profile, Trip } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

// 2026-11-30 is a Monday, a training day for the default profile (Mon/Wed/Fri).
const TODAY = "2026-11-30";
const NOW = new Date(`${TODAY}T10:00:00`);

const TRIP_INPUT = {
  location: "Tokyo",
  durationDays: 5,
  equipment: "bands",
  equipmentNotes: "two loop bands",
  primaryFoodSource: "restaurants_and_convenience",
  foodNotes: "hotel breakfast included",
};

const trip = (overrides: Record<string, unknown> = {}): Trip =>
  parseTrip({ ...TRIP_INPUT, ...overrides }, TODAY, NOW);

/** Meals that need no cooking, so they fit a trip's small cooking allowance. */
const noCookMeals = (calories: number, protein: number, ingredients?: string[]) =>
  meals(calories, protein, ingredients, { prepMinutes: 0, recipe: [] });

const BAND_WORKOUT = {
  ...WORKOUT,
  title: "Hotel room bands",
  exercises: [
    { name: "Band row", sets: 3, reps: "12", rest: "60 s", intensity: "RPE 7", notes: "" },
    { name: "Push-up", sets: 3, reps: "10", rest: "60 s", intensity: "RPE 7", notes: "" },
  ],
};

/** The parts of the travel, state and plan replies the server test reads. */
interface Reply {
  trip: Trip | null;
  ended: Trip | null;
  pastTrips: Trip[];
  foodSources: { value: string; label: string }[];
  travel?: DayPlan["travel"];
  profile: Profile;
  plans: Record<string, DayPlan | null>;
}

function promptOf(calls: { agent: string; messages: { content: string }[] }[], agent: string) {
  const call = calls.find((c) => c.agent === agent);
  return JSON.parse(call?.messages[0]?.content ?? "{}");
}

function dayPlan(date: string, travel?: DayPlan["travel"]): DayPlan {
  return {
    date,
    createdAt: `${date}T20:00:00Z`,
    split: { id: "full_body", label: "Full body", rotation: ["full_body_a"], why: "" },
    flags: [],
    workout: { ...WORKOUT },
    meals: {
      ...meals(2500, 150),
      targets: { calories: 2500, proteinG: 150, carbsG: 300, fatG: 70, why: [] },
      warnings: [],
    },
    models: { exercise: "fake", diet: "fake" },
    ...(travel ? { travel } : {}),
  } as unknown as DayPlan;
}

test("parseTrip checks the form and works out the trip's last day", () => {
  const t = trip();
  assert.equal(t.location, "Tokyo");
  assert.equal(t.startDate, TODAY);
  assert.equal(t.endDate, "2026-12-04");
  assert.equal(t.equipment, "bands");
  assert.equal(t.primaryFoodSource, "restaurants_and_convenience");
  assert.equal(t.active, true);
  assert.equal(t.endedAt, null);

  assert.throws(
    () => parseTrip({ ...TRIP_INPUT, location: " " }, TODAY),
    (e: unknown) => e instanceof ValidationError && /Location is required/.test(e.message),
  );
  assert.throws(() => parseTrip({ ...TRIP_INPUT, durationDays: 0 }, TODAY), ValidationError);
  assert.throws(() => parseTrip({ ...TRIP_INPUT, durationDays: 2.5 }, TODAY), ValidationError);
  assert.throws(() => parseTrip({ ...TRIP_INPUT, equipment: "spaceship" }, TODAY), ValidationError);
  assert.throws(
    () => parseTrip({ ...TRIP_INPUT, primaryFoodSource: "room service" }, TODAY),
    ValidationError,
  );
  assert.throws(() => parseTrip([], TODAY), ValidationError);
});

test("travelProfile swaps equipment and cooking time but keeps every medical and diet rule", () => {
  const home = profile({
    equipment: "full_gym",
    trainingLocation: "gym",
    gymEquipment: "full rack",
    cookingMinutes: 60,
    allergies: "peanuts",
    injuries: "avoid overhead press",
    constraints: ["gluten_free"],
    therapies: [
      {
        kind: "pt",
        condition: "shoulder rehab",
        recommendedExercises: "band pull-aparts",
        clinicianRestrictions: "no overhead press",
      },
    ],
  });
  const before = structuredClone(home);
  const away = travelProfile(home, trip());

  assert.equal(away.equipment, "bands");
  assert.equal(away.trainingLocation, "home");
  assert.equal(away.homeEquipment, "two loop bands");
  assert.equal(away.cookingMinutes, 5);
  assert.equal(away.allergies, "peanuts");
  assert.equal(away.injuries, "avoid overhead press");
  assert.deepEqual(away.constraints, ["gluten_free"]);
  assert.deepEqual(away.therapies, home.therapies);
  // The home profile is a separate object and is left exactly as it was.
  assert.deepEqual(home, before);
  assert.equal(travelProfile(home, null), home);
  // A full kitchen keeps the user's own cooking time; a hotel gym counts as a gym.
  const kitchen = travelProfile(home, trip({ primaryFoodSource: "full_kitchen" }));
  assert.equal(kitchen.cookingMinutes, 60);
  assert.equal(travelProfile(home, trip({ equipment: "full_gym" })).trainingLocation, "gym");
});

test("trips are saved under the user's folder without touching the home profile", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fdc-travel-"));
  try {
    const store = new Store(dir);
    const home = profile({ equipment: "full_gym" });
    store.saveProfile(home);
    store.savePlan(dayPlan(TODAY));
    store.savePlan(dayPlan("2026-12-01"));
    const t = store.startTrip(trip(), TODAY);

    // A fresh store reads the trip back from disk; the profile is unchanged.
    const reread = new Store(dir);
    assert.deepEqual(reread.activeTrip(TODAY), t);
    assert.deepEqual(reread.profile, home);
    const raw = JSON.parse(readFileSync(path.join(dir, "coach.json"), "utf8"));
    assert.equal(raw.trip.location, "Tokyo");
    assert.equal(raw.profile.equipment, "full_gym");
    // Today's home plan stays; tomorrow's home plan is dropped so it is rebuilt for the trip.
    assert.ok(reread.plan(TODAY));
    assert.equal(reread.plan("2026-12-01"), null);

    // Saving the profile during a trip keeps the trip.
    reread.saveProfile({ ...home, weightKg: 79 });
    assert.equal(new Store(dir).activeTrip(TODAY)?.id, t.id);

    // Ending the trip archives it and drops travel plans for later days.
    const travel = {
      tripId: t.id,
      location: "Tokyo",
      equipment: "bands" as const,
      primaryFoodSource: "restaurants_and_convenience" as const,
    };
    reread.savePlan(dayPlan("2026-12-01", travel));
    reread.savePlan(dayPlan("2026-12-02", travel));
    const ended = reread.endTrip("2026-12-01");
    assert.equal(ended?.id, t.id);
    assert.equal(ended?.active, false);
    assert.ok(ended?.endedAt);
    const after = new Store(dir);
    assert.equal(after.activeTrip("2026-12-01"), null);
    assert.equal(after.pastTrips.length, 1);
    assert.ok(after.plan("2026-12-01"), "the day it ended keeps its plan");
    assert.equal(after.plan("2026-12-02"), null);
    assert.equal(after.profile?.weightKg, 79);
    assert.equal(after.profile?.equipment, "full_gym");
    assert.equal(after.endTrip("2026-12-01"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a trip ends on its own after its last day", () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const t = store.startTrip(trip({ durationDays: 2 }), TODAY);
  const travel = {
    tripId: t.id,
    location: "Tokyo",
    equipment: "bands" as const,
    primaryFoodSource: "restaurants_and_convenience" as const,
  };
  store.savePlan(dayPlan("2026-12-01", travel));
  store.savePlan(dayPlan("2026-12-02", travel));
  assert.equal(store.activeTrip("2026-12-01")?.id, t.id);
  // The day after the last day, the trip is over and its plan for that day is rebuilt at home.
  assert.equal(store.activeTrip("2026-12-02"), null);
  assert.equal(store.pastTrips[0]?.id, t.id);
  assert.ok(store.plan("2026-12-01"));
  assert.equal(store.plan("2026-12-02"), null);
});

test("tripOn checks the trip against the plan's date without ending it early", () => {
  const store = new Store(":memory:");
  store.saveProfile(profile());
  const t = store.startTrip(trip({ durationDays: 2 }), TODAY);
  // On the last day, that day is in the trip and the next day is not.
  assert.equal(store.tripOn("2026-12-01", "2026-12-01")?.id, t.id);
  assert.equal(store.tripOn("2026-12-02", "2026-12-01"), null);
  assert.equal(store.activeTrip("2026-12-01")?.id, t.id);
  assert.equal(store.pastTrips.length, 0);
  // Once the trip is over, no date uses it.
  assert.equal(store.tripOn("2026-12-01", "2026-12-02"), null);
  assert.equal(store.pastTrips[0]?.id, t.id);
});

test("plans during a trip use travel equipment and food source and keep medical rules", async () => {
  const store = new Store(":memory:");
  const home = profile({
    equipment: "full_gym",
    allergies: "peanuts",
    injuries: "avoid overhead press",
    therapies: [
      {
        kind: "pt",
        condition: "shoulder rehab",
        recommendedExercises: "band pull-aparts",
        clinicianRestrictions: "",
      },
    ],
  });
  store.saveProfile(home);
  store.startTrip(trip(), TODAY);
  const targets = dailyTargets(home, [], { trainingDay: true });

  const { asker, calls } = scriptedAsker((agent, attempt) => {
    if (agent === "exercise") {
      // First answer ignores the trip and the OT/PT routine; the checks send it back.
      return attempt === 1
        ? {
            ...WORKOUT,
            exercises: [
              {
                name: "Barbell bench press",
                sets: 3,
                reps: "8",
                rest: "2 min",
                intensity: "RPE 7",
                notes: "",
              },
              {
                name: "Overhead press",
                sets: 3,
                reps: "8",
                rest: "2 min",
                intensity: "RPE 7",
                notes: "",
              },
            ],
          }
        : {
            ...BAND_WORKOUT,
            warmup: ["Band pull-aparts 2x15"],
          };
    }
    return attempt === 1
      ? noCookMeals(targets.calories, targets.proteinG, ["30 g peanuts"])
      : noCookMeals(targets.calories, targets.proteinG, ["Convenience-store onigiri"]);
  });
  const planner = new Planner(asker, store, () => NOW);
  const plan = await planner.plan(TODAY);

  // The exercise agent was told about the trip and its equipment.
  const exercise = promptOf(calls, "exercise");
  assert.equal(exercise.travel.location, "Tokyo");
  assert.equal(exercise.travel.equipment, "bands");
  assert.equal(exercise.athlete.equipment, "bands");
  assert.match(exercise.athlete.trainingLocation, /Tokyo/);
  assert.ok(exercise.athlete.availableEquipment.unavailable.includes("barbell"));
  assert.equal(exercise.medical.injuries, "avoid overhead press");
  assert.equal(exercise.medical.therapies[0].recommendedExercises, "band pull-aparts");
  // The retry lists the equipment and injury problems from the first answer. The OT/PT note
  // reaches the model whole (above); which of its exercises are due is the model's call.
  const exerciseRetry = calls.filter((c) => c.agent === "exercise")[1];
  const problems = exerciseRetry?.messages.at(-1)?.content ?? "";
  assert.match(problems, /requires barbell which is unavailable/);
  assert.match(problems, /overhead press/i);
  assert.doesNotMatch(problems, /missing active/);

  // The diet agent was told the food source; allergies stay hard rules.
  const diet = promptOf(calls, "diet");
  assert.equal(diet.travel.location, "Tokyo");
  assert.equal(diet.travel.primaryFoodSource, "restaurants_and_convenience");
  assert.match(diet.travel.guidance, /convenience/);
  assert.equal(diet.limits.cookingMinutesPerDay, 5);
  assert.equal(diet.hardRules.allergies, "peanuts");
  const dietRetry = calls.filter((c) => c.agent === "diet")[1];
  assert.match(dietRetry?.messages.at(-1)?.content ?? "", /allergy: peanuts/);

  assert.deepEqual(plan.travel, {
    tripId: store.activeTrip(TODAY)?.id,
    location: "Tokyo",
    equipment: "bands",
    primaryFoodSource: "restaurants_and_convenience",
  });
  assert.equal(plan.workout.title, "Hotel room bands");
  assert.deepEqual(plan.meals.warnings, []);
  assert.equal(store.profile?.equipment, "full_gym");
  assert.equal(store.profile?.cookingMinutes, home.cookingMinutes);
});

test("after the trip ends, plans use the home settings again", async () => {
  const store = new Store(":memory:");
  const home = profile({ equipment: "full_gym", allergies: "peanuts" });
  store.saveProfile(home);
  store.startTrip(trip(), TODAY);
  store.endTrip(TODAY);
  const targets = dailyTargets(home, [], { trainingDay: true });
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(targets.calories, targets.proteinG),
  );
  const plan = await new Planner(asker, store, () => NOW).plan(TODAY);
  const exercise = promptOf(calls, "exercise");
  const diet = promptOf(calls, "diet");
  assert.equal(exercise.travel, undefined);
  assert.equal(exercise.athlete.equipment, "full_gym");
  assert.equal(diet.travel, undefined);
  assert.equal(diet.limits.cookingMinutesPerDay, home.cookingMinutes);
  assert.equal(diet.hardRules.allergies, "peanuts");
  assert.equal(plan.travel, undefined);
  assert.equal(plan.workout.exercises[0]?.name, "Bench press");
});

test("in evening mode, the plan for the first day home is built at home and kept", async () => {
  const store = new Store(":memory:");
  const home = profile({ equipment: "full_gym", planMode: "evening", planTime: "20:00" });
  store.saveProfile(home);
  // A two-day trip: 2026-11-30 and 2026-12-01.
  const t = store.startTrip(trip({ durationDays: 2 }), TODAY);
  assert.equal(t.endDate, "2026-12-01");
  const targets = dailyTargets(home, [], { trainingDay: true });
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise" ? BAND_WORKOUT : noCookMeals(targets.calories, targets.proteinG),
  );
  let now = new Date("2026-12-01T20:00:00");
  const planner = new Planner(asker, store, () => now);

  // A day within the trip, built on its last day, still uses the trip.
  const lastDay = await planner.plan("2026-12-01");
  assert.equal(lastDay.travel?.tripId, t.id);
  calls.length = 0;

  // 20:00 on the trip's last day: the scheduled run targets tomorrow, the first day home.
  const due = planDue(home, store, now);
  assert.equal(due, "2026-12-02");
  const firstDayHome = await planner.plan(due);
  const exercise = promptOf(calls, "exercise");
  const diet = promptOf(calls, "diet");
  assert.equal(exercise.travel, undefined);
  assert.equal(exercise.athlete.equipment, "full_gym");
  assert.equal(diet.travel, undefined);
  assert.equal(diet.limits.cookingMinutesPerDay, home.cookingMinutes);
  assert.equal(firstDayHome.travel, undefined);
  // Building ahead did not end the trip early.
  assert.equal(store.activeTrip("2026-12-01")?.id, t.id);

  // The next morning the trip ends on its own, and the first day home keeps its plan.
  now = new Date("2026-12-02T06:30:00");
  assert.equal(store.activeTrip("2026-12-02"), null);
  assert.equal(store.pastTrips.at(-1)?.id, t.id);
  assert.equal(store.plan("2026-12-02")?.createdAt, firstDayHome.createdAt);
  assert.ok(store.plan("2026-12-01")?.travel);
});

test("travel endpoints need a session and keep each user's trip apart", async () => {
  const auth = new AuthStore(":memory:");
  const home = { equipment: "full_gym", allergies: "peanuts" };
  const targets = dailyTargets(profile(home), [], { trainingDay: true });
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise" ? BAND_WORKOUT : noCookMeals(targets.calories, targets.proteinG),
  );
  const server = createServer({
    app: { status: async () => [] },
    auth,
    asker,
    publicDir: path.join(ROOT, "public"),
    now: () => NOW,
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const signUp = async (username: string) => {
    const res = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: `${username}-password-123` }),
    });
    assert.equal(res.status, 201);
    const token = ((await res.json()) as { token: string }).token;
    return async (method: string, url: string, body?: unknown) => {
      const r = await fetch(base + url, {
        method,
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return { status: r.status, data: (await r.json()) as Reply };
    };
  };

  try {
    for (const [method, url] of [
      ["GET", "/api/travel"],
      ["POST", "/api/travel"],
      ["POST", "/api/travel/end"],
      ["DELETE", "/api/travel"],
      ["POST", "/api/travel/plan"],
    ] as const) {
      const res = await fetch(base + url, {
        method,
        headers: { "content-type": "application/json" },
        body: method === "GET" ? undefined : JSON.stringify(TRIP_INPUT),
      });
      assert.equal(res.status, 401, `${method} ${url}`);
    }

    const alice = await signUp("alice");
    const bob = await signUp("bob");
    const profileBody = {
      name: "A",
      age: 30,
      sex: "female",
      heightCm: 170,
      weightKg: 65,
      goal: "strength",
      experience: "intermediate",
      trainingDays: [1, 3, 5],
      ...home,
    };
    assert.equal((await alice("PUT", "/api/profile", profileBody)).status, 200);
    assert.equal((await bob("PUT", "/api/profile", profileBody)).status, 200);

    // Validation and the options for the form.
    assert.equal((await alice("POST", "/api/travel", { location: "" })).status, 400);
    const empty = await alice("GET", "/api/travel");
    assert.equal(empty.data.trip, null);
    assert.ok(empty.data.foodSources.some((f) => f.value === "restaurants_and_convenience"));
    assert.equal((await alice("POST", "/api/travel/end", {})).status, 409);
    assert.equal((await alice("POST", "/api/travel/plan", {})).status, 409);

    // Alice starts a trip.
    const started = await alice("POST", "/api/travel", TRIP_INPUT);
    assert.equal(started.status, 201);
    assert.equal(started.data.trip?.location, "Tokyo");
    assert.equal(started.data.trip?.endDate, "2026-12-04");
    assert.equal((await alice("POST", "/api/travel", TRIP_INPUT)).status, 409);

    // Alice sees it; Bob does not.
    assert.equal((await alice("GET", "/api/travel")).data.trip?.location, "Tokyo");
    assert.equal((await bob("GET", "/api/travel")).data.trip, null);
    assert.equal((await bob("GET", "/api/state")).data.trip, null);
    const aliceState = await alice("GET", "/api/state");
    assert.equal(aliceState.data.trip?.location, "Tokyo");
    assert.equal(aliceState.data.profile.equipment, "full_gym");

    // Alice's trip plan is adapted; Bob's plan for the same day is a home plan.
    const tripPlan = await alice("POST", "/api/travel/plan", { date: TODAY });
    assert.equal(tripPlan.status, 200);
    assert.equal(tripPlan.data.travel?.location, "Tokyo");
    assert.equal((await alice("POST", "/api/travel/plan", { date: "soon" })).status, 400);
    assert.equal((await bob("POST", "/api/travel/plan", { date: TODAY })).status, 409);
    const callsBefore = calls.length;
    const bobPlan = await bob("POST", "/api/plan", { date: TODAY });
    assert.equal(bobPlan.status, 200);
    assert.equal(bobPlan.data.travel, undefined);
    const bobExercise = calls.slice(callsBefore).find((c) => c.agent === "exercise")
      ?.messages[0]?.content;
    assert.doesNotMatch(bobExercise ?? "", /Tokyo/);

    // Alice's regular plan endpoint also adapts while the trip is on.
    const regular = await alice("POST", "/api/plan", { date: "2026-12-01" });
    assert.equal(regular.data.travel?.location, "Tokyo");

    // Bob can't end Alice's trip.
    assert.equal((await bob("DELETE", "/api/travel")).status, 409);
    assert.equal((await alice("GET", "/api/travel")).data.trip?.location, "Tokyo");

    // Alice ends it; her home profile is as she saved it and later plans are home plans.
    const ended = await alice("POST", "/api/travel/end", {});
    assert.equal(ended.status, 200);
    assert.equal(ended.data.trip, null);
    assert.equal(ended.data.ended?.location, "Tokyo");
    assert.equal(ended.data.pastTrips.length, 1);
    const afterState = await alice("GET", "/api/state");
    assert.equal(afterState.data.trip, null);
    assert.equal(afterState.data.profile.equipment, "full_gym");
    assert.equal(afterState.data.profile.allergies, "peanuts");
    assert.equal(
      afterState.data.plans["2026-12-01"],
      null,
      "the trip plan for tomorrow is dropped",
    );
    const homePlan = await alice("POST", "/api/plan", { date: "2026-12-01" });
    assert.equal(homePlan.data.travel, undefined);
    assert.equal((await alice("DELETE", "/api/travel")).status, 409);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("trips persist under each user's own folder in the data directory", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fdc-travel-users-"));
  try {
    const auth = new AuthStore(dir);
    const alice = (await auth.register("alice", "alice-password-123")).user;
    const bob = (await auth.register("bob", "bob-password-123")).user;
    auth.storeFor(alice.id).saveProfile(profile());
    auth.storeFor(alice.id).startTrip(trip(), TODAY);
    const aliceFile = path.join(dir, "users", alice.id, "coach.json");
    assert.ok(existsSync(aliceFile));
    assert.equal(JSON.parse(readFileSync(aliceFile, "utf8")).trip.location, "Tokyo");
    assert.equal(auth.storeFor(bob.id).activeTrip(TODAY), null);
    assert.equal(new AuthStore(dir).storeFor(alice.id).activeTrip(TODAY)?.location, "Tokyo");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the page has Travel mode controls built without innerHTML or style attributes", () => {
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const js = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  assert.match(html, /id="travel-card"/);
  assert.match(html, /Travel mode/);
  for (const name of [
    "location",
    "durationDays",
    "equipment",
    "equipmentNotes",
    "primaryFoodSource",
    "foodNotes",
  ]) {
    assert.ok(html.includes(`name="${name}"`), `index.html missing ${name}`);
  }
  for (const id of [
    "travel-form",
    "travel-end",
    "travel-plan",
    "travel-summary",
    "travel-banner",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing #${id}`);
    assert.ok(js.includes(`#${id}`), `app.js doesn't use #${id}`);
  }
  assert.match(js, /"\/api\/travel"/);
  assert.match(js, /"\/api\/travel\/end"/);
  assert.match(js, /"\/api\/travel\/plan"/);
  assert.match(js, /bar\.style\.width/);
  assert.doesNotMatch(js, /innerHTML/);
  assert.equal(/\sstyle=/.test(html), false);
});
