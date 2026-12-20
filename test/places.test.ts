import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";
import { ROOT } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { formatPlan } from "../src/main.ts";
import { dailyTargets } from "../src/nutrition.ts";
import {
  atPlace,
  dietPlacePrompt,
  parseStay,
  placeIdOn,
  placeList,
  withStay,
} from "../src/places.ts";
import { Planner } from "../src/planner.ts";
import { ValidationError, withProfileDefaults } from "../src/profile.ts";
import { createServer } from "../src/server.ts";
import { buildShoppingList } from "../src/shopping.ts";
import { Store } from "../src/store.ts";
import { parseTrip } from "../src/travel.ts";
import type { DayPlan, Profile, Stay } from "../src/types.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";

// 2026-11-30 is a Monday, a training day for the default profile (Mon/Wed/Fri).
const TODAY = "2026-11-30";
const NOW = new Date(`${TODAY}T10:00:00`);

const PARENTS = {
  id: "parents",
  name: "Parents' house",
  trainingLocation: "home",
  equipment: "dumbbells",
  homeEquipment: "adjustable dumbbells to 25 kg",
  gymEquipment: "",
};

/** A student who trains at a campus gym and, on breaks, with dumbbells at their parents'. */
const student = (overrides: Record<string, unknown> = {}) =>
  profile({
    placeName: "WPI apartment",
    trainingLocation: "gym",
    equipment: "full_gym",
    gymEquipment: "campus rec center",
    injuries: "avoid overhead press",
    allergies: "peanuts",
    otherPlaces: [PARENTS],
    ...overrides,
  });

const stay = (placeId: string, from: string, to = from): Stay => ({ placeId, from, to });

function dayPlan(date: string, extra: Partial<DayPlan> = {}): DayPlan {
  return {
    date,
    createdAt: `${date}T06:00:00Z`,
    split: { id: "full_body", label: "Full body", rotation: ["full_body_a"], why: "" },
    flags: [],
    workout: { ...WORKOUT },
    meals: {
      ...meals(2500, 150),
      targets: { calories: 2500, proteinG: 150, carbsG: 300, fatG: 70, why: [] },
      warnings: [],
    },
    models: { exercise: "fake", diet: "fake" },
    ...extra,
  } as unknown as DayPlan;
}

function promptOf(calls: { agent: string; messages: { content: string }[] }[], agent: string) {
  return JSON.parse(calls.find((c) => c.agent === agent)?.messages[0]?.content ?? "{}");
}

test("the profile keeps a named main location and other places to train", () => {
  const p = student({ otherPlaces: [PARENTS, { ...PARENTS, id: "", name: "Grandma's" }] });
  assert.equal(p.placeName, "WPI apartment");
  assert.equal(p.otherPlaces.length, 2);
  assert.deepEqual(p.otherPlaces[0], PARENTS);
  // A new place gets an id from the server; an id the main place uses is never reused.
  assert.match(p.otherPlaces[1]?.id ?? "", /^[\w-]{8,}$/);
  assert.notEqual(
    student({ otherPlaces: [{ ...PARENTS, id: "main" }] }).otherPlaces[0]?.id,
    "main",
  );
  assert.deepEqual(
    placeList(p).map((place) => place.name),
    ["WPI apartment", "Parents' house", "Grandma's"],
  );
  assert.equal(placeList(profile())[0]?.name, "Main location");

  const problems = (overrides: Record<string, unknown>) => {
    try {
      student(overrides);
      return [];
    } catch (error) {
      assert.ok(error instanceof ValidationError);
      return error.problems;
    }
  };
  assert.match(problems({ otherPlaces: [{ ...PARENTS, name: " " }] }).join(), /needs a name/);
  assert.match(
    problems({ otherPlaces: [{ ...PARENTS, name: "wpi apartment" }] }).join(),
    /different name/,
  );
  assert.match(problems({ otherPlaces: [{ ...PARENTS, equipment: "anvil" }] }).join(), /Equipment/);
  assert.match(problems({ otherPlaces: "parents" }).join(), /list/);
  const seven = Array.from({ length: 7 }, (_, i) => ({ ...PARENTS, id: "", name: `Place ${i}` }));
  assert.match(problems({ otherPlaces: seven }).join(), /up to 6/);

  // Profiles saved before locations have one place, with no name.
  const plain = profile();
  assert.equal(plain.placeName, "");
  assert.deepEqual(plain.otherPlaces, []);
  const old: Partial<Profile> = profile();
  delete old.placeName;
  delete old.otherPlaces;
  assert.deepEqual(withProfileDefaults({ ...old, age: 30 }).otherPlaces, []);
});

test("a date range picks the place, and the place swaps only the equipment", () => {
  const p = student();
  const stays = [stay("parents", "2026-12-14", "2027-01-12"), stay("gone", "2026-12-01")];
  assert.equal(placeIdOn(p, stays, "2026-12-13"), "main");
  assert.equal(placeIdOn(p, stays, "2026-12-14"), "parents");
  assert.equal(placeIdOn(p, stays, "2027-01-12"), "parents");
  assert.equal(placeIdOn(p, stays, "2027-01-13"), "main");
  // A stay at a place the profile no longer has falls back to the main place.
  assert.equal(placeIdOn(p, stays, "2026-12-01"), "main");

  const home = atPlace(p, "parents");
  assert.equal(home.trainingLocation, "home");
  assert.equal(home.equipment, "dumbbells");
  assert.equal(home.homeEquipment, "adjustable dumbbells to 25 kg");
  assert.equal(home.injuries, "avoid overhead press");
  assert.equal(home.allergies, "peanuts");
  assert.equal(p.equipment, "full_gym", "the saved profile is not changed");
  assert.equal(atPlace(p, "main"), p);
});

test("a new date range replaces what it overlaps, and the main place clears a range", () => {
  const winter = [stay("parents", "2026-12-14", "2027-01-12")];
  // A day back on campus in the middle of the break splits it.
  assert.deepEqual(withStay(winter, stay("main", "2026-12-20"), TODAY), [
    stay("parents", "2026-12-14", "2026-12-19"),
    stay("parents", "2026-12-21", "2027-01-12"),
  ]);
  // Filling the gap joins the ranges again.
  const split = withStay(winter, stay("main", "2026-12-20"), TODAY);
  assert.deepEqual(withStay(split, stay("parents", "2026-12-20"), TODAY), winter);
  // Another place takes over the days it covers.
  assert.deepEqual(withStay(winter, stay("grandma", "2026-12-24", "2026-12-26"), TODAY), [
    stay("parents", "2026-12-14", "2026-12-23"),
    stay("grandma", "2026-12-24", "2026-12-26"),
    stay("parents", "2026-12-27", "2027-01-12"),
  ]);
  // Ranges that ended before today are dropped.
  assert.deepEqual(
    withStay([stay("parents", "2026-11-01", "2026-11-29")], stay("main", TODAY), TODAY),
    [],
  );
});

test("an open range runs until a later range at another place ends it", () => {
  const p = student();
  const semester: Stay = { placeId: "parents", from: "2027-01-12" };
  assert.equal(placeIdOn(p, [semester], "2027-01-11"), "main");
  assert.equal(placeIdOn(p, [semester], "2027-01-12"), "parents");
  assert.equal(placeIdOn(p, [semester], "2028-06-01"), "parents", "no end, and no 366-day cap");

  const open = withStay([], semester, TODAY);
  assert.deepEqual(open, [semester]);
  assert.equal("to" in open[0]!, false, "an open range is saved with no end date");
  // A later range at another place ends the open one the day before; days after it are at main.
  assert.deepEqual(withStay(open, stay("grandma", "2027-03-01", "2027-03-05"), TODAY), [
    stay("parents", "2027-01-12", "2027-02-28"),
    stay("grandma", "2027-03-01", "2027-03-05"),
  ]);
  // So does a range back at the main place.
  assert.deepEqual(withStay(open, stay("main", "2027-05-01", "2027-05-31"), TODAY), [
    stay("parents", "2027-01-12", "2027-04-30"),
  ]);
  // A later open range at another place takes over from its first day.
  assert.deepEqual(withStay(open, { placeId: "grandma", from: "2027-05-01" }, TODAY), [
    stay("parents", "2027-01-12", "2027-04-30"),
    { placeId: "grandma", from: "2027-05-01" },
  ]);
  // The main place with no end clears it from that day on.
  assert.deepEqual(withStay(open, { placeId: "main", from: "2027-05-01" }, TODAY), [
    stay("parents", "2027-01-12", "2027-04-30"),
  ]);
  // A range at the same place is already part of it.
  assert.deepEqual(withStay(open, stay("parents", "2027-02-01", "2027-02-03"), TODAY), open);
  // A range that starts before the open one only takes the days it covers.
  assert.deepEqual(withStay(open, stay("grandma", "2027-01-10", "2027-01-14"), TODAY), [
    stay("grandma", "2027-01-10", "2027-01-14"),
    { placeId: "parents", from: "2027-01-15" },
  ]);
  // An open range replaces the bounded ranges after its start, and keeps going.
  const winter = [stay("grandma", "2026-12-14", "2027-01-12")];
  assert.deepEqual(withStay(winter, { placeId: "parents", from: "2026-12-20" }, TODAY), [
    stay("grandma", "2026-12-14", "2026-12-19"),
    { placeId: "parents", from: "2026-12-20" },
  ]);
  // An open range that started long ago is never dropped as past.
  assert.deepEqual(
    withStay([{ placeId: "parents", from: "2026-01-01" }], stay("main", "2027-12-31"), TODAY),
    [stay("parents", "2026-01-01", "2027-12-30")],
  );

  // The form asks for no end with an explicit flag; a missing `to` alone is still one day.
  assert.deepEqual(
    parseStay({ placeId: "parents", from: "2027-01-12", open: true }, p, TODAY),
    semester,
  );
  assert.deepEqual(
    parseStay({ placeId: "parents", from: "2026-01-01", open: true }, p, TODAY),
    { placeId: "parents", from: "2026-01-01" },
    "an open range that began in the past still covers today",
  );
  assert.deepEqual(
    parseStay({ placeId: "parents", from: TODAY, open: false }, p, TODAY),
    stay("parents", TODAY),
  );
  for (const [input, message] of [
    [{ placeId: "parents", from: TODAY, to: "2026-12-05", open: true }, /Leave Until empty/],
    [{ placeId: "parents", from: "soon", open: true }, /From must be a date/],
    [{ placeId: "parents", from: TODAY, open: "yes" }, /true or false/],
    [{ placeId: "mars", from: TODAY, open: true }, /one of your locations/],
  ] as const) {
    assert.throws(
      () => parseStay(input, p, TODAY),
      (e: unknown) => e instanceof ValidationError && message.test(e.message),
    );
  }
});

test("a date range is checked against the profile's places and today", () => {
  const p = student();
  assert.deepEqual(
    parseStay({ placeId: "parents", from: TODAY }, p, TODAY),
    stay("parents", TODAY),
  );
  assert.deepEqual(
    parseStay({ placeId: "main", from: "2026-11-20", to: "2026-12-02" }, p, TODAY),
    stay("main", "2026-11-20", "2026-12-02"),
  );
  for (const [input, message] of [
    [{ placeId: "mars", from: TODAY }, /one of your locations/],
    [{ placeId: "parents", from: "2026-13-01" }, /From must be a date/],
    [{ placeId: "parents", from: TODAY, to: "2026-11-29" }, /on or after/],
    [{ placeId: "parents", from: "2026-11-01", to: "2026-11-29" }, /already passed/],
    [{ placeId: "parents", from: TODAY, to: "2028-01-01" }, /366 days/],
    [[], /must be an object/],
  ] as const) {
    assert.throws(
      () => parseStay(input, p, TODAY),
      (e: unknown) => e instanceof ValidationError && message.test(e.message),
    );
  }
});

test("changing where you are drops later plans made for the other place", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "fdc-places-"));
  try {
    const store = new Store(dir);
    store.saveProfile(student(), TODAY);
    const main = { id: "main", name: "WPI apartment" };
    store.savePlan(dayPlan(TODAY, { place: main }));
    store.savePlan(dayPlan("2026-12-01", { place: main }));
    store.savePlan(dayPlan("2026-12-02", { place: main }));
    store.savePlan(dayPlan("2026-12-03"));
    store.setStay(stay("parents", TODAY, "2026-12-02"), TODAY);

    const reread = new Store(dir);
    assert.deepEqual(reread.stays, [stay("parents", TODAY, "2026-12-02")]);
    const raw = JSON.parse(readFileSync(path.join(dir, "coach.json"), "utf8"));
    assert.deepEqual(raw.stays, [stay("parents", TODAY, "2026-12-02")]);
    assert.ok(reread.plan(TODAY), "today's plan is kept, to rebuild by hand");
    assert.equal(reread.plan("2026-12-01"), null);
    assert.equal(reread.plan("2026-12-02"), null);
    assert.ok(reread.plan("2026-12-03"), "a plan with no place was made for the main place");

    // Removing the place from the profile removes its dates and the plans made there.
    reread.savePlan(dayPlan("2026-12-01", { place: { id: "parents", name: "Parents' house" } }));
    reread.saveProfile(student({ otherPlaces: [] }), TODAY);
    assert.deepEqual(reread.stays, []);
    assert.equal(reread.plan("2026-12-01"), null);
    assert.ok(reread.plan("2026-12-03"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("plans at another place use its equipment and keep every medical and diet rule", async () => {
  const store = new Store(":memory:");
  const p = student();
  store.saveProfile(p);
  store.setStay(stay("parents", TODAY), TODAY);
  const targets = dailyTargets(p, [], { trainingDay: true });
  const dumbbells = {
    ...WORKOUT,
    exercises: [
      {
        name: "Dumbbell floor press",
        sets: 3,
        reps: "10",
        rest: "90 s",
        intensity: "RPE 7",
        notes: "",
      },
    ],
  };
  const { asker, calls } = scriptedAsker((agent, attempt) => {
    if (agent === "diet") return meals(targets.calories, targets.proteinG);
    // The first answer plans the campus gym's barbell; the equipment check sends it back.
    return attempt === 1
      ? { ...WORKOUT, exercises: [{ ...WORKOUT.exercises[0], name: "Barbell bench press" }] }
      : dumbbells;
  });
  const planner = new Planner(asker, store, () => NOW);
  const plan = await planner.plan(TODAY);

  const exercise = promptOf(calls, "exercise");
  assert.equal(exercise.athlete.equipment, "dumbbells");
  assert.equal(exercise.athlete.availableEquipment.location, "home");
  assert.equal(exercise.athlete.trainingPlace.name, "Parents' house");
  assert.match(exercise.athlete.trainingPlace.rule, /only/);
  assert.equal(exercise.medical.injuries, "avoid overhead press");
  const retry = calls.filter((c) => c.agent === "exercise")[1];
  assert.match(retry?.messages.at(-1)?.content ?? "", /requires barbell which is unavailable/);
  assert.equal(promptOf(calls, "diet").hardRules.allergies, "peanuts");
  assert.deepEqual(plan.place, { id: "parents", name: "Parents' house" });
  assert.equal(plan.workout.exercises[0]?.name, "Dumbbell floor press");
  assert.match(formatPlan(plan), /Location: Parents' house/);

  // The next day has no range, so it is back at the main place.
  const next = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(targets.calories, targets.proteinG),
  );
  const tomorrow = await new Planner(next.asker, store, () => NOW).plan("2026-12-02");
  assert.equal(promptOf(next.calls, "exercise").athlete.equipment, "full_gym");
  assert.deepEqual(tomorrow.place, { id: "main", name: "WPI apartment" });

  // Someone with one place gets plans as before, with no place on them.
  const single = new Store(":memory:");
  single.saveProfile(profile());
  const one = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(targets.calories, targets.proteinG),
  );
  const plain = await new Planner(one.asker, single, () => NOW).plan(TODAY);
  assert.equal(plain.place, undefined);
  assert.equal(promptOf(one.calls, "exercise").athlete.trainingPlace, undefined);
  assert.doesNotMatch(formatPlan(plain), /Location:/);
});

/** A dorm with a kitchenette, where the student cooks far less than at the apartment. */
const DORM = {
  ...PARENTS,
  id: "dorm",
  name: "Summer dorm",
  cookingMinutes: 10,
  foodSource: "kitchenette",
};

test("a place can set its own cooking limit and food source, or keep the main location's", () => {
  const p = student({
    cookingMinutes: 45,
    constraints: ["gluten_free"],
    dietStyle: "vegetarian",
    conditions: ["type2_diabetes"],
    otherPlaces: [
      PARENTS,
      DORM,
      { ...PARENTS, id: "cafe", name: "Cafe job", foodSource: "restaurants" },
    ],
  });
  assert.equal(p.otherPlaces[1]?.cookingMinutes, 10);
  assert.equal(p.otherPlaces[1]?.foodSource, "kitchenette");
  assert.equal("cookingMinutes" in p.otherPlaces[0]!, false, "left out, it is the main one's");

  // A place with no food settings eats as the main location does.
  assert.equal(atPlace(p, "parents").cookingMinutes, 45);
  const dorm = atPlace(p, "dorm");
  assert.equal(dorm.cookingMinutes, 10);
  // A food source caps the limit, as in Travel mode: restaurants allow 5 minutes.
  assert.equal(atPlace(p, "cafe").cookingMinutes, 5);
  assert.equal(
    atPlace(student({ cookingMinutes: "auto", otherPlaces: [DORM] }), "dorm").cookingMinutes,
    10,
  );
  // Allergies, diet rules and medical rules never change by place.
  for (const id of ["parents", "dorm", "cafe"]) {
    const at = atPlace(p, id);
    assert.equal(at.allergies, "peanuts");
    assert.deepEqual(at.constraints, ["gluten_free"]);
    assert.equal(at.dietStyle, "vegetarian");
    assert.deepEqual(at.conditions, ["type2_diabetes"]);
    assert.equal(at.injuries, "avoid overhead press");
  }
  assert.equal(p.cookingMinutes, 45, "the saved profile is not changed");

  assert.equal(dietPlacePrompt(p, "parents"), undefined);
  assert.equal(dietPlacePrompt(p, "main"), undefined);
  assert.equal(dietPlacePrompt(p, "dorm")?.foodSourceLabel, "Kitchenette or microwave");

  const problems = (place: Record<string, unknown>) => {
    try {
      student({ otherPlaces: [{ ...PARENTS, ...place }] });
      return "";
    } catch (error) {
      assert.ok(error instanceof ValidationError);
      return error.problems.join();
    }
  };
  assert.match(problems({ cookingMinutes: 1 }), /Cooking time must be a number from 5 to 240/);
  assert.match(problems({ foodSource: "food truck" }), /Food source must be one of/);
  assert.equal(problems({ cookingMinutes: "", foodSource: "" }), "");
  assert.equal(problems({ cookingMinutes: null, foodSource: null }), "");
});

test("a day at another place plans meals with its cooking limit and food, and the same rules", async () => {
  const store = new Store(":memory:");
  const p = student({ cookingMinutes: 45, otherPlaces: [PARENTS, DORM] });
  store.saveProfile(p);
  store.setStay(stay("dorm", TODAY), TODAY);
  const targets = dailyTargets(p, [], { trainingDay: true });
  const dumbbells = {
    ...WORKOUT,
    exercises: [
      { name: "Dumbbell row", sets: 3, reps: "10", rest: "90 s", intensity: "RPE 7", notes: "" },
    ],
  };
  const { asker, calls } = scriptedAsker((agent, attempt) => {
    if (agent === "exercise") return dumbbells;
    // The first answer takes 45 minutes, fine at the apartment; the dorm's limit sends it back.
    return attempt === 1
      ? meals(targets.calories, targets.proteinG)
      : meals(targets.calories, targets.proteinG, ["rice"], { prepMinutes: 3, recipe: [] });
  });
  const plan = await new Planner(asker, store, () => NOW).plan(TODAY);

  const diet = promptOf(calls, "diet");
  assert.equal(diet.limits.cookingMinutesPerDay, 10);
  assert.equal(diet.foodPlace.name, "Summer dorm");
  assert.equal(diet.foodPlace.primaryFoodSource, "kitchenette");
  assert.match(diet.foodPlace.guidance, /microwave/);
  assert.match(diet.foodPlace.rule, /allergy/);
  assert.equal(diet.hardRules.allergies, "peanuts");
  const retry = calls.filter((c) => c.agent === "diet")[1];
  assert.match(retry?.messages.at(-1)?.content ?? "", /cooking limit is 10 min/);
  assert.equal(plan.meals.meals[0]?.prepMinutes, 3);
  assert.deepEqual(plan.place, { id: "dorm", name: "Summer dorm" });

  // Back at the main location the next day, the brief is the main one's again.
  const next = scriptedAsker((agent) =>
    agent === "exercise" ? WORKOUT : meals(targets.calories, targets.proteinG),
  );
  await new Planner(next.asker, store, () => NOW).plan("2026-12-02");
  const home = promptOf(next.calls, "diet");
  assert.equal(home.limits.cookingMinutesPerDay, 45);
  assert.equal(home.foodPlace, undefined);

  // A place with no food settings of its own adds nothing to the brief.
  store.setStay(stay("parents", "2026-12-04"), TODAY);
  const parents = scriptedAsker((agent) =>
    agent === "exercise" ? dumbbells : meals(targets.calories, targets.proteinG),
  );
  await new Planner(parents.asker, store, () => NOW).plan("2026-12-04");
  assert.equal(promptOf(parents.calls, "diet").limits.cookingMinutesPerDay, 45);
  assert.equal(promptOf(parents.calls, "diet").foodPlace, undefined);
});

test("the shopping list notes each item's location when the days span two", () => {
  const p = student({ otherPlaces: [PARENTS, DORM] });
  const main = { id: "main", name: "WPI apartment" };
  const dorm = { id: "dorm", name: "Summer dorm" };
  const withLunch = (date: string, place: typeof main, lunch: string[]) =>
    dayPlan(date, {
      place,
      meals: { ...dayPlan(date).meals, ...meals(2500, 150, lunch) },
    } as Partial<DayPlan>);
  const plans = [
    withLunch("2026-12-07", main, ["200 g salmon"]),
    withLunch("2026-12-08", main, ["200 g salmon"]),
    withLunch("2026-12-09", dorm, ["1 cup instant oats"]),
  ];
  const list = buildShoppingList(p, plans, "2026-12-07", 3, null, NOW);
  assert.deepEqual(list.places, [
    { name: "WPI apartment", dates: ["2026-12-07", "2026-12-08"] },
    { name: "Summer dorm", dates: ["2026-12-09"] },
  ]);
  assert.match(list.placeNote ?? "", /span WPI apartment \(2 days\) and Summer dorm \(1 day\)/);
  const item = (name: string) => list.items.find((i) => i.name === name);
  assert.deepEqual(item("salmon")?.places, ["WPI apartment"]);
  assert.deepEqual(item("instant oat")?.places, ["Summer dorm"]);
  assert.deepEqual(item("chicken breast")?.places, ["WPI apartment", "Summer dorm"]);

  // A week at one place says plainly that the list isn't split.
  const one = buildShoppingList(p, plans.slice(0, 2), "2026-12-07", 2, null, NOW);
  assert.match(
    one.placeNote ?? "",
    /Every planned day is at WPI apartment, so the list isn't split/,
  );
  assert.equal(
    one.items.some((i) => i.places),
    false,
  );
  // Someone with one location gets no note, as before.
  const plain = buildShoppingList(profile(), [dayPlan("2026-12-07")], "2026-12-07", 1, null, NOW);
  assert.equal(plain.placeNote, "");
  assert.equal(
    plain.items.some((i) => i.places),
    false,
  );
});

test("the profile's place rows and the shopping list show the food settings", () => {
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const js = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  assert.match(html, /<legend>Where you train and eat<\/legend>/);
  assert.match(js, /"Cooking time per day \(minutes\)", entry\.cookingMinutes/);
  assert.match(js, /"Main food source", entry\.foodSource/);
  assert.match(js, /"": "Same as main location", \.\.\.FOOD_SOURCES/);
  assert.match(js, /current\.placeNote/);
  assert.match(js, /`For \$\{placesInWords\(item\.places\)\}`/);
});

test("a trip wins over the place for the day", async () => {
  const store = new Store(":memory:");
  const p = student();
  store.saveProfile(p);
  store.setStay(stay("parents", TODAY), TODAY);
  store.startTrip(
    parseTrip(
      {
        location: "Tokyo",
        durationDays: 3,
        equipment: "bands",
        primaryFoodSource: "full_kitchen",
      },
      TODAY,
      NOW,
    ),
    TODAY,
  );
  const targets = dailyTargets(p, [], { trainingDay: true });
  const bands = {
    ...WORKOUT,
    exercises: [
      { name: "Band row", sets: 3, reps: "12", rest: "60 s", intensity: "RPE 7", notes: "" },
    ],
  };
  const { asker, calls } = scriptedAsker((agent) =>
    agent === "exercise" ? bands : meals(targets.calories, targets.proteinG),
  );
  const plan = await new Planner(asker, store, () => NOW).plan(TODAY);
  assert.equal(promptOf(calls, "exercise").athlete.equipment, "bands");
  assert.equal(plan.travel?.location, "Tokyo");
  assert.equal(plan.place, undefined);
});

test("the place API needs a session, checks the range and keeps each user's places apart", async () => {
  const auth = new AuthStore(":memory:");
  const { asker } = scriptedAsker(() => WORKOUT);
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
  interface Reply {
    error?: string;
    places: { id: string; name: string }[];
    stays: Stay[];
    placeByDate: Record<string, string>;
    profile: Profile;
  }
  const signUp = async (username: string) => {
    const res = await fetch(`${base}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username, password: `${username}-password-123` }),
    });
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
    const anonymous = await fetch(`${base}/api/place`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(stay("parents", TODAY)),
    });
    assert.equal(anonymous.status, 401);

    const alice = await signUp("alice");
    const bob = await signUp("bob");
    assert.equal((await alice("PUT", "/api/place", stay("main", TODAY))).status, 409);
    const body = {
      name: "A",
      age: 20,
      sex: "female",
      heightCm: 165,
      weightKg: 60,
      goal: "strength",
      experience: "beginner",
      trainingDays: [1, 3, 5],
      equipment: "full_gym",
      placeName: "WPI apartment",
      otherPlaces: [{ ...PARENTS, id: "" }],
    };
    const saved = await alice("PUT", "/api/profile", body);
    assert.equal(saved.status, 200);
    const parentsId = saved.data.profile.otherPlaces[0]?.id ?? "";
    assert.deepEqual(saved.data.places, [
      { id: "main", name: "WPI apartment" },
      { id: parentsId, name: "Parents' house" },
    ]);
    assert.deepEqual(saved.data.placeByDate, { [TODAY]: "main", "2026-12-01": "main" });
    assert.equal((await bob("PUT", "/api/profile", { ...body, otherPlaces: [] })).status, 200);

    assert.equal((await alice("PUT", "/api/place", { placeId: "mars", from: TODAY })).status, 400);
    const moved = await alice("PUT", "/api/place", {
      placeId: parentsId,
      from: "2026-12-01",
      to: "2026-12-05",
    });
    assert.equal(moved.status, 200);
    assert.deepEqual(moved.data.stays, [stay(parentsId, "2026-12-01", "2026-12-05")]);
    assert.deepEqual(moved.data.placeByDate, { [TODAY]: "main", "2026-12-01": parentsId });
    const state = await alice("GET", "/api/state");
    assert.deepEqual(state.data.stays, moved.data.stays);

    // A range with no end at the same place joins the dated one and runs on until it changes.
    const open = await alice("PUT", "/api/place", {
      placeId: parentsId,
      from: "2026-12-03",
      open: true,
    });
    assert.equal(open.status, 200);
    assert.deepEqual(open.data.stays, [{ placeId: parentsId, from: "2026-12-01" }]);
    const later = await alice("PUT", "/api/place", {
      placeId: "main",
      from: "2027-02-01",
      to: "2027-02-07",
    });
    assert.deepEqual(later.data.stays, [stay(parentsId, "2026-12-01", "2027-01-31")]);
    assert.equal(
      (await alice("PUT", "/api/place", { placeId: parentsId, from: TODAY, to: TODAY, open: true }))
        .status,
      400,
    );

    // Bob has no other places, and can't use Alice's.
    assert.equal((await bob("GET", "/api/state")).data.stays.length, 0);
    assert.equal((await bob("PUT", "/api/place", { placeId: parentsId, from: TODAY })).status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("the page has location controls built without innerHTML or style attributes", () => {
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const js = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  for (const name of [
    "placeName",
    "trainingDaysMode",
    "stayPlace",
    "stayFrom",
    "stayTo",
    "stayOpen",
  ]) {
    assert.ok(html.includes(`name="${name}"`), `index.html missing ${name}`);
  }
  for (const id of [
    "other-places",
    "add-place",
    "place-select",
    "place-stale",
    "stay-form",
    "stay-list",
    "places-add",
    "places-edit",
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html missing #${id}`);
    assert.ok(js.includes(`#${id}`), `app.js doesn't use #${id}`);
  }
  assert.match(html, /id="places-card"/);
  assert.match(html, /href="#places-card"/);
  assert.match(js, /"\/api\/place"/);
  assert.doesNotMatch(js, /innerHTML/);
  assert.equal(/\sstyle=/.test(html), false);
});

test("the Locations card shows an open range as From a date and saves it with no end", () => {
  const js = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  const between = (start: string, end: string) => js.slice(js.indexOf(start), js.indexOf(end));
  const context = vm.createContext({});
  vm.runInContext(
    [
      between("const shortDate =", "/** Days from one"),
      between("const dateRange =", "const placeNamed ="),
      "globalThis.f = { dateRange, stayInWords, stayBody };",
    ].join("\n"),
    context,
  );
  const f = (context as { f: Record<string, (...args: unknown[]) => unknown> }).f;
  const jan12 = new Date("2027-01-12T12:00:00").toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
  });
  assert.equal(f.dateRange!("2027-01-12", undefined), `From ${jan12}`);
  assert.equal(f.dateRange!("2027-01-12", "2027-01-12"), jan12);
  assert.match(String(f.stayInWords!("2027-01-12", undefined)), /^from .+ until you change it$/);
  assert.deepEqual(
    { ...(f.stayBody!("parents", "2027-01-12", "") as object) },
    { placeId: "parents", from: "2027-01-12", open: true },
  );
  assert.deepEqual(
    { ...(f.stayBody!("parents", "2027-01-12", "2027-01-20") as object) },
    { placeId: "parents", from: "2027-01-12", to: "2027-01-20" },
  );
  // Ticking "Until I change it" turns the Until date off.
  assert.match(js, /f\.stayTo\.disabled = f\.stayOpen\.checked/);
  assert.match(js, /stayOpen\.addEventListener\("change", syncStayOpen\)/);
});
