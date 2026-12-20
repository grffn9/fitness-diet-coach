import { isCalendarDate, Reader, ValidationError } from "./profile.ts";
import { addDays } from "./training.ts";
import {
  MAIN_PLACE_ID,
  MAIN_PLACE_LABEL,
  type PlanPlace,
  type Profile,
  type Stay,
} from "./types.ts";

/** The longest date range one stay can cover. */
export const MAX_STAY_DAYS = 366;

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
  const stay = stays.find((s) => s.from <= date && date <= s.to && known.has(s.placeId));
  return stay?.placeId ?? MAIN_PLACE_ID;
}

/**
 * The profile the planner uses at a place: its location type and equipment in place of the main
 * ones. Every medical, injury, OT/PT, diet and schedule field is kept. A copy; the saved profile
 * is never changed.
 */
export function atPlace(profile: Profile, placeId: string): Profile {
  const place = profile.otherPlaces.find((p) => p.id === placeId);
  if (!place) return profile;
  return {
    ...profile,
    trainingLocation: place.trainingLocation,
    equipment: place.equipment,
    homeEquipment: place.homeEquipment,
    gymEquipment: place.gymEquipment,
  };
}

/**
 * The stays after putting the user at `stay.placeId` from `stay.from` to `stay.to`. Earlier stays
 * lose the days the new one covers (a range is split when needed), so stays never overlap. The main
 * place is never stored: it is wherever no stay is. Touching ranges at one place are joined, and
 * ranges that ended before `today` are dropped.
 */
export function withStay(stays: Stay[], stay: Stay, today: string): Stay[] {
  const kept = stays.flatMap((s) => {
    if (s.to < stay.from || s.from > stay.to) return [s];
    const parts: Stay[] = [];
    if (s.from < stay.from) parts.push({ ...s, to: addDays(stay.from, -1) });
    if (s.to > stay.to) parts.push({ ...s, from: addDays(stay.to, 1) });
    return parts;
  });
  if (stay.placeId !== MAIN_PLACE_ID) kept.push(stay);
  kept.sort((a, b) => a.from.localeCompare(b.from));
  const joined: Stay[] = [];
  for (const s of kept) {
    const last = joined.at(-1);
    if (last && last.placeId === s.placeId && addDays(last.to, 1) >= s.from) {
      if (s.to > last.to) last.to = s.to;
    } else {
      joined.push({ ...s });
    }
  }
  return joined.filter((s) => s.to >= today);
}

/** Checks the where-are-you form: one of the profile's places, from a date to a date. */
export function parseStay(input: unknown, profile: Profile, today: string): Stay {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError(["Location dates must be an object"]);
  }
  const r = new Reader(input as Record<string, unknown>);
  const placeId = r.text("placeId", 64);
  if (!placeList(profile).some((place) => place.id === placeId)) {
    r.problems.push("Pick one of your locations");
  }
  const from = r.text("from", 10);
  const to = r.text("to", 10) || from;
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
