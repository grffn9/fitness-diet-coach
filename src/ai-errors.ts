import { createHash } from "node:crypto";
import { BackendError } from "model-backends";
import type { FailureKind } from "model-backends";

/** What went wrong with a model, in more detail than model-backends' kinds where a person needs it. */
export type Why =
  FailureKind | "no_credit" | "no_model" | "too_long" | "text_only" | "bad_image" | "not_ready";

export interface AiFailure {
  kind: FailureKind;
  why: Why;
  /** The backend's id, for the log. */
  backend: string;
  /** The provider as the person knows it, such as "Google Gemini". */
  provider: string;
  /** True on the person's own key, which only they can fix. */
  own: boolean;
  /** The status the provider answered with, for the log. */
  httpStatus?: number;
  /** How long until a limit is over, when that's known. */
  retryAfterMs?: number;
}

/** A wait in words. Not a time of day, because the server's time zone may not be the reader's. */
function waitText(ms: number | undefined): string {
  if (ms === undefined) return "in a few minutes";
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  const about = (n: number, unit: string) => `in about ${n} ${unit}${n === 1 ? "" : "s"}`;
  if (minutes < 60) return about(minutes, "minute");
  const hours = Math.ceil(minutes / 60);
  return hours < 48 ? about(hours, "hour") : about(Math.ceil(hours / 24), "day");
}

function sentence({ why, provider, own, retryAfterMs }: AiFailure): string {
  const who = own ? `Your own AI (${provider})` : provider;
  const key = own ? `Your ${provider} key` : provider;
  const another = own ? ", or connect another AI in your AI profile" : "";
  switch (why) {
    case "auth":
      return own
        ? `${provider} refused your key. Check it in your AI profile, or connect another AI there.`
        : `${provider} refused this server's key or sign-in. Whoever runs the server can check it with "npm start -- ask hello".`;
    case "rate_limit":
      return `${key} has reached its limit or run out of credit. Try again ${waitText(retryAfterMs)}${another}.`;
    case "no_credit": {
      const again =
        retryAfterMs === undefined ? "" : ` The coach tries it again ${waitText(retryAfterMs)}.`;
      return `${key} has no credit left, has reached its spending limit or has a payment problem. Check the billing with the provider${another}.${again}`;
    }
    case "no_model":
      return own
        ? `${key} can't use the coach's model. Check the key's access with the provider${another}.`
        : `${provider} doesn't offer the coach's model to this server's key. Whoever runs the server can check the model in config/connections.yaml.`;
    case "unavailable":
    case "timeout":
      return `${who} isn't answering right now. Try again in a few minutes.`;
    case "refused":
      return `${who} declined this request.`;
    case "too_long":
      return `This is over ${provider}'s context length. Shorten the menu text or the notes in your profile.`;
    case "bad_image":
      return "The model couldn't read that image. It may be corrupt, too large or an unsupported type.";
    case "cancelled":
      return "The request was cancelled.";
    case "not_ready":
      return 'No AI is ready to answer right now. Whoever runs the server can check it with "npm start -- status".';
    case "bad_request":
    case "text_only":
      return `${who} couldn't handle this request.`;
  }
}

/**
 * A model's failure in the app's own words. A provider's error can quote the API key, so its text
 * goes no further than the adapter: this holds none of it, and neither does its cause.
 */
export class AiError extends BackendError {
  readonly why: Why;
  readonly own: boolean;
  /** All that the log may say about it: which backend, what kind of failure and the HTTP status. */
  readonly brief: string;

  constructor(failure: AiFailure) {
    super(failure.kind, sentence(failure), failure.retryAfterMs);
    this.name = "AiError";
    this.why = failure.why;
    this.own = failure.own;
    this.brief = `${failure.backend}: ${failure.why}`;
    if (failure.httpStatus) this.brief += ` ${failure.httpStatus}`;
  }

  /** The same for any BackendError, so one that didn't come through App can't show its text. */
  static from(error: BackendError): AiError {
    if (error instanceof AiError) return error;
    const { kind, retryAfterMs } = error;
    const model = { backend: "model", provider: "The model", own: false };
    return new AiError({ kind, why: kind, ...model, retryAfterMs });
  }

  /**
   * The HTTP status to answer with: a request the model can't take is the sender's to change. Being
   * out of credit isn't about the request, though Anthropic reports it as a bad one.
   */
  get status(): number {
    return this.kind === "bad_request" && this.why !== "no_credit" ? 400 : 500;
  }

  /** Whether the person can put it right in their AI profile. */
  get inProfile(): boolean {
    return this.own && ["auth", "rate_limit", "no_credit", "no_model"].includes(this.why);
  }
}

/** "1 problem" or "3 problems": all the log says about what was wrong with an answer. */
export const problemCount = (problems: string[]) =>
  `${problems.length} problem${problems.length === 1 ? "" : "s"}`;

/**
 * No answer could be used. The message is for the person: its problems can quote their allergies,
 * rules and restrictions, so the log gets only `brief`.
 */
export class UnusableAnswerError extends Error {
  readonly brief: string;

  constructor(problems: string[]) {
    super(`The model did not return a usable plan: ${problems.join("\n")}`);
    this.name = "UnusableAnswerError";
    this.brief = `the model gave no usable answer (${problemCount(problems)})`;
  }
}

/** An error for the log, without a provider's text or anything about the person. */
export function errorForLog(error: unknown): string {
  if (error instanceof BackendError) return AiError.from(error).brief;
  if (error instanceof UnusableAnswerError) return error.brief;
  return error instanceof Error ? error.message : String(error);
}

/** Tells one API key from another without giving it away. "none" is a CLI or a stored sign-in. */
export function keyMark(key: string | undefined): string {
  return key ? createHash("sha256").update(key).digest("hex").slice(0, 16) : "none";
}

const NO_CREDIT_NOTE = "no credit, ";

/** What the usage database keeps as the reason for a pause: whose it is, by the key's mark. */
export const pauseNote = (mark: string, why: Why) =>
  `${why === "no_credit" ? NO_CREDIT_NOTE : ""}paused for key ${mark}`;

/** What a saved pause is about. */
export const pauseWhy = (reason: string): Why =>
  reason.includes(NO_CREDIT_NOTE) ? "no_credit" : "rate_limit";

/** The mark in a saved pause, or null for one from before pauses had any. */
export function pausedKey(reason: string): string | null {
  return /\bpaused for key ([0-9a-f]{16}|none)$/.exec(reason)?.[1] ?? null;
}
