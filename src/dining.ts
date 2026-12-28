import { randomUUID } from "node:crypto";
import { BackendError, type Attachment } from "model-backends";
import {
  askChecked,
  CONSTRAINT_TEXT,
  MEDICAL_NOTES_RULE,
  medicalNotesFields,
  num,
  obj,
  SAFETY,
  str,
  strings,
  type Asker,
  type Check,
  type Progress,
  progressOf,
} from "./agents.ts";
import { ImageBackendUnavailableError, isInvalidImageError, isTextOnlyRejection } from "./app.ts";
import {
  addsAlcohol,
  allergenRules,
  allergensInProse,
  brokenRules,
  cookingRules,
  dietRules,
  drinkingAllowance,
  meatWithDairy,
  mentionsAlcohol,
  plannedDietStyle,
} from "./nutrition.ts";
import { dayIntake } from "./intake.ts";
import { dayTargets, drinksBetween, withCurrentTargets } from "./planner.ts";
import { calendarDateProblem, isCalendarDate, Reader, ValidationError } from "./profile.ts";
import type { Store } from "./store.ts";
import { addDays, isoDate, medicalFlags } from "./training.ts";
import { dietTravelPrompt, planTravel } from "./travel.ts";
import type {
  DiningRecommendation,
  DiningRecommendationItem,
  DiningRecord,
  MacroRemaining,
  Profile,
  Trip,
} from "./types.ts";

export const MAX_MENU_TEXT_CHARS = 20_000;
export const MAX_MENU_IMAGE_BYTES = 4 * 1024 * 1024;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Raised when a model backend rejects the uploaded menu photo itself as corrupt or invalid. */
export class InvalidMenuImageError extends Error {
  readonly status = 400;

  constructor() {
    super(
      "The menu photo could not be read. It may be a corrupt image, too large or an unsupported " +
        "type. Try another photo, or paste the menu text.",
    );
    this.name = "InvalidMenuImageError";
  }
}

/** Raised when a dining request asks to link an active trip but none exists. */
export class TripRequiredError extends Error {
  readonly status = 409;

  constructor(message = "No trip is active") {
    super(message);
    this.name = "TripRequiredError";
  }
}

export interface EatenInput {
  calories?: number;
  proteinG?: number;
  carbsG?: number;
  fatG?: number;
  drinks?: number;
}

export interface DiningRequest {
  venue: string;
  date: string;
  menuText: string;
  menuImage: Attachment | null;
  eaten: EatenInput;
  remainingMacros: Partial<MacroRemaining> | null;
  consumedSlots: string[];
  /** true requires active trip; false forces standalone; undefined uses active trip if any. */
  linkTravel: boolean | undefined;
}

function parseMacroMap(
  raw: unknown,
  label: string,
  allowDrinks: boolean,
  problems: string[],
): Record<string, number> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    problems.push(`${label} must be an object`);
    return {};
  }
  const r = new Reader(raw as Record<string, unknown>);
  const out: Record<string, number> = {};
  const fields: [string, string, number][] = [
    ["calories", `${label} calories`, 10_000],
    ["proteinG", `${label} protein`, 1000],
    ["carbsG", `${label} carbs`, 2000],
    ["fatG", `${label} fat`, 1000],
  ];
  if (allowDrinks) fields.push(["drinks", `${label} drinks`, 20]);
  for (const [key, fieldLabel, max] of fields) {
    const val = r.optionalNumber(key, fieldLabel, 0, max);
    if (val !== null) out[key] = val;
  }
  problems.push(...r.problems);
  return out;
}

/** The photo type a file's first bytes show, or null when it isn't one a model may be sent. */
function imageTypeOf(file: Buffer): string | null {
  const start = file.toString("latin1", 0, 12);
  if (start.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (start.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (start.startsWith("GIF87a") || start.startsWith("GIF89a")) return "image/gif";
  // WebP has the file's size between the two.
  if (start.startsWith("RIFF") && start.endsWith("WEBP")) return "image/webp";
  return null;
}

/**
 * Reads an uploaded photo: a base64 data URL or { data, name }. Its type comes from its first
 * bytes, and the one it claims is ignored, because a renamed file claims the wrong one. Problems
 * are worded with `label`, such as "Menu image" or "Meal photo"; `fallbackName` names a photo sent
 * without one, and `advice` says what to do about a file that isn't a photo.
 */
export function parseImage(
  raw: unknown,
  label: string,
  fallbackName: string,
  advice: string,
  problems: string[],
): Attachment | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") {
    const match = /^data:[^;]+;base64,(.+)$/is.exec(raw.trim());
    if (!match) {
      problems.push(`${label} must be a base64 data URL or { mime, data } object`);
      return null;
    }
    return parseImage({ data: match[1] }, label, fallbackName, advice, problems);
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    problems.push(`${label} must be an object`);
    return null;
  }
  const img = raw as Record<string, unknown>;
  const rawData = typeof img.data === "string" ? img.data.trim() : "";
  const stripped = rawData.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
  if (!stripped || stripped.length % 4 !== 0 || !BASE64_RE.test(stripped)) {
    problems.push(`${label} data must be valid base64`);
    return null;
  }
  const decoded = Buffer.from(stripped, "base64");
  if (!decoded.length) {
    problems.push(`${label} is empty`);
    return null;
  }
  if (decoded.length > MAX_MENU_IMAGE_BYTES) {
    problems.push(
      `${label} is too large (max ${Math.round(MAX_MENU_IMAGE_BYTES / (1024 * 1024))} MB)`,
    );
    return null;
  }
  const mime = imageTypeOf(decoded);
  if (!mime) {
    problems.push(`${label} must be JPEG, PNG, GIF, or WebP. ${advice}`);
    return null;
  }
  const rawName = typeof img.name === "string" ? img.name.trim().slice(0, 120) : "";
  return { name: rawName || fallbackName, mime, data: stripped };
}

/** Validates and normalizes a Going Out to Eat menu recommendation request. */
export function parseDiningRequest(input: unknown, today: string): DiningRequest {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new ValidationError(["Dining request must be an object"]);
  }
  const raw = input as Record<string, unknown>;
  const r = new Reader(raw);
  const venue = r.text("venue", 120) || r.text("restaurant", 120);
  const date = r.text("date", 20) || today;
  if (!isCalendarDate(date)) r.problems.push(calendarDateProblem("date"));
  const menuText = r.text("menuText", MAX_MENU_TEXT_CHARS);
  const menuImage = parseImage(
    raw.menuImage,
    "Menu image",
    "menu-photo",
    "Try another photo, or paste the menu text.",
    r.problems,
  );
  if (!menuText && !menuImage && !r.problems.length) {
    r.problems.push("Paste menu text or upload a menu photo");
  }
  const eaten = parseMacroMap(raw.eaten, "Eaten", true, r.problems) as EatenInput;
  const remaining = raw.remainingMacros
    ? (parseMacroMap(
        raw.remainingMacros,
        "Remaining",
        false,
        r.problems,
      ) as Partial<MacroRemaining>)
    : null;

  let consumedSlots: string[] = [];
  if (raw.consumedSlots !== undefined && raw.consumedSlots !== null) {
    if (!Array.isArray(raw.consumedSlots)) {
      r.problems.push("consumedSlots must be a list");
    } else {
      consumedSlots = raw.consumedSlots
        .filter((s): s is string => typeof s === "string")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }

  let linkTravel: boolean | undefined;
  const rawLink = raw.linkTravel ?? raw.fromTravel;
  if (rawLink !== undefined && rawLink !== null) {
    if (typeof rawLink !== "boolean") r.problems.push("linkTravel must be true or false");
    else linkTravel = rawLink;
  }

  if (r.problems.length) throw new ValidationError(r.problems);
  return {
    venue,
    date,
    menuText,
    menuImage,
    eaten,
    remainingMacros: remaining,
    consumedSlots,
    linkTravel,
  };
}

export interface DiningContext {
  date: string;
  targets: MacroRemaining;
  remainingMacros: MacroRemaining;
  maxDrinksToday: number;
  drinkingNote: string;
  drinksUsedToday: number;
}

/** Works out remaining daily macros and alcoholic drink allowance for the dining date. */
/**
 * Standard drinks still allowed on `date` once `usedToday` were had: what's left of the weekly
 * amount after the six days before it and today's, within the daily cap. None under 21.
 */
export function drinksLeftToday(
  profile: Profile,
  store: Store,
  date: string,
  usedToday: number,
  pregnancy: boolean,
): { maxDrinks: number; note: string } {
  const recentPlanDrinks = drinksBetween(store, addDays(date, -6), addDays(date, -1));
  const allowance = drinkingAllowance(profile, {
    pregnancy,
    recentDrinks: recentPlanDrinks + usedToday,
  });
  const dailyCap = profile.sex === "male" ? 2 : 1;
  const maxDrinks = Math.max(0, Math.min(allowance.maxDrinks, Math.floor(dailyCap - usedToday)));
  const note =
    usedToday > 0 && maxDrinks < allowance.maxDrinks
      ? `Up to ${maxDrinks} standard drink${maxDrinks === 1 ? "" : "s"} left today (${usedToday} already had today).`
      : allowance.note;
  return { maxDrinks, note };
}

export function computeDiningContext(
  profile: Profile,
  store: Store,
  req: Pick<DiningRequest, "date" | "eaten" | "remainingMacros" | "consumedSlots">,
  /** A plan for an earlier day keeps the targets it had. */
  today = req.date,
): DiningContext {
  const pregnancy = medicalFlags(profile).includes("pregnancy");
  const saved = store.plan(req.date);
  const plan = saved && withCurrentTargets(saved, store, profile, today);
  const baseTargets = plan?.meals.targets ?? dayTargets(store, profile, req.date).targets;

  const targets: MacroRemaining = {
    calories: baseTargets.calories,
    proteinG: baseTargets.proteinG,
    carbsG: baseTargets.carbsG,
    fatG: baseTargets.fatG,
  };

  // Logged meals were eaten; a planned meal one of them replaced no longer counts as eaten.
  const intake = dayIntake(req.date, plan, store.mealLogs(req.date));
  let slotCalories = intake.loggedTotals.calories;
  let slotProtein = intake.loggedTotals.proteinG;
  let slotCarbs = intake.loggedTotals.carbsG;
  let slotFat = intake.loggedTotals.fatG;
  let slotDrinks = intake.loggedTotals.alcoholDrinks;
  if (req.consumedSlots.length) {
    const wanted = new Set(req.consumedSlots.map((s) => s.toLowerCase()));
    for (const meal of intake.planned) {
      if (meal.replacedBy) continue;
      if (wanted.has(meal.slot.toLowerCase()) || wanted.has(meal.title.toLowerCase())) {
        slotCalories += meal.calories;
        slotProtein += meal.proteinG;
        slotCarbs += meal.carbsG;
        slotFat += meal.fatG;
        slotDrinks += meal.alcoholDrinks;
      }
    }
  }

  const remainingMacros: MacroRemaining = {
    calories: Math.max(
      0,
      Math.round(
        req.remainingMacros?.calories ??
          targets.calories - slotCalories - (req.eaten.calories ?? 0),
      ),
    ),
    proteinG: Math.max(
      0,
      Math.round(
        req.remainingMacros?.proteinG ?? targets.proteinG - slotProtein - (req.eaten.proteinG ?? 0),
      ),
    ),
    carbsG: Math.max(
      0,
      Math.round(
        req.remainingMacros?.carbsG ?? targets.carbsG - slotCarbs - (req.eaten.carbsG ?? 0),
      ),
    ),
    fatG: Math.max(
      0,
      Math.round(req.remainingMacros?.fatG ?? targets.fatG - slotFat - (req.eaten.fatG ?? 0)),
    ),
  };

  const drinksUsedToday = Math.max(0, slotDrinks + (req.eaten.drinks ?? 0));
  const { maxDrinks: maxDrinksToday, note: drinkingNote } = drinksLeftToday(
    profile,
    store,
    req.date,
    drinksUsedToday,
    pregnancy,
  );

  return {
    date: req.date,
    targets,
    remainingMacros,
    maxDrinksToday,
    drinkingNote,
    drinksUsedToday,
  };
}

export const DINING_INSTRUCTIONS = `You are a registered-dietitian-level dining coach helping a user order from a restaurant or cafe menu.
${SAFETY}
${MEDICAL_NOTES_RULE}
Recommend ONLY meals and drinks that actually appear on the provided menu (never invent dishes or drinks absent from the menu).
Every allergy, dietary constraint, diet style, medical condition, and medication interaction is a hard rule: never recommend a dish or drink that breaks one. Avoid the user's dislikes.
Rank meals (best fit first, rank 1, 2, 3...) and drinks (rank 1, 2, 3...) tailored to the user's remaining daily macros: prioritize hitting remaining protein without exceeding remaining calories, carbs, or fat.
Include practical ordering modifications (such as sauce or dressing on the side, swap fries for steamed vegetables, no croutons, grilled instead of fried) so the dish fits safely. Write each modification as its own short entry, such as "no cheese" or "swap the fries for salad", and never add something the hard rules forbid. Put allergy reminders and questions for the kitchen in notes, not in modifications.
Respect drinking preferences and maxAlcoholicDrinksToday: when maxAlcoholicDrinksToday is 0, recommend ONLY non-alcoholic drinks (alcoholDrinks: 0) that match the user's drinking notes; when maxAlcoholicDrinksToday > 0, include at most that many standard alcoholic drinks in any recommended drink alongside great non-alcoholic options, and count drink calories/carbs toward remaining macros.
When a travel section is present, the user is away from home: factor in the trip location, food source, and food notes.
When a menu photo is attached, read the dishes, descriptions, and drinks directly from the attached image.
Reply with one JSON object only, no prose, in this shape:
{"meals": [{"rank": number, "name": string, "description": string, "modifications": [string], "ingredients": [string], "calories": number, "proteinG": number, "carbsG": number, "fatG": number, "why": string}],
 "drinks": [{"rank": number, "name": string, "description": string, "modifications": [string], "ingredients": [string], "calories": number, "proteinG": number, "carbsG": number, "fatG": number, "alcoholDrinks": number, "why": string}],
 "notes": string}`;

/** Builds the structured prompt sent to the model for dining recommendations. */
export function diningPrompt(
  profile: Profile,
  req: Pick<DiningRequest, "venue" | "date" | "menuText" | "menuImage">,
  ctx: DiningContext,
  trip: Trip | null,
): string {
  return JSON.stringify(
    {
      task: req.menuImage
        ? "Read the attached menu photo (and any pasted menu text below) and return ranked meal and drink recommendations."
        : "Analyze the menu text below and return ranked meal and drink recommendations.",
      date: req.date,
      ...(req.venue ? { venue: req.venue } : {}),
      goal: profile.goal,
      remainingDailyMacros: ctx.remainingMacros,
      dailyTargets: ctx.targets,
      hardRules: {
        dietStyle: plannedDietStyle(profile),
        constraints: profile.constraints.map((c) => CONSTRAINT_TEXT[c] ?? c),
        allergies: profile.allergies,
        medicalConditions: profile.conditions,
        medications: profile.medications,
        ...medicalNotesFields(profile),
      },
      preferences: {
        dislikes: profile.dislikes,
        favoriteMeals: profile.favoriteMeals,
        dietNotes: profile.dietNotes,
      },
      drinking: {
        level: profile.drinkingLevel,
        drinksPerWeek: profile.drinksPerWeek,
        maxAlcoholicDrinksToday: ctx.maxDrinksToday,
        rule: ctx.drinkingNote,
        notes: profile.drinkingNotes,
      },
      ...(trip ? { travel: dietTravelPrompt(trip, profile) } : {}),
      menu: {
        hasImage: Boolean(req.menuImage),
        ...(req.menuImage ? { imageName: req.menuImage.name } : {}),
        text: req.menuText || "(See attached menu image)",
      },
    },
    null,
    2,
  );
}

function parseItems(rawList: unknown, category: "meal" | "drink"): DiningRecommendationItem[] {
  if (!Array.isArray(rawList)) return [];
  const parsed: DiningRecommendationItem[] = [];
  for (const [index, entry] of rawList.entries()) {
    const x = obj(entry);
    const name = str(x.name || x.title);
    if (!name) continue;
    const rawRank = num(x.rank, index + 1);
    const alcoholCount =
      category === "drink"
        ? Math.max(0, num(x.alcoholDrinks, mentionsAlcohol(name) ? 1 : 0))
        : Math.max(0, num(x.alcoholDrinks, 0));
    parsed.push({
      rank: Math.max(1, Math.round(rawRank)),
      name,
      category,
      description: str(x.description),
      modifications: strings(x.modifications),
      ingredients: strings(x.ingredients),
      calories: Math.max(0, Math.round(num(x.calories))),
      proteinG: Math.max(0, Math.round(num(x.proteinG))),
      carbsG: Math.max(0, Math.round(num(x.carbsG))),
      fatG: Math.max(0, Math.round(num(x.fatG))),
      alcoholDrinks: alcoholCount,
      why: str(x.why || x.reason || x.rationale),
      warnings: [],
    });
  }
  parsed.sort((a, b) => a.rank - b.rank);
  return parsed.map((item, i) => ({ ...item, rank: i + 1 }));
}

const MENU_STOPWORDS = new Set([
  "and",
  "the",
  "with",
  "for",
  "from",
  "over",
  "under",
  "served",
  "topped",
  "tossed",
  "dressed",
  "made",
  "style",
  "side",
  "extra",
  "only",
  "your",
  "choice",
  "grilled",
  "steamed",
  "roasted",
  "baked",
  "pan",
  "seared",
  "fried",
  "crispy",
  "fresh",
  "classic",
  "special",
  "homemade",
  "organic",
  "wild",
  "local",
  "hot",
  "cold",
  "iced",
  "warm",
  "plain",
  "sparkling",
  "still",
  "draft",
  "no",
  "without",
  "free",
  "low",
  "high",
  "menu",
  "drink",
  "drinks",
]);

const CONTAINER_WORDS = new Set([
  "salad",
  "soup",
  "bowl",
  "sandwich",
  "wrap",
  "pasta",
  "taco",
  "burger",
  "pizza",
  "curry",
  "noodle",
  "rice",
  "plate",
  "platter",
  "dish",
  "combo",
]);

function singularizeWord(w: string): string {
  return w.length > 3 && /[^s]s$/.test(w) && !/(ss|us)$/.test(w) ? w.slice(0, -1) : w;
}

function tokenizeMenu(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .map(singularizeWord)
    .filter((w) => w.length >= 3 && !MENU_STOPWORDS.has(w));
}

/** True when an item's name aligns with dishes/drinks present in the submitted menu text. */
export function matchesSubmittedMenu(itemName: string, menuText: string): boolean {
  const menuTokens = new Set(tokenizeMenu(menuText));
  if (!menuTokens.size) return true;
  const itemTokens = tokenizeMenu(itemName);
  if (!itemTokens.length) return false;
  const specific = itemTokens.filter((t) => !CONTAINER_WORDS.has(t));
  const containers = itemTokens.filter((t) => CONTAINER_WORDS.has(t));
  if (containers.length && !containers.some((c) => menuTokens.has(c))) {
    return false;
  }
  if (specific.length) {
    return specific.some((t) => menuTokens.has(t));
  }
  return containers.every((c) => menuTokens.has(c));
}

function inspectItemRules(
  item: DiningRecommendationItem,
  profile: Profile,
  maxDrinksToday: number,
  drinkingNote: string,
  groundMenuText?: string,
): { hardReasons: string[]; softWarnings: string[]; problems: string[] } {
  const cooking = cookingRules(profile, {
    dish: [item.name, item.description],
    ingredients: item.ingredients,
    steps: item.modifications,
  });
  const rules = [...dietRules(profile), ...cooking];
  const hardReasons = new Set<string>();
  const softWarnings = new Set<string>();
  const problems: string[] = [];

  const dish = [item.name, item.description, ...item.ingredients];
  for (const [i, text] of [...dish, ...item.modifications].entries()) {
    for (const label of brokenRules(rules, text, i >= dish.length)) {
      problems.push(`breaks the user's rules: '${text}' (${label}). Replace or fix it.`);
      if (label.startsWith("dislike:")) softWarnings.add(`${text} (${label})`);
      else hardReasons.add(label);
    }
  }

  const mixed = meatWithDairy(profile, dish, item.modifications);
  if (mixed) {
    problems.push(
      `breaks the user's rules: '${mixed.foods.join("' with '")}' (${mixed.label}). Replace or fix it.`,
    );
    hardReasons.add(mixed.label);
  }

  // The reason can name an allergen that the dish's own words leave out.
  const unseen = [...allergenRules(profile), ...cooking].filter(
    (rule) => !hardReasons.has(rule.label),
  );
  const said = [...dish, ...item.modifications];
  for (const { text, labels } of allergensInProse(unseen, item.why, said, true)) {
    for (const label of labels) {
      problems.push(`breaks the user's rules: '${text}' (${label}). Replace or fix it.`);
      hardReasons.add(label);
    }
  }

  if (groundMenuText && !matchesSubmittedMenu(item.name, groundMenuText)) {
    hardReasons.add("not on submitted menu");
    problems.push(
      `"${item.name}" is not on the submitted menu; recommend only dishes and drinks from the menu.`,
    );
  }

  const effectiveAlcohol = Math.max(
    item.alcoholDrinks,
    item.category === "drink" && mentionsAlcohol(item.name) ? 1 : 0,
  );
  const alcoholTexts = [item.name, item.description, ...item.ingredients];
  const hasAlcohol =
    effectiveAlcohol > 0 || alcoholTexts.some((t) => Boolean(t) && mentionsAlcohol(t));
  if (maxDrinksToday === 0 && hasAlcohol) {
    hardReasons.add("no alcohol allowed");
    problems.push(`${item.name} contains alcohol. ${drinkingNote}`);
  } else if (maxDrinksToday > 0 && effectiveAlcohol > maxDrinksToday) {
    hardReasons.add(`exceeds today's limit of ${maxDrinksToday} standard drink(s)`);
    problems.push(
      `${item.name} has ${effectiveAlcohol} standard drinks, above today's limit of ${maxDrinksToday}`,
    );
  }

  if (maxDrinksToday === 0) {
    for (const change of item.modifications.filter(addsAlcohol)) {
      hardReasons.add("no alcohol allowed");
      problems.push(`'${change}' adds alcohol to ${item.name}. ${drinkingNote}`);
    }
  }

  return {
    hardReasons: [...hardReasons],
    softWarnings: [...softWarnings],
    problems: [...new Set(problems)],
  };
}

/** Validates model dining JSON against allergies, diet rules, drinking limits, and menu text. */
export function checkDiningRecommendations(
  raw: unknown,
  profile: Profile,
  maxDrinksToday: number,
  drinkingNote: string,
  groundMenuText?: string,
): Check<DiningRecommendation> {
  const o = obj(raw);
  const meals = parseItems(o.meals, "meal");
  const drinks = parseItems(o.drinks, "drink");
  const problems: string[] = [];

  if (!meals.length && !drinks.length) {
    problems.push("Provide at least one recommended meal or drink");
  }

  for (const item of [...meals, ...drinks]) {
    const inspected = inspectItemRules(item, profile, maxDrinksToday, drinkingNote, groundMenuText);
    item.warnings = [...new Set([...inspected.hardReasons, ...inspected.softWarnings])];
    problems.push(...inspected.problems);
  }

  const warnings = [...new Set([...meals, ...drinks].flatMap((item) => item.warnings))];
  // No `unsafe` here: recommendDining drops every pick that breaks a hard limit, so one bad pick
  // shouldn't cost the good ones beside it.
  return {
    value: { meals, drinks, warnings, notes: str(o.notes) },
    problems: [...new Set(problems)],
  };
}

/** Drops any item with hard dietary, allergy, alcohol-limit, or ungrounded violations and re-ranks safe picks. */
function excludeHardViolations(
  rec: DiningRecommendation,
  profile: Profile,
  maxDrinksToday: number,
  drinkingNote: string,
  groundMenuText?: string,
): DiningRecommendation {
  const excludedWarnings: string[] = [];
  const filterCategory = (items: DiningRecommendationItem[]): DiningRecommendationItem[] => {
    const kept: DiningRecommendationItem[] = [];
    for (const item of items) {
      const inspected = inspectItemRules(
        item,
        profile,
        maxDrinksToday,
        drinkingNote,
        groundMenuText,
      );
      if (inspected.hardReasons.length) {
        excludedWarnings.push(
          `Excluded ${item.category} "${item.name}" (${inspected.hardReasons.join(", ")})`,
        );
        continue;
      }
      kept.push({ ...item, rank: kept.length + 1, warnings: inspected.softWarnings });
    }
    return kept;
  };

  const meals = filterCategory(rec.meals);
  const drinks = filterCategory(rec.drinks);
  const itemWarnings = [...meals, ...drinks].flatMap((item) => item.warnings);
  return {
    meals,
    drinks,
    warnings: [...new Set([...excludedWarnings, ...itemWarnings])],
    notes: rec.notes,
  };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : typeof error === "string" ? error : "";
}

/** True when the error means no backend could take the photo, so the user should paste text. */
export function isImageUnavailableError(error: unknown): boolean {
  if (error instanceof ImageBackendUnavailableError) return true;
  if (error instanceof BackendError) {
    if (error.kind === "bad_request" || error.kind === "unavailable" || error.kind === "refused") {
      return isTextOnlyRejection(error.message);
    }
    return false;
  }
  return isTextOnlyRejection(errorMessage(error));
}

function summarizeMenu(req: DiningRequest): string {
  if (req.menuText) {
    const singleLine = req.menuText.replace(/\s+/g, " ").trim();
    return singleLine.length > 160 ? `${singleLine.slice(0, 157)}...` : singleLine;
  }
  return req.menuImage ? `Menu photo: ${req.menuImage.name}` : "";
}

/**
 * Generates ranked meal and drink recommendations from pasted menu text or an uploaded menu photo,
 * enforcing user dietary/allergy/drinking rules and persisting the record under the user's Store.
 */
export async function recommendDining(
  asker: Asker,
  store: Store,
  req: DiningRequest,
  options: { now?: () => Date; progress?: Progress } = {},
): Promise<DiningRecord> {
  const profile = store.profile;
  if (!profile) throw new Error("Fill in your profile first");
  const now = (options.now ?? (() => new Date()))();
  const today = isoDate(now);
  const activeTrip = store.activeTrip(today);
  if (req.linkTravel === true && !activeTrip) {
    throw new TripRequiredError("No trip is active");
  }
  const trip = req.linkTravel === false ? null : activeTrip;
  const ctx = computeDiningContext(profile, store, req, today);
  const prompt = diningPrompt(profile, req, ctx, trip);
  const attachments: Attachment[] = req.menuImage ? [req.menuImage] : [];
  const groundMenuText = !attachments.length && req.menuText ? req.menuText : undefined;
  const progress = options.progress ?? (() => {});

  let result: { value: DiningRecommendation; problems: string[]; model: string };
  try {
    result = await askChecked(
      asker,
      prompt,
      {
        instructions: DINING_INSTRUCTIONS,
        task: "dining-menu",
        ...(attachments.length ? { attachments } : {}),
      },
      (raw) =>
        checkDiningRecommendations(
          raw,
          profile,
          ctx.maxDrinksToday,
          ctx.drinkingNote,
          groundMenuText,
        ),
      progressOf("dining agent", progress),
    );
  } catch (error) {
    if (attachments.length && isImageUnavailableError(error)) {
      throw new ImageBackendUnavailableError();
    }
    if (attachments.length && isInvalidImageError(errorMessage(error))) {
      throw new InvalidMenuImageError();
    }
    throw error;
  }

  const safeRecommendations = excludeHardViolations(
    result.value,
    profile,
    ctx.maxDrinksToday,
    ctx.drinkingNote,
    groundMenuText,
  );

  const record: DiningRecord = {
    id: randomUUID(),
    date: req.date,
    createdAt: now.toISOString(),
    venue: req.venue,
    sourceType: req.menuImage ? "image" : "text",
    menuSummary: summarizeMenu(req),
    ...(req.menuImage ? { imageName: req.menuImage.name } : {}),
    remainingMacros: ctx.remainingMacros,
    maxDrinksToday: ctx.maxDrinksToday,
    drinkingNote: ctx.drinkingNote,
    ...(trip ? { travel: planTravel(trip) } : {}),
    recommendations: safeRecommendations,
    model: result.model,
  };
  return store.saveDiningRecord(record);
}
