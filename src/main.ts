import path from "node:path";
import { parseArgs } from "node:util";
import { App, ROOT } from "./app.ts";
import type { AccountStatus } from "./app.ts";
import { collectText } from "./agents.ts";
import { Planner, targetDate } from "./planner.ts";
import { createServer, startScheduler } from "./server.ts";
import { Store } from "./store.ts";
import { addDays, isoDate } from "./training.ts";
import type { DayPlan } from "./types.ts";

const USAGE = `Usage:
  npm start                         serve the profile page and dashboard (same as "serve")
  npm start -- serve [--port 4317]  serve, and build each day's plan at your plan time
  npm start -- plan [--date YYYY-MM-DD | --today | --tomorrow] [--force]
                                    build a plan now and print it (for cron or launchd)
  npm start -- status               list model accounts, whether each is linked, and usage
  npm start -- ask [--backend <id>] <prompt...>   test a prompt on your models`;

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

export function formatPlan(plan: DayPlan): string {
  const w = plan.workout;
  const m = plan.meals;
  const lines = [
    `# ${plan.date}: ${w.title}`,
    `Split: ${plan.split.label} (${plan.split.why})`,
    ...(plan.flags.length ? [`Flags: ${plan.flags.join(", ")}`] : []),
    "",
    `## Workout · ${w.sessionType} · ~${w.durationMinutes} min`,
    ...(w.warmup.length ? [`Warm-up: ${w.warmup.join("; ")}`] : []),
    ...w.exercises.map(
      (e) =>
        `- ${e.name}: ${e.sets} × ${e.reps}${e.intensity ? ` @ ${e.intensity}` : ""}` +
        `${e.rest ? `, rest ${e.rest}` : ""}${e.notes ? ` (${e.notes})` : ""}`,
    ),
    ...(w.cooldown.length ? [`Cool-down: ${w.cooldown.join("; ")}`] : []),
    ...w.cautions.map((c) => `! ${c}`),
    w.rationale,
    "",
    `## Meals · target ${m.targets.calories} kcal, ${m.targets.proteinG} g protein, ` +
      `${m.targets.carbsG} g carbs, ${m.targets.fatG} g fat`,
    ...m.meals.flatMap((meal) => [
      `- ${meal.slot}: ${meal.title} (${meal.calories} kcal, ${meal.proteinG} g protein, ${meal.prepMinutes} min)`,
      `  ${meal.ingredients.join(", ")}`,
    ]),
    ...m.warnings.map((warning) => `! check: ${warning}`),
    m.rationale,
    "",
    `Written by ${plan.models.exercise} (exercise) and ${plan.models.diet} (diet).`,
  ];
  return lines.join("\n");
}

async function serve(app: App, store: Store, port: number): Promise<void> {
  const planner = new Planner(app, store);
  const deps = { app, store, planner, publicDir: path.join(ROOT, "public") };
  const server = createServer(deps);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  console.log(`Fitness & diet coach on http://localhost:${port}`);
  startScheduler(deps);
  await new Promise<void>((resolve) => {
    process.once("SIGINT", () => server.close(() => resolve()));
    process.once("SIGTERM", () => server.close(() => resolve()));
  });
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      backend: { type: "string" },
      port: { type: "string" },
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

  const app = new App();
  const store = new Store(path.resolve(ROOT, process.env.APP_DATA_DIR || "data"));
  try {
    switch (command) {
      case "serve": {
        const port = Number(values.port || process.env.PORT || 4317);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
          console.error("--port must be a port number");
          return 1;
        }
        await serve(app, store, port);
        return 0;
      }
      case "plan": {
        const profile = store.profile;
        if (!profile) {
          console.error("No profile yet. Run `npm start` and fill in the profile page first.");
          return 1;
        }
        const today = isoDate(new Date());
        const date =
          values.date ??
          (values.today
            ? today
            : values.tomorrow
              ? addDays(today, 1)
              : targetDate(profile, new Date()));
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
          console.error("--date must be YYYY-MM-DD");
          return 1;
        }
        const existing = store.plan(date);
        const plan =
          existing && !values.force
            ? existing
            : await new Planner(app, store).plan(date, (m) => console.error(`· ${m}`));
        console.log(formatPlan(plan));
        return 0;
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
      console.error(error instanceof Error ? error.message : error);
      process.exit(1);
    },
  );
}
