import { brokenRules, checkMeals, dailyFoodBudget, dietRules } from "./nutrition.ts";
import { planPlace } from "./places.ts";
import { addDays } from "./training.ts";
import {
  type DayPlan,
  MAIN_PLACE_ID,
  type Profile,
  type ShoppingItem,
  type ShoppingList,
} from "./types.ts";

export const DEFAULT_SHOPPING_DAYS = 7;
export const MAX_SHOPPING_DAYS = 14;

/** Grams or millilitres per unit, for units that fold into g or ml. */
const CONVERT: Record<string, [string, number]> = {
  g: ["g", 1],
  gram: ["g", 1],
  grams: ["g", 1],
  kg: ["g", 1000],
  kilogram: ["g", 1000],
  kilograms: ["g", 1000],
  oz: ["g", 28.3495],
  ounce: ["g", 28.3495],
  ounces: ["g", 28.3495],
  lb: ["g", 453.592],
  lbs: ["g", 453.592],
  pound: ["g", 453.592],
  pounds: ["g", 453.592],
  ml: ["ml", 1],
  millilitre: ["ml", 1],
  milliliter: ["ml", 1],
  millilitres: ["ml", 1],
  milliliters: ["ml", 1],
  l: ["ml", 1000],
  litre: ["ml", 1000],
  liter: ["ml", 1000],
  litres: ["ml", 1000],
  liters: ["ml", 1000],
  cup: ["cup", 1],
  cups: ["cup", 1],
  tbsp: ["tbsp", 1],
  tablespoon: ["tbsp", 1],
  tablespoons: ["tbsp", 1],
  tsp: ["tsp", 1],
  teaspoon: ["tsp", 1],
  teaspoons: ["tsp", 1],
};

const FRACTIONS: Record<string, string> = {
  "½": "1/2",
  "¼": "1/4",
  "¾": "3/4",
  "⅓": "1/3",
  "⅔": "2/3",
};

export interface ParsedIngredient {
  name: string;
  unit: string;
  quantity: number | null;
}

/** Reads a leading number: "2", "1.5", "1/2", "1 1/2", "½" or a range like "2-3" (the larger). */
function leadingNumber(text: string): { value: number; rest: string } | null {
  const t = text.replace(/(\d)?\s*([½¼¾⅓⅔])/g, (_m, d: string | undefined, f: string) =>
    d ? `${d} ${FRACTIONS[f]}` : `${FRACTIONS[f]}`,
  );
  const take = (match: RegExpExecArray | null, value: number) =>
    match ? { value, rest: t.slice(match[0].length) } : null;
  const mixed = /^(\d+)\s+(\d+)\/(\d+)(?=\s|$)/.exec(t);
  if (mixed) return take(mixed, Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]));
  const fraction = /^(\d+)\/(\d+)(?=\s|$)/.exec(t);
  if (fraction) return take(fraction, Number(fraction[1]) / Number(fraction[2]));
  const range = /^(\d+(?:\.\d+)?)\s*(?:-|–|to)\s*(\d+(?:\.\d+)?)(?=\s|$|[a-z])/.exec(t);
  if (range) return take(range, Math.max(Number(range[1]), Number(range[2])));
  const plain = /^(\d*\.?\d+)(?=\s|$|[a-z])/.exec(t);
  if (plain) return take(plain, Number(plain[1]));
  return null;
}

/** Splits "150 g blueberries" into a name, a metric unit and a quantity. */
export function parseIngredient(text: string): ParsedIngredient | null {
  let rest = text
    .replace(/\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  let quantity: number | null = null;
  let unit = "";
  const lead = leadingNumber(rest);
  if (lead) {
    quantity = lead.value;
    rest = lead.rest.trim();
    const word = /^([a-z]+)\.?(?=\s|$)/.exec(rest);
    const known = word ? CONVERT[word[1] ?? ""] : undefined;
    if (word && known) {
      quantity *= known[1];
      unit = known[0];
      rest = rest.slice(word[0].length).trim();
    }
  }
  rest = rest
    .replace(/^of\s+/, "")
    .replace(/,.*$/, "")
    .replace(/\b(to taste|as needed|for (serving|garnish))\b/g, "")
    .replace(/^[-–\s]+|[-–\s]+$/g, "")
    .trim();
  if (rest.length < 2) return null;
  return { name: rest, unit, quantity };
}

const keyOf = (name: string, unit: string) => `${name}|${unit}`;

/** A plural-insensitive form of the name, so "egg" and "eggs" share a line. */
function singular(name: string): string {
  return name
    .split(" ")
    .map((w) => (w.length > 3 && /[^s]s$/.test(w) && !/(ss|us)$/.test(w) ? w.replace(/s$/, "") : w))
    .join(" ");
}

const trim = (n: number) => String(Math.round(n * 10) / 10);

/** Words a summed amount: grams and millilitres roll up to kg and l. */
export function formatAmount(quantity: number | null, unit: string): string {
  if (quantity === null) return "as needed";
  if (unit === "g") return quantity >= 1000 ? `${trim(quantity / 1000)} kg` : `${trim(quantity)} g`;
  if (unit === "ml")
    return quantity >= 1000 ? `${trim(quantity / 1000)} l` : `${trim(quantity)} ml`;
  return unit ? `${trim(quantity)} ${unit}` : trim(quantity);
}

/**
 * Sums every ingredient across the plans' meals into one line per ingredient and unit. With
 * `placeOf`, each line also lists the locations whose meals use it.
 */
export function aggregateIngredients(
  plans: DayPlan[],
  placeOf?: (plan: DayPlan) => string,
): ShoppingItem[] {
  const items = new Map<string, ShoppingItem>();
  for (const plan of plans) {
    const place = placeOf?.(plan);
    for (const meal of plan.meals.meals) {
      // A meal cooked from what the person had only needs buying what they didn't have.
      const toBuy = meal.swap?.kind === "pantry" ? meal.swap.alsoNeeds : meal.ingredients;
      for (const raw of toBuy) {
        const parsed = parseIngredient(raw);
        if (!parsed) continue;
        const name = singular(parsed.name);
        const key = keyOf(name, parsed.unit);
        let item = items.get(key);
        if (!item) {
          item = {
            key,
            name,
            unit: parsed.unit,
            quantity: null,
            amount: "",
            uses: 0,
            flags: [],
            checked: false,
          };
          items.set(key, item);
        }
        item.uses += 1;
        if (parsed.quantity !== null) item.quantity = (item.quantity ?? 0) + parsed.quantity;
        if (place !== undefined && !item.places?.includes(place)) {
          item.places = [...(item.places ?? []), place];
        }
      }
    }
  }
  const list = [...items.values()];
  for (const item of list) item.amount = formatAmount(item.quantity, item.unit);
  return list.sort((a, b) => a.name.localeCompare(b.name) || a.unit.localeCompare(b.unit));
}

/** Dietary rules each item may break, from the same rules the daily plans are checked with. */
function flagItems(profile: Profile, items: ShoppingItem[]): void {
  const rules = dietRules(profile);
  for (const item of items) item.flags = brokenRules(rules, item.name);
}

/** "A", "A and B", or "A, B and C". */
const inWords = (names: string[]) =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

/** Where a plan's meals are eaten: the trip's location, the plan's place, or the main location. */
function placeOf(profile: Profile, plan: DayPlan): string {
  if (plan.travel) return plan.travel.location;
  return plan.place?.name ?? planPlace(profile, MAIN_PLACE_ID).name;
}

/**
 * The location of each planned day, and the note that says whether the list is split by location.
 * Someone with one location and no trip gets no note.
 */
function placesOf(profile: Profile, plans: DayPlan[]) {
  const byName = new Map<string, string[]>();
  for (const plan of plans) {
    const name = placeOf(profile, plan);
    byName.set(name, [...(byName.get(name) ?? []), plan.date]);
  }
  const places = [...byName].map(([name, dates]) => ({ name, dates }));
  const days = (n: number) => (n === 1 ? "1 day" : `${n} days`);
  let placeNote = "";
  if (places.length > 1) {
    placeNote = `These days span ${inWords(places.map((p) => `${p.name} (${days(p.dates.length)})`))}. Each item says which location's meals use it, so you can buy it there.`;
  } else if (places[0] && (profile.otherPlaces.length || plans.some((p) => p.travel))) {
    placeNote = `Every planned day is at ${places[0].name}, so the list isn't split by location.`;
  }
  return { places, placeNote };
}

const BUDGET_PERIOD_DAYS = { daily: 1, weekly: 7, monthly: 365 / 12 };

const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

/**
 * The shopping list for `days` days from `startDate`, built from the plans that exist in that
 * range. Quantities are summed, the cost estimate is compared with the profile's food budget,
 * and ingredients that may break a diet rule are flagged.
 *
 * A tick from `previous` carries over, even when that list started on another day, unless a day it
 * had no food for uses the item: what was bought then can't have covered that day.
 */
export function buildShoppingList(
  profile: Profile,
  plans: DayPlan[],
  startDate: string,
  days: number = DEFAULT_SHOPPING_DAYS,
  previous: ShoppingList | null = null,
  now: Date = new Date(),
): ShoppingList {
  const endDate = addDays(startDate, days - 1);
  const inRange = plans
    .filter((p) => p.date >= startDate && p.date <= endDate)
    .sort((a, b) => a.date.localeCompare(b.date));
  const { places, placeNote } = placesOf(profile, inRange);
  const items = aggregateIngredients(inRange, (plan) => placeOf(profile, plan));
  if (places.length < 2) for (const item of items) delete item.places;
  flagItems(profile, items);
  if (previous) {
    const ticked = new Set(previous.items.filter((i) => i.checked).map((i) => i.key));
    const added = inRange.filter((p) => !previous.plannedDates.includes(p.date));
    for (const { key } of aggregateIngredients(added)) ticked.delete(key);
    for (const item of items) item.checked = ticked.has(item.key);
  }

  const costs = inRange.flatMap((p) => p.meals.meals.map((m) => m.estimatedCost));
  const estimatedCost =
    costs.length && costs.every((c): c is number => typeof c === "number")
      ? Math.round(costs.reduce((a, b) => a + b, 0) * 100) / 100
      : null;
  const daily = dailyFoodBudget(profile);
  // From the profile amount, not the rounded daily figure, so a weekly budget stays exact.
  const budget =
    daily.amount === null
      ? null
      : Math.round(
          ((profile.foodBudgetAmount ?? 0) /
            BUDGET_PERIOD_DAYS[profile.foodBudgetPeriod ?? "weekly"]) *
            days *
            100,
        ) / 100;
  const withinBudget =
    budget !== null && estimatedCost !== null ? estimatedCost <= budget + 0.005 : null;

  const warnings: string[] = [];
  if (withinBudget === false && budget !== null && estimatedCost !== null) {
    warnings.push(
      `The meals' estimated cost (${money(estimatedCost)}) is over your food budget for ${days} days (${money(budget)}).`,
    );
  }
  if (budget !== null && estimatedCost === null && inRange.length) {
    warnings.push(
      "Some meals have no cost estimate, so the list can't be checked against your budget.",
    );
  }
  warnings.push(
    ...checkMeals(
      profile,
      inRange.flatMap((p) => p.meals.meals),
    ).map((p) => `${p}`),
  );
  const missing = days - inRange.length;
  if (missing > 0)
    warnings.push(`${missing} of ${days} days have no plan, so their food isn't listed.`);

  return {
    startDate,
    endDate,
    days,
    createdAt: now.toISOString(),
    items,
    plannedDates: inRange.map((p) => p.date),
    estimatedCost,
    budget,
    budgetNote: daily.note,
    withinBudget,
    warnings,
    places,
    placeNote,
  };
}
