import { readFile } from "node:fs/promises";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isIP } from "node:net";
import path from "node:path";
import { BackendError } from "model-backends";
import { ACCESS_HEADER, ACCESS_LOGOUT_PATH, AccessDenied, type AccessVerifier } from "./access.ts";
import type { Asker } from "./agents.ts";
import { AiError, errorForLog } from "./ai-errors.ts";
import { type AiProfiles, ProfileUnreachableError } from "./ai-profiles.ts";
import { ImageBackendUnavailableError, type App } from "./app.ts";
import { AuthError, type AuthStore } from "./auth.ts";
import {
  computeDiningContext,
  InvalidMenuImageError,
  parseDiningRequest,
  recommendDining,
  TripRequiredError,
} from "./dining.ts";
import {
  dayIntake,
  estimateMeal,
  InvalidMealPhotoError,
  MealNotFoundError,
  MealTextRequiredError,
  parseLoggedMeal,
  parseMealEdit,
  parseMealEstimateRequest,
} from "./meal-log.ts";
import { currentStays, parseStay, parseTrainingChoice, placeIdOn, placeList } from "./places.ts";
import {
  currentPlan,
  dayTargets,
  nextScheduledPlan,
  planDue,
  Planner,
  SettingsChangedError,
  targetDate,
} from "./planner.ts";
import {
  calendarDateProblem,
  isCalendarDate,
  parseCheckIn,
  parseProfile,
  ValidationError,
} from "./profile.ts";
import {
  acceptRebalance,
  discardRebalance,
  proposeRebalance,
  RebalanceError,
  rebalanceOffer,
} from "./rebalance.ts";
import {
  buildShoppingList,
  DEFAULT_SHOPPING_DAYS,
  MAX_SHOPPING_DAYS,
  withCurrentLabels,
} from "./shopping.ts";
import {
  acceptPantryMeal,
  discardPantryMeal,
  parseMealRef,
  parseOwnMeal,
  parsePantryRequest,
  proposePantryMeal,
  SwapError,
  swapOwnMeal,
  undoSwap,
} from "./swap.ts";
import { DataFileError, type Store } from "./store.ts";
import { EQUIPMENT_LABELS, FOOD_SOURCE_INFO, MAX_TRIP_DAYS, parseTrip } from "./travel.ts";
import {
  EQUIPMENT,
  FOOD_SOURCES,
  type Profile,
  type PublicUser,
  type ShoppingList,
} from "./types.ts";
import {
  addDays,
  extraSessionKeys,
  isoDate,
  needsClearance,
  needsClearanceForVigorous,
} from "./training.ts";

const MAX_BODY_BYTES = 256 * 1024;
/** Room for a 4 MB photo sent as base64, for menu and meal photos. */
const MAX_IMAGE_BODY_BYTES = 8 * 1024 * 1024;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const SESSION_COOKIE = "fdc_session";
export const DEFAULT_MOBILE_ORIGINS = [
  "capacitor://localhost",
  "ionic://localhost",
  "https://localhost",
  "http://localhost",
] as const;
const STATIC_FILES: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/fonts/archivo-latin.woff2": ["fonts/archivo-latin.woff2", "font/woff2"],
  "/manifest.webmanifest": ["manifest.webmanifest", "application/manifest+json; charset=utf-8"],
  "/icon.svg": ["icon.svg", "image/svg+xml"],
  "/icon-192.png": ["icon-192.png", "image/png"],
  "/icon-512.png": ["icon-512.png", "image/png"],
};
const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; manifest-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

class HttpError extends Error {
  readonly status: number;
  /** True when the person can put it right in their AI profile, so the page links there. */
  readonly inProfile: boolean;

  constructor(status: number, message: string, inProfile = false) {
    super(message);
    this.status = status;
    this.inProfile = inProfile;
  }
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

export function normalizeOrigin(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (!parsed.host || parsed.username || parsed.password) return null;
    if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
    if (parsed.search || parsed.hash) return null;
    return `${parsed.protocol}//${parsed.host}`.toLowerCase();
  } catch {
    return null;
  }
}

export function parseAllowedOrigins(raw?: string): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) return [...DEFAULT_MOBILE_ORIGINS];
  if (trimmed.toLowerCase() === "none") return [];
  const merged = new Set<string>(DEFAULT_MOBILE_ORIGINS);
  for (const part of trimmed.split(",")) {
    const normalized = normalizeOrigin(part);
    if (normalized) merged.add(normalized);
  }
  return [...merged];
}

/**
 * Blocks DNS rebinding and cross-site requests: this server holds medical notes and spends quota.
 * On loopback bindings, only loopback Host headers are allowed; on non-loopback bindings
 * (e.g. 0.0.0.0 behind session auth), any valid Host is allowed while enforcing same-origin
 * or configured mobile/Capacitor origins.
 */
export function isAllowedRequest(
  host?: string,
  origin?: string,
  allowRemote = false,
  allowedOrigins: Iterable<string> = DEFAULT_MOBILE_ORIGINS,
  requestOrigin = normalizeOrigin(`http://${host}`),
): boolean {
  if (!host || /[\s/@]/.test(host)) return false;
  if (!allowRemote && !LOOPBACK.has(host.replace(/:\d+$/, "").toLowerCase())) return false;
  if (!origin) return true;
  const normalizedOrigin = normalizeOrigin(origin);
  if (!normalizedOrigin) return false;
  if (normalizedOrigin === requestOrigin) return true;
  const allowed = allowedOrigins instanceof Set ? allowedOrigins : new Set(allowedOrigins);
  return allowed.has(normalizedOrigin);
}

function corsHeadersFor(
  originHeader: string | undefined,
  requestOrigin: string | null,
  allowedOrigins: Set<string>,
): Record<string, string> {
  if (!originHeader) return {};
  const normalized = normalizeOrigin(originHeader);
  if (!normalized || normalized === requestOrigin || !allowedOrigins.has(normalized)) return {};
  return {
    "access-control-allow-origin": originHeader,
    "access-control-allow-credentials": "true",
    vary: "Origin",
  };
}

function readBearerToken(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

function readAuthToken(req: IncomingMessage): string | undefined {
  return readBearerToken(req) ?? readCookie(req, SESSION_COOKIE);
}

function readCookie(req: IncomingMessage, name: string): string | undefined {
  const header = req.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === name) {
      try {
        return decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** `secure` is false on plain HTTP, such as a LAN address, where browsers drop Secure cookies. */
function sessionCookieHeader(token: string, maxAgeSeconds: number, secure: boolean): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

async function readJson(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<unknown> {
  if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, "Request is too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Body must be JSON");
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...SECURITY_HEADERS,
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

/** Refuses a request Cloudflare Access didn't vouch for: JSON for the API, a sentence for people. */
function sendAccessDenied(res: ServerResponse, api: boolean): void {
  const error = "You can't open this app. Ask the person who runs it to add your email.";
  if (api) return sendJson(res, 403, { error });
  res.writeHead(403, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    ...SECURITY_HEADERS,
  });
  res.end(error);
}

/** The date a request sent as `field`, refused unless it's on the calendar. */
function requestDate(value: unknown, field = "date"): string {
  if (!isCalendarDate(value)) throw new HttpError(400, calendarDateProblem(field));
  return value;
}

/** Whether a plan request leaves the meals for the person to choose ("ask") or has them written. */
function asksForMeals(value: unknown): boolean {
  if (value === undefined || value === "write") return false;
  if (value !== "ask") throw new HttpError(400, 'meals must be "ask" or "write"');
  return true;
}

export interface ServerDeps {
  app: Pick<App, "status"> &
    Partial<Pick<App, "hasImageBackend" | "forPerson" | "personalProviders">>;
  store?: Store;
  planner?: Planner;
  auth?: AuthStore;
  /**
   * Set when the app runs behind Cloudflare Access. Every request but the health check then needs
   * a valid token, whose email picks the account. Passwords, sessions and CORS are off.
   */
  access?: AccessVerifier;
  /** Where people's own AI keys come from. Needs `access`, because it trusts the app's emails. */
  profiles?: AiProfiles;
  asker?: Asker;
  planners?: Map<string, Planner>;
  host?: string;
  allowedOrigins?: readonly string[];
  /**
   * Counts sign-ups and failed sign-ins by the last X-Forwarded-For address, not the connection's.
   * Only safe when every request comes through a proxy that sets it, since anyone else can make
   * one up.
   */
  trustProxy?: boolean;
  publicDir: string;
  now?: () => Date;
  log?: (message: string) => void;
}

export interface DashboardDeps {
  store: Store;
  planner: Planner;
  now?: () => Date;
}

/** What the dashboard shows: profile, today's and the next plan, history and derived numbers. */
export function dashboardState(deps: DashboardDeps) {
  const { planner } = deps;
  const now = (deps.now ?? (() => new Date()))();
  const today = isoDate(now);
  // One read of the data file for all of it: each lookup on the store itself reads it again.
  const store = deps.store.snapshot(today);
  const profile = store.profile;
  const trip = store.activeTrip(today);
  if (!profile) return { profile: null, today, trip, draft: store.profileDraft };
  const next = targetDate(profile, now);
  const tomorrow = addDays(today, 1);
  const from = addDays(today, -profile.historyDays);
  const checkIns = store.checkIns(from, today);
  const plans = store.plans(from, today);
  const {
    medical: flags,
    split,
    training,
    targets: todayTargets,
    trend,
  } = dayTargets(store, profile, today);
  const { targets: tomorrowTargets } = dayTargets(store, profile, tomorrow);
  const stays = currentStays(store.stays, today);
  return {
    profile,
    trip,
    today,
    tomorrow,
    next,
    plans: {
      [today]: currentPlan(store.plan(today), store, profile, today),
      [tomorrow]: currentPlan(store.plan(tomorrow), store, profile, today),
    },
    planning: [today, tomorrow].filter((d) => planner.isPlanning(d)),
    // The day the scheduler next builds a plan, skipping runs whose day already has one.
    nextAutoPlan: nextScheduledPlan(profile, store, now),
    split,
    medicalFlags: flags,
    needsClearance: needsClearance(profile, flags) || needsClearanceForVigorous(profile),
    readiness: training.readiness,
    targets: next === today ? todayTargets : tomorrowTargets,
    targetsByDate: { [today]: todayTargets, [tomorrow]: tomorrowTargets },
    trend,
    intake: {
      [today]: dayIntake(today, store.plan(today), store.mealLogs(today)),
      [tomorrow]: dayIntake(tomorrow, store.plan(tomorrow), store.mealLogs(tomorrow)),
    },
    // Today's meals still to come, once a logged meal hasn't been rebalanced for yet.
    rebalance: planner.isPlanning(today) ? null : rebalanceOffer(store, now),
    places: placeList(profile),
    stays,
    placeByDate: {
      [today]: placeIdOn(profile, stays, today),
      [tomorrow]: placeIdOn(profile, stays, tomorrow),
    },
    // Going to the gym or staying home each day; "either" plans as the day's location is set.
    trainingChoiceByDate: {
      [today]: store.trainingChoice(today) ?? "either",
      [tomorrow]: store.trainingChoice(tomorrow) ?? "either",
    },
    checkIns,
    history: plans.map((p) => {
      const logs = store.mealLogs(p.date);
      const checkIn = store.checkIn(p.date);
      const extras = p.workout.extraSessions ?? [];
      const keys = extraSessionKeys(extras);
      return {
        date: p.date,
        title: p.workout.title,
        sessionType: p.workout.sessionType,
        meals: p.meals.meals.map((m) => m.title),
        status: checkIn?.workout ?? null,
        // Each extra session's report, by key; only on days that have extra sessions.
        ...(extras.length
          ? {
              extraSessions: extras.map((s, i) => {
                const report = checkIn?.extraSessions?.find((r) => r.key === keys[i]);
                return {
                  title: s.title,
                  status: report?.status ?? null,
                  ...(report?.rpe !== undefined ? { rpe: report.rpe } : {}),
                  // Only that there was pain: what the user wrote about it can be medical detail.
                  ...(report?.pain?.trim() ? { pain: true } : {}),
                };
              }),
            }
          : {}),
        // What the day added up to with logged meals in place of the planned ones they replaced.
        eaten: logs.length ? dayIntake(p.date, p, logs).totals : null,
      };
    }),
  };
}

/** What was saved for one day: its plan, check-in and meals. Null when nothing was. */
function dayRecord(store: Store, profile: Profile, date: string, today: string) {
  const plan = currentPlan(store.plan(date), store, profile, today);
  const checkIn = store.checkIn(date);
  const logs = store.mealLogs(date);
  if (!plan && !checkIn && !logs.length) return null;
  return { date, plan, checkIn, intake: dayIntake(date, plan, logs) };
}

/**
 * A day's readiness from logged sleep and external workouts, with the session and the
 * calorie and macro targets the planner would use for it.
 */
export function readinessState(store: Store, date: string) {
  const profile = store.profile;
  if (!profile) return null;
  const { training, targets } = dayTargets(store, profile, date);
  return {
    date,
    readiness: training.readiness,
    sessionType: training.sessionType,
    recovery: training.recovery ?? null,
    rotationNote: training.rotationNote,
    targets,
  };
}

/** The Travel mode options and the user's current and past trips. */
export function travelState(store: Store, today: string) {
  return {
    trip: store.activeTrip(today),
    pastTrips: store.pastTrips,
    maxDays: MAX_TRIP_DAYS,
    equipment: EQUIPMENT.map((value) => ({ value, label: EQUIPMENT_LABELS[value] })),
    foodSources: FOOD_SOURCES.map((value) => ({
      value,
      label: FOOD_SOURCE_INFO[value].label,
      guidance: FOOD_SOURCE_INFO[value].guidance,
    })),
  };
}

/** The Going Out to Eat context (remaining macros, drinking limit, active trip, and past records). */
export function diningState(
  store: Store,
  app: Partial<Pick<App, "hasImageBackend">>,
  today: string,
) {
  const profile = store.profile;
  const trip = store.activeTrip(today);
  const imageCapable = app.hasImageBackend ? app.hasImageBackend() : null;
  if (!profile) {
    return {
      records: store.diningRecords.slice().reverse(),
      trip,
      imageCapable,
      targets: null,
      maxDrinksToday: 0,
      drinkingNote: "",
      todayPlanMeals: [],
      loggedToday: null,
    };
  }
  const ctx = computeDiningContext(profile, store, {
    date: today,
    eaten: {},
    remainingMacros: null,
    consumedSlots: [],
  });
  const intake = dayIntake(today, store.plan(today), store.mealLogs(today));
  return {
    records: store.diningRecords.slice().reverse(),
    trip,
    imageCapable,
    targets: ctx.targets,
    maxDrinksToday: ctx.maxDrinksToday,
    drinkingNote: ctx.drinkingNote,
    // A planned meal a logged meal replaced isn't offered as eaten: the logged one counts instead.
    todayPlanMeals: intake.planned
      .filter((m) => !m.replacedBy)
      .map((m) => ({
        slot: m.slot,
        title: m.title,
        calories: m.calories,
        proteinG: m.proteinG,
        carbsG: m.carbsG,
        fatG: m.fatG,
        alcoholDrinks: m.alcoholDrinks,
      })),
    loggedToday: intake.logged.length ? intake.loggedTotals : null,
  };
}

type AiDeps = Pick<ServerDeps, "app" | "asker" | "access" | "profiles">;

/** Whose AI answers one person, or why none does. */
type PersonAi =
  | { source: "own" | "server"; app: ServerDeps["app"]; asker: Asker }
  | { source: "none" | "unreachable"; refusal: HttpError };

const AI_NOT_LENT =
  "This server's AI isn't switched on for you. Ask the person who runs it to add you.";

function noAiInProfile(app: ServerDeps["app"]): string {
  const providers = new Intl.ListFormat("en", { type: "disjunction" }).format(
    app.personalProviders?.() ?? [],
  );
  return (
    "Your AI profile has no AI the coach can use. " +
    `Connect ${providers || "one"} there, and check that it's switched on for the coach.`
  );
}

/**
 * Finds the AI for one person: the keys in their own profile, else the server's if the owner lets
 * them use it. A profile that can't be read is neither, so an outage never spends the owner's
 * money. Without Access sign-in there are no profiles or list, and everyone uses the server's.
 */
async function aiFor(deps: AiDeps, user: PublicUser | null): Promise<PersonAi> {
  const { app, access, profiles } = deps;
  const server = { source: "server", app, asker: deps.asker! } as const;
  if (!access) return server;
  if (!user || !access.allows(user.username)) {
    return { source: "none", refusal: new HttpError(403, AI_NOT_LENT) };
  }
  if (profiles) {
    try {
      const own = app.forPerson?.(user.id, await profiles.keysFor(user.username));
      if (own) return { source: "own", app: own, asker: own };
    } catch (error) {
      if (!(error instanceof ProfileUnreachableError)) throw error;
      return { source: "unreachable", refusal: new HttpError(503, error.message) };
    }
  }
  if (access.mayUseAi(user.username)) return server;
  const why = profiles ? noAiInProfile(app) : AI_NOT_LENT;
  return { source: "none", refusal: new HttpError(403, why, Boolean(profiles)) };
}

/**
 * The AI for one person's requests. It looks again on every call, so no route can skip the check
 * and a planner kept for days never holds on to old keys.
 */
export function askerFor(deps: AiDeps, user: PublicUser): Asker {
  return {
    async *ask(prompt, options) {
      const ai = await aiFor(deps, user);
      if ("refusal" in ai) throw ai.refusal;
      yield* ai.asker.ask(prompt, options);
    },
  };
}

function getUserPlanner(
  planners: Map<string, Planner>,
  userId: string,
  store: Store,
  asker: Asker,
  now?: () => Date,
): Planner {
  let planner = planners.get(userId);
  if (!planner) {
    planner = new Planner(asker, store, now);
    planners.set(userId, planner);
  }
  return planner;
}

/** The address a request asks for, or null for one that can't be read, such as "//". */
function requestUrl(req: IncomingMessage): URL | null {
  try {
    return new URL(req.url ?? "/", "http://localhost");
  } catch {
    return null;
  }
}

function clientAddress(req: IncomingMessage, trustProxy: boolean): string | undefined {
  // The nearest proxy adds the address it saw to the end. The rest is whatever the client sent.
  const forwarded = trustProxy ? req.headers["x-forwarded-for"] : undefined;
  const last = forwarded?.toString().split(",").at(-1)?.trim();
  return last && isIP(last) ? last : req.socket.remoteAddress;
}

/** A file the server couldn't read or write. The text of such an error has the file's path. */
const isFileError = (error: unknown): boolean =>
  error instanceof DataFileError || (error instanceof Error && "path" in error);

const FILE_ERROR =
  "The server can't read or save the data it needs right now. Whoever runs it can check its log.";

/** How long a problem that keeps coming back stays out of the log once it's there. */
const REPEAT_LOG_MS = 60 * 60_000;

/** A log that leaves out a message it had within the last hour. */
function logWithoutRepeats(
  log: (message: string) => void,
  now: () => Date,
): (message: string) => void {
  const loggedAt = new Map<string, number>();
  return (message) => {
    const time = now().getTime();
    if (time - (loggedAt.get(message) ?? -Infinity) < REPEAT_LOG_MS) return;
    loggedAt.set(message, time);
    log(message);
  };
}

export function createServer(deps: ServerDeps): http.Server {
  const host = deps.host ?? "127.0.0.1";
  const allowRemote = !isLoopbackHost(host);
  if (allowRemote && !deps.auth) {
    throw new Error("Non-loopback host binding requires session authentication");
  }
  if (!deps.auth && (!deps.store || !deps.planner)) {
    throw new Error("createServer requires either auth or store+planner");
  }
  if (deps.access && !deps.auth) {
    throw new Error("Cloudflare Access sign-in requires an account store");
  }
  if (deps.profiles && !deps.access) {
    throw new Error("AI profiles require Cloudflare Access sign-in");
  }
  if (deps.auth && !deps.asker) {
    throw new Error("createServer with auth requires asker");
  }

  const log = deps.log ?? ((m: string) => console.log(m));
  // An open page asks for its data every minute, so a file that stays broken would fill the log.
  const logFileError = logWithoutRepeats(log, deps.now ?? (() => new Date()));
  const planners = deps.planners ?? new Map<string, Planner>();
  // Behind Access no other origin is allowed: the phone app can't get through it anyway, and
  // Access's cookie would sign in a request from any page on an allowed origin.
  const allowedOrigins = new Set(
    (deps.access ? [] : (deps.allowedOrigins ?? DEFAULT_MOBILE_ORIGINS))
      .map((o) => normalizeOrigin(o))
      .filter((o): o is string => Boolean(o)),
  );

  /** Who Access says each request is from. Only set once its token has been verified. */
  const accessEmails = new WeakMap<IncomingMessage, string>();

  const signedInUser = (req: IncomingMessage, auth: AuthStore): PublicUser | null => {
    if (!deps.access) return auth.authenticate(readAuthToken(req));
    const email = accessEmails.get(req);
    return email ? auth.accountForEmail(email) : null;
  };

  const requireUserContext = (req: IncomingMessage) => {
    if (!deps.auth) {
      return { user: null, store: deps.store!, planner: deps.planner! };
    }
    const user = signedInUser(req, deps.auth);
    if (!user) throw new HttpError(401, "Authentication required");
    const store = deps.auth.storeFor(user.id);
    const planner = getUserPlanner(planners, user.id, store, askerFor(deps, user), deps.now);
    return { user, store, planner };
  };

  /** A saved shopping list, labelled for the diet rules as they are now. */
  const shownList = (store: Store, list: ShoppingList) =>
    withCurrentLabels(list, store.profile, isoDate((deps.now ?? (() => new Date()))()), (date) =>
      store.plan(date),
    );

  return http.createServer(async (req, res) => {
    const { host, origin } = req.headers;
    // TLS may terminate at a reverse proxy in front of this HTTP listener.
    const forwarded = req.headers["x-forwarded-proto"];
    const https = typeof forwarded === "string" && forwarded.split(",")[0]?.trim() === "https";
    const requestOrigin = normalizeOrigin(`${https ? "https" : "http"}://${host}`);
    const cors = corsHeadersFor(origin, requestOrigin, allowedOrigins);
    try {
      const allowed = isAllowedRequest(host, origin, allowRemote, allowedOrigins, requestOrigin);
      const url = requestUrl(req);
      const route = `${req.method} ${url?.pathname}`;

      if (allowed && (route === "GET /health" || route === "GET /api/health")) {
        return sendJson(res, 200, { ok: true, status: "ok" }, cors);
      }
      // Nothing above this line may depend on who is asking, and everything below it needs a token,
      // refusals too: nothing but the health check is answered first.
      if (deps.access) {
        accessEmails.set(req, await deps.access.verify(req.headers[ACCESS_HEADER]));
      }
      if (!allowed) {
        throw new HttpError(
          403,
          allowRemote ? "Cross-origin request rejected" : "Only local requests are allowed",
        );
      }
      if (!url) throw new HttpError(400, "That address isn't valid");

      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          ...SECURITY_HEADERS,
          ...cors,
          ...(cors["access-control-allow-origin"]
            ? {
                "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
                "access-control-allow-headers": "Content-Type, Authorization",
                "access-control-max-age": "600",
              }
            : {}),
        });
        res.end();
        return;
      }

      const asset = STATIC_FILES[url.pathname];
      if (req.method === "GET" && asset) {
        const body = await readFile(path.join(deps.publicDir, asset[0]));
        res.writeHead(200, {
          "content-type": asset[1],
          // The font never changes under its name, and it's the one large file. The rest is never
          // stored: "no-cache" still lets Firefox restore an old page from its cache (a restored
          // tab, back and forward) next to a newer app.js, and start() fails on an element the old
          // page doesn't have.
          "cache-control":
            asset[1] === "font/woff2" ? "private, max-age=31536000, immutable" : "no-store",
          ...SECURITY_HEADERS,
          ...cors,
        });
        res.end(body);
        return;
      }

      if (deps.auth && route === "GET /api/auth/session") {
        const user = signedInUser(req, deps.auth);
        const session = { authenticated: Boolean(user), user };
        if (!deps.access) return sendJson(res, 200, session, cors);
        const ai = await aiFor(deps, user);
        const aiOff = "refusal" in ai;
        return sendJson(
          res,
          200,
          {
            ...session,
            logoutUrl: ACCESS_LOGOUT_PATH,
            aiOff,
            ...(aiOff ? { aiMessage: ai.refusal.message } : {}),
            ...(deps.profiles?.page ? { aiPage: deps.profiles.page } : {}),
          },
          cors,
        );
      }
      if (deps.auth && !deps.access) {
        const currentToken = readAuthToken(req);
        switch (route) {
          case "POST /api/auth/register": {
            const body = (await readJson(req)) as Record<string, unknown>;
            const { user, token } = await deps.auth.register(body?.username, body?.password, {
              previousToken: currentToken,
              address: clientAddress(req, deps.trustProxy ?? false),
            });
            return sendJson(
              res,
              201,
              { authenticated: true, user, token },
              {
                ...cors,
                "set-cookie": sessionCookieHeader(token, deps.auth.sessionMaxAgeSeconds, https),
              },
            );
          }
          case "POST /api/auth/login": {
            const body = (await readJson(req)) as Record<string, unknown>;
            const { user, token } = await deps.auth.login(body?.username, body?.password, {
              previousToken: currentToken,
              address: clientAddress(req, deps.trustProxy ?? false),
            });
            return sendJson(
              res,
              200,
              { authenticated: true, user, token },
              {
                ...cors,
                "set-cookie": sessionCookieHeader(token, deps.auth.sessionMaxAgeSeconds, https),
              },
            );
          }
          case "POST /api/auth/logout": {
            deps.auth.logout(currentToken);
            return sendJson(
              res,
              200,
              { ok: true, authenticated: false },
              { ...cors, "set-cookie": sessionCookieHeader("", 0, https) },
            );
          }
        }
      }

      switch (route) {
        case "GET /api/state": {
          const { user, store, planner } = requireUserContext(req);
          const state = dashboardState({ store, planner, now: deps.now });
          return sendJson(res, 200, user ? { ...state, authenticated: true, user } : state, cors);
        }
        case "GET /api/days": {
          const { store } = requireUserContext(req);
          if (!store.profile) throw new HttpError(409, "Fill in your profile first");
          const today = isoDate((deps.now ?? (() => new Date()))());
          return sendJson(res, 200, { days: store.daysBefore(today) }, cors);
        }
        case "GET /api/day": {
          const { store } = requireUserContext(req);
          const date = requestDate(url.searchParams.get("date"));
          const profile = store.profile;
          if (!profile) throw new HttpError(409, "Fill in your profile first");
          const today = isoDate((deps.now ?? (() => new Date()))());
          const day = dayRecord(store, profile, date, today);
          if (!day) throw new HttpError(404, "Nothing was saved for that day");
          return sendJson(res, 200, day, cors);
        }
        case "PUT /api/profile": {
          const { user, store, planner } = requireUserContext(req);
          const today = isoDate((deps.now ?? (() => new Date()))());
          store.saveProfile(parseProfile(await readJson(req)), today);
          const state = dashboardState({ store, planner, now: deps.now });
          return sendJson(res, 200, user ? { ...state, authenticated: true, user } : state, cors);
        }
        case "PUT /api/place": {
          const { user, store, planner } = requireUserContext(req);
          const profile = store.profile;
          if (!profile) throw new HttpError(409, "Fill in your profile first");
          const today = isoDate((deps.now ?? (() => new Date()))());
          store.setStay(parseStay(await readJson(req), profile, today), today);
          const state = dashboardState({ store, planner, now: deps.now });
          return sendJson(res, 200, user ? { ...state, authenticated: true, user } : state, cors);
        }
        case "PUT /api/training-choice": {
          const { user, store, planner } = requireUserContext(req);
          if (!store.profile) throw new HttpError(409, "Fill in your profile first");
          const today = isoDate((deps.now ?? (() => new Date()))());
          store.setTrainingChoice(parseTrainingChoice(await readJson(req), today), today);
          const state = dashboardState({ store, planner, now: deps.now });
          return sendJson(res, 200, user ? { ...state, authenticated: true, user } : state, cors);
        }
        case "PUT /api/profile/draft": {
          // First-run setup saves each page here; only PUT /api/profile makes it the profile.
          const { user, store, planner } = requireUserContext(req);
          if (store.profile) throw new HttpError(409, "Your profile is already set up");
          const body = (await readJson(req)) as { profile?: unknown; step?: unknown };
          const step = body?.step;
          if (typeof step !== "number" || !Number.isInteger(step) || step < 0 || step > 50) {
            throw new HttpError(400, "step must be a whole number from 0 to 50");
          }
          store.saveProfileDraft({ profile: parseProfile(body.profile), step });
          const state = dashboardState({ store, planner, now: deps.now });
          return sendJson(res, 200, user ? { ...state, authenticated: true, user } : state, cors);
        }
        case "POST /api/plan": {
          const { store, planner } = requireUserContext(req);
          const body = (await readJson(req)) as { date?: unknown; meals?: unknown };
          const date = requestDate(body?.date);
          const ask = asksForMeals(body?.meals);
          if (!store.profile) throw new HttpError(409, "Fill in your profile first");
          const plan = await planner.plan(date, (m) => log(m), { ask });
          return sendJson(res, 200, plan, cors);
        }
        case "POST /api/checkin": {
          const { store } = requireUserContext(req);
          const checkIn = store.saveCheckIn(
            parseCheckIn(await readJson(req), store.profile?.units),
          );
          return sendJson(res, 200, checkIn, cors);
        }
        case "GET /api/readiness": {
          const { store } = requireUserContext(req);
          const today = isoDate((deps.now ?? (() => new Date()))());
          const date = requestDate(url.searchParams.get("date") ?? today);
          const report = readinessState(store, date);
          if (!report) throw new HttpError(409, "Fill in your profile first");
          return sendJson(res, 200, report, cors);
        }
        case "GET /api/shopping-list": {
          const { store } = requireUserContext(req);
          const startDate = requestDate(url.searchParams.get("startDate"), "startDate");
          const list = store.shoppingList(startDate);
          return sendJson(res, 200, list && shownList(store, list), cors);
        }
        case "GET /api/shopping-list/current": {
          // The list to shop from: the newest that still covers today or the next planned day.
          const { store } = requireUserContext(req);
          const profile = store.profile;
          if (!profile) throw new HttpError(409, "Fill in your profile first");
          const now = (deps.now ?? (() => new Date()))();
          const list = store.newestShoppingList(isoDate(now), targetDate(profile, now));
          return sendJson(res, 200, list && shownList(store, list), cors);
        }
        case "POST /api/shopping-list":
        case "POST /api/shopping-list/generate": {
          const { store, planner } = requireUserContext(req);
          const profile = store.profile;
          if (!profile) throw new HttpError(409, "Fill in your profile first");
          const body = (await readJson(req)) as { startDate?: unknown; days?: unknown };
          const now = (deps.now ?? (() => new Date()))();
          const startDate = requestDate(
            body?.startDate === undefined ? targetDate(profile, now) : body.startDate,
            "startDate",
          );
          const days = body?.days === undefined ? DEFAULT_SHOPPING_DAYS : body.days;
          if (
            typeof days !== "number" ||
            !Number.isInteger(days) ||
            days < 1 ||
            days > MAX_SHOPPING_DAYS
          ) {
            throw new HttpError(400, `days must be a whole number from 1 to ${MAX_SHOPPING_DAYS}`);
          }
          const plans = await planner.planRange(startDate, days, (m) => log(m));
          const list = buildShoppingList(
            profile,
            plans,
            startDate,
            days,
            store.newestShoppingList(startDate, addDays(startDate, days - 1)),
            now,
          );
          store.saveShoppingList(list);
          return sendJson(res, 200, shownList(store, list), cors);
        }
        case "POST /api/shopping-list/update": {
          // The same list from its days' plans as they are now. Nothing is planned, so it asks no model.
          const { store } = requireUserContext(req);
          const profile = store.profile;
          if (!profile) throw new HttpError(409, "Fill in your profile first");
          const body = (await readJson(req)) as { startDate?: unknown };
          const startDate = requestDate(body?.startDate, "startDate");
          const saved = store.shoppingList(startDate);
          if (!saved) throw new HttpError(404, "No such shopping list");
          const now = (deps.now ?? (() => new Date()))();
          const plans = store.plans(startDate, saved.endDate);
          const list = buildShoppingList(profile, plans, startDate, saved.days, saved, now);
          store.saveShoppingList(list);
          return sendJson(res, 200, shownList(store, list), cors);
        }
        case "PUT /api/shopping-list/check": {
          const { store } = requireUserContext(req);
          const body = (await readJson(req)) as {
            startDate?: unknown;
            key?: unknown;
            checked?: unknown;
          };
          const startDate = requestDate(body?.startDate, "startDate");
          if (typeof body.key !== "string" || typeof body.checked !== "boolean") {
            throw new HttpError(400, "key must be text and checked true or false");
          }
          const list = store.setShoppingItemChecked(startDate, body.key, body.checked);
          if (!list) throw new HttpError(404, "No such shopping list item");
          return sendJson(res, 200, shownList(store, list), cors);
        }
        case "GET /api/travel": {
          const { store } = requireUserContext(req);
          const today = isoDate((deps.now ?? (() => new Date()))());
          return sendJson(res, 200, travelState(store, today), cors);
        }
        case "POST /api/travel":
        case "POST /api/trips": {
          const { store } = requireUserContext(req);
          const now = (deps.now ?? (() => new Date()))();
          const today = isoDate(now);
          const trip = parseTrip(await readJson(req), today, now);
          if (store.activeTrip(today)) {
            throw new HttpError(409, "A trip is already active. End it before starting another.");
          }
          store.startTrip(trip, today);
          return sendJson(res, 201, travelState(store, today), cors);
        }
        case "POST /api/travel/end":
        case "DELETE /api/travel": {
          const { store } = requireUserContext(req);
          const today = isoDate((deps.now ?? (() => new Date()))());
          if (!store.activeTrip(today)) throw new HttpError(409, "No trip is active");
          const ended = store.endTrip(today);
          return sendJson(res, 200, { ...travelState(store, today), ended }, cors);
        }
        case "POST /api/travel/plan": {
          const { store, planner } = requireUserContext(req);
          const profile = store.profile;
          if (!profile) throw new HttpError(409, "Fill in your profile first");
          const now = (deps.now ?? (() => new Date()))();
          if (!store.activeTrip(isoDate(now))) throw new HttpError(409, "No trip is active");
          const body = (await readJson(req)) as { date?: unknown; meals?: unknown };
          const ask = asksForMeals(body?.meals);
          const date = requestDate(body?.date === undefined ? targetDate(profile, now) : body.date);
          const plan = await planner.plan(date, (m) => log(m), { ask });
          return sendJson(res, 200, plan, cors);
        }
        case "GET /api/dining": {
          const { user, store } = requireUserContext(req);
          const today = isoDate((deps.now ?? (() => new Date()))());
          const ai = await aiFor(deps, user);
          // Someone without an AI in their profile isn't told what the server's can't read.
          const app = "app" in ai ? ai.app : deps.profiles ? {} : deps.app;
          return sendJson(res, 200, diningState(store, app, today), cors);
        }
        case "POST /api/dining": {
          const { store, planner } = requireUserContext(req);
          if (!store.profile) throw new HttpError(409, "Fill in your profile first");
          const now = (deps.now ?? (() => new Date()))();
          const today = isoDate(now);
          const parsed = parseDiningRequest(await readJson(req, MAX_IMAGE_BODY_BYTES), today);
          const record = await recommendDining(planner.asker, store, parsed, {
            now: () => now,
            progress: (m) => log(m),
          });
          return sendJson(res, 200, record, cors);
        }
        case "POST /api/meal-log/estimate": {
          // Estimates only: nothing is saved until the person approves it below.
          const { store, planner } = requireUserContext(req);
          if (!store.profile) throw new HttpError(409, "Fill in your profile first");
          const today = isoDate((deps.now ?? (() => new Date()))());
          const parsed = parseMealEstimateRequest(await readJson(req, MAX_IMAGE_BODY_BYTES), today);
          const estimate = await estimateMeal(planner.asker, store, parsed, {
            progress: (m) => log(m),
          });
          return sendJson(res, 200, estimate, cors);
        }
        case "POST /api/meal-log": {
          const { user, store, planner } = requireUserContext(req);
          if (!store.profile) throw new HttpError(409, "Fill in your profile first");
          const now = (deps.now ?? (() => new Date()))();
          const logged = store.saveMealLog(parseLoggedMeal(await readJson(req), isoDate(now), now));
          const state = dashboardState({ store, planner, now: deps.now });
          return sendJson(
            res,
            200,
            { ...state, ...(user ? { authenticated: true, user } : {}), logged },
            cors,
          );
        }
        case "PUT /api/meal-log": {
          // Changes the numbers of a meal already logged. No model is asked.
          const { user, store, planner } = requireUserContext(req);
          const date = requestDate(url.searchParams.get("date"));
          const id = url.searchParams.get("id") ?? "";
          // Read first: a meal looked up while the body is on its way could miss another edit.
          const body = await readJson(req);
          const saved = store.mealLogs(date).find((meal) => meal.id === id);
          if (!saved) throw new HttpError(404, "No such logged meal");
          const logged = parseMealEdit(body, saved);
          if (!store.replaceMealLog(logged)) throw new HttpError(404, "No such logged meal");
          const state = dashboardState({ store, planner, now: deps.now });
          return sendJson(
            res,
            200,
            { ...state, ...(user ? { authenticated: true, user } : {}), logged },
            cors,
          );
        }
        case "DELETE /api/meal-log": {
          const { user, store, planner } = requireUserContext(req);
          const date = requestDate(url.searchParams.get("date"));
          const id = url.searchParams.get("id") ?? "";
          if (!store.deleteMealLog(date, id)) throw new HttpError(404, "No such logged meal");
          const state = dashboardState({ store, planner, now: deps.now });
          return sendJson(res, 200, user ? { ...state, authenticated: true, user } : state, cors);
        }
        case "POST /api/meals/rebalance": {
          // A preview only: nothing changes until the person accepts it below.
          const { store, planner } = requireUserContext(req);
          if (!store.profile) throw new HttpError(409, "Fill in your profile first");
          const now = (deps.now ?? (() => new Date()))();
          if (planner.isPlanning(isoDate(now))) {
            throw new HttpError(409, "Today's plan is still being written. Try again in a moment.");
          }
          const proposal = await proposeRebalance(planner, store, now, {
            progress: (m) => log(m),
          });
          return sendJson(res, 200, proposal, cors);
        }
        case "POST /api/meals/rebalance/accept": {
          const { user, store, planner } = requireUserContext(req);
          const body = (await readJson(req)) as { id?: unknown };
          const id = typeof body?.id === "string" ? body.id : "";
          acceptRebalance(planner, store, id, (deps.now ?? (() => new Date()))());
          const state = dashboardState({ store, planner, now: deps.now });
          return sendJson(res, 200, user ? { ...state, authenticated: true, user } : state, cors);
        }
        case "DELETE /api/meals/rebalance": {
          const { planner } = requireUserContext(req);
          const discarded = discardRebalance(planner, url.searchParams.get("id") ?? "");
          return sendJson(res, 200, { discarded }, cors);
        }
        case "POST /api/meals/pantry": {
          // A preview only: nothing changes until the person adds it below.
          const { store, planner } = requireUserContext(req);
          if (!store.profile) throw new HttpError(409, "Fill in your profile first");
          const now = (deps.now ?? (() => new Date()))();
          const proposal = await proposePantryMeal(
            planner,
            store,
            parsePantryRequest(await readJson(req)),
            now,
            { progress: (m) => log(m) },
          );
          return sendJson(res, 200, proposal, cors);
        }
        case "POST /api/meals/pantry/accept": {
          const { user, store, planner } = requireUserContext(req);
          const body = (await readJson(req)) as { id?: unknown };
          const id = typeof body?.id === "string" ? body.id : "";
          acceptPantryMeal(planner, store, id, (deps.now ?? (() => new Date()))());
          const state = dashboardState({ store, planner, now: deps.now });
          return sendJson(res, 200, user ? { ...state, authenticated: true, user } : state, cors);
        }
        case "DELETE /api/meals/pantry": {
          const { planner } = requireUserContext(req);
          const discarded = discardPantryMeal(planner, url.searchParams.get("id") ?? "");
          return sendJson(res, 200, { discarded }, cors);
        }
        case "POST /api/meals/swap": {
          // The person's own meal and numbers in place of a planned one. No model is asked.
          const { user, store, planner } = requireUserContext(req);
          if (!store.profile) throw new HttpError(409, "Fill in your profile first");
          const now = (deps.now ?? (() => new Date()))();
          swapOwnMeal(planner, store, parseOwnMeal(await readJson(req)), now);
          const state = dashboardState({ store, planner, now: deps.now });
          return sendJson(res, 200, user ? { ...state, authenticated: true, user } : state, cors);
        }
        case "DELETE /api/meals/swap": {
          // Puts the coach's meal back, or removes an extra meal the person added.
          const { user, store, planner } = requireUserContext(req);
          const date = requestDate(url.searchParams.get("date"));
          const problems: string[] = [];
          const ref = parseMealRef(
            {
              index: url.searchParams.get("index") ?? "",
              title: url.searchParams.get("title") ?? "",
            },
            problems,
          );
          if (problems.length || !ref) throw new ValidationError(problems);
          undoSwap(planner, store, date, ref, (deps.now ?? (() => new Date()))());
          const state = dashboardState({ store, planner, now: deps.now });
          return sendJson(res, 200, user ? { ...state, authenticated: true, user } : state, cors);
        }
        case "GET /api/models": {
          // The server's list names the owner's accounts, so only people who may use them see it.
          const ai = await aiFor(deps, requireUserContext(req).user);
          if ("refusal" in ai) throw ai.refusal;
          const accounts = await ai.app.status();
          return sendJson(
            res,
            200,
            accounts.map((a) => ({
              label: a.label,
              linked: a.linked,
              reason: a.reason ?? null,
              ...(ai.source === "own" ? { own: true } : {}),
            })),
            cors,
          );
        }
      }
      throw new HttpError(404, "Not found");
    } catch (error) {
      if (error instanceof AccessDenied) {
        // Health checks send no token, so only a token that was refused is worth a line.
        const requestPath = (req.url ?? "/").split("?")[0] ?? "/";
        if (error.hadToken) log(`Access refused ${req.method} ${requestPath}: ${error.message}`);
        return sendAccessDenied(res, requestPath.startsWith("/api/"));
      }
      if (error instanceof ValidationError) {
        return sendJson(res, 400, { error: error.message, problems: error.problems }, cors);
      }
      if (error instanceof AuthError) {
        const wait = error.retryAfterSeconds;
        const headers = wait === undefined ? cors : { ...cors, "retry-after": String(wait) };
        return sendJson(res, error.status, { error: error.message }, headers);
      }
      if (error instanceof InvalidMenuImageError) {
        return sendJson(
          res,
          error.status,
          { error: error.message, code: "MENU_IMAGE_INVALID" },
          cors,
        );
      }
      if (error instanceof MealTextRequiredError) {
        return sendJson(
          res,
          error.status,
          { error: error.message, code: "MEAL_TEXT_REQUIRED", requiresDescription: true },
          cors,
        );
      }
      if (error instanceof InvalidMealPhotoError) {
        return sendJson(
          res,
          error.status,
          { error: error.message, code: "MEAL_PHOTO_INVALID" },
          cors,
        );
      }
      if (error instanceof MealNotFoundError) {
        return sendJson(res, error.status, { error: error.message, code: "MEAL_NOT_FOUND" }, cors);
      }
      if (
        error instanceof RebalanceError ||
        error instanceof SwapError ||
        error instanceof SettingsChangedError
      ) {
        return sendJson(res, error.status, { error: error.message }, cors);
      }
      if (error instanceof TripRequiredError) {
        return sendJson(res, error.status, { error: error.message }, cors);
      }
      if (error instanceof ImageBackendUnavailableError) {
        return sendJson(
          res,
          422,
          {
            error: error.message,
            code: "MENU_TEXT_REQUIRED",
            requiresMenuText: true,
          },
          cors,
        );
      }
      if (isFileError(error)) {
        logFileError(`error: ${errorForLog(error)}`);
        return sendJson(res, 500, { error: FILE_ERROR }, cors);
      }
      const failure = error instanceof BackendError ? AiError.from(error) : error;
      const known = failure instanceof HttpError || failure instanceof AiError ? failure : null;
      const status = known?.status ?? 500;
      const message = failure instanceof Error ? failure.message : String(failure);
      if (status === 500) log(`error: ${errorForLog(failure)}`);
      sendJson(
        res,
        status,
        { error: message, ...(known?.inProfile ? { inProfile: true } : {}) },
        cors,
      );
    }
  });
}

/**
 * Checks once a minute whether the scheduled plan is due (planTime passed, no plan yet for the
 * target date) and builds it. Also checks right away, so a missed evening catches up on start.
 * Each account is checked on its own, so one whose data can't be read is logged and skipped until
 * it can be, and never stops the others or the server.
 */
export function startScheduler(
  deps: ServerDeps,
  intervalMs = 60_000,
  retryMs = 30 * 60_000,
): () => void {
  const log = deps.log ?? ((m: string) => console.log(m));
  const now = deps.now ?? (() => new Date());
  const logProblem = logWithoutRepeats(log, now);
  const planners = deps.planners ?? new Map<string, Planner>();
  /** A failed date waits retryMs before the next try, so an outage doesn't burn quota. */
  const failedAt = new Map<string, number>();

  /** The date to build a plan for now, or null. */
  const dateToPlan = (key: string, store: Store, planner: Planner): string | null => {
    const profile = store.profile;
    const date = profile && planDue(profile, store, now());
    if (!date || planner.isPlanning(date)) return null;
    const waiting = now().getTime() - (failedAt.get(`${key}:${date}`) ?? -Infinity) < retryMs;
    return waiting ? null : date;
  };

  const scheduleFor = (key: string, store: Store, planner: Planner) => {
    const date = dateToPlan(key, store, planner);
    if (!date) return;
    log(`scheduled plan for ${date}`);
    planner
      .plan(date, (m) => log(m), { ask: true })
      .then(
        // Without its title, which the model may have written around an injury or a trip.
        () => log(`plan for ${date} ready`),
        (error: unknown) => {
          failedAt.set(`${key}:${date}`, now().getTime());
          log(`plan for ${date} failed: ${errorForLog(error)}`);
        },
      );
  };

  /**
   * Plans only once the person is known to have an AI. Without one they are skipped, and while
   * their profile can't be read the next tick asks again, since asking costs nothing.
   */
  const scheduleWithProfile = async (user: PublicUser, store: Store, planner: Planner) => {
    if (!dateToPlan(user.id, store, planner)) return;
    if ("asker" in (await aiFor(deps, user))) scheduleFor(user.id, store, planner);
  };

  const checkUser = async (auth: AuthStore, user: PublicUser) => {
    // Also skips someone taken off ALLOWED_EMAILS, who can't see a plan any more.
    const { access, profiles } = deps;
    if (access && !(profiles ? access.allows(user.username) : access.mayUseAi(user.username))) {
      return;
    }
    const store = auth.storeFor(user.id);
    const planner = getUserPlanner(planners, user.id, store, askerFor(deps, user), deps.now);
    if (profiles) await scheduleWithProfile(user, store, planner);
    else scheduleFor(user.id, store, planner);
  };

  const checkSingleUserData = (auth: AuthStore, asker: Asker) => {
    const legacy = auth.legacyStore();
    if (!legacy?.profile) return;
    const planner = getUserPlanner(planners, "__legacy__", legacy, asker, deps.now);
    scheduleFor("__legacy__", legacy, planner);
  };

  /** Runs one check. Nothing it throws gets out, because that would end the process. */
  const attempt = async (whose: string, check: () => unknown) => {
    try {
      await check();
    } catch (error) {
      logProblem(`scheduled plan${whose} not started: ${errorForLog(error)}`);
    }
  };

  const tick = () => {
    const { auth, asker, store, planner } = deps;
    if (auth && asker) {
      void attempt("s", () => {
        for (const user of auth.listUsers()) {
          void attempt(` for account ${user.id}`, () => checkUser(auth, user));
        }
      });
      // Nobody signs in to the single-user data behind Access, so nobody was given AI for it.
      if (!deps.access) {
        void attempt(" for the single-user data", () => checkSingleUserData(auth, asker));
      }
      return;
    }
    if (store && planner) void attempt("", () => scheduleFor("default", store, planner));
  };

  // Before any plan is due, so what is still in the old single-user file is there to plan with.
  deps.auth?.finishFirstSignUp();
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
