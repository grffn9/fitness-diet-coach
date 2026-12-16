import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { withProfileDefaults } from "./profile.ts";
import { addDays } from "./training.ts";
import type { CheckIn, DayPlan, HistoryDay, Profile, ShoppingList } from "./types.ts";

export interface CoachData {
  version: 1;
  profile: Profile | null;
  plans: Record<string, DayPlan>;
  checkIns: Record<string, CheckIn>;
  /** Shopping lists by start date, with the items the user has ticked off. */
  shoppingLists: Record<string, ShoppingList>;
}

export const emptyCoachData = (): CoachData => ({
  version: 1,
  profile: null,
  plans: {},
  checkIns: {},
  shoppingLists: {},
});

/**
 * The profile, plans and check-ins, kept in one JSON file (data/coach.json by default).
 * Every call reads the file again, so the server and the `plan` command can both use it.
 * Writes go to a temp file first, so a crash never leaves half a file. ":memory:" keeps none.
 */
export class Store {
  private readonly file: string | null;
  private memory = emptyCoachData();

  constructor(dataDir: string) {
    this.file = dataDir === ":memory:" ? null : path.join(dataDir, "coach.json");
    if (this.file) loadCoachData(this.file); // Fail now, not on first use, if the file is broken.
  }

  private get data(): CoachData {
    return this.file ? loadCoachData(this.file) : this.memory;
  }

  private update(change: (data: CoachData) => void): void {
    const data = this.data;
    change(data);
    if (!this.file) return;
    writeJsonAtomic(this.file, data);
  }

  get profile(): Profile | null {
    return this.data.profile;
  }

  saveProfile(profile: Profile): void {
    this.update((data) => {
      data.profile = profile;
    });
  }

  plan(date: string): DayPlan | null {
    return this.data.plans[date] ?? null;
  }

  savePlan(plan: DayPlan): void {
    this.update((data) => {
      data.plans[plan.date] = plan;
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

  saveCheckIn(checkIn: CheckIn): CheckIn {
    let merged = checkIn;
    this.update((data) => {
      merged = { ...data.checkIns[checkIn.date], ...checkIn };
      data.checkIns[checkIn.date] = merged;
    });
    return merged;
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
}

export function loadCoachData(file: string): CoachData {
  return readJsonFile(file, emptyCoachData, (raw) => ({
    ...emptyCoachData(),
    ...raw,
    profile: raw.profile ? withProfileDefaults(raw.profile) : null,
    plans: raw.plans ?? {},
    checkIns: raw.checkIns ?? {},
    shoppingLists: raw.shoppingLists ?? {},
    version: 1,
  }));
}

export function readJsonFile<T>(
  file: string,
  fallback: () => T,
  merge?: (parsed: Partial<T>) => T,
): T {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback();
    throw error;
  }
  try {
    const parsed = JSON.parse(text) as Partial<T>;
    return merge ? merge(parsed) : ({ ...fallback(), ...parsed } as T);
  } catch {
    throw new Error(`${file} is not valid JSON. Fix or move it, then start again.`);
  }
}

export function writeJsonAtomic(file: string, data: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(data, null, 2));
  renameSync(temp, file);
}
