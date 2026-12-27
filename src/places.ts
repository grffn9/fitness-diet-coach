import { isCalendarDate, Reader, ValidationError } from "./profile.ts";
import { addDays } from "./training.ts";
import { cookingWithin, FOOD_SOURCE_INFO, foodSourceGuidance } from "./travel.ts";
import {
  MAIN_PLACE_ID,
  MAIN_PLACE_LABEL,
  TRAINING_CHOICES,
  type PlanPlace,
  type Profile,
  type Stay,
  type TrainingChoiceDay,
} from "./types.ts";

/** The longest date range one stay with an end can cover. */
export const MAX_STAY_DAYS = 366;

/** Later than any real date, so an open-ended stay compares as running on forever. */
const OPEN_END = "9999-12-31";

/** The last day a stay covers; an open-ended stay has none. */
const lastDay = (stay: Stay): string => stay.to ?? OPEN_END;

/** The stay with `to` as its last day, or open-ended when `to` is the open end. */
function endingOn(stay: Stay, to: string): Stay {
  const { placeId, from } = stay;
  return to === OPEN_END ? { placeId, from } : { placeId, from, to };
}

/** The stays that cover `today` or a later day. */
export function currentStays(stays: Stay[], today: string): Stay[] {
  return stays.filter((stay) => lastDay(stay) >= today);
}

/** Every place on the profile, the main one first, by id and name. */
export function placeList(profile: Profile): PlanPlace[] {
  return [
    { id: MAIN_PLACE_ID, name: profile.placeName || MAIN_PLACE_LABEL },
    ...profile.otherPlaces.map(({ id, name }) => ({ id, name })),
  ];
}

/** The place by id, or the main place when the profile has no such place. */
export function planPlace(profile: Profile, placeId: string): PlanPlace {
  const places = placeList(profile);
  return places.find((place) => place.id === placeId) ?? places[0]!;
}

/**
 * The id of the place the user is at on `date`: the one a stay covers, or the main place. A stay
 * at a place the profile no longer lists is ignored.
 */
export function placeIdOn(profile: Profile, stays: Stay[], date: string): string {
  const known = new Set(profile.otherPlaces.map((place) => place.id));
  const stay = stays.find((s) => s.from <= date && date <= lastDay(s) && known.has(s.placeId));
  return stay?.placeId ?? MAIN_PLACE_ID;
}

/**
 * The profile the planner uses at a place: its location type, equipment and, when it sets one, its
 * cooking limit in place of the main ones, capped by its food source as in Travel mode. Every
 * medical, injury, OT/PT, allergy, diet rule and schedule field is kept. A copy; the saved profile
 * is never changed.
 */
export function atPlace(profile: Profile, placeId: string): Profile {
  const place = profile.otherPlaces.find((p) => p.id === placeId);
  if (!place) return profile;
  const cooking = place.cookingMinutes ?? profile.cookingMinutes;
  return {
    ...profile,
    trainingLocation: place.trainingLocation,
    equipment: place.equipment,
    homeEquipment: place.homeEquipment,
    gymEquipment: place.gymEquipment,
    cookingMinutes: place.foodSource ? cookingWithin(cooking, place.foodSource) : cooking,
  };
}

/**
 * The diet agent's section on the day's place, when it is another place that sets its own food
 * source or cooking limit. Undefined otherwise, so the brief stays as at the main location.
 */
export function dietPlacePrompt(profile: Profile, placeId: string) {
  const place = profile.otherPlaces.find((p) => p.id === placeId);
  if (!place || (place.foodSource === undefined && place.cookingMinutes === undefined)) {
    return undefined;
  }
  const source = place.foodSource ? FOOD_SOURCE_INFO[place.foodSource] : null;
  return {
    name: place.name,
    primaryFoodSource: place.foodSource ?? "as at the main location",
    foodSourceLabel: source?.label ?? "As at the main location",
    guidance:
      (place.foodSource && foodSourceGuidance(place.foodSource, profile)) ??
      "Food comes from where it does at the main location.",
    cookingLimit:
      place.cookingMinutes === undefined
        ? "as at the main location"
        : `${place.cookingMinutes} min a day here`,
    rule: "The user is at this location today, with its own kitchen and food. Plan meals they can make or get here, keeping the day's prep inside limits.cookingMinutesPerDay. Every allergy, constraint, diet style and medical rule still applies.",
  };
}

/**
 * The stays after putting the user at `stay.placeId` from `stay.from` to `stay.to`, or from
 * `stay.from` on when it has no `to`. Earlier stays lose the days the new one covers (a range is
 * split when needed), so stays never overlap. An open-ended stay that a later range at another place
 * starts inside ends the day before that range, rather than going on after it. The main place is
 * never stored: it is wherever no stay is. Touching ranges at one place are joined, and ranges that
 * ended before `today` are dropped.
 */
export function withStay(stays: Stay[], stay: Stay, today: string): Stay[] {
  const end = lastDay(stay);
  const kept = stays.flatMap((s) => {
    if (lastDay(s) < stay.from || s.from > end) return [s];
    const parts: Stay[] = [];
    if (s.from < stay.from) parts.push(endingOn(s, addDays(stay.from, -1)));
    const ended = s.to === undefined && s.from < stay.from && s.placeId !== stay.placeId;
    if (lastDay(s) > end && !ended) parts.push({ ...s, from: addDays(end, 1) });
    return parts;
  });
  if (stay.placeId !== MAIN_PLACE_ID) kept.push(stay);
  kept.sort((a, b) => a.from.localeCompare(b.from));
  const joined: Stay[] = [];
  for (const s of kept) {
    const last = joined.at(-1);
    if (last && last.placeId === s.placeId && lastDay(last) >= addDays(s.from, -1)) {
      joined[joined.length - 1] = endingOn(
        last,
        lastDay(s) > lastDay(last) ? lastDay(s) : lastDay(last),
      );
    } else {
      joined.push(endingOn(s, lastDay(s)));
    }
  }
  return currentStays(joined, today);
}

/**
 * Checks the where-are-you form: one of the profile's places, from a date to a date. With
 * `open: true` and no `to`, the range has no end; with neither, it is the one day `from`.
 */
export function parseStay(input: unknown, profile: Profile, today: string): Stay {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError(["Location dates must be an object"]);
  }
  const fields = input as Record<string, unknown>;
  const r = new Reader(fields);
  const placeId = r.text("placeId", 64);
  if (!placeList(profile).some((place) => place.id === placeId)) {
    r.problems.push("Pick one of your locations");
  }
  const open = fields.open ?? false;
  if (typeof open !== "boolean") r.problems.push("open must be true or false");
  const from = r.text("from", 10);
  const until = r.text("to", 10);
  if (open === true) {
    if (until) r.problems.push("Leave Until empty for a range with no end");
    else if (!isCalendarDate(from)) r.problems.push("From must be a date (YYYY-MM-DD)");
    if (r.problems.length) throw new ValidationError(r.problems);
    return { placeId, from };
  }
  const to = until || from;
  if (!isCalendarDate(from)) r.problems.push("From must be a date (YYYY-MM-DD)");
  else if (!isCalendarDate(to)) r.problems.push("Until must be a date (YYYY-MM-DD)");
  else if (to < from) r.problems.push("Until must be on or after From");
  else if (to < today) r.problems.push("Those dates have already passed");
  else if (to > addDays(from, MAX_STAY_DAYS - 1)) {
    r.problems.push(`A range can cover up to ${MAX_STAY_DAYS} days`);
  }
  if (r.problems.length) throw new ValidationError(r.problems);
  return { placeId, from, to };
}

/**
 * Checks the dashboard's gym-or-home picker: today or tomorrow, and gym, home or either. Either
 * clears the day's choice, so it plans as its location is set.
 */
export function parseTrainingChoice(input: unknown, today: string): TrainingChoiceDay {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError(["The gym-or-home choice must be an object"]);
  }
  const r = new Reader(input as Record<string, unknown>);
  const date = r.text("date", 10);
  if (date !== today && date !== addDays(today, 1)) r.problems.push("Pick today or tomorrow");
  const choice = r.choice("choice", "Gym or home", ["either", ...TRAINING_CHOICES] as const);
  if (r.problems.length) throw new ValidationError(r.problems);
  return { date, choice: choice === "either" ? null : choice };
}
