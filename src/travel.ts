import { randomUUID } from "node:crypto";
import { Reader, ValidationError } from "./profile.ts";
import { addDays, medicalFlags } from "./training.ts";
import {
  type CoachDecides,
  EQUIPMENT,
  FOOD_SOURCES,
  type FoodSource,
  type PlanTravel,
  type Profile,
  type Trip,
} from "./types.ts";

export const MAX_TRIP_DAYS = 90;
/** Ended trips kept per user, newest last. */
export const MAX_PAST_TRIPS = 20;

interface FoodSourceInfo {
  label: string;
  /** Most cooking and prep minutes a day this food source allows, or null for the profile's own. */
  maxCookingMinutes: number | null;
  guidance: string;
  /** In place of `guidance` when pregnancy is flagged, where that suggests a food to avoid. */
  pregnancyGuidance?: string;
}

export const FOOD_SOURCE_INFO: Record<FoodSource, FoodSourceInfo> = {
  restaurants: {
    label: "Restaurants",
    maxCookingMinutes: 5,
    guidance:
      "Every meal is ordered at a restaurant or cafe. Suggest dishes commonly found where the user is staying, with how to order them to fit the rules (sauce on the side, swap fries for vegetables). No cooking.",
  },
  restaurants_and_convenience: {
    label: "Restaurants and convenience stores",
    maxCookingMinutes: 5,
    guidance:
      "Meals come from restaurants, cafes and convenience stores. Mix ordered dishes with grab-and-go items (yogurt, fruit, boiled eggs, salads, onigiri, sandwiches) that need no cooking.",
    pregnancyGuidance:
      "Meals come from restaurants, cafes and convenience stores. Mix ordered dishes with grab-and-go items (pasteurized yogurt, fruit, hard-boiled eggs, green salads, onigiri with a cooked filling, sandwiches without deli meat or smoked fish) that need no cooking.",
  },
  convenience_store: {
    label: "Convenience stores",
    maxCookingMinutes: 5,
    guidance:
      "Meals are built from convenience-store items that need no cooking: ready meals, salads, yogurt, fruit, nuts, boiled eggs, milk, protein drinks. A microwave at the store may be used.",
  },
  grocery_no_kitchen: {
    label: "Grocery store, no kitchen",
    maxCookingMinutes: 10,
    guidance:
      "Food is bought at a grocery store and there is no kitchen. Use no-cook items: deli meats, rotisserie chicken, canned fish or beans, bread or wraps, fruit, vegetables, yogurt, cheese.",
    pregnancyGuidance:
      "Food is bought at a grocery store and there is no kitchen, so nothing can be heated. Use no-cook items: hot rotisserie chicken eaten the same day, canned light tuna, canned salmon or beans, bread or wraps, washed fruit and vegetables, pasteurized yogurt, hard or other pasteurized cheese. Leave out deli meats, cold cuts and refrigerated smoked fish, which would need heating until steaming.",
  },
  kitchenette: {
    label: "Kitchenette or microwave",
    maxCookingMinutes: 20,
    guidance:
      "There is a kitchenette with a microwave, kettle and small fridge, but no full stove or oven. Use microwave and no-cook meals with few ingredients.",
  },
  full_kitchen: {
    label: "Full kitchen",
    maxCookingMinutes: null,
    guidance:
      "There is a full kitchen. Cook as at home, but with short shopping lists of local ingredients and nothing that leaves a lot of leftovers.",
  },
};

export const EQUIPMENT_LABELS: Record<Profile["equipment"], string> = {
  full_gym: "Full gym (hotel or local gym)",
  home_barbell: "Barbell and rack",
  dumbbells: "Dumbbells",
  bands: "Resistance bands",
  bodyweight: "Bodyweight only",
};

/** How to plan with a food source, without suggesting foods to avoid when pregnancy is flagged. */
export function foodSourceGuidance(source: FoodSource, profile: Profile): string {
  const { guidance, pregnancyGuidance } = FOOD_SOURCE_INFO[source];
  return pregnancyGuidance && medicalFlags(profile).includes("pregnancy")
    ? pregnancyGuidance
    : guidance;
}

/** Checks and normalizes the start-a-trip form. The trip starts on `today`. */
export function parseTrip(input: unknown, today: string, now = new Date()): Trip {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError(["Trip must be an object"]);
  }
  const r = new Reader(input as Record<string, unknown>);
  const location = r.text("location", 120);
  if (!location) r.problems.push("Location is required");
  const durationDays = r.number("durationDays", "Trip length (days)", 1, MAX_TRIP_DAYS);
  if (!Number.isInteger(durationDays)) r.problems.push("Trip length must be whole days");
  const trip: Trip = {
    id: randomUUID(),
    location,
    durationDays: Math.round(durationDays),
    startDate: today,
    endDate: addDays(today, Math.max(1, Math.round(durationDays)) - 1),
    equipment: r.choice("equipment", "Travel equipment", EQUIPMENT),
    equipmentNotes: r.text("equipmentNotes", 2000),
    primaryFoodSource: r.choice("primaryFoodSource", "Primary food source", FOOD_SOURCES),
    foodNotes: r.text("foodNotes", 2000),
    active: true,
    startedAt: now.toISOString(),
    endedAt: null,
  };
  if (r.problems.length) throw new ValidationError(r.problems);
  return trip;
}

/**
 * The daily cooking limit with a food source: the source's most, or the given limit when that is
 * lower. A limit left to the coach ("auto") is still capped by what the source allows.
 */
export function cookingWithin(
  cookingMinutes: number | CoachDecides,
  source: FoodSource,
): number | CoachDecides {
  const most = FOOD_SOURCE_INFO[source].maxCookingMinutes;
  if (most === null) return cookingMinutes;
  return typeof cookingMinutes === "number" ? Math.min(cookingMinutes, most) : most;
}

/** True once `today` is after the trip's last day. */
export const tripIsOver = (trip: Trip, today: string): boolean => today > trip.endDate;

/**
 * The profile the planner uses during a trip: the travel equipment and the food source's cooking
 * limit in place of the home ones. Medical, injury, OT/PT, allergy, diet and budget fields are kept
 * as they are, so every home rule is still enforced. A copy: the saved profile is never changed.
 */
export function travelProfile(profile: Profile, trip: Trip | null): Profile {
  if (!trip) return profile;
  return {
    ...profile,
    // A full gym on the road is a gym; anything less is the hotel room or a park.
    trainingLocation: trip.equipment === "full_gym" ? "gym" : "home",
    equipment: trip.equipment,
    homeEquipment: trip.equipmentNotes,
    gymEquipment: trip.equipmentNotes,
    cookingMinutes: cookingWithin(profile.cookingMinutes, trip.primaryFoodSource),
  };
}

/** What a plan records about the trip it was adapted to. */
export function planTravel(trip: Trip): PlanTravel {
  return {
    tripId: trip.id,
    location: trip.location,
    equipment: trip.equipment,
    primaryFoodSource: trip.primaryFoodSource,
  };
}

/** The travel section of the exercise agent's prompt. */
export function exerciseTravelPrompt(trip: Trip) {
  return {
    location: trip.location,
    dates: `${trip.startDate} to ${trip.endDate} (${trip.durationDays} days)`,
    equipment: trip.equipment,
    equipmentLabel: EQUIPMENT_LABELS[trip.equipment],
    equipmentNotes: trip.equipmentNotes,
    rule: "The user is travelling and away from their home equipment. Use only the travel equipment listed, in a space like a hotel room, hotel gym or park. Every medical, injury and OT/PT rule still applies.",
  };
}

/** The travel section of the diet agent's prompt. */
export function dietTravelPrompt(trip: Trip, profile: Profile) {
  const source = FOOD_SOURCE_INFO[trip.primaryFoodSource];
  return {
    location: trip.location,
    dates: `${trip.startDate} to ${trip.endDate} (${trip.durationDays} days)`,
    primaryFoodSource: trip.primaryFoodSource,
    foodSourceLabel: source.label,
    guidance: foodSourceGuidance(trip.primaryFoodSource, profile),
    foodNotes: trip.foodNotes,
    rule: "Plan meals the user can actually get from this food source where they are. List each dish's main ingredients so the allergy and constraint rules can be checked. Every allergy, constraint, diet style and medical rule still applies.",
  };
}
