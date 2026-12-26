// The meals of a day the person still has to choose: when each one is, and its share of the day.
import { minutesOfDay } from "./nutrition.ts";
import { COACH_DECIDES, type MealSlot, type Profile } from "./types.ts";

const BREAKFAST = { slot: "Breakfast", suggestedTime: "07:30" };
const MORNING_SNACK = { slot: "Morning snack", suggestedTime: "10:00" };
const LUNCH = { slot: "Lunch", suggestedTime: "12:30" };
const AFTERNOON_SNACK = { slot: "Afternoon snack", suggestedTime: "15:30" };
const DINNER = { slot: "Dinner", suggestedTime: "18:30" };
const EVENING_SNACK = { slot: "Evening snack", suggestedTime: "20:30" };

/** Each day's slots by its number of meals and snacks, which the profile keeps from 2 to 6. */
const DAYS: Record<number, MealSlot[]> = {
  2: [LUNCH, DINNER],
  3: [BREAKFAST, LUNCH, DINNER],
  4: [BREAKFAST, LUNCH, AFTERNOON_SNACK, DINNER],
  5: [BREAKFAST, MORNING_SNACK, LUNCH, AFTERNOON_SNACK, DINNER],
  6: [BREAKFAST, MORNING_SNACK, LUNCH, AFTERNOON_SNACK, DINNER, EVENING_SNACK],
};

/** The meals to ask about in a day. Left to the coach, that's three meals and a snack. */
export function openSlots(profile: Pick<Profile, "mealsPerDay">): MealSlot[] {
  const count = profile.mealsPerDay === COACH_DECIDES ? 4 : profile.mealsPerDay;
  return (DAYS[count] ?? DAYS[3]!).map((slot) => ({ ...slot }));
}

export const isSnack = (slot: string) => /snack/i.test(slot);

/** How big a meal is next to the day's others: a snack is about a third of a meal. */
export function slotWeight(slot: string): number {
  if (isSnack(slot)) return 10;
  if (slot === BREAKFAST.slot) return 25;
  return slot === LUNCH.slot ? 30 : 35;
}

export const byTime = (a: MealSlot, b: MealSlot) =>
  (minutesOfDay(a.suggestedTime) ?? 0) - (minutesOfDay(b.suggestedTime) ?? 0);
