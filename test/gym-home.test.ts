import assert from "node:assert/strict";
import { test } from "node:test";
import { dailyTargets } from "../src/nutrition.ts";
import { Planner } from "../src/planner.ts";
import { ValidationError, withProfileDefaults } from "../src/profile.ts";
import { Store } from "../src/store.ts";
import { availableEquipment } from "../src/training.ts";
import { parseTrip } from "../src/travel.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

// 2026-11-30 is a Monday, a training day for the default profile (Mon/Wed/Fri).
const TODAY = "2026-11-30";
const NOW = new Date(`${TODAY}T10:00:00`);

/** Someone with a campus gym and a few things at home, who can train at either. */
const both = (overrides: Record<string, unknown> = {}) =>
  profile({
    trainingLocation: "both",
    equipment: "full_gym",
    homeEquipment: "adjustable dumbbells, pull-up bar",
    gymEquipment: "squat racks, cable machines",
    ...overrides,
  });

const exercise = (name: string) => ({
  name,
  sets: 3,
  reps: "10",
  rest: "90 s",
  intensity: "RPE 7",
  notes: "",
});

function promptOf(calls: { agent: string; messages: { content: string }[] }[], agent: string) {
  return JSON.parse(calls.find((c) => c.agent === agent)?.messages[0]?.content ?? "{}");
}

async function planWith(store: Store, first: string, second: string) {
  const p = store.profile!;
  const targets = dailyTargets(p, [], { trainingDay: true });
  const { asker, calls } = scriptedAsker((agent, attempt) => {
    if (agent === "diet") return meals(targets.calories, targets.proteinG);
    return { ...WORKOUT, exercises: [exercise(attempt === 1 ? first : second)] };
  });
  const plan = await new Planner(asker, store, () => NOW).plan(TODAY);
  return { plan, calls, prompt: promptOf(calls, "exercise") };
}

test("the gym-or-home preference defaults to either and accepts only gym, home or either", () => {
  assert.equal(profile().trainingPreference, "either");
  assert.equal(profile({ trainingPreference: "home" }).trainingPreference, "home");
  assert.equal(profile({ trainingPreference: "gym" }).trainingPreference, "gym");
  assert.throws(
    () => profile({ trainingPreference: "park" }),
    (error) => error instanceof ValidationError && /Gym or stay home/.test(String(error.problems)),
  );
  // Profiles saved before the setting load as either.
  const old: Partial<ReturnType<typeof profile>> = { ...profile() };
  delete old.trainingPreference;
  assert.equal(withProfileDefaults({ ...old, age: 30 }).trainingPreference, "either");
});

test("at a place with both, the preference narrows the equipment to the gym or home", () => {
  const either = availableEquipment(both());
  assert.equal(either.location, "both");
  assert.deepEqual(either.notes, [
    "squat racks, cable machines",
    "adjustable dumbbells, pull-up bar",
  ]);

  const gym = availableEquipment(both({ trainingPreference: "gym" }));
  assert.equal(gym.location, "gym");
  assert.deepEqual(gym.notes, ["squat racks, cable machines"]);
  assert.equal(gym.disallowed.has("cable"), false);

  const home = availableEquipment(both({ trainingPreference: "home" }));
  assert.equal(home.location, "home");
  assert.deepEqual(home.notes, ["adjustable dumbbells, pull-up bar"]);
  assert.equal(home.disallowed.has("cable"), true);
  assert.equal(home.disallowed.has("machine"), true);
  assert.equal(home.disallowed.has("dumbbell"), false);
});

test("a place with only a gym or only home keeps its own equipment whatever the preference", () => {
  const gymOnly = availableEquipment(both({ trainingLocation: "gym", trainingPreference: "home" }));
  assert.equal(gymOnly.location, "gym");
  const homeOnly = availableEquipment(
    both({ trainingLocation: "home", trainingPreference: "gym" }),
  );
  assert.equal(homeOnly.location, "home");
});

test("staying home plans with home equipment and sends gym-only exercises back", async () => {
  const store = new Store(":memory:");
  store.saveProfile(both({ trainingPreference: "home" }));
  const { plan, calls, prompt } = await planWith(store, "Cable fly", "Dumbbell floor press");

  assert.equal(prompt.athlete.trainingLocation, "home");
  assert.equal(prompt.athlete.availableEquipment.location, "home");
  assert.equal(prompt.athlete.homeEquipment, "adjustable dumbbells, pull-up bar");
  assert.equal("gymEquipment" in prompt.athlete, false);
  assert.equal(prompt.athlete.trainingPreference.choice, "home");
  assert.match(prompt.athlete.trainingPreference.rule, /stay home/);
  const retry = calls.filter((c) => c.agent === "exercise")[1];
  assert.match(retry?.messages.at(-1)?.content ?? "", /requires cable which is unavailable/);
  assert.equal(plan.workout.exercises[0]?.name, "Dumbbell floor press");
});

test("going to the gym plans with gym equipment only", async () => {
  const store = new Store(":memory:");
  store.saveProfile(both({ trainingPreference: "gym" }));
  const { plan, prompt } = await planWith(store, "Cable fly", "Cable fly");

  assert.equal(prompt.athlete.trainingLocation, "gym");
  assert.equal(prompt.athlete.gymEquipment, "squat racks, cable machines");
  assert.equal("homeEquipment" in prompt.athlete, false);
  assert.equal(prompt.athlete.trainingPreference.choice, "gym");
  assert.match(prompt.athlete.trainingPreference.rule, /gym/);
  assert.equal(plan.workout.exercises[0]?.name, "Cable fly");
});

test("with no preference, or a place that has only one, the prompt says so or stays as before", async () => {
  const store = new Store(":memory:");
  store.saveProfile(both());
  const either = (await planWith(store, "Cable fly", "Cable fly")).prompt;
  assert.equal(either.athlete.trainingLocation, "both");
  assert.equal("trainingPreference" in either.athlete, false);
  assert.equal(either.athlete.homeEquipment, "adjustable dumbbells, pull-up bar");
  assert.equal(either.athlete.gymEquipment, "squat racks, cable machines");

  const gymOnly = new Store(":memory:");
  gymOnly.saveProfile(both({ trainingLocation: "gym", trainingPreference: "home" }));
  const kept = (await planWith(gymOnly, "Cable fly", "Cable fly")).prompt;
  assert.equal(kept.athlete.trainingLocation, "gym");
  assert.equal(kept.athlete.trainingPreference.choice, "home");
  assert.match(kept.athlete.trainingPreference.rule, /only a gym/);
});

test("the preference applies at another place with both, and a trip ignores it", async () => {
  const store = new Store(":memory:");
  store.saveProfile(
    profile({
      trainingPreference: "home",
      otherPlaces: [
        {
          id: "parents",
          name: "Parents' house",
          trainingLocation: "both",
          equipment: "full_gym",
          homeEquipment: "kettlebells",
          gymEquipment: "town gym",
        },
      ],
    }),
  );
  store.setStay({ placeId: "parents", from: TODAY, to: TODAY }, TODAY);
  const atParents = (await planWith(store, "Kettlebell swing", "Kettlebell swing")).prompt;
  assert.equal(atParents.athlete.trainingLocation, "home");
  assert.equal(atParents.athlete.homeEquipment, "kettlebells");
  assert.equal(atParents.athlete.trainingPreference.choice, "home");

  const travelling = new Store(":memory:");
  travelling.saveProfile(both({ trainingPreference: "home" }));
  travelling.startTrip(
    parseTrip(
      { location: "Tokyo", durationDays: 3, equipment: "bands", primaryFoodSource: "full_kitchen" },
      TODAY,
      NOW,
    ),
    TODAY,
  );
  const trip = (await planWith(travelling, "Band row", "Band row")).prompt;
  assert.equal("trainingPreference" in trip.athlete, false);
  assert.match(trip.athlete.trainingLocation, /travelling in Tokyo/);
});
