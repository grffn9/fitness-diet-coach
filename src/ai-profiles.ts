import { PROVIDER_CATALOG } from "model-backends";

/** The whole request, from looking up the address to the end of the reply. */
const TIMEOUT_MS = 3_000;
/** How long an answer is used without asking again. */
const FRESH_MS = 60_000;
/** The same for "no keys", so someone who has just connected an AI isn't kept waiting. */
const FRESH_EMPTY_MS = 5_000;
/** How long an answer may stand in while the service can't be reached. */
const KEPT_MS = 10 * 60_000;
/** How long after a failure to ask again: one page view needs the profile several times. */
const RETRY_MS = 10_000;
const MAX_REPLY_BYTES = 64 * 1024;

export interface AiProfileSettings {
  url: string;
  /** This app's own token for the service. */
  token: string;
  /** Where people edit their profile, for a link, or null when the address isn't known. */
  page: string | null;
}

/**
 * The owner's own Claude, ChatGPT and Antigravity plans, which the server's ai-plans service runs.
 * The profile service hands it out only for the server's owner, as a token that works for a few
 * hours, and the `plans` backend in config/connections.yaml uses it as its key.
 */
export const PLANS_PROVIDER = {
  id: "plans",
  env: "AI_PLANS_KEY",
  pattern: /^plans\.[A-Za-z0-9_-]{10,700}\.[0-9a-f]{64}$/,
} as const;

/** One provider's API key, under the variable that backends name in apiKeyEnv. */
export interface ProfileKey {
  env: string;
  key: string;
}

/** The profile can't be read, so whether this person has an AI there isn't known. */
export class ProfileUnreachableError extends Error {
  constructor() {
    super("Your AI profile can't be reached right now. Try again in a few minutes.");
    this.name = "ProfileUnreachableError";
  }
}

function webAddress(value: string): string | null {
  return /^https?:\/\//i.test(value) && URL.canParse(value) ? value : null;
}

/**
 * The AI profile settings, or null unless the address and the token are both set. Also removes the
 * token from `env`, because the model CLIs this app starts inherit the rest of it.
 */
export function takeAiProfileSettings(
  env: Record<string, string | undefined>,
): AiProfileSettings | null {
  const url = env.AI_PROFILE_URL?.trim();
  const token = env.AI_PROFILE_TOKEN?.trim();
  delete env.AI_PROFILE_TOKEN;
  if (!url || !token) return null;
  if (!webAddress(url)) throw new Error("AI_PROFILE_URL must be an http:// or https:// address");
  return { url, token, page: webAddress(env.AI_PROFILE_PAGE?.trim() ?? "") };
}

/** An answer that isn't a profile. Its message is logged, so it never quotes the reply. */
class BadReply extends Error {}

/** The keys in a reply, in its order: the person's first choice comes first. */
function parseKeys(reply: unknown): ProfileKey[] {
  const entries = (reply as { connections?: unknown } | null)?.connections;
  if (!Array.isArray(entries)) throw new BadReply("not a profile");
  const keys = new Map<string, ProfileKey>();
  for (const entry of entries as unknown[]) {
    const { provider, env, key } = (entry ?? {}) as Record<string, unknown>;
    const known =
      PROVIDER_CATALOG.find((p) => p.id === provider && p.env === env) ??
      (provider === PLANS_PROVIDER.id && env === PLANS_PROVIDER.env ? PLANS_PROVIDER : undefined);
    if (!known || typeof key !== "string" || !known.pattern.test(key)) continue;
    if (!keys.has(known.env)) keys.set(known.env, { env: known.env, key });
  }
  return [...keys.values()];
}

async function readReply(res: Response): Promise<unknown> {
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for await (const chunk of res.body ?? []) {
    size += chunk.length;
    if (size > MAX_REPLY_BYTES) throw new BadReply("the reply is too large");
    text += decoder.decode(chunk, { stream: true });
  }
  return JSON.parse(text);
}

/** Why a request failed, for the log. Other errors' messages can quote the token or the reply. */
function reason(error: unknown): string {
  if (error instanceof BadReply) return error.message;
  if (!(error instanceof Error)) return "unknown error";
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : error.name;
}

export interface AiProfilesOptions {
  log?: (message: string) => void;
  /** Milliseconds on a clock that never goes back. */
  now?: () => number;
}

/**
 * The service where each person saves the AI keys that all of the server's apps may use for them.
 * Keys are held in memory only, and neither they, the token nor an email is ever logged.
 */
export class AiProfiles {
  readonly page: string | null;
  // Private to the engine too, so printing this object can't show them.
  readonly #url: string;
  readonly #token: string;
  readonly #log: (message: string) => void;
  readonly #now: () => number;
  /** The last answer for each email, and when it was asked for. */
  readonly #copies = new Map<string, { at: number; keys: ProfileKey[] }>();
  /** The emails whose last request failed, when and why. */
  readonly #failures = new Map<string, { at: number; why: string }>();
  readonly #asking = new Map<string, Promise<void>>();

  constructor(settings: AiProfileSettings, options: AiProfilesOptions = {}) {
    this.page = settings.page;
    this.#url = `${settings.url.replace(/\/+$/, "")}/v1/ai`;
    this.#token = settings.token;
    this.#log = options.log ?? ((m) => console.log(m));
    this.#now = options.now ?? (() => performance.now());
  }

  /**
   * A person's own keys, their first choice first; empty when they have none. `email` must be one
   * the app has verified. Throws ProfileUnreachableError when there is neither an answer nor a
   * recent copy, which callers must never treat as having no keys.
   */
  async keysFor(email: string): Promise<readonly ProfileKey[]> {
    const now = this.#now();
    for (const [who, copy] of this.#copies) {
      if (now - copy.at > KEPT_MS) this.#copies.delete(who);
    }
    const copy = this.#copies.get(email);
    if (copy && now - copy.at < (copy.keys.length ? FRESH_MS : FRESH_EMPTY_MS)) return copy.keys;

    const failure = this.#failures.get(email);
    if (!failure || now - failure.at >= RETRY_MS) {
      let asking = this.#asking.get(email);
      if (!asking) {
        asking = this.#ask(email).finally(() => this.#asking.delete(email));
        this.#asking.set(email, asking);
      }
      await asking;
    }
    const latest = this.#copies.get(email);
    if (!latest || this.#now() - latest.at > KEPT_MS) throw new ProfileUnreachableError();
    return latest.keys;
  }

  async #ask(email: string): Promise<void> {
    const at = this.#now();
    try {
      this.#copies.set(email, { at, keys: await this.#request(email) });
      this.#failures.delete(email);
    } catch (error) {
      const why = reason(error);
      // Once per outage, not on every retry.
      if (this.#failures.get(email)?.why !== why) this.#log(`couldn't read an AI profile: ${why}`);
      this.#failures.set(email, { at: this.#now(), why });
    }
  }

  async #request(email: string): Promise<ProfileKey[]> {
    const res = await fetch(this.#url, {
      method: "POST",
      redirect: "error",
      headers: { authorization: `Bearer ${this.#token}`, "content-type": "application/json" },
      body: JSON.stringify({ email }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      throw new BadReply(`HTTP ${res.status}`);
    }
    return parseKeys(await readReply(res));
  }
}
