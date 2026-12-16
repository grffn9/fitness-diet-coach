# Fitness Diet Coach Charter

Add multi-user support, Docker containerization, expanded coaching inputs, weekly shopping lists, Travel and Going Out to Eat modes, and sideloadable Android and iOS clients so a user, their family, and their friends can each run personalized daily fitness and diet coaching from one self-hosted instance. Once finished, each person can create an isolated profile covering budget, time limits, equipment, drinking habits, injuries, and OT/PT care; receive varied daily workouts and timed meals with recipes and shopping lists; log sleep and outside sports into their readiness model; get menu recommendations from text or photos at home or while traveling; and use the app from a browser or sideloaded phone build.

## Non-goals

- Publishing to the Google Play Store, Apple App Store, or a public container registry (local builds and sideloading only).
- Providing medical diagnosis or replacing a physician, physical therapist, or occupational therapist.
- Paid cloud hosting, external SaaS databases, paid nutrition APIs, or requiring users to create new AI accounts outside `model-backends`.
- Modifying `model-backends` itself (adapter, CLI flag, or usage changes belong in that package).
- Wearable/HealthKit syncing, social feeds, or cross-user sharing of private profiles, medical notes, or check-ins.

## Constraints

- **Must keep working:** `npm start`, `npm start -- status`, `npm run plan`, evening (20:00) and morning (06:30) scheduling with catch-up, profile medical/injury/allergy enforcement and validation retries, Mifflin-St Jeor + weight-trend macro targets, daily check-ins, weight chart, `npm test` (scripted model, no live keys), `npm run lint`, and `npm run typecheck`.
- **Stack:** Node 24+ with erasable TypeScript in `src/` (no build step, no enums or parameter properties); plain HTML/JS/CSS in `public/` using `textContent` (`h()`/`fill()`, never `innerHTML`) and `el.style` rather than inline styles (CSP); all AI requests routed through `model-backends`. Pass uploaded menu photos directly through `model-backends` (no offline OCR dependency); because CLI backends refuse images while non-CLI backends accept them, skip or fall back past CLI backends for image requests and prompt the user to paste menu text when no image-capable backend is available (assumed).
- **Platforms & packaging:** Core app and tests must run on Windows, macOS, and Linux using path helpers. Provide `Dockerfile` and `docker-compose.yml` persisting `APP_DATA_DIR`. Mobile wraps `public/` with a responsive PWA manifest and a Capacitor project targeting Android SDK (sideloadable debug APK) and an Xcode iOS project for local sideloading, pointed at a configurable server URL (assumed).
- **Data, privacy & auth:** Store per-user profiles, medical/PT/OT notes, plans, check-ins, shopping lists, and trip/dining records under `data/` or `APP_DATA_DIR` (gitignored), isolated per user and never logged or placed in real-person test fixtures. Keep `.env` gitignored (document new vars in `.env.example`), keep API keys out of CLI/MCP child environments (`withoutSecrets`), and never store prompt text in the usage database. Local CLI runs default to `127.0.0.1`, while containerized/LAN mode binds `0.0.0.0` behind username/password session auth sharing the host's `model-backends` connections (assumed).
- **Repo rules:** Leave `.github/workflows/` untouched unless required, and state a one-line reason for any new dependency.

## Done when

- **Multi-user accounts:** Users can register, sign in, and sign out; each user's profile, plans, check-ins, shopping lists, and history are isolated and inaccessible to other users.
- **Docker container:** Building and starting the app with `Dockerfile` / `docker-compose.yml` serves the multi-user UI, passes a health check, and preserves user data in `APP_DATA_DIR` across container restarts.
- **Expanded profile:** A user can save height, weight, target weight/fitness goals, gym vs. home equipment, food budget restrictions, time available for workouts, cooking, and eating, drinking preferences, injuries, and OT/PT status (whether enrolled, condition, recommended exercises/routines, and clinician restrictions).
- **OT/PT & best-practice workouts:** Generated daily workout(s) incorporate active OT/PT routines, respect provider/injury restrictions, fit available equipment and time, and enforce exercise safety guardrails (such as progression bounds, deloads, and clinician-clearance holds).
- **Timed, budgeted meals & recipes:** Generated daily meal plans fit calorie/macro targets, dietary restrictions, food budget, cooking/eating time limits, and drinking preferences, specifying suggested eating times and step-by-step recipes when needed.
- **Weekly shopping list:** The app generates an aggregated weekly shopping list (ingredients and quantities) from a user's 7-day meal plan within budget and dietary constraints, and persists checked-off items per user (assumed).
- **Variety tracking:** Planning across consecutive days avoids repeating identical main meals within a 3-day cooldown or identical workout sessions back-to-back across the history window (assumed).
- **Travel mode:** A user can start a trip specifying location, duration, travel equipment, and primary food source to generate trip-adapted daily workouts and meal guidance without overwriting home profile settings (assumed).
- **Going out to eat:** Standalone and linked from Travel, a user can paste menu text or upload a menu image (routed via `model-backends` to non-CLI image-capable backends, or prompting to paste menu text if only CLI backends are available (assumed)) and receive ranked meal and drink recommendations tailored to their restrictions, allergies, drinking preferences, and remaining daily macros.
- **Sleep & external workouts:** A user can log sleep hours and external workouts (such as playing a sport, with type, duration, and intensity), and subsequent plans update healthiness/readiness state, calorie/macro targets, and training recovery/rotation accordingly.
- **Mobile & sideloading:** `public/` renders cleanly on mobile viewports with a PWA manifest, and the Capacitor setup builds a valid web bundle, Android SDK project for sideloadable APK output, and iOS Xcode project for local device sideloading.
- **Checks pass:** `npm test`, `npm run lint`, and `npm run typecheck` pass cleanly using the scripted model.

## Decisions

- **How should #4 Expand user profile with equipment, budget, time, drinking, and OT/PT fields go on? Its build handed the goal back to be refined, and it isn't built again until you answer.** Use textareas for both: Change the food budget notes and OT/PT condition controls in the profile form from single-line inputs to textareas so multi-line values load and save without stripping line breaks. Matches how the other notes fields in the profile UI already behave.
- **How should #20 Add Going Out to Eat menu text and photo recommendations go on? Its build handed the goal back to be refined, and it isn't built again until you answer.** Fix routing, errors, and UI races: Skip only CLI backends upfront instead of blocking text-* model names, map text-only rejections to 422 MENU_TEXT_REQUIRED, and return 400 for corrupt images. In submitDining(), render the POST result even if history refresh fails and only clear a rejected photo if it is still selected.
