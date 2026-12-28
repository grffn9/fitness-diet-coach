# fitness-diet-coach

[![CI](https://github.com/grffn9/fitness-diet-coach/actions/workflows/ci.yml/badge.svg)](https://github.com/grffn9/fitness-diet-coach/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

A self-hosted exercise and diet coach for you and the people you invite, each with their own account and private data. Every evening it plans tomorrow, or every morning it plans today: a workout from an **exercise agent**, and calorie and macro targets with a question for each meal: what do you want? The **diet agent** then writes the meals you ask it for. Both read your profile and the last few weeks of check-ins, so each plan follows from what you actually did.

- **Profile setup first, one section per page.** Each page is saved as you continue, so setup can stop and pick up where it left off; the coach plans nothing until the last page is done. Age, height, weight, goals, training days (or let the coach choose them), where you train (up to six other locations, each with its own equipment), medical conditions, injuries, medications, pasted medical records, diet style, constraints (gluten-free, dairy-free, halal and more), allergies, dislikes, favorite meals and when to plan.
- **Exercise agent.** Picks the training split (full body, upper/lower, push/pull/legs, PPL + upper/lower, PPL ×2, or full body + conditioning) from your days, experience, goal and medical flags. It rotates sessions, so a skipped leg day comes back, and progresses from logged loads and RPE. It also turns conditions and injuries into hard rules (knee, shoulder, back, high blood pressure, heart, pregnancy and others). A condition that needs a clinician's go-ahead (such as a heart condition, pregnancy, a recent birth or surgery, a head injury, stroke, aneurysm, seizures or fainting) holds you to moderate full-body sessions until you mark yourself cleared. Diabetes (not prediabetes) only rules out vigorous training until then: effort stays at RPE 6 or below, with no sprints or HIIT, and the rest of your plan is unchanged. High blood pressure (RPE 7), heart conditions and pregnancy (RPE 6) keep their effort cap after that. Your notes can also rule a condition out: "no surgery", "denies chest pain" or "no heart disease, diabetes or stroke" sets nothing. When the wording leaves any doubt ("no surgery yet", "no chest pain at rest"), the condition still counts, and notes never undo one you ticked. Under any of these limits except the diabetes one, a working exercise has to say how hard it is, with an RPE or a word such as "easy": "60 kg", "AMRAP" or "hard" alone is sent back.
- **Diet agent.** Calorie and macro targets come from Mifflin-St Jeor and your goal, adjusted for training or rest day and for your weight trend: a stalled cut drops 150 kcal, and losing too fast adds it back. Your latest weigh-in in a check-in sets the weight, however old it is; the one on your profile counts only until you log one. During pregnancy, neither your goal, a rest day nor your weight trend lowers calories. With an optional due date on your profile, the second and third trimesters add about 340 and 450 kcal a day, if the weight on your profile, read as your weight before pregnancy, has a BMI of 18.5 to 24.9. Without a date, outside that range, under 18, with more than one baby in your notes or over two weeks past the date, nothing is added and the targets say to ask your clinician. The same goes if you're under 18, your BMI is under 18.5, your notes mention an eating disorder, or you're at or below your target weight (with a goal to build muscle or strength, calories then just stay at maintenance or above), and the targets say why. Protein goes by your weight and goal, but only up to the weight at BMI 25 for your height; weight above that adds none. With kidney disease, ticked or in your medical notes, protein isn't set by your goal: it's a careful 0.8 g per kg, a low-protein day isn't sent back for more, and a number your clinician gave you comes first. During pregnancy the target has at least 175 g of carbs a day, whatever your diet and goal: where low calories would leave less, fat and then protein make room, and the targets say so. Rebalancing the day keeps to that minimum as far as the calories left allow, and says when it can't. Keto keeps carbs at 25 g, except during pregnancy: then you get the usual split, and the targets say why. Keto with diabetes comes with a note to check with your clinician first. The agent reads your medical notes for every meal and restaurant pick it suggests. The app checks every ingredient and drink against your constraints, allergies and dislikes, and reads group words such as "nuts", "shellfish" or "dairy" as the foods in them. An allergy can be a sentence: "allergic to peanuts or kiwi" checks both, and "no known allergies" checks nothing. Oats count as gluten unless they are named as gluten-free. Halal rules out pork, gelatin and alcohol, also in cooking, but not vinegar or alcohol-free drinks. Kosher rules out pork, shellfish, rabbit and fish such as catfish and eel, and meat or poultry with dairy in one meal. A food named as halal or kosher, or as a version from another meat or plants, such as "halal beef pepperoni" or "turkey bacon", passes. Low sodium rules out foods that are salty as sold, such as canned soup, sausage, olives and cheddar, unless they're named as a low-sodium or no-salt-added version; it doesn't add up the day's sodium. Low FODMAP rules out wheat, rye, barley, milk, yogurt, beans, garlic, onion and fruit such as apples and peaches, but not swaps such as gluten-free bread, spelt sourdough, lactose-free milk or garlic-infused oil; portions aren't checked. Recipe steps and instructions are read too, for your allergies and free-from constraints such as dairy-free: a step that adds a food the ingredients don't list is caught, while "no peanuts", "check the label for nuts" or "cook the pasta" for gluten-free pasta is not. If a meal breaks one, the agent is asked again, and anything still left is flagged on the dashboard.
- **Guided workout.** The Exercise tab sums up the day's session: its length, sets, muscles and exercises. **Start workout** walks through it one step at a time, with what each exercise works, how to do it, a count of the sets and a timer for the rest between them. A sound marks the end of a rest, unless you mute it, and the screen stays on until you leave or finish. Finishing opens the check-in with the workout filled in, to save then or later.
- **Dashboard.** Today's and tomorrow's plan, macro bars, a daily check-in (workout done, RPE, soreness, pain, weight, meal adherence, sleep, energy and external workouts), readiness, a weight chart and recent history. **Calendar**, beside Today and Tomorrow, opens any earlier day you have a plan, check-in or logged meal for, to read only, with each exercise's sets, reps and loads. API: `GET /api/days` (every saved day before today, with its workout title and status) and `GET /api/day?date=` (that day's plan, check-in and meals).
- **Around the plan.** A weekly shopping list from seven days of meals, a travel mode that plans around the equipment and food you will have on a trip without touching your home settings, and menu picks when you eat out, from pasted menu text or a photo.
- **Anywhere.** Runs on your computer, in Docker, or on your phone as an installable web app or a sideloaded Android or iOS build.

It is built on [agent-app-template](https://github.com/grffn9/agent-app-template), so plans run on whatever AI you already pay for through [model-backends](https://github.com/grffn9/model-backends). That can be a subscription CLI (Claude Code, Copilot, Codex, Antigravity), an API key, or an OpenAI-compatible host. Each request falls back to the next account on a limit or outage.

> Not medical advice. The coach plans around what you tell it, but it is not a clinician. Stop and see one if something hurts.

## Install

Needs Node 24+ and at least one model account that model-backends can reach.

```bash
git clone https://github.com/grffn9/fitness-diet-coach.git
cd fitness-diet-coach
npm ci
cp .env.example .env
npm start -- status
```

`status` lists each account in `config/connections.yaml`, whether it's linked and how to link it. Delete the accounts you don't have.

## Use

```bash
npm start
```

Open http://localhost:4317, create an account, and answer the profile one section at a time; finishing the last page opens the dashboard. It builds the first plan there. While the server runs, it builds the next plan at your plan time:

- **Evening mode** at 20:00 plans tomorrow.
- **Morning mode** at 06:30 plans today.

If the server was off at plan time, it catches up when it starts. Check in at the end of each day; the next plan uses it.

To plan without the server running, for example from cron or launchd:

```bash
npm run plan                    # the next scheduled day, for every account with a profile
npm run plan -- --user sam      # one account
npm run plan -- --today --force # rebuild today's plan
```

With several accounts, one that fails is named in the error and the rest still get their plans. The command then exits with code 1.

```text
# 2026-11-27: Upper Body – Controlled Strength + Aerobic Finish
Split: Upper / Lower (4 training days: upper/lower trains each muscle twice a week with room to recover.)
Flags: hypertension, knee

## Workout · upper · ~60 min
- Flat Dumbbell Bench Press: 3 × 8-10 @ RPE 6-7, rest 2-3 min (Exhale as you press…)
- Chest-Supported Dumbbell Row (incline bench): 3 × 10-12 @ RPE 7, rest 2 min
…
! No breath holding or Valsalva on any lift: exhale during the effort…

## Meals · target 2090 kcal, 172 g protein, 204 g carbs, 65 g fat
- Breakfast: Blueberry Chia Protein Overnight Oats (495 kcal, 40 g protein, 5 min)
…
Written by Claude Code · Opus 5.5 (exercise) and Claude Code · Opus 5.5 (diet).
```

A crontab line for 8 pm every night:

```text
0 20 * * * cd /path/to/fitness-diet-coach && npm run plan >> data/plan.log 2>&1
```

### Container (Docker)

Run the multi-user web UI in a container with persistent data:

```bash
cp .env.example .env   # add any API keys you use; PORT is optional (default 4317)
docker compose up -d --build
```

The container runs `src/main.ts` directly on Node 24+ as an unprivileged user, binds `0.0.0.0` behind session auth, and sets `APP_DATA_DIR=/data` backed by the `coach_data` volume so registered users, profiles, plans, check-ins and `usage.db` persist across restarts. Check container health with `docker compose ps` (uses `GET /health`).

Compose passes on every setting in `.env.example` except `HOST` and `APP_DATA_DIR`, which it sets itself. After changing `.env`, run `docker compose up -d` again to apply it.

If one account's `users/<id>/coach.json` can't be read, only that account stops working: everyone else keeps their pages and nightly plans, and the log names the file, at most once an hour. Once the file is fixed the account works again without a restart. The server won't start without a readable `auth.json`, since nobody could sign in. A file that is valid JSON but the wrong shape, such as a list where the plans by date belong, counts as unreadable too, and is left as it is.

The first account made with a password takes over the data from before there were accounts, `coach.json` right in the data folder, and that file is then deleted. If it can't be, the account works anyway. The log says why, and the next start or sign-in to that account brings over anything new in the file and tries again. The file stays if it holds something that differs from the account: delete it yourself once you don't need it.

Or build and run with `docker` directly:

```bash
docker build -t fitness-diet-coach .
docker run -d --name fitness-diet-coach -p 4317:4317 -v coach_data:/data --env-file .env -e HOST=0.0.0.0 -e APP_DATA_DIR=/data fitness-diet-coach
```

Keep both `-e` settings: `--env-file` passes on the empty `HOST=` and `APP_DATA_DIR=` lines from `.env.example`, which would replace the image's own values. If you set `PORT` in `.env`, change `-p` to match.

The image has no model CLIs, so the container needs at least one API key from `.env`, and everyone who signs in shares it. (Behind Cloudflare Access you choose who does, and people can [bring their own](#ai-profiles).) Set `TZ` too: without it a container runs on UTC, so plan times and the day itself are off.

A volume made before the container stopped running as root still belongs to root. Hand it over once:

```bash
docker compose run --rm --user root --cap-add CHOWN coach chown -R node:node /data
```

### Sign-in and sign-up limits

With the app's own accounts, five wrong passwords for one username from one address stop sign-in to that username from there until 15 minutes after the first of them. Twenty from one address over all usernames stop every sign-in from there. Ten new accounts from one address stop sign-up from there until 15 minutes after the first of them. Other addresses aren't affected. Restarting the app clears the counts.

Behind a reverse proxy every visitor seems to come from the proxy's address, so they share those limits. If the proxy is the only way to reach the app and adds the visitor's address to the end of `X-Forwarded-For`, set `TRUST_PROXY=true` to count each visitor separately. Otherwise leave it empty, because anyone who reaches the app directly could make up an address.

### Behind Cloudflare Access

On a server behind a Cloudflare tunnel, people can sign in once with [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/) and skip the app's own passwords. Set these and restart:

| Variable                | Value                                                                   |
| ----------------------- | ----------------------------------------------------------------------- |
| `APP_ENV`               | `production`, so the app refuses to start if one of the rest is missing |
| `CF_ACCESS_TEAM_DOMAIN` | `https://<team>.cloudflareaccess.com`                                   |
| `CF_ACCESS_AUD`         | The Access application's AUD tag                                        |
| `ALLOWED_EMAILS`        | Who may use the app, separated by commas                                |

Nobody can use the server's AI accounts until you say who. List them in `AI_ALLOWED_EMAILS`, separated by commas (`*` means everyone in `ALLOWED_EMAILS`), and restart. Everyone else can still sign in, fill in their profile and check in, but unless they [bring their own AI](#ai-profiles), plans, menu advice and new shopping list days answer that the AI isn't switched on for them, and the nightly run skips them. `npm run plan` follows both lists too.

The app then checks the signed token Access adds to every request: its signature, issuer, audience and expiry, and that its email is on the list. Anything else gets a 403, except `GET /health`. An email gets its own account on its first visit. Creating accounts and signing in with a password are off, and **Sign out** ends the Access session. Taking an email off the list and restarting locks that person out and stops their nightly plans; their data stays in `APP_DATA_DIR`.

Accounts made with a password don't carry over. To keep one's data, sign in through Access once, then copy its `users/<old id>/coach.json` over the new account's while the app is stopped. `auth.json` lists the ids.

The sideloaded phone app can't sign in through Access, so on a phone open the address in the browser and choose "Add to Home Screen". The sideloaded app still works with a server that uses the app's own accounts.

### AI profiles

If you run several apps for the same people, you can host one small service where each person saves their own AI keys, and the coach uses the signed-in person's. It needs Cloudflare Access sign-in, because that is what proves an email. Without it, or without both of the first two settings, nothing changes.

| Variable           | Value                                                                  |
| ------------------ | ---------------------------------------------------------------------- |
| `AI_PROFILE_URL`   | The service's address, such as `http://ai-profiles:8091`               |
| `AI_PROFILE_TOKEN` | This app's token for it                                                |
| `AI_PROFILE_PAGE`  | Optional: where people edit their profile, for a link on the dashboard |

Who gets which AI:

- **Keys in their profile:** their plans and menu advice run on those, whether or not `AI_ALLOWED_EMAILS` lists them, and the nightly run includes them. If a key fails, the next of their own is tried, never the server's.
- **No keys there:** they get the server's AI if `AI_ALLOWED_EMAILS` lists them. Otherwise they're told to connect one.
- **The service can't be reached:** the coach uses a copy up to 10 minutes old, then says the profile can't be reached, even to someone on the list. The nightly run tries again every minute.

The coach can use a key for any provider in `config/connections.yaml` that takes one. Of those a profile can hold, that's Anthropic, OpenRouter, OpenAI and Google Gemini in the shipped file. A key a person brings is tried in the order of their profile; the server's own `OPENAI_API_KEY` and `OPENROUTER_API_KEY` come after every other account, so a host that already has an Anthropic or Gemini key keeps using that first. Each person's calls are counted in their own `users/<id>/usage.db`. The caps in `config/connections.yaml` protect your budget, so they don't apply to people's own keys; they can set a limit with their provider.

The server's owner can also sign in to their own Claude, ChatGPT and Antigravity plans on their profile page. The service then hands the coach a `plans` entry with an `AI_PLANS_KEY` token, which opens the `plans` backend: an OpenAI-compatible endpoint at `AI_PLANS_URL` (by default `http://ai-plans:8092/v1`, the server's `ai-plans` service) that runs those plans. Nobody else is ever given one, and the server's own AI never uses it.

Keys are kept in memory only and asked for again after a minute. `npm run plan` follows the same rules as the server.

When a key hits its limit, the coach leaves it alone until the provider says it's over, or for 15 minutes if it doesn't say, and tells the person how long that is. A different key is tried right away. `usage.db` remembers which key a limit belongs to by a hash.

A provider's error can quote the key, so its text is never shown, logged or stored, for the server's own accounts as well. People see what went wrong in the coach's words, and the log has only the backend, the kind of failure and the HTTP status, such as `gemini-api-3.8-flash: auth 403`.

The service answers `POST <AI_PROFILE_URL>/v1/ai`, sent with `Authorization: Bearer <AI_PROFILE_TOKEN>` and the body `{"email": "person@example.com"}`, with status 200 and the keys, first choice first:

```json
{
  "connections": [{ "provider": "anthropic", "env": "ANTHROPIC_API_KEY", "key": "sk-ant-..." }]
}
```

An empty list means the person has none. Any other status, a redirect, or no answer within 3 seconds counts as not reachable. `provider` and `env` are the names in model-backends' `PROVIDER_CATALOG`.

### Mobile (PWA & Capacitor sideloading)

The web UI in `public/` includes a responsive mobile layout and PWA manifest (`public/manifest.webmanifest`) so you can install it from a mobile browser ("Add to Home Screen") or package it with Capacitor for local Android and iOS sideloading.

#### Server URL setup

1. Start the backend on your host or Docker so your phone can reach it on your LAN (loopback `127.0.0.1` only accepts local connections):

   ```bash
   HOST=0.0.0.0 npm start
   ```

   By default the server allows CORS requests from Capacitor mobile origins (`capacitor://localhost`, `ionic://localhost`, `https://localhost`, `http://localhost`). Set `CORS_ORIGINS` in `.env` if you need extra origins.

2. In a normal browser, the app uses same-origin requests automatically.
3. In a sideloaded Capacitor app, tap **Server** (opened automatically on first launch), enter your server URL (such as `http://192.168.1.50:4317` or `https://coach.example.com`), and tap **Save server**. After checking `/api/health`, the app reloads and prompts you to sign in if needed. Each server URL has its own saved session. Use **Sign out** to end the session on the selected server.

#### Sync the web bundle

Whenever `public/` changes, sync the web bundle into `android/` and `ios/`:

```bash
npm run mobile:sync
```

#### Sideload an Android debug APK

Requires the Android SDK (Android Studio or command-line tools) and JDK 21+:

```bash
npm ci
npm run mobile:sync
cd android
./gradlew assembleDebug    # Windows PowerShell: .\gradlew.bat assembleDebug
```

The debug APK is written to `android/app/build/outputs/apk/debug/app-debug.apk`. Install it over USB debugging with `adb install -r app/build/outputs/apk/debug/app-debug.apk` (or open `android/` in Android Studio and press Run).

#### Sideload to iOS with Xcode

Requires macOS with Xcode installed:

```bash
npm ci
npm run mobile:sync
npx cap open ios
```

In Xcode, open the **App** target's **Signing & Capabilities** tab, select your personal Apple Developer team, choose your connected iPhone or iPad (or Simulator), and click **Run** to sideload locally.

The Capacitor packages are dev dependencies, so the Docker image (`npm ci --omit=dev`) doesn't include them.

### Weekly shopping list

The dashboard's "Weekly shopping list" card sums every ingredient in seven days of meals (planning any day that has no plan yet) into one list, compares the meals' cost estimates with your food budget, and flags ingredients that may break your diet rules. If you change your profile, a saved list that is not over yet follows the new rules, and keeps its items and ticks. Ticking an item saves it per account. The card shows the newest list that still covers today or the next planned day, with that list's dates, so a week's list stays until its last day is over. You can make one for the coming week at any time. A new list keeps the ticks from the newest list it overlaps, except for items its added days also need, because you'd have to buy more.

When the meals behind a saved list change (a swap or its undo, an accepted rebalance, a rebuilt or dropped plan, a meal chosen on a day that asks) and the list asks for other food than they need, the card says so and offers **Update list**. That makes the same days' list again from the meals as they are now, without asking a model, and checks it against your diet rules. Ticks stay unless more is needed than you ticked off; then the item is unticked and says how much you had. Food only a dropped meal needed leaves the list, and comes back ticked if its meal does.

API: `POST /api/shopping-list` (`{startDate, days}`), `POST /api/shopping-list/update` (`{startDate}`), `GET /api/shopping-list/current`, `GET /api/shopping-list?startDate=`, `PUT /api/shopping-list/check` (`{startDate, key, checked}`).

### Travel mode

The dashboard's "Travel mode" card starts a trip with a location, length in days, the equipment you'll have and where most of your food will come from (restaurants, convenience stores, a grocery store with no kitchen, a kitchenette or a full kitchen). While the trip is on, workouts use only the travel equipment and meals come from that food source with its cooking limit. Allergies, diet rules, injuries, OT/PT routines and clinician restrictions still apply. The trip is stored next to your profile, not in it, so your home settings never change. Ending the trip, or reaching its last day, switches plans back to the home settings and drops travel plans already made for later days so they are rebuilt. API: `GET /api/travel`, `POST /api/travel` (`{location, durationDays, equipment, equipmentNotes, primaryFoodSource, foodNotes}`), `POST /api/travel/end` (or `DELETE /api/travel`), `POST /api/travel/plan` (`{date}`). `POST /api/plan` also builds trip plans while a trip is on.

### Locations

If you train in more than one place, such as an apartment near campus during the semester and your parents' house on breaks, name your main location under **Where you train and eat** on the profile and add up to six others, each with its own gym-or-home choice and equipment, and, if they differ, its own cooking time per day and main food source (the same choices as Travel mode). Left blank, a location cooks and eats as the main one does. The dashboard then shows a **Where you are today** picker (and **Where you'll be tomorrow** on the Tomorrow tab), and a **Locations** card where you save a range of dates at another location, or tick **Until I change it** for a range with no end (shown as "From Jan 12"); a later range at another location ends an open one the day before it starts. Any day no range covers is at your main location. The workout for a day uses only that location's equipment, and the meals use its cooking limit and food source (a food source caps the cooking time as it does on a trip); allergies, diet rules, injuries and clinician restrictions never change by location. When the shopping list's days span two locations, each item says which location's meals use it; at one location the list says it isn't split. Changing the location of a day that already has a plan asks you to rebuild it, and plans already made for later days at the old location are dropped so they are rebuilt. A trip in Travel mode wins over a location.

**Full gym** at home means only the equipment listed under **Home equipment**, by name (dumbbells, a barbell, bands, cables, machines); bodyweight work is always allowed, and an empty list means bodyweight only. The equipment check sends back a home workout that uses anything else. At a location set to both gym and home, the whole gym is available unless you choose to stay home that day.

Next to the location picker, the dashboard has a **Gym or home today** picker (**Gym or home tomorrow** on the Tomorrow tab), shown to everyone whether or not they have other locations. **Going to the gym** plans that day's workout with only the gym equipment, and **Staying home** with only the home equipment (bodyweight work when no home equipment is listed). Either way, the equipment check sends back anything that side doesn't have. **Either**, the default, plans as the day's location is set, so a location with both uses both. The choice is for that day only and is forgotten once the day has passed; a trip in Travel mode ignores it. Changing it for a day that already has a plan asks you to rebuild it, and tomorrow's plan, if already made for the other choice, is dropped so it is rebuilt. Where you train never changes the diet: that rebuild plans a new workout and keeps the day's meals, including any you swapped in. The meals are planned again too, replacing your swaps, if the day has since moved to another location or turned from a training day into a rest day (or back), if your allergies, diet, conditions, medications or number of meals changed, or if the meals no longer fit your dislikes, limits or calorie targets. API: `PUT /api/training-choice` (`{date, choice}`, where `date` is today or tomorrow and `choice` is `gym`, `home` or `either`); `GET /api/state` returns `trainingChoiceByDate`.

API: `PUT /api/place` (`{placeId, from, to}`; `to` defaults to `from`, up to 366 days; `{placeId, from, open: true}` with no `to` saves a range with no end; and `placeId` `"main"` clears those days back to the main location).

### Going out to eat

The "Going out to eat" card (also linked from Travel mode) takes a pasted menu or a photo of one and ranks what to order and drink against your allergies, diet rules, drinking preferences and what's left of the day's calories and macros. A pick is left out when its dish, its changes or the reason given for it puts one of your allergens in it. Photos need an image-capable backend such as an API key; CLI backends are skipped for photos, and with no image-capable backend the card asks you to paste the menu text instead. A photo's type is read from the file itself, not its name: JPEG, PNG, GIF and WebP work, and for anything else the card asks you to try another photo. Under 21, neither these picks nor the daily plans are allowed any alcohol, whatever drinking preference is set.

### Logging what you actually ate

When you eat something other than the plan, tap **Ate something else** under that meal (or **Log a meal** for something extra), take or pick a photo, and add anything the photo can't show, such as "cooked in butter". The model estimates the calories, protein, carbs, fat, fiber, sugar, sodium and alcohol, lists the foods it saw, and flags anything that may break your allergies or diet rules, including an allergen named only in your description, a portion or the model's notes. If the calories don't fit the macros or the foods, or a number is more than one meal can hold, the model is asked once more; numbers that still don't fit come with a warning and low confidence. Nothing is saved until you check the numbers, correct any that look wrong and tap **Log this meal**. If the connection drops while it's being logged, tap **Log this meal** again: it's still logged once, with the numbers you sent last.

A logged meal takes the place of the planned meal it replaced in the day's totals, the history, the drinks counted against your weekly allowance and what Going out to eat says is left today. When the diet agent plans the next days it sees what you really ate, so it can plan closer to it. It doesn't cut a day below its targets to make up for a big one; the weight trend already moves the targets. Photos are scaled down in the browser, sent to the model and not kept: only the approved numbers are saved. With no image-capable backend, describe the meal in words instead.

On a day whose meals the coach wrote, once you've logged a meal the meals card offers to **Rebalance the rest of today**. The diet agent replans only the meals still to come (not the ones you logged in place of, not the ones whose time has passed, which count as eaten, and not a meal you swapped in or added yourself), aiming them at what's left of today's targets, with every allergy, diet rule, budget, cooking-time and drinking limit still applied and the budget, cooking time and drinks used by the meals you've eaten or chosen taken off. Rebalancing doesn't change the day's targets. No meal goes below a sensible minimum (300 kcal for a meal, 100 for a snack) to make up for a big one; when that's what's left, the card says so and how far over the day will end. It also says so when a meal you chose keeps the day from reaching its protein, or puts it over its carbs or fat. You see the rebalanced meals first, and nothing changes until you tap **Use these meals**. If you correct a logged meal's calories, macros or drinks, rebalanced meals made before that can't be used any more, and the card offers to rebalance again.

### Choosing each meal

A plan built from the dashboard or by the scheduler doesn't start with the coach's meals. The meals card asks **What do you want?** for each meal of the day (as many as the profile's meals per day; three meals and a snack when that's left to the coach), and you answer each one when you like:

- **Cook from my ingredients:** list what you have and the diet agent writes a meal from it.
- **Write me any meal:** one tap, and the diet agent picks the meal. It follows your allergies, diet rules, tastes and food budget, a trip's or location's food source, and doesn't repeat a main meal from the last 3 days.
- **Add my own meal:** take a photo or list what's in it for an estimate of the calories and macros, or type them in.

You see a meal the coach wrote before it's added, and **Try another** asks for a different one. Each is sized to its share of what the day's targets have left after the meals you've chosen and logged, so a big lunch makes for a lighter dinner, but never under 300 kcal for a meal or 100 for a snack. A meal whose time has passed without a choice gives its share to the later ones. **Choose again** under a chosen meal brings the question back. Rebuilding the day keeps what you've chosen unless your diet rules or number of meals changed. On these days there's nothing to rebalance, so **Rebalance the rest of today** isn't offered.

Making a weekly shopping list still has the coach write the meals of days that have no plan yet, since a list needs food on it. For days that already ask, it lists the meals you've chosen and says how many aren't chosen yet. `npm run plan` also writes the meals, because a terminal can't ask. API: `POST /api/plan` and `POST /api/travel/plan` take `meals: "ask"` to leave the meals open (without it they're written), and `POST /api/meals/pantry` (`any: true` for any meal) and `POST /api/meals/swap` take the `slot` to fill.

### Changing a planned meal

Before you eat, you can change today's or tomorrow's meals from the meals card. Tap **Change this meal** under a meal, or use **Cook from what I have**, **Write me any meal** or **Swap in my own meal** below the meals to add an extra one.

- **Cook from what I have:** list the ingredients you have, one per line or separated by commas. The diet agent writes one meal from them, sized to the meal it replaces (or, for an extra, to what your logged meals and the ones still planned leave of the day), with every allergy, diet rule and medical rule applied. Salt, pepper, oil and dried spices are assumed; anything else it needs is listed as "Also needs", and only those items go on the weekly shopping list. You see the meal first, and nothing changes until you tap **Add to my day**.
- **Swap in my own meal:** take a photo of it, list what's in it, or both, and tap **Estimate calories and macros**. The coach fills in the name, calories, protein, carbs and fat and flags anything that breaks your food rules; check the numbers, fix what's wrong and tap **Save swap**. Nothing is saved until you do, and the photo isn't kept. You can also skip the estimate and type the numbers yourself, in which case no model is asked.

A changed meal says it's yours, the day's totals, budget and time are counted again, and **Undo swap** puts the coach's meal back. A meal you've already logged something in place of can't be changed; edit the logged meal instead. Rebuilding a day whose meals the coach wrote replaces any changes and asks about each meal instead.

### Your data

Everything lives in `data/` (gitignored), or in the folder `APP_DATA_DIR` names: accounts in `auth.json`, and each account's profile, medical notes, plans, check-ins, shopping lists, trips and meals out in `users/<id>/coach.json`. No account can read another's. The server and `npm run plan` can save at the same time: each takes a short turn, marked by a `coach.json.lock` folder that is gone right after. If one crashes in the middle of a save, the next save clears what it left within a few seconds. Nothing leaves your machine except the prompts sent to your own model accounts, or to a person's own when they [bring their AI](#ai-profiles). The server answers only on 127.0.0.1 unless you set `HOST` (LAN or Docker), and every API request needs a signed-in session, or a verified Cloudflare Access token, either way. The history window (2–6 weeks, 3 by default) sets how far back the agents look and which weigh-ins make the weight trend.

## How a plan is built

1. `training.ts` turns conditions and medical free text into flags (a condition the notes plainly deny, or that is plainly somebody else's, sets none, except that a blood relative's heart trouble, stroke, seizures, diabetes and the like still count), picks the split, decides whether the day trains (your fixed days, or, when the coach chooses, the sessions per week the split needs spread so you never go more than two days without training or train more days in a row than your level allows), and works out the next session from recent plans and check-ins. Sleep and recent external workload can lower the session's effort and volume or defer the next slot in the rotation until after a recovery day. A rest or recovery day is held to easy work: RPE 4 or below, at most 3 sets of an exercise and 18 in the main session, which leaves room for prescribed therapy. Clinician restrictions and the prescribed exercises of every PT and OT program the person attends now still apply. The profile holds up to 20 programs, each marked PT or OT with its own condition, exercises and restrictions; past programs stay on file but don't shape workouts.

   For each exercise the agent also writes the muscles it works and how to do it, for the guided workout. Plans made before that walk through without them. The rest timer reads the plan's rest text (`90 s`, `2-3 min`, `1:30`) and takes the longer end of a range; text without a time, such as "as needed", waits for a tap instead. Your place in a workout is kept in the browser, per account and for that day only, without anything the plan says. So leaving or reloading picks up where you were on the same device, and rebuilding the plan starts it over. A walk-through with a skipped exercise suggests "Partly done" in the check-in. Each extra session has its own **Start** button.

   The sound at the end of a rest and the screen that stays on both come from the browser, and only work while the page is in front. **Mute rest sound** is remembered on the device. Browsers keep the screen on only for pages served over HTTPS or from `localhost`, so over plain HTTP on a LAN address the phone's own screen timeout applies.

   When two or more of the last three sessions done, within the last 10 days, were at RPE 9 or above, the next workout is a deload: RPE 7 or below, at most 3 sets of an exercise and 12 in the main session. An extra session at RPE 9 or above counts as one of the three; an easier one is left out, so it never hides a hard one. The deload's total-set limit doesn't include extra sessions, which keep the limits on effort and on sets of an exercise. On a day when readiness is reduced, each exercise in the workout needs an RPE, and so does each one in an extra session that uses more than 5 kg (10 lb), or a barbell, dumbbell, cable or machine with no weight given. The limit on how much a load may go up is measured from the last time you did that exercise, however long ago. A session you reported as skipped never counts, and one you said nothing about counts as done. A rest day, a deload or a day with reduced readiness counts only when no normal day had the exercise, so a light day doesn't lower your usual load. After two weeks or more without training, no load goes above the last one done until you have trained again. An exercise you haven't done with a load before has no load limit, only the limits on effort and sets. An exercise keeps its history when its name is written a little differently: capitals, accents, plurals, hyphens, common short forms such as "DB" and "RDL", and the order of words like "barbell" or "seated" don't matter, in any script. Names that say something different, such as incline and flat bench press, or barbell and dumbbell, are separate exercises, and so is a name that leaves the equipment out.

   From one session to the next, an exercise's load may go up by 10%, or by one size (2.5 kg or 5 lb) where 10% is less than that. For a light load one size is half of it, or 1 kg or 2.5 lb if that is more, so 10 lb may go to 15 lb but not to 20 lb. When progression is on hold, the load can't go up at all, and writing it in the other unit doesn't let it creep up by rounding. The number of sets can't go up during a hold either, and otherwise by at most two from the last time you did the exercise. That holds for bodyweight, timed and RPE-only exercises too.

   A day can hold more than one session, up to the profile's **Most training sessions per day** (1 to 4, or left to the coach, who may plan up to 4). Extra sessions sit under the main workout with their own time of day: OT exercises a clinician wants kept out of the workout, or a nightly stretch or easy run when training for a marathon. A program's prescribed exercises count wherever they appear that day, and each extra session follows the same injury, equipment, time and intensity rules as the workout. With the limit at 1, a program whose rules keep it out of the workout is left out, and the plan's cautions say so. The check-in has a block per workout, titled with the session: done, partly done or skipped, how hard it felt (RPE), any pain and notes. A **Your day** block after them covers weight, sleep, energy, soreness and meals for the whole day. An extra session's effort, pain or notes need a done, partly done or skipped choice before they save. Pain reported in any session holds progression on the next workout, as pain in the main one does, and so does an extra session at RPE 9 or above. Rest days and skipped sessions don't lift that hold; the next session you train without pain does. The history lists each extra session's status, its RPE when one was given and whether pain was reported (not what was written about it), and the exercise agent sees each one's exercises and its full report.

2. `nutrition.ts` sets the day's targets from the profile and weight trend. For logged external workouts, a coarse estimate based on duration, intensity, and body weight allocates 75% of the extra energy to the activity day and 25% to the following day. The daily addition is capped at half the estimated maintenance calories. [2024 Adult Compendium of Physical Activities](https://pmc.ncbi.nlm.nih.gov/articles/PMC10818145/)
3. `agents.ts` sends each agent a JSON brief and asks for JSON back. It checks the answer: a missing session, rule-breaking ingredients, or calories or protein more than 10% off the targets. On a problem it asks once more with the problems listed.
4. `planner.ts` runs both agents in parallel and saves the plan. If the profile, trip, location or gym-or-home choice changed while they were writing, it throws that plan away and builds it again from the current settings, up to three times in all. If your allergies, diet or dislikes change later, plans already made for today and the days after are checked against them whenever they're shown, so a meal that now breaks a rule has a warning until you rebuild the day. Their calorie and macro targets are checked too: if your profile or the app's own rules have changed since (say, a pregnancy that turns keto off), the day shows the numbers that apply now, Going out to eat, swaps and rebalancing use them, and a note says the meals were sized to the old ones until you rebuild. A check-in alone doesn't change a saved plan's targets. Past days keep the warnings and targets they had.

Log sleep and any outside activities under **Check in for today**. Each activity takes a type, duration in minutes, and low, moderate, or high intensity. Saving updates the readiness estimate immediately. Use **Rebuild** on an existing plan to apply the latest check-in. A page left open past midnight moves to the new day by itself, by the server's date. A check-in you hadn't saved, a meal you were logging and a guided workout stay on the day you started them, and the page says so. API: `POST /api/checkin` (`{date, sleepHours, externalWorkouts: [{type, durationMinutes, intensity}], extraSessions: [{key, title, status, rpe, pain, notes}]}`; the other answers are `weightKg`, `workout`, `rpe`, `soreness`, `pain`, `workoutNotes`, `mealAdherence`, `mealNotes` and `energy`; an answer left out of the request stays as it was, and one sent as `null` or blank text is cleared; a supplied list replaces that day's list, so `[]` clears it, and an extra session's emptied answers are cleared by leaving them out of its report; an extra session's `key` comes from its title, `status` is `done`, `partial` or `skipped`, and `rpe` (1-10), `pain` and `notes` are optional) and `GET /api/readiness?date=` (readiness, the session the planner would pick, and that day's calorie and macro targets). Both need a signed-in session in LAN mode and only see your own logs.

## How it was built

Most of this code was written by AI coding agents (Claude Code, and agents dispatched by [model-switchboard](https://github.com/grffn9/model-switchboard)) working from GitHub issues. Each issue states the change and its acceptance criteria, and each change landed as a pull request that CI checked. The rules every agent follows are in [AGENTS.md](AGENTS.md).

Multi-user accounts, Docker, the mobile builds, travel, dining and shopping lists came from [CHARTER.md](CHARTER.md), a one-page spec of what to build and what not to. The end-to-end checks in `acceptance/` were written from it before that work started, and every feature had to pass them.

## Develop

```bash
npm test                  # everything: the unit tests, then the acceptance tests
npm run test:unit         # only the unit tests, in test/
npm run test:acceptance   # only the end-to-end checks from the charter, in acceptance/
npm run lint
npm run typecheck
```

Tests use a scripted model, so they need no account. To update the connection layer, bump the `model-backends` tag in `package.json` and run `npm install`. The committed `.npmrc` sets `allow-git=root`, because npm 12 refuses git dependencies by default.

The acceptance tests start real servers, one file at a time, and expect each to answer within 15 seconds, so a very busy computer can fail them. To run one file, name it: `npm run test:acceptance -- acceptance/travel-and-dining.test.ts`. Don't start them with `node --test`: they pass on the environment they get, so one would read your own data folder and ask your signed-in accounts for usage. The script gives them empty folders and no keys, and deletes what they write. It also hides Docker from them, so the step that builds and runs a container is skipped even when Docker is up: on GitHub's runner that step took 49 seconds and failed. The Image workflow (`.github/workflows/image.yml`) covers this instead: on every pull request it starts the built image, creates an account, replaces the container and signs in again.

## License

[MIT](LICENSE)
