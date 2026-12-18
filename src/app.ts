import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  BackendError,
  checkBackend,
  CLI_ADAPTERS,
  defaultAdapters,
  defaultReaders,
  describeProviders,
  findCommand,
  forUser,
  LiveUsage,
  loadConnections,
  lookupOnce,
  PROVIDER_CATALOG,
  runWithFallback,
  UsageLedger,
} from "model-backends";
import type {
  Account,
  Adapter,
  Attachment,
  Backend,
  ChatMessage,
  Connections,
  LimitUsage,
  LiveReader,
  LiveUsageSource,
  Provider,
  RunEvent,
} from "model-backends";

import { AiError, keyMark, pausedKey, pauseNote } from "./ai-errors.ts";
import type { AiFailure, Why } from "./ai-errors.ts";
import type { Meal, MealGuidance, MealPlan } from "./types.ts";

type Env = Record<string, string | undefined>;

// Anthropic's client prints a reply it can't read to the console, where it could show a key, and at
// its debug level prompts too.
process.env.ANTHROPIC_LOG = "off";

/** The repo root, so the default config and data folder don't depend on the working folder. */
export const ROOT = path.resolve(import.meta.dirname, "..");

/** Resolves the app data directory (APP_DATA_DIR, or data/ under the repo root). */
export function resolveDataDir(env: Env = process.env): string {
  return path.resolve(ROOT, env.APP_DATA_DIR || "data");
}

export interface AppOptions {
  /** Defaults to APP_CONFIG, then config/connections.yaml. */
  configFile?: string;
  /** The accounts and backends to use instead of a connections file. */
  connections?: Connections;
  /** Where the usage ledger lives. Defaults to APP_DATA_DIR, then data/. ":memory:" keeps none. */
  dataDir?: string;
  /** The usage ledger to count in instead of the one in dataDir. */
  ledger?: UsageLedger;
  /** Set when the connections are one person's own keys, so that errors tell them so. */
  own?: boolean;
  env?: Env;
  /** Replace or add adapters, such as a scripted one in tests. */
  adapters?: Record<string, Adapter>;
  /** Live usage readers. Defaults to Copilot, Claude and Codex. */
  readers?: Partial<Record<LiveUsageSource, LiveReader>>;
  hasCommand?: (command: string) => boolean;
  now?: () => number;
}

export interface AskOptions {
  /** Run only this backend, by id. Unset, backends are tried in config order. */
  backend?: string;
  /** Agent mode: only CLI backends run, inside this folder, with their tools on. */
  folder?: string;
  /** A system prompt. */
  instructions?: string;
  /** Files attached to the prompt, such as menu photos. */
  attachments?: Attachment[];
  /** A label for the usage ledger, such as "code". Never prompt text. */
  task?: string;
  signal?: AbortSignal;
}

/** Raised when an image prompt cannot run because no image-capable non-CLI backend is available. */
export class ImageBackendUnavailableError extends Error {
  constructor(
    message = "No image-capable model backend is available (CLI backends cannot read images). Paste the menu text instead.",
  ) {
    super(message);
    this.name = "ImageBackendUnavailableError";
  }
}

/**
 * A backend's rejection of an attachment because the model reads only text, such as "This model
 * only accepts text" or DeepSeek's "unknown variant `image_url`, expected `text`". These become a
 * paste-the-menu-text prompt. Deliberately narrow: a bare mention of an image is not enough.
 */
export const TEXT_ONLY_REJECTION =
  /\b(?:only|just) (?:accepts?|supports?|takes?|handles?|allows?|reads?) text\b|\btext[- ]only\b|\b(?:does ?n[o']t|do ?n[o']t|cannot|can't|unable to) (?:support|accept|read|handle|process|take) (?:images?|image[_ ]?urls?|image inputs?|attachments?|vision|multimodal|multi-modal)\b|\b(?:images?|image[_ ]?urls?|image inputs?|attachments?|vision|multimodal(?: inputs?)?) (?:is |are )?(?:not supported|unsupported|not (?:enabled|allowed|available))\b|\bnot a (?:vision|multimodal|multi-modal)(?:[- ]capable)? model\b|\bno (?:vision|image) (?:support|capability)\b|unknown variant `?image_url`?|\bexpected (?:a )?`?(?:text|string)`?\b.*\bimage|\bimage.*\bexpected (?:a )?`?(?:text|string)`?|\bcontent.*\bmust be (?:a )?string\b|\bno backend is available\b/i;

/**
 * A backend's rejection of the image itself (corrupt, undecodable, wrong format or too large).
 * The model could read images, so this is a bad request, not a reason to ask for menu text.
 */
export const INVALID_IMAGE =
  /\bcorrupt(?:ed)?\b|\bmalformed\b|\btruncated\b|\bdamaged\b|\b(?:could ?n[o']t|cannot|can't|unable to|failed to) (?:decode|parse|process|load|open|read) (?:the |this |your )?(?:provided |uploaded )?image\b|\binvalid (?:base64|image (?:data|file|format|content|encoding))\b|\bimage (?:data |file )?(?:is )?(?:invalid|too large|exceeds)\b/i;

/**
 * True when a backend error means the model cannot take image attachments at all, so the user
 * should paste the menu text instead. False for corrupt or invalid images, which are bad requests.
 */
export function isTextOnlyRejection(message: string): boolean {
  return TEXT_ONLY_REJECTION.test(message) && !INVALID_IMAGE.test(message);
}

/** True when a backend error says the attached image itself is corrupt or invalid. */
export function isInvalidImageError(message: string): boolean {
  return INVALID_IMAGE.test(message);
}

/**
 * True when a backend may be sent image attachments. Only CLI backends are skipped upfront: they
 * run tool-free and cannot read attachments. Model names are not guessed at (an alias such as
 * text-vision can be a working vision model), so a text-only API model is found by its rejection,
 * which isTextOnlyRejection() turns into a paste-menu-text prompt.
 */
export function backendAcceptsImages(backend: Backend): boolean {
  return !CLI_ADAPTERS.includes(backend.adapter);
}

/** A 400 that is about the key, which Gemini sends where others send 401. */
const KEY_REFUSED =
  /\bapi[ _-]?key (?:is )?(?:not valid|invalid|expired)\b|\bAPI_KEY_INVALID\b|\binvalid (?:x-)?api[ _-]?key\b/i;

/** A 400 that is about money, which Anthropic sends where others send 402. */
const NO_CREDIT =
  /\bcredit balance is too low\b|\binsufficient (?:balance|credits?|funds|quota)\b|\bAPI usage limits?\b/i;

/** A 400 that is about a prompt too long for the model. */
const TOO_LONG = /\bcontext (?:length|window)\b|\bprompt is too long\b/i;

/** What an adapter's error was about. This is the last place that reads a provider's text. */
function whyOf(error: unknown, hasImages: boolean): Why {
  const kind = error instanceof BackendError ? error.kind : "unavailable";
  const message = error instanceof Error ? error.message : "";
  if (kind === "bad_request") {
    if (KEY_REFUSED.test(message)) return "auth";
    if (NO_CREDIT.test(message)) return "no_credit";
    if (TOO_LONG.test(message)) return "too_long";
  }
  if (hasImages && (kind === "bad_request" || kind === "unavailable" || kind === "refused")) {
    if (isInvalidImageError(message)) return "bad_image";
    if (isTextOnlyRejection(message)) return "text_only";
  }
  return kind;
}

/** Where an account's usage numbers come from, or why it has none. */
export type UsageReport =
  | { source: "provider"; limits: LimitUsage[]; checkedAt: number | null }
  | { source: "your caps"; limits: LimitUsage[] }
  | { source: "none"; reason: string };

export interface AccountStatus extends Provider {
  usage: UsageReport;
}

/**
 * Everything an agent app needs to reach its models: the connections file, the adapters, the
 * usage ledger and live provider usage. Build your app's own logic on ask() and status().
 */
export class App {
  readonly connections: Connections;
  private readonly env: Env;
  private readonly adapters: Record<string, Adapter>;
  private readonly dataDir: string;
  private readonly ledger: UsageLedger;
  private readonly own: boolean;
  /** The ledgers of people on their own AI, by user id. */
  private readonly ledgers = new Map<string, UsageLedger>();
  private readonly live: LiveUsage;
  private readonly hasCommand: (command: string) => boolean;
  private readonly now: () => number;

  constructor(options: AppOptions = {}) {
    this.env = options.env ?? process.env;
    this.connections =
      options.connections ??
      loadConnections(
        options.configFile ??
          path.resolve(ROOT, this.env.APP_CONFIG || path.join("config", "connections.yaml")),
        this.env,
        { adapters: Object.keys(options.adapters ?? {}) },
      );
    this.adapters = defaultAdapters(options.adapters);
    this.dataDir = options.dataDir ?? resolveDataDir(this.env);
    this.ledger = options.ledger ?? this.openLedger();
    this.own = options.own ?? false;
    this.now = options.now ?? Date.now;
    this.live = new LiveUsage(options.readers ?? defaultReaders(), { now: this.now });
    this.hasCommand = options.hasCommand ?? ((command) => findCommand(command, this.env) !== null);
  }

  private openLedger(...folder: string[]): UsageLedger {
    if (this.dataDir === ":memory:") return new UsageLedger(":memory:");
    const file = path.join(this.dataDir, ...folder, "usage.db");
    const ledger = new UsageLedger(file);
    this.clearOldPauses(ledger, file);
    return ledger;
  }

  /**
   * Removes pauses from before their reason was the app's own words, which can quote a provider's
   * reply and so a key. A limit that still stands is found again by the next call.
   */
  private clearOldPauses(ledger: UsageLedger, file: string): void {
    const isOld = (reason: string | null | undefined) =>
      typeof reason === "string" && pausedKey(reason) === null;
    // As of 1970, so that pauses that have ended count too: they stay in the file.
    const accounts = [...this.connections.accounts.values()].filter((account) =>
      isOld(ledger.headroom({ ...account, limits: [] }, 0).cooldownReason),
    );
    const models = this.connections.backends.filter((backend) =>
      isOld(ledger.modelCooldown(backend.id, 0)?.reason),
    );
    if (!accounts.length && !models.length) return;
    for (const account of accounts) ledger.clearCooldown(account.id);
    ledger.clearModelCooldowns(models.map((backend) => backend.id));
    // SQLite leaves deleted text in the file until it is rewritten.
    const db = new DatabaseSync(file, { timeout: 5_000 });
    try {
      db.exec("VACUUM");
    } catch {
      // Another process is busy with it. The pauses are gone, and SQLite reuses their space in time.
    } finally {
      db.close();
    }
  }

  /** The API key a backend's calls use, if any. */
  private keyOf(backend: Backend): string | undefined {
    return backend.apiKey ?? (backend.apiKeyEnv ? this.env[backend.apiKeyEnv] : undefined);
  }

  /** When a limit's pause on a backend ends, and whose it is, or null when there's none. */
  private pauseOf(backend: Backend): { until: number; reason: string } | null {
    const model = this.ledger.modelCooldown(backend.id, this.now());
    if (model) return model;
    const account = this.connections.accounts.get(backend.account);
    if (!account) return null;
    const { cooldownUntil, cooldownReason } = this.ledger.headroom(
      { ...account, limits: [] },
      this.now(),
    );
    return cooldownUntil === null ? null : { until: cooldownUntil, reason: cooldownReason ?? "" };
  }

  /** Lifts the pauses that another key ran into, so a new key is tried right away. */
  private liftOldKeysPauses(backends: Backend[]): void {
    for (const backend of backends) {
      const pause = this.pauseOf(backend);
      if (!pause) continue;
      const sharing = this.connections.backends.filter((b) => b.account === backend.account);
      const marks = sharing.map((b) => keyMark(this.keyOf(b)));
      if (marks.includes(pausedKey(pause.reason) ?? "")) continue;
      this.ledger.clearCooldown(backend.account);
      this.ledger.clearModelCooldowns([backend.id]);
    }
  }

  /**
   * The adapters, with every error replaced before model-backends stores it or passes it on. Each
   * failure is added to `failures`.
   */
  private quietAdapters(failures: AiFailure[]): Record<string, Adapter> {
    const quiet = (error: unknown, backend: Backend, hasImages: boolean) => {
      const why = whyOf(error, hasImages);
      const kind =
        why === "auth" ? why : error instanceof BackendError ? error.kind : "unavailable";
      const provider = this.connections.accounts.get(backend.account)?.label ?? backend.label;
      failures.push({ kind, why, backend: backend.id, provider, own: this.own });
      const retryAfterMs = error instanceof BackendError ? error.retryAfterMs : undefined;
      return new BackendError(kind, pauseNote(keyMark(this.keyOf(backend))), retryAfterMs);
    };
    const wrap = (adapter: Adapter): Adapter =>
      async function* (backend, input) {
        try {
          yield* adapter(backend, input);
        } catch (error) {
          throw quiet(error, backend, input.attachments.length > 0);
        }
      };
    return Object.fromEntries(
      Object.entries(this.adapters).map(([name, adapter]) => [name, wrap(adapter)]),
    );
  }

  /** Why none of the backends answered, for the person who asked. */
  private explain(backends: Backend[], failures: AiFailure[], hasImages: boolean): Error {
    // A backend that read the image and found it corrupt outranks a later text-only refusal.
    const badImage = failures.find((failure) => failure.why === "bad_image");
    if (badImage) return new AiError(badImage);
    const last = failures.at(-1);
    if (last?.why === "text_only") return new ImageBackendUnavailableError();
    // Pasting the menu's text gets past a limit only if a backend that reads no images is linked.
    const noImages = !last && hasImages ? new ImageBackendUnavailableError() : null;
    if (noImages && this.hasTextOnlyBackend()) return noImages;
    if (!last || last.why === "rate_limit") {
      const [first] = backends
        .flatMap((backend) => {
          const pause = this.pauseOf(backend);
          return pause ? [{ backend, until: pause.until }] : [];
        })
        .sort((a, b) => a.until - b.until);
      if (first) {
        const { id, label, account } = first.backend;
        return new AiError({
          kind: "rate_limit",
          why: "rate_limit",
          backend: id,
          provider: this.connections.accounts.get(account)?.label ?? label,
          own: this.own,
          retryAfterMs: first.until - this.now(),
        });
      }
    }
    if (noImages) return noImages;
    const notReady = { backend: "none", provider: "", own: this.own } as const;
    return new AiError(last ?? { kind: "unavailable", why: "not_ready", ...notReady });
  }

  /** The providers whose API key a person can bring, as they appear in their AI profile. */
  personalProviders(): string[] {
    const keys = new Set(this.connections.backends.map((backend) => backend.apiKeyEnv));
    return PROVIDER_CATALOG.filter((p) => p.env && keys.has(p.env)).map((p) => p.label);
  }

  /**
   * This app on one person's own API keys, or null when they open none of its backends. Nothing
   * falls back to the server's accounts. Backends are tried in the order of the keys, then of the
   * config. Calls and pauses go in the person's own usage.db, next to their profile, and the
   * config's caps are left out, because they protect the budget of whoever runs the server.
   */
  forPerson(userId: string, keys: readonly { env: string; key: string }[]): App | null {
    const own = forUser(this.connections, {
      keys: Object.fromEntries(keys.map(({ env, key }) => [env, key])),
    });
    if (!own.backends.length) return null;
    const backends = keys.flatMap(({ env }) => own.backends.filter((b) => b.apiKeyEnv === env));
    const accounts = new Map<string, Account>();
    for (const { account: id, apiKeyEnv } of backends) {
      const account = own.accounts.get(id);
      const provider = PROVIDER_CATALOG.find((p) => p.env === apiKeyEnv);
      if (account) {
        accounts.set(id, { ...account, label: provider?.label ?? account.label, limits: [] });
      }
    }
    let ledger = this.ledgers.get(userId);
    if (!ledger) {
      ledger = this.openLedger("users", userId);
      this.ledgers.set(userId, ledger);
    }
    return new App({
      connections: { accounts, backends },
      dataDir: this.dataDir,
      ledger,
      own: true,
      env: this.env,
      adapters: this.adapters,
      readers: {},
      hasCommand: this.hasCommand,
      now: this.now,
    });
  }

  /** The backends a request may use, in the order they are tried. */
  candidates(options: Pick<AskOptions, "backend" | "folder" | "attachments"> = {}): Backend[] {
    let backends = this.connections.backends;
    if (options.backend) {
      backends = backends.filter((backend) => backend.id === options.backend);
      if (!backends.length) throw new Error(`No backend named ${options.backend}`);
    }
    if (options.folder) {
      backends = backends.filter((backend) => CLI_ADAPTERS.includes(backend.adapter));
      if (!backends.length) throw new Error("Agent mode needs a CLI backend");
    }
    if (options.attachments?.length) {
      backends = backends.filter(backendAcceptsImages);
      if (!backends.length) throw new ImageBackendUnavailableError();
    }
    return backends;
  }

  /** True when at least one non-CLI backend, which may take image attachments, is available. */
  hasImageBackend(): boolean {
    return this.hasBackend(backendAcceptsImages);
  }

  private hasTextOnlyBackend(): boolean {
    return this.hasBackend((backend) => !backendAcceptsImages(backend));
  }

  private hasBackend(suits: (backend: Backend) => boolean): boolean {
    const hasCommand = lookupOnce(this.hasCommand);
    return this.connections.backends.some(
      (backend) =>
        suits(backend) &&
        Boolean(this.adapters[backend.adapter]) &&
        checkBackend(backend, this.env, hasCommand).available,
    );
  }

  /** Runs a prompt, or a conversation, on the first backend that can take it. */
  async *ask(prompt: string | ChatMessage[], options: AskOptions = {}): AsyncGenerator<RunEvent> {
    const backends = this.candidates(options);
    const messages: ChatMessage[] =
      typeof prompt === "string" ? [{ role: "user", content: prompt }] : prompt;
    const candidateAccounts = new Set(backends.map((b) => b.account));
    const accounts = [...this.connections.accounts.values()].filter(
      (a) => a.liveUsage && candidateAccounts.has(a.id),
    );
    await this.live.refresh(accounts);
    this.liftOldKeysPauses(backends);
    const attachments = options.attachments ?? [];
    const failures: AiFailure[] = [];
    try {
      for await (const event of runWithFallback({
        backends,
        adapters: this.quietAdapters(failures),
        accounts: this.connections.accounts,
        ledger: this.ledger,
        live: this.live,
        task: options.task ?? (options.folder ? "agent" : "chat"),
        env: this.env,
        hasCommand: this.hasCommand,
        now: this.now,
        input: {
          messages,
          attachments,
          ...(options.folder ? { folder: options.folder } : {}),
          ...(options.instructions ? { instructions: options.instructions } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        },
      })) {
        const failure = failures.at(-1);
        yield event.type === "fallback" && failure
          ? { ...event, reason: new AiError(failure).message }
          : event;
      }
    } catch (error) {
      if (!(error instanceof BackendError)) throw error;
      throw this.explain(backends, failures, attachments.length > 0);
    }
  }

  /** Each account: whether it is linked, how to link it, and its real usage numbers if any. */
  async status(): Promise<AccountStatus[]> {
    const accounts = [...this.connections.accounts.values()];
    await this.live.refresh(accounts.filter((account) => account.liveUsage));
    const providers = describeProviders(this.connections, {
      env: this.env,
      source: (name) => (this.env[name] ? "environment" : null),
      hasCommand: this.hasCommand,
      platform: process.platform,
    });
    return providers.map((provider) => {
      const account = this.connections.accounts.get(provider.account);
      return { ...provider, usage: account ? this.usage(account.id) : noNumbers("") };
    });
  }

  private usage(accountId: string): UsageReport {
    const account = this.connections.accounts.get(accountId);
    if (!account) return noNumbers("Unknown account");
    if (account.liveUsage) {
      const reading = this.live.get(account.id);
      if (reading.limits) {
        return { source: "provider", limits: reading.limits, checkedAt: reading.checkedAt };
      }
      if (reading.error) return noNumbers(`Could not read usage: ${reading.error}`);
    }
    if (account.limits.length) {
      return { source: "your caps", limits: this.ledger.headroom(account, this.now()).limits };
    }
    return noNumbers(
      account.liveUsage
        ? "Usage has not been read yet"
        : "model-backends can't read this provider's usage. Add a cap under limits to track your own.",
    );
  }

  close(): void {
    this.ledger.close();
    for (const ledger of this.ledgers.values()) ledger.close();
    this.ledgers.clear();
  }
}

const noNumbers = (reason: string): UsageReport => ({ source: "none", reason });

const money = (n: number) => (Math.round(n * 100) / 100).toFixed(2);

/** The day's budget, cooking time, eating time and drinking limit against the plan's totals. */
export function mealGuidanceLines(g: MealGuidance | undefined): string[] {
  if (!g) return [];
  const cost = g.estimatedCost === null ? null : money(g.estimatedCost);
  return [
    g.dailyBudget === null
      ? `Budget: none set${cost ? `, about ${cost} today` : ""}`
      : `Budget: ${cost ? `about ${cost} of ` : ""}${money(g.dailyBudget)} a day${g.budgetNote ? ` (${g.budgetNote})` : ""}`,
    `Cooking: ${g.totalPrepMinutes} of ${g.cookingMinutes} min today · Eating: up to ${g.eatingMinutes} min a meal`,
    `Drinks: ${g.drinks} of ${g.maxDrinks}. ${g.drinkingNote}`,
  ];
}

/** One meal as text: eating time, title, macros, prep and eating time, cost, drink and recipe. */
export function mealLines(meal: Meal): string[] {
  const facts = [
    `${meal.calories} kcal`,
    `${meal.proteinG} g protein`,
    `${meal.prepMinutes} min prep`,
    ...(meal.eatingMinutes ? [`${meal.eatingMinutes} min to eat`] : []),
    ...(typeof meal.estimatedCost === "number" ? [`about ${money(meal.estimatedCost)}`] : []),
  ];
  const recipe = meal.recipe ?? [];
  return [
    `- ${meal.suggestedTime ? `${meal.suggestedTime} ` : ""}${meal.slot}: ${meal.title} (${facts.join(", ")})`,
    `  ${meal.ingredients.join(", ")}`,
    ...(meal.drink ? [`  Drink: ${meal.drink}`] : []),
    ...(recipe.length
      ? recipe.map((step, i) => `  ${i + 1}. ${step}`)
      : meal.instructions
        ? [`  ${meal.instructions}`]
        : []),
  ];
}

/** A meal plan's guidance, meals, and the issues and warnings the app's checks found, as text. */
export function mealPlanLines(m: MealPlan): string[] {
  return [
    ...mealGuidanceLines(m.guidance),
    ...m.meals.flatMap(mealLines),
    ...(m.issues ?? []).map((issue) => `! limit: ${issue}`),
    ...m.warnings.map((warning) => `! check: ${warning}`),
  ];
}
