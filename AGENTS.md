# AGENTS.md

Instructions for every AI coding agent in this repo: Claude Code, GitHub Copilot and Gemini/Antigravity. The tool-specific files (`CLAUDE.md`, `GEMINI.md`, `.github/copilot-instructions.md`) only point here, so this is the one file to keep current.

## Project

A local exercise and diet coach: an exercise agent and a diet agent plan each day from the user's profile (goals, medical history, diet constraints) and the last few weeks of check-ins, served as a loopback web UI with a nightly/morning scheduler. Models are reached through the `model-backends` package. TypeScript on Node 24+ with no build step; the UI is plain HTML/JS in `public/`.

## Commands

- Install: `npm ci`
- Run locally: `npm start` (UI on http://localhost:4317), `npm run plan`, `npm start -- status`
- Test: `npm test` runs everything; `npm run test:unit` runs only `test/`, and `npm run test:acceptance` only `acceptance/` (don't start those with `node --test`: they'd read this computer's real data and accounts)
- Lint / typecheck: `npm run lint` and `npm run typecheck`

## Workflow

- Never commit directly to `main`. Work on a branch named `<engine>/<issue>-<slug>`, e.g. `claude/12-add-login` or `copilot/7-fix-export`.
- Work in a git worktree, never the main checkout, so parallel agents don't collide (`git worktree add ../<repo>-<slug> -b <branch>`; Claude Code uses `.claude/worktrees/`).
- One issue per branch and PR. Put `Closes #<issue>` in the PR body.
- Stay inside the issue's scope. Mention unrelated problems in the PR description instead of fixing them.
- Commit in small, logical steps with imperative messages ("Add login form", not "added stuff").

## Definition of done

- Install, test, lint and typecheck commands above all pass.
- New behavior has a test, or the PR says exactly how it was verified.
- Every acceptance criterion in the issue is checked off or explained.
- The PR template is filled in, including anything left undone. Fill in every section; write "None" rather than deleting one.

## Rules

- Never commit secrets. Config goes in `.env` (gitignored); add every new variable to `.env.example` with a placeholder.
- Don't change `.github/workflows/` unless the issue asks for it.
- Don't add a dependency without a one-line reason in the PR.
- Code must work on Windows, macOS and Linux: use path helpers, not hard-coded separators or shell-specific scripts.
- TypeScript must stay erasable (no enums or parameter properties), because Node runs `src/` directly.
- Reach models only through `model-backends`. A fix to an adapter, the CLI flags or usage reading belongs in that package, not here, so every app gets it.
- Behind Cloudflare Access (`src/access.ts`), `createServer` verifies the token before it answers anything but the health check. Never add a route above that check.
- A signed-in person's AI comes only from `askerFor()` in `src/server.ts`: their own keys, else the server's if `AI_ALLOWED_EMAILS` lists them. A profile that can't be read (`ProfileUnreachableError`) is an error they see, never "no AI", so it can't end up on the server's. Profile keys stay in memory.
- Keep any server loopback-only, and API keys out of CLI and MCP child environments (`withoutSecrets`).
- CLI backends run tool-free in the empty sandbox folder. The one exception is agent mode, `--folder` / `ask({ folder })`: only CLI backends run there, inside that folder, with tools on.
- Never store prompt text in the usage database.
- A provider's error can quote the API key, so its text stops in `App.ask()`, which throws an `AiError` in the app's own words. Never show, log or store anything else about it, and log errors through `errorForLog()`.
- Never show a guessed limit or usage figure as data, in the UI or the shipped config: show the provider's real numbers, a cap the user set (labelled as theirs), or say there are no numbers and why.

## Learned conventions

- Model text reaches the page only through `textContent` (the `h()` / `fill()` helpers in `public/app.js`), never `innerHTML`.
- UI changes follow `DESIGN.md`: use the tokens in `public/styles.css`, and pen blue only for what a person taps or fills in.
- The CSP blocks inline styles: set dynamic styles through `el.style`, not a `style` attribute.
- Profile, medical notes and check-ins stay in `data/` (gitignored); never log them or put them in test fixtures from a real person.
- Prompts that read user-entered text (therapy notes, medical notes) tell the model to infer what it can from any format; never describe an expected structure.

<!-- When an agent gets something wrong in this repo, add a one-line rule here so no agent repeats it. -->

## Charter non-goals (do not build)

- No publishing to the Google Play Store, Apple App Store, or a public container registry (local builds and sideloading only).
- No medical diagnosis or replacing a physician, physical therapist, or occupational therapist.
- No paid cloud hosting, external SaaS databases, paid nutrition APIs, or requiring users to create new AI accounts outside `model-backends`.
- Do not modify `model-backends` itself (adapter, CLI flag, or usage changes belong in that package).
- No wearable/HealthKit syncing, social feeds, or cross-user sharing of private profiles, medical notes, or check-ins.

## Charter constraints

- **Must keep working:** `npm start`, `npm start -- status`, `npm run plan`, evening (20:00) and morning (06:30) scheduling with catch-up, profile medical/injury/allergy enforcement and validation retries, Mifflin-St Jeor + weight-trend macro targets, daily check-ins, weight chart, `npm test` (scripted model, no live keys), `npm run lint`, and `npm run typecheck`.
- **Images & menu photos:** Pass uploaded menu photos directly through `model-backends` (no offline OCR dependency); skip or fall back past CLI backends for image requests and prompt the user to paste menu text when no image-capable backend is available.
- **Containers & mobile:** Provide `Dockerfile` and `docker-compose.yml` persisting `APP_DATA_DIR`. Wrap `public/` with a responsive PWA manifest and a Capacitor project targeting Android SDK (sideloadable debug APK) and an Xcode iOS project for local sideloading, pointed at a configurable server URL.
- **Networking & auth:** Local CLI runs default to `127.0.0.1`; containerized/LAN mode binds `0.0.0.0` behind username/password session auth sharing the host's `model-backends` connections. Isolate all per-user profiles, medical/PT/OT notes, plans, check-ins, shopping lists, and trip/dining records under `data/` or `APP_DATA_DIR`.
- **Acceptance tests:** Do not modify files under `acceptance/`.
