import { createRemoteJWKSet, jwtVerify } from "jose";
import type { JWTVerifyGetKey } from "jose";

/** Cloudflare Access adds this signed token to every request it lets through. */
export const ACCESS_HEADER = "cf-access-jwt-assertion";
/** Cloudflare answers this path itself, on every hostname behind Access. */
export const ACCESS_LOGOUT_PATH = "/cdn-cgi/access/logout";

const REQUIRED = ["CF_ACCESS_TEAM_DOMAIN", "CF_ACCESS_AUD", "ALLOWED_EMAILS"] as const;
const CLOCK_TOLERANCE_SECONDS = 60;

export interface AccessSettings {
  /** https://<team>.cloudflareaccess.com: the token's issuer, which also publishes its keys. */
  issuer: string;
  audience: string;
  allowedEmails: ReadonlySet<string>;
  /** Which of them may use the server's AI accounts. "*" is all of them, and empty is nobody. */
  aiEmails: ReadonlySet<string>;
}

/** A request without a valid token for an allowed email. The message never holds token contents. */
export class AccessDenied extends Error {
  /** False when the request carried no token, as health checks don't. */
  readonly hadToken: boolean;

  constructor(reason: string, hadToken = true) {
    super(reason);
    this.name = "AccessDenied";
    this.hadToken = hadToken;
  }
}

/** The issuer from a team domain as people write it: a team name, a host or an https:// address. */
function teamIssuer(teamDomain: string): string {
  const host = teamDomain.includes(".") ? teamDomain : `${teamDomain}.cloudflareaccess.com`;
  try {
    const url = new URL(host.includes("://") ? host : `https://${host}`);
    if (url.protocol === "https:" && url.href === `${url.origin}/`) return url.origin;
  } catch {
    // Not an address: reported below.
  }
  throw new Error("CF_ACCESS_TEAM_DOMAIN must look like https://<team>.cloudflareaccess.com");
}

function emailSet(list: string | undefined): ReadonlySet<string> {
  return new Set(
    (list ?? "")
      .toLowerCase()
      .split(/[\s,;]+/)
      .filter(Boolean),
  );
}

/**
 * The Cloudflare Access settings, or null when the app runs without it and uses its own accounts.
 * Throws when they are incomplete, and when APP_ENV=production has none, so a server that should
 * be behind Access never falls back to open registration.
 */
export function accessSettings(env: Record<string, string | undefined>): AccessSettings | null {
  const value = (name: (typeof REQUIRED)[number]) => env[name]?.trim() ?? "";
  const missing = REQUIRED.filter((name) => !value(name));
  const production = env.APP_ENV?.trim().toLowerCase() === "production";
  if (missing.length === REQUIRED.length && !production) return null;
  if (missing.length) {
    throw new Error(
      `Cloudflare Access sign-in is missing ${missing.join(", ")}. ` +
        `To run without Cloudflare, leave ${REQUIRED.join(", ")} and APP_ENV empty.`,
    );
  }
  return {
    issuer: teamIssuer(value("CF_ACCESS_TEAM_DOMAIN")),
    audience: value("CF_ACCESS_AUD"),
    allowedEmails: emailSet(env.ALLOWED_EMAILS),
    aiEmails: emailSet(env.AI_ALLOWED_EMAILS),
  };
}

/** Checks Access tokens. Headers that only claim an email are never read. */
export class AccessVerifier {
  private readonly settings: AccessSettings;
  private readonly keys: JWTVerifyGetKey;

  /** `keys` defaults to the team's published keys, fetched when needed and cached. */
  constructor(settings: AccessSettings, keys?: JWTVerifyGetKey) {
    this.settings = settings;
    this.keys = keys ?? createRemoteJWKSet(new URL("/cdn-cgi/access/certs", settings.issuer));
  }

  allows(email: string): boolean {
    return this.settings.allowedEmails.has(email.toLowerCase());
  }

  /** Whether this person's requests may run on the server's own AI accounts. */
  mayUseAi(email: string): boolean {
    const { aiEmails } = this.settings;
    return this.allows(email) && (aiEmails.has("*") || aiEmails.has(email.toLowerCase()));
  }

  /** The verified, lower-case email of whoever sent the request. Throws AccessDenied otherwise. */
  async verify(token: string | string[] | undefined): Promise<string> {
    if (typeof token !== "string" || !token) throw new AccessDenied("no Access token", false);
    let email: unknown;
    try {
      const { payload } = await jwtVerify(token, this.keys, {
        algorithms: ["RS256"],
        issuer: this.settings.issuer,
        audience: this.settings.audience,
        requiredClaims: ["exp"],
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
      });
      email = payload.email;
    } catch (error) {
      throw new AccessDenied(error instanceof Error ? error.message : "token not valid");
    }
    if (typeof email !== "string" || !this.allows(email)) {
      throw new AccessDenied("the token's email is not in ALLOWED_EMAILS");
    }
    return email.toLowerCase();
  }
}
