import path from "node:path";
import { parseArgs } from "node:util";
import { BackendError } from "model-backends";
import { accessSettings, AccessVerifier } from "./access.ts";
import { AiError } from "./ai-errors.ts";
import { AiProfiles, takeAiProfileSettings } from "./ai-profiles.ts";
import { App, mealPlanLines, resolveDataDir, ROOT } from "./app.ts";
import type { AccountStatus } from "./app.ts";
import { type Asker, collectText } from "./agents.ts";
import { AuthStore } from "./auth.ts";
import { currentPlan, Planner, targetDate } from "./planner.ts";
import { calendarDateProblem, isCalendarDate } from "./profile.ts";
import { askerFor, createServer, parseAllowedOrigins, startScheduler } from "./server.ts";
import { Store } from "./store.ts";
import { EQUIPMENT_LABELS, FOOD_SOURCE_INFO } from "./travel.ts";
import { addDays, isoDate } from "./training.ts";
import type { DayPlan, ExerciseItem, Profile, PublicUser } from "./types.ts";

const USAGE = `Usage:
  npm start                         serve the profile page and dashboard (same as "serve")
  npm start -- serve [--host 127.0.0.1] [--port 4317]
                                    serve behind session auth, and build each day's plan at your plan time
  npm start -- plan [--user <username>] [--date YYYY-MM-DD | --today | --tomorrow] [--force]
                                    build a plan now and print it (for cron or launchd)
  npm start -- status               list model accounts, whether each is linked, and usage
  npm start -- ask [--backend <id>] <prompt...>   test a prompt on your models`;

/** An error in words. A model's also names the backend and the kind, never its provider's text. */
function describe(error: unknown): string {
  if (error instanceof BackendError) {
    const failure = AiError.from(error);
    return `${failure.message} (${failure.brief})`;
  }
  return error instanceof Error ? error.message : String(error);
}

function percent(remaining: number): string {
  return `${Math.round(remaining * 100)}% left`;
}

function printStatus(accounts: AccountStatus[]): void {
  for (const account of accounts) {
    const state = account.linked
      ? `linked (${account.ready}/${account.models} models)`
      : `not linked: ${account.reason}`;
    console.log(`${account.label} [${account.kind}]: ${state}`);
    if (!account.linked) {
      for (const key of account.keys.filter((key) => !key.set)) {
        console.log(`  set ${key.name} in .env${key.url ? ` (get one at ${key.url})` : ""}`);
      }
      if (account.cli && !account.cli.installed) console.log(`  install: ${account.cli.install}`);
      if (account.cli) console.log(`  sign in: ${account.cli.signIn}`);
      if (account.signIn) console.log(`  ${account.signIn}`);
    }
    const usage = account.usage;
    if (usage.source === "none") {
      console.log(`  usage: no numbers. ${usage.reason}`);
      continue;
    }
    for (const limit of usage.limits) {
      const scope = limit.model ? ` ${limit.model}` : "";
      console.log(
        `  usage (${usage.source}):${scope} ${limit.window} ${limit.metric} ` +
          `${limit.used}/${limit.limit}, ${percent(limit.remaining)}`,
      );
    }
  }
}

function exerciseLines(exercises: ExerciseItem[]): string[] {
  return exercises.map(
    (e) =>
      `- ${e.name}: ${e.sets} × ${e.reps}${e.intensity ? ` @ ${e.intensity}` : ""}` +
      `${e.rest ? `, rest ${e.rest}` : ""}${e.notes ? ` (${e.notes})` : ""}`,
  );
}

export function formatPlan(plan: DayPlan): string {
  const w = plan.workout;
  const m = plan.meals;
  const lines = [
    `# ${plan.date}: ${w.title}`,
    `Split: ${plan.split.label} (${plan.split.why})`,
    ...(plan.flags.length ? [`Flags: ${plan.flags.join(", ")}`] : []),
    ...(plan.travel
      ? [
          `Travel: ${plan.travel.location} · ${EQUIPMENT_LABELS[plan.travel.equipment]} · ` +
            FOOD_SOURCE_INFO[plan.travel.primaryFoodSource].label,
        ]
      : []),
    ...(plan.place ? [`Location: ${plan.place.name}`] : []),
    ...(plan.trainingChoice
      ? [`Training: ${plan.trainingChoice === "gym" ? "at the gym" : "at home"}`]
      : []),
    "",
    `## Workout · ${w.sessionType} · ~${w.durationMinutes} min`,
    ...(w.warmup.length ? [`Warm-up: ${w.warmup.join("; ")}`] : []),
    ...exerciseLines(w.exercises),
    ...(w.cooldown.length ? [`Cool-down: ${w.cooldown.join("; ")}`] : []),
    ...w.cautions.map((c) => `! ${c}`),
    w.rationale,
    "",
    ...(w.extraSessions ?? []).flatMap((s) => [
      `## ${s.timing ? `${s.timing} · ` : ""}${s.title} · ~${s.durationMinutes} min`,
      ...exerciseLines(s.exercises),
      ...(s.notes ? [s.notes] : []),
      "",
    ]),
    `## Meals · target ${m.targets.calories} kcal, ${m.targets.proteinG} g protein, ` +
      `${m.targets.carbsG} g carbs, ${m.targets.fatG} g fat`,
    ...(m.targets.caution ? [`! ${m.targets.caution}`] : []),
    ...(m.targetsNote ? [`! ${m.targetsNote}`] : []),
    ...mealPlanLines(m),
    m.rationale,
    "",
    plan.models.diet
      ? `Written by ${plan.models.exercise} (exercise) and ${plan.models.diet} (diet).`
      : `Written by ${plan.models.exercise} (exercise).`,
  ];
  return lines.join("\n");
}

async function serve(
  app: App,
  auth: AuthStore,
  host: string,
  port: number,
  allowedOrigins: string[],
  access?: AccessVerifier,
  profiles?: AiProfiles,
): Promise<void> {
  const planners = new Map<string, Planner>();
  const deps = {
    app,
    auth,
    access,
    profiles,
    asker: app,
    planners,
    host,
    allowedOrigins,
    trustProxy: /^(1|true)$/i.test(process.env.TRUST_PROXY ?? ""),
    publicDir: path.join(ROOT, "public"),
  };
  const server = createServer(deps);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  const displayHost = host === "127.0.0.1" ? "localhost" : host;
  console.log(
    `Fitness & diet coach on http://${displayHost}:${port}, ` +
      (access ? "signing in through Cloudflare Access" : "with its own accounts"),
  );
  startScheduler(deps);
  await new Promise<void>((resolve) => {
    process.once("SIGINT", () => server.close(() => resolve()));
    process.once("SIGTERM", () => server.close(() => resolve()));
  });
}

export async function buildOrLoadPlan(
  asker: Asker,
  store: Store,
  profile: Profile,
  options: { date?: string; today?: boolean; tomorrow?: boolean; force?: boolean },
): Promise<{ plan: DayPlan } | { error: string }> {
  const today = isoDate(new Date());
  const date =
    options.date ??
    (options.today
      ? today
      : options.tomorrow
        ? addDays(today, 1)
        : targetDate(profile, new Date()));
  if (!isCalendarDate(date)) return { error: calendarDateProblem("--date") };
  const existing = currentPlan(store.plan(date), store, profile, today);
  const plan =
    existing && !options.force
      ? existing
      : // The person's own terminal, about to show the whole plan, so with the details.
        await new Planner(asker, store).plan(date, (m, personal) =>
          console.error(`· ${personal ?? m}`),
        );
  return { plan };
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      backend: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      user: { type: "string" },
      date: { type: "string" },
      today: { type: "boolean" },
      tomorrow: { type: "boolean" },
      force: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command = "serve", ...rest] = positionals;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }

  // For every command, so that no model CLI inherits the token.
  const profileSettings = takeAiProfileSettings(process.env);
  const dataDir = resolveDataDir(process.env);
  const app = new App({ dataDir });
  try {
    switch (command) {
      case "serve": {
        const host = (values.host || process.env.HOST || "127.0.0.1").trim();
        if (!host) {
          console.error("--host must not be empty");
          return 1;
        }
        const port = Number(values.port || process.env.PORT || 4317);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          console.error("--port must be a port number");
          return 1;
        }
        const settings = accessSettings(process.env);
        const access = settings ? new AccessVerifier(settings) : undefined;
        if (settings && !settings.aiEmails.size) {
          console.log("AI_ALLOWED_EMAILS is empty, so nobody can use this server's AI yet");
        }
        // An email is only proven by Access sign-in, so nobody's keys are asked for without it.
        const profiles = access && profileSettings ? new AiProfiles(profileSettings) : undefined;
        if (profiles) console.log("AI profiles are on: people can use the AI in their own profile");
        else if (profileSettings) {
          console.log("AI_PROFILE_URL is ignored: AI profiles need Cloudflare Access sign-in");
        }
        const auth = new AuthStore(dataDir);
        const allowedOrigins = parseAllowedOrigins(process.env.CORS_ORIGINS);
        await serve(app, auth, host, port, allowedOrigins, access, profiles);
        return 0;
      }
      case "plan": {
        const auth = new AuthStore(dataDir);
        // Each person is planned for on the AI the server would give them, and behind Access that
        // depends on who they are.
        const settings = accessSettings(process.env);
        const access = settings ? new AccessVerifier(settings) : undefined;
        const profiles = access && profileSettings ? new AiProfiles(profileSettings) : undefined;
        const askerOf = (user: PublicUser) => askerFor({ app, asker: app, access, profiles }, user);
        const targets: { label?: string; store: Store; profile: Profile; asker: Asker }[] = [];
        // One person's failure is reported and never stops the plans of the rest.
        let failures = 0;
        const reportFailure = (label: string | undefined, error: unknown) => {
          console.error((label ? `${label}: ` : "") + describe(error));
          failures++;
        };
        /** Adds the person to the targets if they have a profile. Opening their data can fail. */
        const addTarget = (label: string | undefined, asker: Asker, open: () => Store | null) => {
          try {
            const store = open();
            const profile = store?.profile;
            if (store && profile) targets.push({ label, store, profile, asker });
          } catch (error) {
            reportFailure(label, error);
          }
        };
        if (values.user) {
          const user = auth.findUser(values.user);
          if (!user) {
            console.error(`Unknown user "${values.user}". Register in the web UI first.`);
            return 1;
          }
          const userStore = auth.storeFor(user.id);
          if (!userStore.profile) {
            console.error(
              `No profile yet for "${user.username}". Sign in and fill in the profile page first.`,
            );
            return 1;
          }
          targets.push({ store: userStore, profile: userStore.profile, asker: askerOf(user) });
        } else {
          const users = auth.listUsers();
          for (const user of users) {
            if (access && !access.allows(user.username)) continue;
            addTarget(user.username, askerOf(user), () => auth.storeFor(user.id));
          }
          // Nobody signs in to the single-user data behind Access, so nobody was given AI for it.
          if (!access) {
            addTarget(users.length ? "legacy" : undefined, app, () => auth.legacyStore());
          }
        }
        if (!targets.length && !failures) {
          console.error("No profile yet. Run `npm start` and fill in the profile page first.");
          return 1;
        }
        const several = targets.length + failures > 1;
        let printed = 0;
        for (const { label, store, profile, asker } of targets) {
          let text: string;
          try {
            const result = await buildOrLoadPlan(asker, store, profile, values);
            if ("error" in result) {
              // The date is wrong for everyone.
              console.error(result.error);
              return 1;
            }
            text = formatPlan(result.plan);
          } catch (error) {
            reportFailure(label, error);
            continue;
          }
          if (several && label) {
            if (printed > 0) console.log("\n---\n");
            console.log(`User: ${label}`);
          }
          console.log(text);
          printed++;
        }
        return failures ? 1 : 0;
      }
      case "status":
        printStatus(await app.status());
        return 0;
      case "ask": {
        const prompt = rest.join(" ").trim();
        if (!prompt) {
          console.error("ask needs a prompt");
          return 1;
        }
        const { text, model } = await collectText(
          app,
          prompt,
          values.backend ? { backend: values.backend } : {},
          (m) => console.error(`· ${m}`),
        );
        console.log(text);
        console.error(`— ${model}`);
        return 0;
      }
    }
    console.error(`Unknown command ${command}\n\n${USAGE}`);
    return 1;
  } finally {
    app.close();
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(describe(error));
      process.exit(1);
    },
  );
}
