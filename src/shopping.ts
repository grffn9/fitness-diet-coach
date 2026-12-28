import { brokenRules, checkMeals, dailyFoodBudget, dietRules } from "./nutrition.ts";
import { planPlace } from "./places.ts";
import { addDays } from "./training.ts";
import {
  type BoughtAmount,
  type DayPlan,
  MAIN_PLACE_ID,
  type Meal,
  type MealPlan,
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
  kgs: ["g", 1000],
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
  mls: ["ml", 1],
  millilitre: ["ml", 1],
  milliliter: ["ml", 1],
  millilitres: ["ml", 1],
  milliliters: ["ml", 1],
  l: ["ml", 1000],
  litre: ["ml", 1000],
  liter: ["ml", 1000],
  litres: ["ml", 1000],
  liters: ["ml", 1000],
  floz: ["ml", 29.5735],
  // US measures, as the fluid ounce is.
  pint: ["ml", 473.176],
  pints: ["ml", 473.176],
  quart: ["ml", 946.353],
  quarts: ["ml", 946.353],
  cup: ["cup", 1],
  cups: ["cup", 1],
  tbsp: ["tbsp", 1],
  tbsps: ["tbsp", 1],
  tbs: ["tbsp", 1],
  tablespoon: ["tbsp", 1],
  tablespoons: ["tbsp", 1],
  tsp: ["tsp", 1],
  tsps: ["tsp", 1],
  teaspoon: ["tsp", 1],
  teaspoons: ["tsp", 1],
};

const FRACTIONS: Record<string, string> = {
  "½": "1/2",
  "¼": "1/4",
  "¾": "3/4",
  "⅓": "1/3",
  "⅔": "2/3",
  "⅛": "1/8",
  "⅜": "3/8",
  "⅝": "5/8",
  "⅞": "7/8",
};

/** One amount: "1 1/2" or "1-1/2", "1/2", or "2" or "1.5". */
const AMOUNT = String.raw`(?:\d+(?:\s+|[-–]))?\d+\/[1-9]\d*|\d*\.?\d+`;

/** An amount or a range of two, up to a space or a unit written right after it, as in "1/2lb". */
const LEADING_AMOUNT = new RegExp(`^(${AMOUNT})(?:\\s*(?:-|–|to)\\s*(${AMOUNT}))?(?=\\s|$|[a-z])`);

export interface ParsedIngredient {
  name: string;
  unit: string;
  quantity: number | null;
}

/** The value of text that AMOUNT matches: a whole number and a fraction are added up. */
const valueOf = (amount: string) =>
  amount
    .split(/[\s–-]+/)
    .map((part) => part.split("/").map(Number))
    .reduce((sum, [top = 0, bottom = 1]) => sum + top / bottom, 0);

/** Reads a leading number: "2", "1.5", "1/2", "1 1/2", "½" or a range like "2-3" (the larger). */
function leadingNumber(text: string): { value: number; rest: string } | null {
  const t = text.replace(/(\d)?\s*([½¼¾⅓⅔⅛⅜⅝⅞])/g, (_m, d: string | undefined, f: string) =>
    d ? `${d} ${FRACTIONS[f]}` : `${FRACTIONS[f]}`,
  );
  const match = LEADING_AMOUNT.exec(t);
  if (!match) return null;
  const [all, first = "", second = first] = match;
  return { value: Math.max(valueOf(first), valueOf(second)), rest: t.slice(all.length) };
}

/**
 * A word that describes a food without naming it. Any "-ed" word counts, such as "peeled", except
 * foods like flaxseed and seaweed. Words that are also foods, such as "orange", aren't listed.
 */
const DESCRIBES = new RegExp(
  "^(?:\\w+less|[\\w-]+-(?:free|range|fed|on|in)|(?:low|reduced|non|full|high|extra)-\\w+|" +
    "(?:[\\w-]*[^\\We])?ed|nonfat|lowfat|and|or|very|" +
    "extra|small|medium|large|big|jumbo|thick|thin|long|short|whole|half|baby|young|" +
    "ripe|unripe|fresh|raw|dry|firm|soft|silken|tender|crisp|crispy|crunchy|crusty|creamy|chunky|" +
    "smooth|leafy|lean|light|plain|natural|organic|wild|sweet|sour|spicy|hot|mild|cold|warm|" +
    "frozen|green|yellow|white|brown|black|purple|dark|whole-?(?:grain|wheat|meal))$",
);

/** True for "large" or "low fat", which name no food. */
const onlyDescribes = (part: string) =>
  part
    .replace(/(?<=\b(?:low|reduced|non|full|high)) | (?=free\b)/g, "-")
    .split(" ")
    .every((word) => DESCRIBES.test(word));

/**
 * The food in "garlic, minced" or "boneless, skinless chicken breast": the text up to the first
 * comma that follows more than descriptions. What comes after it is how to prepare the food.
 */
function foodPart(text: string): string {
  const parts = text
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  const named = parts.findIndex((part) => !onlyDescribes(part));
  return parts.slice(0, named + 1).join(" ") || (parts[0] ?? "");
}

/** Splits "150 g blueberries" into a name, a metric unit and a quantity. */
export function parseIngredient(text: string): ParsedIngredient | null {
  let rest = text
    .replace(/\([^)]*\)/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/\b\d{1,3}(?:,\d{3})+(?!\d)/g, (number) => number.replaceAll(",", ""));
  let quantity: number | null = null;
  let unit = "";
  const lead = leadingNumber(rest);
  if (lead) {
    quantity = lead.value;
    rest = lead.rest.trim().replace(/^fl(?:uid)?\.? ?(?:oz|ounces?)\b/, "floz");
    const word = /^([a-z]+)\.?(?=\s|$)/.exec(rest);
    const known = word ? CONVERT[word[1] ?? ""] : undefined;
    if (word && known) {
      quantity *= known[1];
      unit = known[0];
      rest = rest.slice(word[0].length).trim();
    }
  }
  rest = foodPart(rest.replace(/^of\s+/, ""))
    .replace(/\b(to taste|as needed|for (serving|garnish))\b/g, "")
    .replace(/^[-–\s]+|[-–\s]+$/g, "")
    .trim();
  if (rest.length < 2) return null;
  return { name: rest, unit, quantity };
}

const keyOf = (name: string, unit: string) => `${name}|${unit}`;

/** Plural endings and what replaces them. The first match wins. */
const PLURALS: [RegExp, string][] = [
  [/((?:cook|brown|smooth|vegg|hoag)ie|(?:qui|brio|cevi|gana)che)s$/, "$1"],
  [/(.[^aeiou])ies$/, "$1y"],
  [/(..(?:o|ch|sh|x))es$/, "$1"],
  [/(lea|loa|hal)ves$/, "$1f"],
  [/([^su])s$/, "$1"],
];

/** A plural-insensitive form of the name, so "egg" and "eggs" share a line. */
function singular(name: string): string {
  return name
    .split(" ")
    .map((word) => {
      const plural = PLURALS.find(([ending]) => ending.test(word));
      return plural && word.length > 3 ? word.replace(...plural) : word;
    })
    .join(" ");
}

/**
 * The keys a saved item can have on a new list, with its amount under each: its own, and the one
 * its name is read as now. Lists saved before plurals and fluid ounces were read properly have
 * names such as "tomatoe", "blueberrie" and "fl oz milk", where only the "s" was taken off.
 */
function readNow({ key, name, unit, quantity }: ShoppingItem): BoughtAmount[] {
  const plural = name.replace(/e(?= |$)/g, "es");
  const parsed = parseIngredient(`${quantity ?? ""} ${unit} ${plural}`);
  const own = { key, quantity };
  if (!parsed) return [own];
  const now = { key: keyOf(singular(parsed.name), parsed.unit), quantity: parsed.quantity };
  return now.key === key ? [own] : [own, now];
}

/**
 * A number to one decimal. Quarters and eighths keep all of theirs, because kitchen measures come
 * in them, and an amount too small for one decimal keeps its first digit, so it isn't shown as 0.
 */
function trim(n: number): string {
  const eighths = Math.round(n * 8) / 8;
  if (Math.abs(n - eighths) < 1e-9) return String(eighths);
  return String(Math.round(n * 10) / 10 || Number(n.toPrecision(1)));
}

/** Words a summed amount: grams and millilitres roll up to kg and l. */
export function formatAmount(quantity: number | null, unit: string): string {
  if (quantity === null) return "as needed";
  if (unit === "g") return quantity >= 1000 ? `${trim(quantity / 1000)} kg` : `${trim(quantity)} g`;
  if (unit === "ml")
    return quantity >= 1000 ? `${trim(quantity / 1000)} l` : `${trim(quantity)} ml`;
  return unit ? `${trim(quantity)} ${unit}` : trim(quantity);
}

/** What has to be bought for a meal: each ingredient as the plan wrote it, and the line it goes on. */
function toBuy(meal: Meal) {
  // A meal cooked from what the person had only needs buying what they didn't have.
  const ingredients = meal.swap?.kind === "pantry" ? meal.swap.alsoNeeds : meal.ingredients;
  return ingredients.flatMap((raw) => {
    const parsed = parseIngredient(raw);
    if (!parsed) return [];
    const name = singular(parsed.name);
    return [{ raw, parsed, name, key: keyOf(name, parsed.unit) }];
  });
}

/** How much of each line the meals need: null when none of them gives an amount. */
function amountsFor(meals: Meal[]): Map<string, number | null> {
  const amounts = new Map<string, number | null>();
  for (const { key, parsed } of meals.flatMap(toBuy)) {
    const sum = amounts.get(key) ?? null;
    amounts.set(key, parsed.quantity === null ? sum : (sum ?? 0) + parsed.quantity);
  }
  return amounts;
}

/** What a grocery list may say it's bought in: "1 jar of peanut butter". */
const BOUGHT_IN =
  /^(?:jar|pack|packet|package|bag|box|bottle|carton|tub|tin|can|block|bunch|loaf)s? (?:of )?/;

/** The food in a line, without its amount, so "2 tbsp peanut butter" is "peanut butter". */
const foodIn = (text: string) =>
  singular((parseIngredient(text)?.name ?? "").replace(BOUGHT_IN, ""));

/**
 * Checks a plan's grocery list as its meals' ingredients are checked. Returns one line per problem,
 * such as "Grocery list: 'peanut butter' (allergy: peanut)". A food one of `meals` lists, and is
 * reported for by the same rules already, isn't reported again.
 */
export function checkGroceryList(
  profile: Profile,
  groceryList: string[],
  meals: Meal[] = [],
): string[] {
  const rules = dietRules(profile);
  const reported = meals
    .flatMap((meal) => [...meal.ingredients, meal.drink || "", ...(meal.swap?.alsoNeeds ?? [])])
    .map((text) => ({ food: foodIn(text), labels: brokenRules(rules, text) }));
  const problems = groceryList.flatMap((item) => {
    const labels = brokenRules(rules, item);
    if (!labels.length) return [];
    const food = foodIn(item);
    // "Peanut butter" is the meal's "smooth peanut butter", but "peanuts" is another food.
    const known =
      food !== "" &&
      reported.some(
        (other) =>
          ` ${other.food}`.endsWith(` ${food}`) &&
          labels.every((label) => other.labels.includes(label)),
      );
    return known ? [] : [`Grocery list: '${item}' (${labels.join(", ")})`];
  });
  return [...new Set(problems)];
}

/** The warnings a plan shows: its meals' problems, then its grocery list's. */
export function planWarnings(
  profile: Profile,
  { meals, groceryList }: Pick<MealPlan, "meals" | "groceryList">,
): string[] {
  return [...checkMeals(profile, meals), ...checkGroceryList(profile, groceryList, meals)];
}

/**
 * Sums every ingredient across the plans' meals into one line per ingredient and unit. With
 * `placeOf`, each line also lists the locations whose meals use it. Lines have no flags yet.
 */
export function aggregateIngredients(
  plans: DayPlan[],
  placeOf?: (plan: DayPlan) => string,
): ShoppingItem[] {
  const items = new Map<string, ShoppingItem>();
  for (const plan of plans) {
    const place = placeOf?.(plan);
    for (const meal of plan.meals.meals) {
      for (const { key, name, parsed } of toBuy(meal)) {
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

/** A meal with only what's bought for it, so a saved list stays small. The day's plan checks the rest. */
const forChecking = (meal: Meal): Meal => ({
  ...meal,
  instructions: "",
  recipe: [],
  ...(meal.swap ? { swap: { ...meal.swap, original: null } } : {}),
});

/**
 * The list with the flags and warnings the profile's diet rules give it. Items are checked as
 * `meals` word them, because a line's shortened name can lose what breaks a rule, such as
 * "(contains almonds)". An item none of the meals use is checked by its name.
 */
function checkedAgainst(profile: Profile, list: ShoppingList, meals: Meal[]): ShoppingList {
  const rules = dietRules(profile);
  const flagsByKey = new Map<string, string[]>();
  for (const { key, raw } of meals.flatMap(toBuy)) {
    flagsByKey.set(key, [...(flagsByKey.get(key) ?? []), ...brokenRules(rules, raw)]);
  }
  const problems = checkMeals(profile, meals.map(forChecking), { toBuy: true });
  const items = list.items.map((item) => {
    const keys = flagsByKey.has(item.key) ? [item.key] : readNow(item).map(({ key }) => key);
    const used = keys.some((key) => flagsByKey.has(key));
    const fromMeals = used
      ? keys.flatMap((key) => flagsByKey.get(key) ?? [])
      : brokenRules(rules, item.name);
    // Without the list's own meals, the wording behind a saved flag may be gone. The food hasn't
    // changed, so the flag holds for as long as its rule does.
    const kept = list.meals ? [] : item.flags.filter((f) => rules.some(({ label }) => label === f));
    const flags = [...new Set([...fromMeals, ...kept])];
    const unexplained = used ? flags.filter((flag) => !fromMeals.includes(flag)) : flags;
    if (unexplained.length) {
      problems.push(`Shopping list: '${item.name}' (${unexplained.join(", ")})`);
    }
    return { ...item, flags };
  });
  return { ...list, items, warnings: listWarnings(list, problems) };
}

/** The list's budget warnings, its diet problems, and a note on days without a plan. */
function listWarnings(list: ShoppingList, dietProblems: string[]): string[] {
  const { budget, days, estimatedCost, plannedDates, withinBudget } = list;
  const warnings: string[] = [];
  if (withinBudget === false && budget !== null && estimatedCost !== null) {
    warnings.push(
      `The meals' estimated cost (${money(estimatedCost)}) is over your food budget for ${days} days (${money(budget)}).`,
    );
  }
  if (budget !== null && estimatedCost === null && plannedDates.length) {
    warnings.push(
      "Some meals have no cost estimate, so the list can't be checked against your budget.",
    );
  }
  warnings.push(...dietProblems);
  const missing = days - plannedDates.length;
  if (missing > 0)
    warnings.push(`${missing} of ${days} days have no plan, so their food isn't listed.`);
  const unchosen = list.unchosen ?? 0;
  if (unchosen > 0) {
    warnings.push(
      unchosen === 1
        ? "1 meal is not chosen yet, so its food isn't listed."
        : `${unchosen} meals are not chosen yet, so their food isn't listed.`,
    );
  }
  return warnings;
}

/**
 * What a list still asks for, and what it warns about: every line that isn't ticked off or breaks
 * a rule. Lines are named as they're read now, so an old list's names don't count as a change.
 */
const asksFor = ({ items }: ShoppingList) =>
  new Map(
    items
      .filter((item) => !item.checked || item.flags.length)
      .map((item) => {
        const { key, quantity } = readNow(item).at(-1)!;
        return [
          key,
          JSON.stringify([formatAmount(quantity, key.split("|").at(-1)!), [...item.flags].sort()]),
        ];
      }),
  );

/** Whether a list made again from `plans` would ask for other food than `list` does. */
function isOutdated(profile: Profile, list: ShoppingList, plans: DayPlan[]): boolean {
  const now = asksFor(buildShoppingList(profile, plans, list.startDate, list.days, list));
  const before = asksFor(list);
  return now.size !== before.size || [...now].some(([key, ask]) => before.get(key) !== ask);
}

/**
 * A saved list as the page shows it. Until its last day is over, its flags and warnings follow the
 * diet rules as they are now, because it's still shopped from. The saved list isn't changed.
 * It's marked outdated when its days' plans, which `planOn` finds, need other food by now, because
 * a meal was swapped or a day planned again.
 */
export function withCurrentLabels(
  list: ShoppingList,
  profile: Profile | null,
  today: string,
  planOn: (date: string) => DayPlan | null,
): ShoppingList {
  let shown = list;
  if (profile && list.endDate >= today) {
    const plans = Array.from({ length: list.days }, (_, i) =>
      planOn(addDays(list.startDate, i)),
    ).filter((plan) => plan !== null);
    // A list saved before lists kept their meals is checked by its days' plans.
    const planned = plans.filter((plan) => list.plannedDates.includes(plan.date));
    shown = checkedAgainst(
      profile,
      list,
      list.meals ?? planned.flatMap((plan) => plan.meals.meals),
    );
    shown = { ...shown, outdated: isOutdated(profile, shown, plans) };
  }
  // The page has no use for the meals, which are most of the list's size.
  return { ...shown, meals: undefined, bought: undefined };
}

/** Whether an amount that was bought is enough for the amount needed now. */
const covers = (bought: number | null, needed: number | null) =>
  needed === null || (bought !== null && bought >= needed * (1 - 1e-6));

/**
 * Ticks the items `previous` had ticked, unless more is needed now than was bought. Returns what
 * was bought and isn't ticked: an item that needs more, which says how much, or one no meal needs
 * now. Its tick comes back if the meals do, such as when a swap is undone.
 */
function carryTicks(
  items: ShoppingItem[],
  plans: DayPlan[],
  startDate: string,
  days: number,
  previous: ShoppingList,
): BoughtAmount[] {
  // The amounts as they're read now, where the list kept its meals.
  const needed = amountsFor(previous.meals ?? []);
  const had = new Map<string, number | null>();
  for (const { key, quantity } of previous.items.filter((i) => i.checked).flatMap(readNow)) {
    const sum = had.get(key) ?? null;
    had.set(key, needed.get(key) ?? (quantity === null ? sum : (sum ?? 0) + quantity));
  }
  // Two old lines can be one now: it's only bought if both were.
  for (const item of previous.items) {
    if (!item.checked) for (const { key } of readNow(item)) had.delete(key);
  }
  const sameDays = previous.startDate === startDate && previous.days === days;
  if (!sameDays) {
    // Some of what was bought is for days this list doesn't have, so it can't cover an added one.
    const added = plans.filter((p) => !previous.plannedDates.includes(p.date));
    for (const { key } of aggregateIngredients(added)) had.delete(key);
  } else {
    for (const { key, quantity } of previous.bought ?? []) {
      if (!had.has(key)) had.set(key, quantity);
    }
  }
  for (const item of items) {
    const quantity = had.get(item.key);
    if (quantity === undefined) continue;
    item.checked = covers(quantity, item.quantity);
    if (item.checked) had.delete(item.key);
    else if (sameDays && quantity !== null) item.had = formatAmount(quantity, item.unit);
  }
  return sameDays ? [...had].map(([key, quantity]) => ({ key, quantity })) : [];
}

/**
 * The shopping list for `days` days from `startDate`, built from the plans that exist in that
 * range. Quantities are summed, the cost estimate is compared with the profile's food budget,
 * and ingredients that may break a diet rule are flagged.
 *
 * A tick from `previous` carries over, even when that list started on another day, unless more is
 * needed now or a day it had no food for uses the item: what was bought then can't have covered it.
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
  const bought = previous ? carryTicks(items, inRange, startDate, days, previous) : [];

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

  const list: ShoppingList = {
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
    warnings: [],
    places,
    placeNote,
    unchosen: inRange.reduce((sum, p) => sum + (p.meals.open?.length ?? 0), 0),
    meals: inRange.flatMap((p) => p.meals.meals.map(forChecking)),
    ...(bought.length ? { bought } : {}),
  };
  return checkedAgainst(profile, list, list.meals ?? []);
}
