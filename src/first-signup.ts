import { createHash } from "node:crypto";
import type { CoachData } from "./store.ts";

// The first account takes over the data from before there were accounts. This works out what the
// old file still holds that the account doesn't, however long after the sign-up that is.

/** Marks of what the account has already been given, by item. They hold nothing of the data. */
export type Brought = Record<string, string>;

/** The parts of the data kept by date, where each date is an item of its own. */
const BY_DATE = new Set<string>([
  "plans",
  "checkIns",
  "shoppingLists",
  "trainingChoices",
  "choiceReplaced",
  "mealLogs",
] satisfies (keyof CoachData)[]);

interface Item {
  section: string;
  date: string | null;
  value: unknown;
}

type Sections = Record<string, unknown>;

const isEmpty = (value: unknown) =>
  value === null ||
  value === undefined ||
  (typeof value === "object" && Object.keys(value).length === 0);

/** The same for equal values, whatever order their fields were saved in. */
function markOf(value: unknown): string {
  const text = JSON.stringify(value, (_key, part: unknown) =>
    part !== null && typeof part === "object" && !Array.isArray(part)
      ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : 1)))
      : part,
  );
  return createHash("sha256").update(text).digest("base64url");
}

/** Everything the data holds. What is empty isn't listed, so it never replaces anything. */
function itemsOf(data: CoachData): Map<string, Item> {
  const items = new Map<string, Item>();
  for (const [section, value] of Object.entries(data)) {
    if (section === "version" || isEmpty(value)) continue;
    if (!BY_DATE.has(section)) items.set(section, { section, date: null, value });
    else {
      for (const [date, entry] of Object.entries(value as Sections)) {
        if (!isEmpty(entry)) items.set(`${section}/${date}`, { section, date, value: entry });
      }
    }
  }
  return items;
}

export function marksOf(data: CoachData): Brought {
  return Object.fromEntries([...itemsOf(data)].map(([key, { value }]) => [key, markOf(value)]));
}

/** True when the account has gone past this item, so leaving it out loses nothing. */
function isOutdated({ section, date, value }: Item, own: unknown, account: CoachData): boolean {
  if (date !== null && (section === "plans" || section === "choiceReplaced")) {
    // A day's plan is made anew all the time, and the account's is the one in use.
    return own !== undefined || (section === "choiceReplaced" && date in account.plans);
  }
  // Setup is over once there is a profile.
  if (section === "profileDraft") return account.profile !== null;
  if (section === "trip") {
    const { id } = value as { id?: unknown };
    return account.pastTrips.some((trip) => trip.id === id);
  }
  if (!Array.isArray(value) || !Array.isArray(own)) return false;
  const has = new Set(own.map(markOf));
  return value.every((entry) => has.has(markOf(entry)));
}

/**
 * Adds what is new in the old data to the account's. `brought` has the marks of what the account
 * was given before, or is null when that isn't known. What the person has changed or removed in
 * their account since then stays that way.
 *
 * `complete` is false when both hold something different and it can't be told that the old one is
 * out of date. The account's is kept, and the old file must be too.
 */
export function bringOver(
  old: CoachData,
  account: CoachData,
  brought: Brought | null,
): { data: CoachData; changed: boolean; complete: boolean; brought: Brought } {
  const data = structuredClone(account);
  const own = itemsOf(account);
  const marks: Brought = {};
  let changed = false;
  let complete = true;
  for (const [key, item] of itemsOf(old)) {
    const mark = markOf(item.value);
    const given = brought?.[key];
    const ownValue = own.get(key)?.value;
    const ownMark = ownValue === undefined ? undefined : markOf(ownValue);
    if (mark !== given && mark !== ownMark && !isOutdated(item, ownValue, account)) {
      if (ownMark !== undefined && ownMark !== given) {
        // Without a mark, it is looked at again next time.
        complete = false;
        continue;
      }
      const sections = data as unknown as Sections;
      if (item.date === null) sections[item.section] = item.value;
      else (sections[item.section] as Sections)[item.date] = item.value;
      changed = true;
    }
    marks[key] = mark;
  }
  return { data, changed, complete, brought: marks };
}
