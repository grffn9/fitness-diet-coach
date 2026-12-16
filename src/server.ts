import { readFile } from "node:fs/promises";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { Asker } from "./agents.ts";
import type { App } from "./app.ts";
import { AuthError, type AuthStore } from "./auth.ts";
import { dailyTargets, weightTrend } from "./nutrition.ts";
import { planDue, Planner, targetDate } from "./planner.ts";
import { parseCheckIn, parseProfile, ValidationError } from "./profile.ts";
import type { Store } from "./store.ts";
import {
  addDays,
  chooseSplit,
  isoDate,
  isTrainingDay,
  medicalFlags,
  needsClearance,
} from "./training.ts";

const MAX_BODY_BYTES = 256 * 1024;
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const SESSION_COOKIE = "fdc_session";
const STATIC_FILES: Record<string, [string, string]> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
};
const SECURITY_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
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

/**
 * Blocks DNS rebinding and cross-site requests: this server holds medical notes and spends quota.
 * On loopback bindings, only loopback Host headers are allowed; on non-loopback bindings
 * (e.g. 0.0.0.0 behind session auth), any valid Host is allowed while enforcing same-origin.
 */
export function isAllowedRequest(host?: string, origin?: string, allowRemote = false): boolean {
  if (!host || /[\s/@]/.test(host)) return false;
  if (!allowRemote && !LOOPBACK.has(host.replace(/:\d+$/, "").toLowerCase())) return false;
  if (!origin) return true;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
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

function sessionCookieHeader(token: string, maxAgeSeconds: number): string {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  if (!req.headers["content-type"]?.toLowerCase().startsWith("application/json")) {
    throw new HttpError(415, "Content-Type must be application/json");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "Request is too large");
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

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface ServerDeps {
  app: Pick<App, "status">;
  store?: Store;
  planner?: Planner;
  auth?: AuthStore;
  asker?: Asker;
  planners?: Map<string, Planner>;
  host?: string;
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
  const { store, planner } = deps;
  const now = (deps.now ?? (() => new Date()))();
  const profile = store.profile;
  const today = isoDate(now);
  if (!profile) return { profile: null, today };
  const next = targetDate(profile, now);
  const tomorrow = addDays(today, 1);
  const from = addDays(today, -profile.historyDays);
  const checkIns = store.checkIns(from, today);
  const flags = medicalFlags(profile);
  return {
    profile,
    today,
    tomorrow,
    next,
    plans: { [today]: store.plan(today), [tomorrow]: store.plan(tomorrow) },
    planning: [today, tomorrow].filter((d) => planner.isPlanning(d)),
    split: chooseSplit(profile, flags),
    medicalFlags: flags,
    needsClearance: needsClearance(profile, flags),
    targets: dailyTargets(profile, checkIns, {
      trainingDay: isTrainingDay(profile, next),
      pregnancy: flags.includes("pregnancy"),
    }),
    trend: weightTrend(profile, checkIns),
    checkIns,
    history: store.plans(from, today).map((p) => ({
      date: p.date,
      title: p.workout.title,
      sessionType: p.workout.sessionType,
      meals: p.meals.meals.map((m) => m.title),
      status: store.checkIn(p.date)?.workout ?? null,
    })),
  };
}

function getUserPlanner(
  planners: Map<string, Planner>,
  userId: string,
  store: Store,
  asker: Asker,
): Planner {
  let planner = planners.get(userId);
  if (!planner) {
    planner = new Planner(asker, store);
    planners.set(userId, planner);
  }
  return planner;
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
  if (deps.auth && !deps.asker) {
    throw new Error("createServer with auth requires asker");
  }

  const log = deps.log ?? ((m: string) => console.log(m));
  const planners = deps.planners ?? new Map<string, Planner>();

  const requireUserContext = (req: IncomingMessage) => {
    if (!deps.auth) {
      return { user: null, store: deps.store!, planner: deps.planner! };
    }
    const token = readCookie(req, SESSION_COOKIE);
    const user = deps.auth.authenticate(token);
    if (!user) throw new HttpError(401, "Authentication required");
    const store = deps.auth.storeFor(user.id);
    const planner = getUserPlanner(planners, user.id, store, deps.asker!);
    return { user, store, planner };
  };

  return http.createServer(async (req, res) => {
    try {
      if (!isAllowedRequest(req.headers.host, req.headers.origin, allowRemote)) {
        throw new HttpError(
          403,
          allowRemote ? "Cross-origin request rejected" : "Only local requests are allowed",
        );
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      const route = `${req.method} ${url.pathname}`;

      if (route === "GET /health" || route === "GET /api/health") {
        return sendJson(res, 200, { ok: true, status: "ok" });
      }

      const asset = STATIC_FILES[url.pathname];
      if (req.method === "GET" && asset) {
        const body = await readFile(path.join(deps.publicDir, asset[0]));
        res.writeHead(200, {
          "content-type": asset[1],
          "cache-control": "no-cache",
          ...SECURITY_HEADERS,
        });
        res.end(body);
        return;
      }

      if (deps.auth) {
        const currentToken = readCookie(req, SESSION_COOKIE);
        switch (route) {
          case "GET /api/auth/session": {
            const user = deps.auth.authenticate(currentToken);
            return sendJson(res, 200, { authenticated: Boolean(user), user });
          }
          case "POST /api/auth/register": {
            const body = (await readJson(req)) as Record<string, unknown>;
            const { user, token } = deps.auth.register(body?.username, body?.password, {
              previousToken: currentToken,
            });
            return sendJson(
              res,
              201,
              { authenticated: true, user },
              { "set-cookie": sessionCookieHeader(token, deps.auth.sessionMaxAgeSeconds) },
            );
          }
          case "POST /api/auth/login": {
            const body = (await readJson(req)) as Record<string, unknown>;
            const { user, token } = deps.auth.login(body?.username, body?.password, {
              previousToken: currentToken,
            });
            return sendJson(
              res,
              200,
              { authenticated: true, user },
              { "set-cookie": sessionCookieHeader(token, deps.auth.sessionMaxAgeSeconds) },
            );
          }
          case "POST /api/auth/logout": {
            deps.auth.logout(currentToken);
            return sendJson(
              res,
              200,
              { ok: true, authenticated: false },
              { "set-cookie": sessionCookieHeader("", 0) },
            );
          }
        }
      }

      switch (route) {
        case "GET /api/state": {
          const { user, store, planner } = requireUserContext(req);
          const state = dashboardState({ store, planner, now: deps.now });
          return sendJson(res, 200, user ? { ...state, authenticated: true, user } : state);
        }
        case "PUT /api/profile": {
          const { user, store, planner } = requireUserContext(req);
          store.saveProfile(parseProfile(await readJson(req)));
          const state = dashboardState({ store, planner, now: deps.now });
          return sendJson(res, 200, user ? { ...state, authenticated: true, user } : state);
        }
        case "POST /api/plan": {
          const { store, planner } = requireUserContext(req);
          const body = (await readJson(req)) as { date?: unknown };
          const date = typeof body?.date === "string" ? body.date : "";
          if (!DATE.test(date)) throw new HttpError(400, "date must be YYYY-MM-DD");
          if (!store.profile) throw new HttpError(409, "Fill in your profile first");
          const plan = await planner.plan(date, (m) => log(m));
          return sendJson(res, 200, plan);
        }
        case "POST /api/checkin": {
          const { store } = requireUserContext(req);
          const checkIn = store.saveCheckIn(parseCheckIn(await readJson(req)));
          return sendJson(res, 200, checkIn);
        }
        case "GET /api/models": {
          requireUserContext(req);
          const accounts = await deps.app.status();
          return sendJson(
            res,
            200,
            accounts.map((a) => ({ label: a.label, linked: a.linked, reason: a.reason ?? null })),
          );
        }
      }
      throw new HttpError(404, "Not found");
    } catch (error) {
      if (error instanceof ValidationError) {
        return sendJson(res, 400, { error: error.message, problems: error.problems });
      }
      if (error instanceof AuthError) {
        return sendJson(res, error.status, { error: error.message });
      }
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (status === 500) log(`error: ${message}`);
      sendJson(res, status, { error: message });
    }
  });
}

/**
 * Checks once a minute whether the scheduled plan is due (planTime passed, no plan yet for the
 * target date) and builds it. Also checks right away, so a missed evening catches up on start.
 */
export function startScheduler(
  deps: ServerDeps,
  intervalMs = 60_000,
  retryMs = 30 * 60_000,
): () => void {
  const log = deps.log ?? ((m: string) => console.log(m));
  const now = deps.now ?? (() => new Date());
  const planners = deps.planners ?? new Map<string, Planner>();
  /** A failed date waits retryMs before the next try, so an outage doesn't burn quota. */
  const failedAt = new Map<string, number>();

  const scheduleFor = (key: string, store: Store, planner: Planner) => {
    const profile = store.profile;
    if (!profile) return;
    const date = planDue(profile, store, now());
    if (!date || planner.isPlanning(date)) return;
    const failKey = `${key}:${date}`;
    if (now().getTime() - (failedAt.get(failKey) ?? -Infinity) < retryMs) return;
    log(`scheduled plan for ${date}`);
    planner.plan(date, log).then(
      (plan) => log(`plan for ${date} ready: ${plan.workout.title}`),
      (error: unknown) => {
        failedAt.set(failKey, now().getTime());
        log(`plan for ${date} failed: ${error instanceof Error ? error.message : error}`);
      },
    );
  };

  const tick = () => {
    if (deps.auth && deps.asker) {
      for (const user of deps.auth.listUsers()) {
        const store = deps.auth.storeFor(user.id);
        const planner = getUserPlanner(planners, user.id, store, deps.asker);
        scheduleFor(user.id, store, planner);
      }
      const legacy = deps.auth.legacyStore();
      if (legacy?.profile) {
        const legacyPlanner = getUserPlanner(planners, "__legacy__", legacy, deps.asker);
        scheduleFor("__legacy__", legacy, legacyPlanner);
      }
      return;
    }
    if (deps.store && deps.planner) {
      scheduleFor("default", deps.store, deps.planner);
    }
  };

  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
