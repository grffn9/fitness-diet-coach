import { readFileSync } from "node:fs";
import path from "node:path";
import { DataFileError, READ_PATIENCE_MS, replaceFile, whenFree } from "./data-file.ts";
import { placeIdOn, placeList, withStay } from "./places.ts";
import { ValidationError, withProfileDefaults } from "./profile.ts";
import { addDays } from "./training.ts";
import { MAX_PAST_TRIPS, tripIsOver } from "./travel.ts";
import type {
  CheckIn,
  CheckInUpdate,
  DayPlan,
  DiningRecord,
  HistoryDay,
  LoggedMeal,
  PastDaySummary,
  Profile,
  ShoppingList,
  Stay,
  TrainingChoice,
  TrainingChoiceDay,
  Trip,
} from "./types.ts";
import { MAIN_PLACE_ID } from "./types.ts";

export const MAX_DINING_RECORDS = 50;
/** The most meals one day can hold, so a stuck button can't fill the data file. */
export const MAX_MEAL_LOGS_PER_DAY = 12;

export interface CoachData {
  version: 1;
  profile: Profile | null;
  plans: Record<string, DayPlan>;
  checkIns: Record<string, CheckIn>;
  /** Shopping lists by start date, with the items the user has ticked off. */
  shoppingLists: Record<string, ShoppingList>;
  /** The current Travel mode trip, kept apart from the home profile. Null when at home. */
  trip: Trip | null;
  /** Ended trips, oldest first. */
  pastTrips: Trip[];
  /** Saved Going Out to Eat recommendations, oldest first. */
  diningRecords: DiningRecord[];
  /** Days at the profile's other places, oldest first, never overlapping. */
  stays: Stay[];
  /** Gym-or-home choices by date, from today on. A day with none is as its location is set. */
  trainingChoices: Record<string, TrainingChoice>;
  /**
   * Plans dropped only because the day's gym-or-home choice changed, by date. Where the workout
   * happens doesn't touch the diet, so the rebuild keeps their meals while they still fit.
   */
  choiceReplaced: Record<string, DayPlan>;
  /** Meals the user ate and approved, by date, in the order they were logged. */
  mealLogs: Record<string, LoggedMeal[]>;
  /** First-run setup saved page by page, until the last page makes it the profile. */
  profileDraft: ProfileDraft | null;
}

/** A profile that passed validation during setup, and the page to resume on. */
export interface ProfileDraft {
  profile: Profile;
  step: number;
}

export const emptyCoachData = (): CoachData => ({
  version: 1,
  profile: null,
  plans: {},
  checkIns: {},
  shoppingLists: {},
  trip: null,
  pastTrips: [],
  diningRecords: [],
  stays: [],
  trainingChoices: {},
  choiceReplaced: {},
  mealLogs: {},
  profileDraft: null,
});

/** What can be read from a store or a snapshot of one. A new way to save doesn't belong here. */
export type StoreReads = Pick<
  Store,
  | "profile"
  | "profileDraft"
  | "stays"
  | "activeTrip"
  | "trainingChoice"
  | "plan"
  | "plans"
  | "checkIn"
  | "checkIns"
  | "checkInsUpTo"
  | "mealLogs"
>;

/** Stops a save to a file whose data was moved before the save got its turn. */
class DataMoved extends Error {}

/**
 * The profile, plans and check-ins, kept in one JSON file (data/coach.json by default).
 * Every call reads the file again, so the server and the `plan` command can both use it. Code that
 * needs many answers at one moment takes a `snapshot`, which reads it once.
 * Saves take turns and appear all at once, so neither loses the other's and a crash never leaves
 * half a file. ":memory:" keeps none.
 */
export class Store {
  private readonly file: string | null;
  /** The data of a store without a file. Frozen, since every read shares it. */
  private memory = deepFreeze(emptyCoachData());

  private readonly movedTo: (() => string | null) | null;

  /** `movedTo` names the folder the data is in now, if it has been moved since. */
  constructor(dataDir: string, movedTo: (() => string | null) | null = null) {
    this.movedTo = movedTo;
    this.file = dataDir === ":memory:" ? null : path.join(dataDir, "coach.json");
    if (this.file) loadCoachData(this.file); // Fail now, not on first use, if the file is broken.
  }

  private get data(): CoachData {
    if (!this.file) return this.memory;
    const file = this.currentFile(this.file);
    const data = loadCoachData(file);
    // Moved between looking up the file and reading it, when it would seem to hold nothing.
    return this.currentFile(file) === file ? data : this.data;
  }

  private currentFile(file: string): string {
    const folder = this.movedTo?.();
    return folder ? path.join(folder, "coach.json") : file;
  }

  private update(change: (data: CoachData) => void): void {
    if (this.file) {
      const file = this.currentFile(this.file);
      try {
        updateJsonFile(file, () => {
          // Looked up again now that nobody else can save, so moved data isn't started anew here.
          if (this.currentFile(file) !== file) throw new DataMoved();
          const data = loadCoachData(file);
          change(data);
          return data;
        });
      } catch (error) {
        if (!(error instanceof DataMoved)) throw error;
        this.update(change);
      }
      return;
    }
    const data = structuredClone(this.memory);
    change(data);
    // Another copy, so what the caller passed in or gets back isn't frozen with it.
    this.memory = deepFreeze(structuredClone(data));
  }

  /**
   * Everything saved as it is now, from one read of the file, for code that looks up many things
   * and answers right away. It never sees a later change, so don't keep it: take a new one each
   * time. Changing what it returns throws. A trip that ended before `today` is ended first, as in
   * `activeTrip`.
   */
  snapshot(today: string): StoreReads {
    let data = this.data;
    if (data.trip?.active && tripIsOver(data.trip, today)) {
      this.activeTrip(today);
      data = this.data;
    }
    const copy = new Store(":memory:");
    copy.memory = deepFreeze(data);
    return copy;
  }

  get profile(): Profile | null {
    return this.data.profile;
  }

  /**
   * Saves the profile. Stays at places it no longer lists are removed; with `today`, plans for
   * later days made for a place the user is no longer at are dropped, to be rebuilt.
   */
  saveProfile(profile: Profile, today?: string): void {
    this.update((data) => {
      data.profile = profile;
      data.profileDraft = null;
      const known = new Set(placeList(profile).map((place) => place.id));
      data.stays = data.stays.filter((stay) => known.has(stay.placeId));
      if (today) dropPlansForOtherPlaces(data, today);
    });
  }

  get profileDraft(): ProfileDraft | null {
    return this.data.profileDraft;
  }

  saveProfileDraft(draft: ProfileDraft): void {
    this.update((data) => {
      data.profileDraft = draft;
    });
  }

  /** Days at the profile's other places, oldest first. Any other day is at the main place. */
  get stays(): Stay[] {
    return this.data.stays;
  }

  /**
   * Puts the user at a place for a range of days. Plans for days after `today` that were made for
   * another place are dropped, so they are rebuilt; today's plan is kept, to rebuild by hand.
   */
  setStay(stay: Stay, today: string): Stay[] {
    let stays: Stay[] = [];
    this.update((data) => {
      data.stays = stays = withStay(data.stays, stay, today);
      dropPlansForOtherPlaces(data, today);
    });
    return stays;
  }

  /** Going to the gym or staying home on `date`, or null when the day has no choice. */
  trainingChoice(date: string): TrainingChoice | null {
    return this.data.trainingChoices[date] ?? null;
  }

  /**
   * Sets or clears the gym-or-home choice for a day, and forgets choices for days before `today`.
   * Plans for days after `today` made for another choice are dropped, so they are rebuilt; today's
   * plan is kept, to rebuild by hand, as when the location changes. A dropped plan is remembered
   * until its day is planned again, so the rebuild changes the workout and keeps the meals.
   */
  setTrainingChoice({ date, choice }: TrainingChoiceDay, today: string): void {
    this.update((data) => {
      const kept = Object.entries(data.trainingChoices).filter(([day]) => day >= today);
      data.trainingChoices = Object.fromEntries(kept);
      if (choice) data.trainingChoices[date] = choice;
      else delete data.trainingChoices[date];
      const replaced = Object.entries(data.choiceReplaced).filter(([day]) => day >= today);
      data.choiceReplaced = Object.fromEntries(replaced);
      dropPlans(data, (plan) => {
        const drop =
          plan.date > today &&
          !plan.travel &&
          (plan.trainingChoice ?? null) !== (data.trainingChoices[plan.date] ?? null);
        if (drop) data.choiceReplaced[plan.date] = plan;
        return drop;
      });
    });
  }

  /**
   * The plan whose meals a new plan for `date` keeps, because only the gym-or-home choice has
   * changed since it was made: the day's plan when it was made for another choice, else the one
   * that choice dropped. Null when there is none. The caller checks it still fits the day.
   */
  choiceReplacedPlan(date: string): DayPlan | null {
    const plan = this.data.plans[date];
    if (plan) {
      const choice = this.data.trainingChoices[date] ?? null;
      return !plan.travel && (plan.trainingChoice ?? null) !== choice ? plan : null;
    }
    return this.data.choiceReplaced[date] ?? null;
  }

  plan(date: string): DayPlan | null {
    return this.data.plans[date] ?? null;
  }

  savePlan(plan: DayPlan): void {
    this.update((data) => {
      data.plans[plan.date] = plan;
      delete data.choiceReplaced[plan.date];
    });
  }

  /** Plans from `from` to `to`, inclusive, oldest first. */
  plans(from: string, to: string): DayPlan[] {
    return Object.values(this.data.plans)
      .filter((p) => p.date >= from && p.date <= to)
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  /**
   * The main meals and workouts of the `days` days before `date`, oldest first. Only days that
   * have a plan appear. Each store holds one user's data, so the history is per user.
   */
  history(date: string, days: number): HistoryDay[] {
    return this.plans(addDays(date, -days), addDays(date, -1)).map((p) => ({
      date: p.date,
      mainMeals: p.meals.meals.filter((m) => !/snack/i.test(m.slot)).map((m) => m.title),
      workout:
        p.workout.rest || !p.workout.exercises.length
          ? null
          : {
              title: p.workout.title,
              sessionType: p.workout.sessionType,
              exercises: p.workout.exercises.map((e) => e.name),
            },
    }));
  }

  /** The shopping list that starts on `startDate`, or null when none was made. */
  shoppingList(startDate: string): ShoppingList | null {
    return this.data.shoppingLists[startDate] ?? null;
  }

  /** The list made last among those that cover any day from `from` to `to`, or null. */
  newestShoppingList(from: string, to: string): ShoppingList | null {
    return Object.values(this.data.shoppingLists)
      .filter((list) => list.startDate <= to && list.endDate >= from)
      .reduce<ShoppingList | null>(
        (newest, list) => (newest && newest.createdAt >= list.createdAt ? newest : list),
        null,
      );
  }

  saveShoppingList(list: ShoppingList): void {
    this.update((data) => {
      data.shoppingLists[list.startDate] = list;
    });
  }

  /** Ticks or unticks one item and keeps it. Returns the list, or null when item or list is unknown. */
  setShoppingItemChecked(startDate: string, key: string, checked: boolean): ShoppingList | null {
    let result: ShoppingList | null = null;
    this.update((data) => {
      const list = data.shoppingLists[startDate];
      const item = list?.items.find((i) => i.key === key);
      if (!list || !item) return;
      item.checked = checked;
      result = list;
    });
    return result;
  }

  /**
   * The active trip on `today`, or null when at home. A trip found past its last day is ended
   * here, and its plans for days after the trip are dropped so they are rebuilt from home.
   */
  activeTrip(today: string): Trip | null {
    const trip = this.data.trip;
    if (!trip?.active) return null;
    if (!tripIsOver(trip, today)) return trip;
    // Travel plans from today on are dropped; earlier days stay as history.
    this.finishTrip(addDays(today, -1));
    return null;
  }

  /**
   * The trip a plan for `date` uses, checked on `today`. The trip is ended or kept by `today`
   * as in `activeTrip`, so building ahead never ends it early; a date after its last day is
   * planned at home even while the trip is still on.
   */
  tripOn(date: string, today: string): Trip | null {
    const trip = this.activeTrip(today);
    return trip && !tripIsOver(trip, date) ? trip : null;
  }

  /** Ended trips, oldest first. */
  get pastTrips(): Trip[] {
    return this.data.pastTrips;
  }

  /**
   * Starts a trip. Plans already made for days after `today` were made for home, so they are
   * dropped and rebuilt for the trip. Today's plan is kept. The profile is not touched.
   */
  startTrip(trip: Trip, today: string): Trip {
    this.update((data) => {
      if (data.trip) archive(data, data.trip);
      data.trip = trip;
      dropPlans(data, (p) => p.date > today && !p.travel);
    });
    return trip;
  }

  /**
   * Ends the active trip. Travel plans for days after `today` are dropped so they are rebuilt
   * with the home settings. Returns the ended trip, or null when there was none.
   */
  endTrip(today: string): Trip | null {
    return this.finishTrip(today);
  }

  private finishTrip(after: string): Trip | null {
    let ended: Trip | null = null;
    this.update((data) => {
      if (!data.trip) return;
      ended = archive(data, data.trip);
      data.trip = null;
      dropPlans(data, (p) => p.date > after && Boolean(p.travel));
    });
    return ended;
  }

  /**
   * Merges partial reports: null removes that answer, and one left out stays as it was. A supplied
   * workout list replaces that day's list, including [].
   */
  saveCheckIn(update: CheckInUpdate): CheckIn {
    let merged: CheckIn = { date: update.date };
    this.update((data) => {
      const answers = { ...data.checkIns[update.date], ...update };
      merged = Object.fromEntries(
        Object.entries(answers).filter(([, value]) => value !== null),
      ) as unknown as CheckIn;
      data.checkIns[update.date] = merged;
    });
    return merged;
  }

  /**
   * Every day before `date` with a plan, a check-in or a logged meal, oldest first. Unlike the
   * dashboard's history, it goes back as far as the data does.
   */
  daysBefore(date: string): PastDaySummary[] {
    const { plans, checkIns, mealLogs } = this.data;
    const saved = new Set([plans, checkIns, mealLogs].flatMap((byDate) => Object.keys(byDate)));
    return [...saved]
      .filter((day) => day < date)
      .sort()
      .map((day) => ({
        date: day,
        title: plans[day]?.workout.title ?? null,
        status: checkIns[day]?.workout ?? null,
      }));
  }

  checkIn(date: string): CheckIn | null {
    return this.data.checkIns[date] ?? null;
  }

  /** Check-ins from `from` to `to`, inclusive, oldest first. */
  checkIns(from: string, to: string): CheckIn[] {
    return Object.values(this.data.checkIns)
      .filter((c) => c.date >= from && c.date <= to)
      .sort((a, b) => a.date.localeCompare(b.date));
  }

  /** Every check-in up to `date`, inclusive, however old, oldest first. */
  checkInsUpTo(date: string): CheckIn[] {
    return this.checkIns("", date);
  }

  /** The meals logged on `date`, in the order they were logged. */
  mealLogs(date: string): LoggedMeal[] {
    return [...(this.data.mealLogs[date] ?? [])];
  }

  /** Meals logged from `from` to `to`, inclusive, oldest day first. */
  mealLogsBetween(from: string, to: string): LoggedMeal[] {
    return Object.entries(this.data.mealLogs)
      .filter(([date]) => date >= from && date <= to)
      .sort(([a], [b]) => a.localeCompare(b))
      .flatMap(([, logs]) => logs);
  }

  /**
   * Logs an approved meal on its date. A day holds at most MAX_MEAL_LOGS_PER_DAY. A meal whose id
   * is already logged that day was sent again, so it's saved over the first copy, in its place.
   */
  saveMealLog(meal: LoggedMeal): LoggedMeal {
    let saved = meal;
    this.update((data) => {
      const day = data.mealLogs[meal.date] ?? [];
      const first = day.find((m) => m.id === meal.id);
      if (first) {
        const again = { ...meal, createdAt: first.createdAt };
        saved = again;
        data.mealLogs[meal.date] = day.map((m) => (m.id === meal.id ? again : m));
        return;
      }
      if (day.length >= MAX_MEAL_LOGS_PER_DAY) {
        throw new ValidationError([`A day can hold at most ${MAX_MEAL_LOGS_PER_DAY} logged meals`]);
      }
      data.mealLogs[meal.date] = [...day, meal];
    });
    return saved;
  }

  /**
   * Puts a changed meal in place of the logged one with its id on its date, keeping its place in
   * the day. Returns false when there was no such meal.
   */
  replaceMealLog(meal: LoggedMeal): boolean {
    let found = false;
    this.update((data) => {
      const day = data.mealLogs[meal.date] ?? [];
      found = day.some((m) => m.id === meal.id);
      if (found) data.mealLogs[meal.date] = day.map((m) => (m.id === meal.id ? meal : m));
    });
    return found;
  }

  /** Removes one logged meal. Returns false when there was no such meal. */
  deleteMealLog(date: string, id: string): boolean {
    let found = false;
    this.update((data) => {
      const day = data.mealLogs[date] ?? [];
      const kept = day.filter((meal) => meal.id !== id);
      found = kept.length < day.length;
      if (kept.length) data.mealLogs[date] = kept;
      else delete data.mealLogs[date];
    });
    return found;
  }

  /** Saved Going Out to Eat recommendations, oldest first. */
  get diningRecords(): DiningRecord[] {
    return [...this.data.diningRecords];
  }

  /** Saves a Going Out to Eat record under this user's store, keeping the newest MAX_DINING_RECORDS. */
  saveDiningRecord(record: DiningRecord): DiningRecord {
    this.update((data) => {
      data.diningRecords = [...data.diningRecords, record].slice(-MAX_DINING_RECORDS);
    });
    return record;
  }
}

/** Freezes plain JSON data all the way down, so changing it throws instead of going unnoticed. */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

function archive(data: CoachData, trip: Trip): Trip {
  const ended: Trip = { ...trip, active: false, endedAt: trip.endedAt ?? new Date().toISOString() };
  data.pastTrips = [...data.pastTrips.filter((t) => t.id !== trip.id), ended].slice(
    -MAX_PAST_TRIPS,
  );
  return ended;
}

/** Drops plans after `today` made for a place other than the one the user is now at that day. */
function dropPlansForOtherPlaces(data: CoachData, today: string): void {
  const profile = data.profile;
  if (!profile) return;
  dropPlans(
    data,
    (plan) =>
      plan.date > today &&
      !plan.travel &&
      (plan.place?.id ?? MAIN_PLACE_ID) !== placeIdOn(profile, data.stays, plan.date),
  );
}

function dropPlans(data: CoachData, drop: (plan: DayPlan) => boolean): void {
  for (const [date, plan] of Object.entries(data.plans)) {
    if (drop(plan)) delete data.plans[date];
  }
}

export function loadCoachData(file: string): CoachData {
  return readJsonFile(file, emptyCoachData, (raw) => ({
    ...emptyCoachData(),
    ...raw,
    profile: raw.profile ? withProfileDefaults(raw.profile) : null,
    plans: entriesIn(file, raw, "plans"),
    checkIns: entriesIn(file, raw, "checkIns"),
    shoppingLists: entriesIn(file, raw, "shoppingLists"),
    trip: raw.trip ?? null,
    pastTrips: raw.pastTrips ?? [],
    diningRecords: raw.diningRecords ?? [],
    stays: raw.stays ?? [],
    trainingChoices: entriesIn(file, raw, "trainingChoices"),
    choiceReplaced: entriesIn(file, raw, "choiceReplaced"),
    mealLogs: entriesIn(file, raw, "mealLogs"),
    profileDraft: raw.profileDraft
      ? { ...raw.profileDraft, profile: withProfileDefaults(raw.profileDraft.profile) }
      : null,
    version: 1,
  }));
}

export { DataFileError };

const isObject = (value: unknown): boolean =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * The object of entries under `key`, such as plans by date, or an empty one when an older file has
 * none. Anything else is refused: entries added to a list would be lost on the next save.
 */
export function entriesIn<T, K extends keyof T & string>(
  file: string,
  raw: Partial<T>,
  key: K,
): NonNullable<T[K]> {
  const value: unknown = raw[key] ?? {};
  if (!isObject(value)) {
    throw new DataFileError(
      file,
      `has something other than an object under "${key}". Fix or move it, then try again.`,
    );
  }
  return value as NonNullable<T[K]>;
}

export function readJsonFile<T>(
  file: string,
  fallback: () => T,
  merge?: (parsed: Partial<T>) => T,
): T {
  let text: string;
  try {
    text = whenFree(() => readFileSync(file, "utf8"), READ_PATIENCE_MS);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === "ENOENT") return fallback();
    throw new DataFileError(file, `can't be read (${code ?? "unknown error"}).`);
  }
  try {
    const parsed = JSON.parse(text) as Partial<T>;
    if (!isObject(parsed)) {
      throw new DataFileError(file, "doesn't hold an object. Fix or move it, then try again.");
    }
    return merge ? merge(parsed) : ({ ...fallback(), ...parsed } as T);
  } catch (error) {
    if (error instanceof DataFileError) throw error;
    throw new DataFileError(file, "is not valid JSON. Fix or move it, then try again.");
  }
}

/** Saves what `next` returns. It reads the file's current data itself, so no save is lost. */
export function updateJsonFile(file: string, next: () => unknown): void {
  replaceFile(file, () => JSON.stringify(next(), null, 2));
}
