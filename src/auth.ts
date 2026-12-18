import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import path from "node:path";
import { ValidationError } from "./profile.ts";
import { loadCoachData, readJsonFile, Store, writeJsonAtomic } from "./store.ts";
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
const DUMMY_SALT = "00000000000000000000000000000000";

const emptyAuth = (): AuthData => ({ version: 1, users: {}, sessions: {} });

export class AuthError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "AuthError";
    this.status = status;
  }
}

export interface AuthStoreOptions {
  now?: () => number;
  sessionTtlMs?: number;
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${derived}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [salt, hashHex] = stored.split(":");
  if (!salt || !hashHex) return false;
  const expected = Buffer.from(hashHex, "hex");
  const actual = scryptSync(password, salt, 64);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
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
  private memory: AuthData = emptyAuth();
  private readonly memoryStores = new Map<string, Store>();

  constructor(dataDir: string, options: AuthStoreOptions = {}) {
    this.dataDir = dataDir;
    this.file = dataDir === ":memory:" ? null : path.join(dataDir, "auth.json");
    this.now = options.now ?? Date.now;
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS;
    if (this.file) this.load();
  }

  get sessionMaxAgeSeconds(): number {
    return Math.floor(this.sessionTtlMs / 1000);
  }

  private load(): AuthData {
    if (!this.file) return this.memory;
    return readJsonFile(this.file, emptyAuth, (raw) => ({
      ...emptyAuth(),
      ...raw,
      version: 1,
      users: raw.users ?? {},
      sessions: raw.sessions ?? {},
    }));
  }

  private update<T>(change: (data: AuthData) => T): T {
    const data = this.load();
    const result = change(data);
    if (this.file) writeJsonAtomic(this.file, data);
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

  register(
    rawUsername: unknown,
    rawPassword: unknown,
    options: { previousToken?: string } = {},
  ): { user: PublicUser; token: string } {
    const { username, password } = parseCredentials(rawUsername, rawPassword, true);
    const key = username.toLowerCase();
    const legacyFile = this.file ? path.join(this.dataDir, "coach.json") : null;
    let removeLegacy = false;

    const result = this.update((data) => {
      const taken = Object.values(data.users).some((u) => u.username.toLowerCase() === key);
      if (taken) throw new AuthError(409, "Username is already taken");

      const id = randomUUID();
      if (Object.keys(data.users).length === 0 && legacyFile && existsSync(legacyFile)) {
        const legacy = loadCoachData(legacyFile);
        if (
          legacy.profile !== null ||
          Object.keys(legacy.plans).length > 0 ||
          Object.keys(legacy.checkIns).length > 0 ||
          legacy.diningRecords.length > 0
        ) {
          writeJsonAtomic(path.join(this.dataDir, "users", id, "coach.json"), legacy);
        }
        removeLegacy = true;
      }

      const account: UserAccount = {
        id,
        username,
        passwordHash: hashPassword(password),
        createdAt: new Date(this.now()).toISOString(),
      };
      data.users[id] = account;
      const token = this.createSession(data, id, options.previousToken);
      return { user: toPublicUser(account), token };
    });

    if (removeLegacy && legacyFile) {
      rmSync(legacyFile, { force: true });
    }
    return result;
  }

  login(
    rawUsername: unknown,
    rawPassword: unknown,
    options: { previousToken?: string } = {},
  ): { user: PublicUser; token: string } {
    const { username, password } = parseCredentials(rawUsername, rawPassword, false);
    const key = username.toLowerCase();
    return this.update((data) => {
      const account = Object.values(data.users).find((u) => u.username.toLowerCase() === key);
      if (!account?.passwordHash) {
        scryptSync(password, DUMMY_SALT, 64);
        throw new AuthError(401, "Invalid username or password");
      }
      if (!verifyPassword(password, account.passwordHash)) {
        throw new AuthError(401, "Invalid username or password");
      }
      const token = this.createSession(data, account.id, options.previousToken);
      return { user: toPublicUser(account), token };
    });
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
    const key = username.trim().toLowerCase();
    if (!key) return null;
    const account = Object.values(this.load().users).find((u) => u.username.toLowerCase() === key);
    return account ? toPublicUser(account) : null;
  }

  listUsers(): PublicUser[] {
    return Object.values(this.load().users)
      .map(toPublicUser)
      .sort((a, b) => a.username.localeCompare(b.username));
  }

  /** Returns the unmigrated single-user coach.json store if it still exists on disk. */
  legacyStore(): Store | null {
    if (this.dataDir === ":memory:") return null;
    if (!existsSync(path.join(this.dataDir, "coach.json"))) return null;
    return new Store(this.dataDir);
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
    return new Store(path.join(this.dataDir, "users", userId));
  }
}
