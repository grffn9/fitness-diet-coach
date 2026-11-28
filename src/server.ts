import { readFile } from "node:fs/promises";
import http from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { App } from "./app.ts";
import { dailyTargets, weightTrend } from "./nutrition.ts";
import { planDue, targetDate, type Planner } from "./planner.ts";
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

/** Blocks DNS rebinding and cross-site requests: this server holds medical notes and spends quota. */
export function isAllowedRequest(host?: string, origin?: string): boolean {
  if (!host || !LOOPBACK.has(host.replace(/:\d+$/, "").toLowerCase())) return false;
  if (!origin) return true;
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...SECURITY_HEADERS,
  });
  res.end(JSON.stringify(body));
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export interface ServerDeps {
  app: Pick<App, "status">;
  store: Store;
  planner: Planner;
  publicDir: string;
  now?: () => Date;
  log?: (message: string) => void;
}

/** What the dashboard shows: profile, today's and the next plan, history and derived numbers. */
export function dashboardState(deps: ServerDeps) {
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

export function createServer(deps: ServerDeps): http.Server {
  const log = deps.log ?? ((m: string) => console.log(m));
  return http.createServer(async (req, res) => {
    try {
      if (!isAllowedRequest(req.headers.host, req.headers.origin)) {
        throw new HttpError(403, "Only local requests are allowed");
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      const route = `${req.method} ${url.pathname}`;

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

      switch (route) {
        case "GET /api/state":
          return sendJson(res, 200, dashboardState(deps));
        case "PUT /api/profile": {
          deps.store.saveProfile(parseProfile(await readJson(req)));
          return sendJson(res, 200, dashboardState(deps));
        }
        case "POST /api/plan": {
          const body = (await readJson(req)) as { date?: unknown };
          const date = typeof body?.date === "string" ? body.date : "";
          if (!DATE.test(date)) throw new HttpError(400, "date must be YYYY-MM-DD");
          if (!deps.store.profile) throw new HttpError(409, "Fill in your profile first");
          const plan = await deps.planner.plan(date, (m) => log(m));
          return sendJson(res, 200, plan);
        }
        case "POST /api/checkin": {
          const checkIn = deps.store.saveCheckIn(parseCheckIn(await readJson(req)));
          return sendJson(res, 200, checkIn);
        }
        case "GET /api/models": {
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
  /** A failed date waits retryMs before the next try, so an outage doesn't burn quota. */
  const failedAt = new Map<string, number>();
  const tick = () => {
    const profile = deps.store.profile;
    if (!profile) return;
    const date = planDue(profile, deps.store, now());
    if (!date || deps.planner.isPlanning(date)) return;
    if (now().getTime() - (failedAt.get(date) ?? -Infinity) < retryMs) return;
    log(`scheduled plan for ${date}`);
    deps.planner.plan(date, log).then(
      (plan) => log(`plan for ${date} ready: ${plan.workout.title}`),
      (error: unknown) => {
        failedAt.set(date, now().getTime());
        log(`plan for ${date} failed: ${error instanceof Error ? error.message : error}`);
      },
    );
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
