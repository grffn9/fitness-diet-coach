import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

/** A save takes milliseconds, so a lock that hasn't changed for this long was left by a crash. */
const ABANDONED_MS = 2000;
/** The longest a save waits for its turn, whatever the others do. */
const GIVE_UP_MS = 5000;
/** How long a save waits for a file that's open elsewhere. Shorter than ABANDONED_MS. */
const SAVE_PATIENCE_MS = 1000;
/** The same for a read. Kept short, since a file that can never be read waits this long each time. */
export const READ_PATIENCE_MS = 200;
const RETRY_MS = 5;

/**
 * A data file that is there but can't be used. The message names the file, and so the account, for
 * whoever runs the server: it goes to the log, never to a page. It holds nothing from the file.
 */
export class DataFileError extends Error {
  constructor(file: string, problem: string) {
    super(`${file} ${problem}`);
    this.name = "DataFileError";
  }
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

const sleeper = new Int32Array(new SharedArrayBuffer(4));

/**
 * Waits a moment without letting other code run, and returns how long that counts for. A computer
 * that was asleep or very busy held up the other process too, so a long pause counts as a short one.
 */
function pause(): number {
  const start = performance.now();
  Atomics.wait(sleeper, 0, 0, RETRY_MS);
  return Math.min(performance.now() - start, 10 * RETRY_MS);
}

/**
 * Does something with a file, trying again while Windows refuses because another process has it
 * open. Other systems allow that, so there the first answer stands.
 */
export function whenFree<T>(action: () => T, patienceMs: number): T {
  for (let waited = 0; ; waited += pause()) {
    try {
      return action();
    } catch (error) {
      const inUse = ["EPERM", "EACCES", "EBUSY"].includes(codeOf(error) ?? "");
      if (process.platform !== "win32" || !inUse || waited >= patienceMs) throw error;
    }
  }
}

/**
 * Replaces a file with what `contents` returns, all at once, while no other process can. What
 * `contents` reads from the file is therefore the latest, and nobody's save is lost.
 *
 * The lock is a folder next to the file, holding one file named for whoever has it. The new
 * contents are written to that file, and moving it into place both saves them and gives up the
 * lock. So a process that stalls until another takes the lock from it has nothing left to move:
 * its save fails instead of undoing the other's.
 */
export function replaceFile(file: string, contents: () => string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const folder = `${file}.lock`;
  const mine = path.join(folder, randomUUID());
  waitForLock(file, folder, mine);
  try {
    const text = contents();
    try {
      // "r+" never creates the file, which by now could be in someone else's lock.
      writeFileSync(mine, text, { flag: "r+" });
      whenFree(() => renameSync(mine, file), SAVE_PATIENCE_MS);
    } catch (error) {
      if (codeOf(error) !== "ENOENT") throw error;
      throw new DataFileError(file, "wasn't saved: it took so long that another save went first.");
    }
  } finally {
    unlock(folder, mine);
  }
}

/**
 * Deletes a file once `before` has returned, while no other process can save to it. If `before`
 * throws, the file stays. A process that saves to the file has to check, inside its own turn, that
 * the file is still the one to use, or it would make it again.
 */
export function removeFile(file: string, before: () => void): void {
  const folder = `${file}.lock`;
  const mine = path.join(folder, randomUUID());
  waitForLock(file, folder, mine);
  try {
    before();
    whenFree(() => rmSync(file, { force: true }), SAVE_PATIENCE_MS);
  } finally {
    unlock(folder, mine);
  }
}

function waitForLock(file: string, folder: string, mine: string): void {
  let holders: string[] = [];
  let unchanged = 0;
  for (let waited = 0; !takeLock(folder, mine);) {
    const now = listLock(folder);
    if (now.join() !== holders.join()) unchanged = 0;
    holders = now;
    if (unchanged >= ABANDONED_MS) {
      // By name, so a lock someone else has taken since is left alone.
      for (const name of holders) removeAbandoned(file, path.join(folder, name));
      removeIfEmpty(folder);
      unchanged = 0;
      continue;
    }
    if (waited >= GIVE_UP_MS) {
      throw new DataFileError(file, "wasn't saved: other programs kept it in use.");
    }
    const ms = pause();
    waited += ms;
    unchanged += ms;
  }
}

/** Takes the lock if it's free. Never waits for whoever has it. */
function takeLock(folder: string, mine: string): boolean {
  try {
    whenFree(() => mkdirSync(folder), SAVE_PATIENCE_MS);
  } catch (error) {
    if (codeOf(error) === "EEXIST") return false;
    throw error;
  }
  let taken = false;
  try {
    whenFree(() => writeFileSync(mine, "", { flag: "wx" }), SAVE_PATIENCE_MS);
    // After a stall right here, the folder can be one that someone else has made since. Of two
    // that both write their name before looking, at least the later one sees the other.
    taken = listLock(folder).join() === path.basename(mine);
  } catch (error) {
    // The empty folder was taken for an abandoned one and removed.
    if (codeOf(error) !== "ENOENT") throw error;
  } finally {
    if (!taken) unlock(folder, mine);
  }
  return taken;
}

function listLock(folder: string): string[] {
  try {
    return whenFree(() => readdirSync(folder), READ_PATIENCE_MS).sort();
  } catch (error) {
    if (codeOf(error) === "ENOENT") return [];
    throw error;
  }
}

function removeAbandoned(file: string, holder: string): void {
  try {
    whenFree(() => rmSync(holder, { force: true }), SAVE_PATIENCE_MS);
  } catch (error) {
    const why = codeOf(error) ?? "unknown error";
    throw new DataFileError(file, `wasn't saved: ${holder} is in the way (${why}). Remove it.`);
  }
}

/** Lets go of the lock. By now the save has succeeded or failed, and this doesn't change that. */
function unlock(folder: string, mine: string): void {
  try {
    whenFree(() => rmSync(mine, { force: true }), READ_PATIENCE_MS);
  } catch {
    // It counts as abandoned in a moment.
  }
  removeIfEmpty(folder);
}

function removeIfEmpty(folder: string): void {
  try {
    whenFree(() => rmdirSync(folder), READ_PATIENCE_MS);
  } catch {
    // Someone else has taken the lock, or already removed it.
  }
}
