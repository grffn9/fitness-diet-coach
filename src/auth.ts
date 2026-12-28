import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { DataFileError, READ_PATIENCE_MS, removeFile, whenFree } from "./data-file.ts";
import { bringOver, type Brought, marksOf } from "./first-signup.ts";
import { ValidationError } from "./profile.ts";
import { SignInLimiter, SignUpLimiter } from "./sign-in-limits.ts";
import {
  type CoachData,
  entriesIn,
  loadCoachData,
  readJsonFile,
  Store,
  updateJsonFile,
} from "./store.ts";
import type { PublicUser, UserAccount } from "./types.ts";

interface SessionRecord {
  tokenHash: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
}

interface AuthData {
  version: 1;
  users: Record<string, UserAccount>;
  sessions: Record<string, SessionRecord>;
}

const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const USERNAME_RE = /^[a-zA-Z0-9._-]+$/;
const KEY_BYTES = 64;
/** Checked for an unknown username, so refusing one takes as long as a wrong password. */
const DUMMY_HASH = `${"0".repeat(32)}:${"0".repeat(KEY_BYTES * 2)}`;
/** Hashing shares Node's four worker threads with file reads, so it never takes them all. */
const MAX_HASHES_AT_ONCE = 2;

const emptyAuth = (): AuthData => ({ version: 1, users: {}, sessions: {} });

export class AuthError extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number | undefined;

  constructor(status: number, message: string, retryAfterSeconds?: number) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

function refuseLimited(waitMs: number, tooMany: string): void {
  if (waitMs <= 0) return;
  const minutes = Math.ceil(waitMs / 60_000);
  throw new AuthError(
    429,
    `Too many ${tooMany}. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`,
    Math.ceil(waitMs / 1000),
  );
}

export interface AuthStoreOptions {
  now?: () => number;
  sessionTtlMs?: number;
  /** For whoever runs the server. Gets nothing private. */
  log?: (message: string) => void;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

const scryptAsync = promisify<string, string, number, Buffer>(scrypt);
let hashing = 0;
const waitingToHash: (() => void)[] = [];

async function deriveKey(password: string, salt: string): Promise<Buffer> {
  if (hashing < MAX_HASHES_AT_ONCE) hashing++;
  else await new Promise<void>((resolve) => waitingToHash.push(resolve));
  try {
    return await scryptAsync(password, salt, KEY_BYTES);
  } finally {
    // The next in line takes over this one's place, so the count stays the same.
    const next = waitingToHash.shift();
    if (next) next();
    else hashing--;
  }
}

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const derived = await deriveKey(password, salt);
  return `${salt}:${derived.toString("hex")}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [salt, hashHex] = stored.split(":");
  if (!salt || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = await deriveKey(password, salt);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function accountNamed(data: AuthData, username: string): UserAccount | undefined {
  const key = username.toLowerCase();
  return Object.values(data.users).find((u) => u.username.toLowerCase() === key);
}

function refuseTaken(data: AuthData, username: string): void {
  if (accountNamed(data, username)) throw new AuthError(409, "Username is already taken");
}

function toPublicUser(user: UserAccount): PublicUser {
  return { id: user.id, username: user.username };
}

function parseCredentials(
  rawUsername: unknown,
  rawPassword: unknown,
  requirePasswordLength: boolean,
): { username: string; password: string } {
  const problems: string[] = [];
  const username = typeof rawUsername === "string" ? rawUsername.trim() : "";
  if (username.length < 2 || username.length > 64 || !USERNAME_RE.test(username)) {
    problems.push("Username must be 2–64 characters using letters, numbers, '.', '_' or '-'");
  }
  const password = typeof rawPassword === "string" ? rawPassword : "";
  if (!password) {
    problems.push("Password is required");
  } else if (requirePasswordLength && (password.length < 8 || password.length > 200)) {
    problems.push("Password must be 8–200 characters");
  }
  if (problems.length) throw new ValidationError(problems);
  return { username, password };
}

/**
 * Multi-user account registry, cookie sessions, and isolated per-user Stores.
 * Persists credentials and hashed session tokens in <dataDir>/auth.json, and each user's
 * profile, plans, and check-ins in <dataDir>/users/<userId>/coach.json (or in memory).
 */
export class AuthStore {
  private readonly dataDir: string;
  private readonly file: string | null;
  private readonly now: () => number;
  private readonly sessionTtlMs: number;
  private readonly log: (message: string) => void;
  private readonly signInLimiter: SignInLimiter;
  private readonly signUpLimiter: SignUpLimiter;
  private memory: AuthData = emptyAuth();
  private readonly memoryStores = new Map<string, Store>();

  constructor(dataDir: string, options: AuthStoreOptions = {}) {
    this.dataDir = dataDir;
    this.file = dataDir === ":memory:" ? null : path.join(dataDir, "auth.json");
    this.now = options.now ?? Date.now;
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    this.log = options.log ?? ((message) => console.log(message));
    this.signInLimiter = new SignInLimiter({ now: this.now });
    this.signUpLimiter = new SignUpLimiter({ now: this.now });
    if (this.file) this.load();
  }

  get sessionMaxAgeSeconds(): number {
    return Math.floor(this.sessionTtlMs / 1000);
  }

  private load(): AuthData {
    if (!this.file) return this.memory;
    const file = this.file;
    return readJsonFile(file, emptyAuth, (raw) => ({
      ...emptyAuth(),
      ...raw,
      version: 1,
      users: entriesIn(file, raw, "users"),
      sessions: entriesIn(file, raw, "sessions"),
    }));
  }

  private update<T>(change: (data: AuthData) => T): T {
    if (!this.file) return change(this.memory);
    let result!: T;
    updateJsonFile(this.file, () => {
      const data = this.load();
      result = change(data);
      return data;
    });
    return result;
  }

  private pruneExpired(data: AuthData, nowMs: number): boolean {
    let changed = false;
    for (const [tokenHash, session] of Object.entries(data.sessions)) {
      if (
        !Number.isFinite(Date.parse(session.expiresAt)) ||
        Date.parse(session.expiresAt) <= nowMs
      ) {
        delete data.sessions[tokenHash];
        changed = true;
      }
    }
    return changed;
  }

  private createSession(data: AuthData, userId: string, previousToken?: string): string {
    const nowMs = this.now();
    this.pruneExpired(data, nowMs);
    if (previousToken) delete data.sessions[hashToken(previousToken)];
    const token = randomBytes(32).toString("hex");
    const tokenHash = hashToken(token);
    data.sessions[tokenHash] = {
      tokenHash,
      userId,
      createdAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + this.sessionTtlMs).toISOString(),
    };
    return token;
  }

  /** Sign-ups without an `address` are limited together, as if they came from one place. */
  async register(
    rawUsername: unknown,
    rawPassword: unknown,
    options: { previousToken?: string; address?: string } = {},
  ): Promise<{ user: PublicUser; token: string }> {
    const { username, password } = parseCredentials(rawUsername, rawPassword, true);
    refuseTaken(this.load(), username);
    // Counted before hashing, which is the work a flood of sign-ups would pile up.
    refuseLimited(this.signUpLimiter.start(options.address ?? "unknown"), "sign-ups");
    const passwordHash = await hashPassword(password);
    // Nothing below waits, so two sign-ups at once can't overwrite each other or share a name.
    const legacyFile = this.file ? path.join(this.dataDir, "coach.json") : null;

    const id = randomUUID();
    let copying = false;

    const signUp = (data: AuthData) => {
      refuseTaken(data, username);

      let adopted: CoachData | null = null;
      if (Object.keys(data.users).length === 0 && legacyFile && existsSync(legacyFile)) {
        const legacy = loadCoachData(legacyFile);
        copying = true;
        updateJsonFile(path.join(this.userFolder(id), "coach.json"), () => legacy);
        adopted = legacy;
      }

      const account: UserAccount = {
        id,
        username,
        passwordHash,
        createdAt: new Date(this.now()).toISOString(),
        ...(adopted ? { adoptedSingleUserData: true } : {}),
      };
      data.users[id] = account;
      const token = this.createSession(data, id, options.previousToken);
      return { user: toPublicUser(account), token, adopted };
    };

    let saved: ReturnType<typeof signUp>;
    try {
      saved = this.update(signUp);
    } catch (error) {
      if (copying && legacyFile) this.removeCopy(legacyFile, id);
      throw error;
    }
    const { user, token, adopted } = saved;
    if (adopted) this.finishFirstSignUp(marksOf(adopted));
    return { user, token };
  }

  /**
   * Deletes the single-user file once the account that took over its data is saved. From then on
   * the store of `legacyStore` saves to the account, but a plan could still reach the old file
   * between the copy and that moment, so what is new there is brought over first.
   *
   * It never throws, because the account works without this. The file then stays, and the next
   * start or sign-in to that account tries again. `copied` marks what the sign-up just copied.
   */
  finishFirstSignUp(copied?: Brought): void {
    if (!this.file) return;
    const legacyFile = path.join(this.dataDir, "coach.json");
    try {
      const id = this.adopter()?.id;
      if (!id) return;
      if (existsSync(legacyFile)) this.removeAdopted(legacyFile, id, copied);
      // A file put here later is another one, so what was brought over from this one is forgotten.
      this.rememberBrought(id, undefined);
    } catch (error) {
      if (!existsSync(legacyFile)) return;
      const why =
        error instanceof DataFileError
          ? error.message
          : ((error as NodeJS.ErrnoException).code ?? "unknown error");
      this.log(
        `the move of ${legacyFile} to the first account isn't finished (${why}). ` +
          "The next start or sign-in to that account tries again.",
      );
    }
  }

  private removeAdopted(legacyFile: string, id: string, copied?: Brought): void {
    let brought = copied;
    try {
      removeFile(legacyFile, () => {
        if (!existsSync(legacyFile)) return;
        const old = loadCoachData(legacyFile);
        const file = path.join(this.userFolder(id), "coach.json");
        // Once the account's file is gone, nothing in the old one counts as brought over.
        const before = existsSync(file)
          ? (copied ?? this.load().users[id]?.broughtFromSingleUser ?? null)
          : null;
        let result = bringOver(old, loadCoachData(file), before);
        if (result.changed) {
          updateJsonFile(file, () => {
            result = bringOver(old, loadCoachData(file), before);
            return result.data;
          });
        }
        brought = result.brought;
        if (!result.complete) {
          throw new DataFileError(
            legacyFile,
            "holds something that differs from the account. Remove it if it isn't needed.",
          );
        }
      });
    } catch (error) {
      if (brought) this.rememberBrought(id, brought);
      throw error;
    }
  }

  /** Keeps, or without `brought` forgets, what the account got from a file that is still there. */
  private rememberBrought(id: string, brought: Brought | undefined): void {
    const saved = this.load().users[id]?.broughtFromSingleUser;
    if (JSON.stringify(saved) === JSON.stringify(brought)) return;
    this.update((data) => {
      const account = data.users[id];
      if (!account) return;
      if (brought) account.broughtFromSingleUser = brought;
      else delete account.broughtFromSingleUser;
    });
  }

  /**
   * Removes the copy a failed sign-up made of the single-user data. It stays unless the account is
   * known not to have been saved and the old file can still be read, so the data is never lost.
   */
  private removeCopy(legacyFile: string, id: string): void {
    try {
      if (this.load().users[id]) return;
      loadCoachData(legacyFile);
      // Checked after reading, since a missing file reads as empty data.
      if (!existsSync(legacyFile)) return;
      const folder = this.userFolder(id);
      whenFree(() => rmSync(folder, { recursive: true, force: true }), READ_PATIENCE_MS);
    } catch {
      // The copy stays. What made the sign-up fail is the error to report.
    }
  }

  private userFolder(id: string): string {
    return path.join(this.dataDir, "users", id);
  }

  /** Attempts without an `address` are limited together, as if they came from one place. */
  async login(
    rawUsername: unknown,
    rawPassword: unknown,
    options: { previousToken?: string; address?: string } = {},
  ): Promise<{ user: PublicUser; token: string }> {
    const { username, password } = parseCredentials(rawUsername, rawPassword, false);
    const key = username.toLowerCase();
    const address = options.address ?? "unknown";
    const account = accountNamed(this.load(), username);

    refuseLimited(this.signInLimiter.start(address, key), "failed sign-ins");
    const matches = await verifyPassword(password, account?.passwordHash ?? DUMMY_HASH);
    if (!account?.passwordHash || !matches) {
      throw new AuthError(401, "Invalid username or password");
    }
    this.signInLimiter.succeed(address, key);

    const signedIn = this.update((data) => {
      const token = this.createSession(data, account.id, options.previousToken);
      return { user: toPublicUser(account), token };
    });
    if (account.adoptedSingleUserData) this.finishFirstSignUp();
    return signedIn;
  }

  /**
   * The account of someone Cloudflare Access verified, created on their first visit. The email is
   * the username, which `register` can't create because it refuses "@". Unlike `register`, this
   * never adopts a leftover single-user coach.json: the first visitor may not be its owner.
   */
  accountForEmail(email: string): PublicUser {
    const existing = this.findUser(email);
    if (existing) return existing;
    return this.update((data) => {
      const added = accountNamed(data, email);
      if (added) return toPublicUser(added);
      const account: UserAccount = {
        id: randomUUID(),
        username: email,
        passwordHash: null,
        createdAt: new Date(this.now()).toISOString(),
      };
      data.users[account.id] = account;
      return toPublicUser(account);
    });
  }

  authenticate(token: string | undefined): PublicUser | null {
    if (!token) return null;
    const tokenHash = hashToken(token);
    const nowMs = this.now();
    const data = this.load();
    const session = data.sessions[tokenHash];
    if (!session) return null;
    if (!Number.isFinite(Date.parse(session.expiresAt)) || Date.parse(session.expiresAt) <= nowMs) {
      this.update((current) => {
        this.pruneExpired(current, this.now());
      });
      return null;
    }
    const account = data.users[session.userId];
    return account ? toPublicUser(account) : null;
  }

  logout(token: string | undefined): void {
    if (!token) return;
    const tokenHash = hashToken(token);
    this.update((data) => {
      delete data.sessions[tokenHash];
      this.pruneExpired(data, this.now());
    });
  }

  findUser(username: string): PublicUser | null {
    const account = accountNamed(this.load(), username.trim());
    return account ? toPublicUser(account) : null;
  }

  listUsers(): PublicUser[] {
    return Object.values(this.load().users)
      .map(toPublicUser)
      .sort((a, b) => a.username.localeCompare(b.username));
  }

  /**
   * Returns the unmigrated single-user coach.json store if it still exists on disk. If the first
   * sign-up moves its data meanwhile, the store goes on with the data in that account.
   */
  legacyStore(): Store | null {
    if (this.dataDir === ":memory:") return null;
    if (!existsSync(path.join(this.dataDir, "coach.json"))) return null;
    // Opened first, so a broken file is reported even while auth.json can't be read either.
    const store = new Store(this.dataDir, () => this.adoptedFolder());
    return this.adoptedFolder() ? null : store;
  }

  /** The folder of the account that took over the single-user data, or null while none has. */
  private adoptedFolder(): string | null {
    const account = this.adopter();
    return account ? this.userFolder(account.id) : null;
  }

  private adopter(): UserAccount | undefined {
    return Object.values(this.load().users).find((user) => user.adoptedSingleUserData);
  }

  storeFor(userId: string): Store {
    const data = this.load();
    if (!data.users[userId]) {
      throw new AuthError(401, "Unknown user");
    }
    if (this.dataDir === ":memory:") {
      let store = this.memoryStores.get(userId);
      if (!store) {
        store = new Store(":memory:");
        this.memoryStores.set(userId, store);
      }
      return store;
    }
    return new Store(this.userFolder(userId));
  }
}
