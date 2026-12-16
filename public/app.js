// The profile page and dashboard. Model text is always set with textContent, never as HTML.

const $ = (selector) => document.querySelector(selector);
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const CONDITIONS = {
  hypertension: "High blood pressure",
  heart_condition: "Heart condition",
  type1_diabetes: "Type 1 diabetes",
  type2_diabetes: "Type 2 diabetes",
  asthma: "Asthma",
  osteoporosis: "Osteoporosis",
  arthritis: "Arthritis",
  pregnancy: "Pregnancy",
  lower_back_pain: "Lower back pain",
  recent_surgery: "Recent surgery",
};
const CONSTRAINTS = {
  gluten_free: "Gluten-free",
  dairy_free: "Dairy-free",
  nut_free: "Tree-nut-free",
  peanut_free: "Peanut-free",
  egg_free: "Egg-free",
  soy_free: "Soy-free",
  shellfish_free: "Shellfish-free",
  fish_free: "Fish-free",
  pork_free: "Pork-free",
  low_sodium: "Low sodium",
  low_fodmap: "Low FODMAP",
  halal: "Halal",
  kosher: "Kosher",
};
const TRAVEL_EQUIPMENT = {
  full_gym: "Full gym (hotel or local gym)",
  home_barbell: "Barbell and rack",
  dumbbells: "Dumbbells",
  bands: "Resistance bands",
  bodyweight: "Bodyweight only",
};
const FOOD_SOURCES = {
  restaurants: "Restaurants",
  restaurants_and_convenience: "Restaurants and convenience stores",
  convenience_store: "Convenience stores",
  grocery_no_kitchen: "Grocery store, no kitchen",
  kitchenette: "Kitchenette or microwave",
  full_kitchen: "Full kitchen",
};
const SERVER_URL_KEY = "fdc_server_url";
// Switching servers reloads the bundle. Pending requests and their responses stay
// bound to the server (and storage key) this document started with.
const serverUrl = getServerUrl();
const tokenKey = serverUrl ? `fdc_session_token:${serverUrl}` : "";
const KG_PER_LB = 0.45359237;
const CM_PER_IN = 2.54;

let state = null;
let currentUser = null;
let authMode = "login";
let selectedDay = "today";

/** Builds an element. Children may be strings (as text), nodes, or falsy (skipped). */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === false || value === null || value === undefined) continue;
    if (key === "class") el.className = value;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

/** Replaces an element's children, flattening arrays and skipping null, as h() does. */
function fill(el, ...children) {
  el.replaceChildren(...h("div", {}, ...children).childNodes);
}

function readStorage(key) {
  try {
    return localStorage.getItem(key) ?? "";
  } catch {
    return "";
  }
}

function writeStorage(key, value) {
  try {
    if (value) localStorage.setItem(key, value);
    else localStorage.removeItem(key);
  } catch {
    // Ignore storage errors in restricted contexts.
  }
}

function isNativeShell() {
  const cap = window.Capacitor;
  if (cap && typeof cap.isNativePlatform === "function" && cap.isNativePlatform()) return true;
  const proto = window.location?.protocol ?? "";
  return proto === "capacitor:" || proto === "ionic:";
}

function normalizeServerUrl(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return "";
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Enter a full URL starting with http:// or https://");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Server URL must use http:// or https://");
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

function getServerUrl() {
  if (!isNativeShell()) return "";
  try {
    return normalizeServerUrl(readStorage(SERVER_URL_KEY) || window.__FDC_SERVER_URL__);
  } catch {
    return "";
  }
}

function resolveApiUrl(path) {
  return `${serverUrl}${path}`;
}

function showServerStatus(message, isError = false) {
  const box = $("#server-status");
  if (!message) {
    box.textContent = "";
    box.hidden = true;
    return;
  }
  box.textContent = message;
  box.className = isError ? "small error" : "small ok";
  box.hidden = false;
}

function syncServerUi() {
  const native = isNativeShell();
  const form = $("#server-form");
  if (form) form.serverUrl.value = serverUrl;
  const badge = $("#server-mode-badge");
  if (badge) badge.textContent = serverUrl ? "Configured" : "Not configured";
  const btn = $("#server-settings-btn");
  if (btn) {
    btn.hidden = !native;
    btn.textContent = serverUrl ? "Server (custom)" : "Server";
  }
  if (!native) {
    const panel = $("#server-panel");
    if (panel) panel.hidden = true;
  }
}

function toggleServerPanel(open) {
  const panel = $("#server-panel");
  if (!panel) return;
  if (open && !isNativeShell()) return;
  panel.hidden = !open;
  $("#server-settings-btn")?.classList.toggle("active", open);
  if (open) syncServerUi();
}

async function api(method, url, body) {
  const headers = {};
  if (body) headers["content-type"] = "application/json";
  const token = tokenKey ? readStorage(tokenKey) : "";
  if (token) headers.authorization = `Bearer ${token}`;
  const options = {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  };
  if (serverUrl) {
    options.credentials = "omit";
    options.redirect = "error";
  }
  const res = await fetch(resolveApiUrl(url), options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && url !== "/api/auth/login" && url !== "/api/auth/register") {
      if (tokenKey && readStorage(tokenKey) === token) writeStorage(tokenKey, "");
      resetUserState();
      show("auth");
      showAuthError(data.error || "Please sign in to continue.");
    }
    const error = new Error(data.error || `Request failed (${res.status})`);
    error.problems = data.problems;
    error.status = res.status;
    throw error;
  }
  return data;
}

const imperial = () => (state?.profile?.units ?? $("#profile-form").units.value) === "imperial";
const showWeight = (kg) => (imperial() ? kg / KG_PER_LB : kg);
const toKg = (value) => (imperial() ? value * KG_PER_LB : value);
const round1 = (n) => Math.round(n * 10) / 10;
const label = (id) => id.replace(/_/g, " ");

function setUnitLabels() {
  const imp = imperial();
  document.querySelectorAll('[data-unit="height"]').forEach((el) => {
    el.textContent = imp ? "Height (in)" : "Height (cm)";
  });
  document.querySelectorAll('[data-unit="weight"]').forEach((el) => {
    el.textContent = imp ? "Weight (lb)" : "Weight (kg)";
  });
  document.querySelectorAll('[data-unit="target"]').forEach((el) => {
    el.textContent = imp ? "Target weight (lb, optional)" : "Target weight (kg, optional)";
  });
}

function show(view) {
  $("#loading").hidden = true;
  $("#auth-view").hidden = view !== "auth";
  $("#profile-view").hidden = view !== "profile";
  $("#dashboard-view").hidden = view !== "dashboard";
  const authed = view !== "auth";
  document.querySelector('[data-view="dashboard"]').hidden = !authed || !state?.profile;
  document.querySelector('[data-view="profile"]').hidden = !authed;
  $("#sign-out").hidden = !authed || !currentUser;
  $("#user-badge").hidden = !authed || !currentUser;
  $("#user-badge").textContent = currentUser ? `Signed in as ${currentUser.username}` : "";
  document.querySelectorAll("nav [data-view]").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === view);
  });
  window.scrollTo(0, 0);
}

// ---------- Auth ----------

function setAuthMode(mode) {
  authMode = mode;
  const isRegister = mode === "register";
  document.querySelectorAll(".auth-tabs [data-auth-mode]").forEach((b) => {
    b.setAttribute("aria-selected", String(b.dataset.authMode === mode));
  });
  $("#auth-title").textContent = isRegister ? "Create account" : "Sign in";
  $("#auth-submit").textContent = isRegister ? "Create account" : "Sign in";
  $("#auth-form").password.setAttribute(
    "autocomplete",
    isRegister ? "new-password" : "current-password",
  );
  $("#auth-error").hidden = true;
}

function showAuthError(error) {
  const box = $("#auth-error");
  const problems = typeof error === "string" ? null : error.problems;
  const message = typeof error === "string" ? error : error.message;
  fill(
    box,
    problems?.length
      ? h(
          "ul",
          {},
          problems.map((p) => h("li", {}, p)),
        )
      : message,
  );
  box.hidden = false;
}

function resetUserState() {
  if (polling) {
    clearInterval(polling);
    polling = null;
  }
  state = null;
  currentUser = null;
  selectedDay = "today";
  building = false;
  $("#profile-form").reset();
  $("#checkin-form").reset();
  $("#profile-errors").hidden = true;
  $("#checkin-msg").textContent = "";
  $("#models-line").textContent = "";
  fill($("#workout-card"));
  fill($("#meals-card"));
  fill($("#weight-chart"));
  fill($("#history"));
  shopping = null;
  generatingShopping = false;
  fill($("#shopping-items"));
  fill($("#shopping-summary"));
  $("#shopping-status").textContent = "";
  $("#travel-form").reset();
  $("#travel-msg").textContent = "";
  fill($("#travel-summary"));
  fill($("#travel-banner"));
  $("#travel-banner").hidden = true;
}

async function submitAuth(event) {
  event.preventDefault();
  const f = $("#auth-form");
  const errorBox = $("#auth-error");
  errorBox.hidden = true;
  const button = $("#auth-submit");
  button.disabled = true;
  try {
    const endpoint = authMode === "register" ? "/api/auth/register" : "/api/auth/login";
    const data = await api("POST", endpoint, {
      username: f.username.value,
      password: f.password.value,
    });
    f.password.value = "";
    if (tokenKey && data.token) writeStorage(tokenKey, data.token);
    currentUser = data.user ?? null;
    await loadInitialView();
  } catch (error) {
    showAuthError(error);
  } finally {
    button.disabled = false;
  }
}

async function signOutUser() {
  try {
    await api("POST", "/api/auth/logout", {});
  } catch {
    // Clear client state even if session already expired.
  }
  if (tokenKey) writeStorage(tokenKey, "");
  resetUserState();
  setAuthMode("login");
  show("auth");
}

// ---------- Profile ----------

function chips(container, name, options, selected) {
  container.replaceChildren(
    ...Object.entries(options).map(([value, text]) =>
      h(
        "label",
        { class: "chip" },
        h("input", {
          type: "checkbox",
          name,
          value,
          checked: selected.includes(isNaN(Number(value)) ? value : Number(value)),
        }),
        h("span", {}, text),
      ),
    ),
  );
}

function syncOtPtVisibility() {
  const details = $("#ot-pt-details");
  if (details) details.style.display = $("#profile-form").otPtEnrolled.checked ? "" : "none";
}

function fillProfile(p) {
  const f = $("#profile-form");
  const days = p?.trainingDays ?? [1, 3, 5];
  chips(
    $("#training-days"),
    "trainingDays",
    Object.fromEntries(WEEKDAYS.map((d, i) => [i, d])),
    days,
  );
  chips($("#conditions"), "conditions", CONDITIONS, p?.conditions ?? []);
  chips($("#constraints"), "constraints", CONSTRAINTS, p?.constraints ?? []);
  $("#profile-title").textContent = p ? "Your profile" : "Set up your profile";
  if (!p) {
    f.reset();
    setUnitLabels();
    syncOtPtVisibility();
    return;
  }
  for (const key of [
    "name",
    "units",
    "age",
    "sex",
    "goal",
    "goalNotes",
    "experience",
    "trainingLocation",
    "equipment",
    "homeEquipment",
    "gymEquipment",
    "sessionMinutes",
    "activityLevel",
    "preferredSplit",
    "injuries",
    "medications",
    "medicalNotes",
    "dietStyle",
    "mealsPerDay",
    "cookingMinutes",
    "eatingMinutes",
    "foodBudgetPeriod",
    "foodBudgetNotes",
    "drinkingLevel",
    "drinkingNotes",
    "allergies",
    "dislikes",
    "favoriteMeals",
    "dietNotes",
    "planMode",
    "planTime",
    "historyDays",
  ]) {
    if (f[key] && p[key] !== undefined && p[key] !== null) f[key].value = p[key];
  }
  const imp = p.units === "imperial";
  f.height.value = round1(imp ? p.heightCm / CM_PER_IN : p.heightCm);
  f.weight.value = round1(imp ? p.weightKg / KG_PER_LB : p.weightKg);
  f.targetWeight.value = p.targetWeightKg
    ? round1(imp ? p.targetWeightKg / KG_PER_LB : p.targetWeightKg)
    : "";
  f.foodBudgetAmount.value = p.foodBudgetAmount ?? "";
  f.drinksPerWeek.value = p.drinksPerWeek ?? "";
  f.doctorCleared.checked = p.doctorCleared;
  const otPt = p.otPt ?? {};
  f.otPtEnrolled.checked = Boolean(otPt.enrolled);
  f.otPtCondition.value = otPt.condition ?? "";
  f.otPtRecommendedExercises.value = otPt.recommendedExercises ?? "";
  f.otPtClinicianRestrictions.value = otPt.clinicianRestrictions ?? "";
  syncOtPtVisibility();
  setUnitLabels();
}

function readProfile() {
  const f = $("#profile-form");
  const imp = f.units.value === "imperial";
  const n = (v) => (v === "" ? "" : Number(v));
  const checked = (name) =>
    [...f.querySelectorAll(`input[name="${name}"]:checked`)].map((i) => i.value);
  const height = n(f.height.value);
  const weight = n(f.weight.value);
  const target = n(f.targetWeight.value);
  return {
    name: f.name.value,
    units: f.units.value,
    age: n(f.age.value),
    sex: f.sex.value,
    heightCm: height === "" ? "" : round1(imp ? height * CM_PER_IN : height),
    weightKg: weight === "" ? "" : round1(imp ? weight * KG_PER_LB : weight),
    goal: f.goal.value,
    targetWeightKg: target === "" ? "" : round1(imp ? target * KG_PER_LB : target),
    goalNotes: f.goalNotes.value,
    experience: f.experience.value,
    trainingDays: checked("trainingDays").map(Number),
    sessionMinutes: n(f.sessionMinutes.value),
    trainingLocation: f.trainingLocation.value,
    equipment: f.equipment.value,
    homeEquipment: f.homeEquipment.value,
    gymEquipment: f.gymEquipment.value,
    preferredSplit: f.preferredSplit.value,
    activityLevel: f.activityLevel.value,
    conditions: checked("conditions"),
    injuries: f.injuries.value,
    medications: f.medications.value,
    medicalNotes: f.medicalNotes.value,
    doctorCleared: f.doctorCleared.checked,
    otPt: {
      enrolled: f.otPtEnrolled.checked,
      condition: f.otPtCondition.value,
      recommendedExercises: f.otPtRecommendedExercises.value,
      clinicianRestrictions: f.otPtClinicianRestrictions.value,
    },
    dietStyle: f.dietStyle.value,
    constraints: checked("constraints"),
    allergies: f.allergies.value,
    dislikes: f.dislikes.value,
    favoriteMeals: f.favoriteMeals.value,
    mealsPerDay: n(f.mealsPerDay.value),
    cookingMinutes: n(f.cookingMinutes.value),
    eatingMinutes: n(f.eatingMinutes.value),
    foodBudgetAmount: n(f.foodBudgetAmount.value),
    foodBudgetPeriod: f.foodBudgetPeriod.value,
    foodBudgetNotes: f.foodBudgetNotes.value,
    drinkingLevel: f.drinkingLevel.value,
    drinksPerWeek: n(f.drinksPerWeek.value),
    drinkingNotes: f.drinkingNotes.value,
    dietNotes: f.dietNotes.value,
    planMode: f.planMode.value,
    planTime: f.planTime.value,
    historyDays: n(f.historyDays.value),
  };
}

async function saveProfile(event) {
  event.preventDefault();
  const errors = $("#profile-errors");
  errors.hidden = true;
  const button = event.submitter;
  button.disabled = true;
  try {
    const first = !state?.profile;
    state = await api("PUT", "/api/profile", readProfile());
    selectedDay = state.next === state.today ? "today" : "tomorrow";
    renderDashboard();
    show("dashboard");
    if (first) buildPlan();
  } catch (error) {
    fill(
      errors,
      error.problems?.length
        ? h(
            "ul",
            {},
            error.problems.map((p) => h("li", {}, p)),
          )
        : error.message,
    );
    errors.hidden = false;
    errors.scrollIntoView({ behavior: "smooth", block: "center" });
  } finally {
    button.disabled = false;
  }
}

// ---------- Dashboard ----------

const dayDate = () => (selectedDay === "today" ? state.today : state.tomorrow);
const currentPlan = () => state.plans?.[dayDate()] ?? null;

function renderDashboard() {
  const p = state.profile;
  const date = new Date(`${dayDate()}T12:00:00`);
  const pretty = date.toLocaleDateString(undefined, {
    weekday: "long",
    month: "short",
    day: "numeric",
  });
  $("#greeting").textContent = `${p.name ? `${p.name}, here's` : "Here's"} ${pretty}`;
  const plan = currentPlan();
  const split = plan?.split ?? state.split;
  $("#split-line").textContent = `${split.label} · ${split.why}`;
  $("#clearance").hidden = !state.needsClearance;
  document.querySelectorAll(".day-switch [data-day]").forEach((b) => {
    b.setAttribute("aria-selected", String(b.dataset.day === selectedDay));
  });

  const planning = state.planning?.includes(dayDate());
  $("#plan-status").textContent = planning
    ? "Planning… the agents are writing this day."
    : plan
      ? `Planned ${new Date(plan.createdAt).toLocaleString()} · next automatic plan ${
          p.planMode === "evening" ? "tonight" : "tomorrow morning"
        } at ${p.planTime}`
      : `No plan yet. One is built automatically ${
          p.planMode === "evening" ? "each evening for the next day" : "each morning"
        } at ${p.planTime}, or build it now.`;
  $("#build-plan").textContent = plan ? "Rebuild" : "Build plan";
  $("#build-plan").disabled = Boolean(planning);

  renderTravel();
  renderWorkout(plan);
  renderMeals(plan);
  renderCheckIn();
  renderWeight();
  renderHistory();
  renderShopping();
  if (state.planning?.length && !building) pollWhilePlanning();
}

let building = false;
let polling = null;

/** A scheduled plan may be building on the server: refresh until it's done. */
function pollWhilePlanning() {
  if (polling) return;
  polling = setInterval(async () => {
    const next = await api("GET", "/api/state").catch(() => null);
    if (!next) return;
    if (!next.planning?.length) {
      clearInterval(polling);
      polling = null;
    }
    state = next;
    if (!$("#dashboard-view").hidden) renderDashboard();
  }, 5000);
}

function list(items, cls) {
  return items.length
    ? h(
        "ul",
        { class: cls },
        items.map((i) => h("li", {}, i)),
      )
    : null;
}

function renderWorkout(plan) {
  const card = $("#workout-card");
  if (!plan) {
    fill(card, h("h2", {}, "Workout"), h("p", { class: "muted" }, "Your session will show here."));
    return;
  }
  const w = plan.workout;
  fill(
    card,
    h(
      "div",
      { class: "card-head" },
      h(
        "div",
        {},
        h("p", { class: "eyebrow" }, w.rest ? "Recovery" : label(w.sessionType)),
        h("h2", {}, w.title),
      ),
      w.durationMinutes ? h("span", { class: "pill" }, `${w.durationMinutes} min`) : null,
    ),
    plan.flags.length
      ? h(
          "div",
          { class: "flags" },
          plan.flags.map((f) => h("span", { class: "flag" }, label(f.split(":")[0]))),
        )
      : null,
    plan.travel
      ? h(
          "p",
          { class: "banner travel" },
          `Trip-adapted for ${plan.travel.location}: ${TRAVEL_EQUIPMENT[plan.travel.equipment] ?? label(plan.travel.equipment)}`,
        )
      : null,
    w.warmup.length ? h("h3", {}, "Warm-up") : null,
    list(w.warmup, "plain"),
    w.exercises.length
      ? h(
          "div",
          { class: "table-wrap" },
          h(
            "table",
            { class: "exercises" },
            h(
              "thead",
              {},
              h(
                "tr",
                {},
                ["Exercise", "Sets × reps", "Intensity", "Rest"].map((t) => h("th", {}, t)),
              ),
            ),
            h(
              "tbody",
              {},
              w.exercises.map((e) =>
                h(
                  "tr",
                  {},
                  h(
                    "td",
                    {},
                    h("strong", {}, e.name),
                    e.notes ? h("div", { class: "muted small" }, e.notes) : null,
                  ),
                  h("td", {}, `${e.sets} × ${e.reps}`),
                  h("td", {}, e.intensity),
                  h("td", {}, e.rest),
                ),
              ),
            ),
          ),
        )
      : null,
    w.cooldown.length ? h("h3", {}, "Cool-down") : null,
    list(w.cooldown, "plain"),
    w.cautions.length ? h("div", { class: "banner warn" }, list(w.cautions, "plain")) : null,
    w.rationale ? h("p", { class: "why" }, w.rationale) : null,
    h("p", { class: "muted small" }, `Written by ${plan.models.exercise}`),
  );
}

function macroBar(name, value, target, unit) {
  const pct = target ? Math.min(130, Math.round((value / target) * 100)) : 0;
  const off = target && Math.abs(value - target) / target > 0.1;
  const fill = h("span", { class: off ? "off" : "" });
  fill.style.width = `${Math.min(100, pct)}%`; // CSSOM, which the CSP allows; a style attribute isn't
  return h(
    "div",
    { class: "macro" },
    h(
      "div",
      { class: "macro-top" },
      h("span", {}, name),
      h("span", {}, `${value} / ${target} ${unit}`),
    ),
    h("div", { class: "bar" }, fill),
  );
}

function renderMeals(plan) {
  const card = $("#meals-card");
  if (!plan) {
    const t = state.targets;
    fill(
      card,
      h("h2", {}, "Meals"),
      h(
        "p",
        { class: "muted" },
        `Next target: ${t.calories} kcal · ${t.proteinG} g protein · ${t.carbsG} g carbs · ${t.fatG} g fat`,
      ),
      list(t.why, "muted small plain"),
    );
    return;
  }
  const m = plan.meals;
  const sum = (key) => m.meals.reduce((s, meal) => s + (meal[key] || 0), 0);
  fill(
    card,
    h(
      "div",
      { class: "card-head" },
      h("div", {}, h("p", { class: "eyebrow" }, "Nutrition"), h("h2", {}, "Meals")),
      h("span", { class: "pill" }, `${m.targets.calories} kcal`),
    ),
    plan.travel
      ? h(
          "p",
          { class: "banner travel" },
          `Trip-adapted for ${plan.travel.location}: ${FOOD_SOURCES[plan.travel.primaryFoodSource] ?? label(plan.travel.primaryFoodSource)}`,
        )
      : null,
    h(
      "div",
      { class: "macros" },
      macroBar("Calories", sum("calories"), m.targets.calories, "kcal"),
      macroBar("Protein", sum("proteinG"), m.targets.proteinG, "g"),
      macroBar("Carbs", sum("carbsG"), m.targets.carbsG, "g"),
      macroBar("Fat", sum("fatG"), m.targets.fatG, "g"),
    ),
    m.warnings.length
      ? h(
          "div",
          { class: "banner danger" },
          h("strong", {}, "Check these against your constraints:"),
          list(m.warnings, "plain"),
        )
      : null,
    m.issues?.length
      ? h(
          "div",
          { class: "banner warn" },
          h("strong", {}, "Check these against your budget, time and drinking limits:"),
          list(m.issues, "plain"),
        )
      : null,
    mealGuidance(m.guidance),
    m.meals.map(renderMeal),
    m.groceryList.length
      ? h(
          "details",
          { class: "grocery" },
          h("summary", {}, "Grocery list"),
          list(m.groceryList, "ingredients"),
        )
      : null,
    m.hydration ? h("p", { class: "muted small" }, `Hydration: ${m.hydration}`) : null,
    m.rationale ? h("p", { class: "why" }, m.rationale) : null,
    h(
      "details",
      { class: "small muted" },
      h("summary", {}, "How the targets were set"),
      list(m.targets.why, "plain"),
    ),
    h("p", { class: "muted small" }, `Written by ${plan.models.diet}`),
  );
}

const money = (n) => (Math.round(n * 100) / 100).toFixed(2);

/** The day's budget, cooking time, eating time and drinking limit next to the plan's totals. */
function mealGuidance(g) {
  if (!g) return null;
  const items = [
    g.dailyBudget !== null
      ? `Budget: ${g.estimatedCost !== null ? `about ${money(g.estimatedCost)} of ` : ""}${money(g.dailyBudget)} a day${g.budgetNote ? ` (${g.budgetNote})` : ""}`
      : `Budget: none set${g.estimatedCost !== null ? `, about ${money(g.estimatedCost)} today` : ""}`,
    `Cooking: ${g.totalPrepMinutes} of ${g.cookingMinutes} min today`,
    `Eating: up to ${g.eatingMinutes} min a meal`,
    `Drinks: ${g.drinks} of ${g.maxDrinks}. ${g.drinkingNote}`,
  ];
  const over =
    (g.dailyBudget !== null &&
      g.estimatedCost !== null &&
      g.estimatedCost > g.dailyBudget * 1.05) ||
    g.totalPrepMinutes > g.cookingMinutes ||
    g.drinks > g.maxDrinks;
  return h(
    "div",
    { class: `meal-guidance${over ? " over" : ""}` },
    h("p", { class: "eyebrow" }, "Budget & time"),
    list(items, "plain small"),
  );
}

/** One meal: its eating time, macros, prep, eating time, cost, drink, ingredients and recipe. */
function renderMeal(meal) {
  const recipe = meal.recipe ?? [];
  const facts = [
    `${meal.calories} kcal · ${meal.proteinG}P ${meal.carbsG}C ${meal.fatG}F`,
    `${meal.prepMinutes} min prep`,
    meal.eatingMinutes ? `${meal.eatingMinutes} min to eat` : null,
    typeof meal.estimatedCost === "number" ? `about ${money(meal.estimatedCost)}` : null,
  ].filter(Boolean);
  return h(
    "div",
    { class: "meal" },
    h(
      "div",
      { class: "meal-head" },
      h(
        "div",
        {},
        h(
          "p",
          { class: "eyebrow" },
          meal.suggestedTime ? h("time", { class: "meal-time" }, meal.suggestedTime) : null,
          meal.suggestedTime ? " · " : null,
          meal.slot,
        ),
        h("h3", {}, meal.title),
      ),
      h("span", { class: "muted small" }, facts.join(" · ")),
    ),
    meal.drink
      ? h(
          "p",
          { class: "muted small" },
          `Drink: ${meal.drink}${meal.alcoholDrinks ? ` (${meal.alcoholDrinks} standard drink${meal.alcoholDrinks === 1 ? "" : "s"})` : ""}`,
        )
      : null,
    h(
      "details",
      {},
      h("summary", {}, `${meal.ingredients.length} ingredients`),
      list(meal.ingredients, "ingredients"),
    ),
    recipe.length
      ? h(
          "details",
          { class: "recipe" },
          h("summary", {}, `Recipe · ${recipe.length} steps`),
          h(
            "ol",
            { class: "recipe-steps" },
            recipe.map((step) => h("li", {}, step)),
          ),
        )
      : null,
    meal.instructions && !recipe.length ? h("p", { class: "small" }, meal.instructions) : null,
  );
}

function renderCheckIn() {
  const f = $("#checkin-form");
  $("#checkin-date").textContent = "today";
  const existing = state.checkIns.find((c) => c.date === state.today) ?? {};
  for (const key of [
    "workout",
    "rpe",
    "soreness",
    "mealAdherence",
    "energy",
    "sleepHours",
    "pain",
    "workoutNotes",
    "mealNotes",
  ]) {
    f[key].value = existing[key] ?? "";
  }
  f.weight.value = existing.weightKg ? round1(showWeight(existing.weightKg)) : "";
  setUnitLabels();
}

async function saveCheckIn(event) {
  event.preventDefault();
  const f = $("#checkin-form");
  const msg = $("#checkin-msg");
  const body = { date: state.today };
  for (const key of ["workout", "mealAdherence", "pain", "workoutNotes", "mealNotes"]) {
    if (f[key].value) body[key] = f[key].value;
  }
  for (const key of ["rpe", "soreness", "energy", "sleepHours"]) {
    if (f[key].value !== "") body[key] = Number(f[key].value);
  }
  if (f.weight.value !== "") body.weightKg = round1(toKg(Number(f.weight.value)));
  try {
    await api("POST", "/api/checkin", body);
    msg.textContent = "Saved. The next plan will use it.";
    msg.className = "small ok";
    state = await api("GET", "/api/state");
    renderWeight();
    renderHistory();
  } catch (error) {
    msg.textContent = error.problems?.join("; ") || error.message;
    msg.className = "small error";
  }
}

function renderWeight() {
  const box = $("#weight-chart");
  const points = state.trend.points;
  const unit = imperial() ? "lb" : "kg";
  if (points.length < 2) {
    fill(box, h("p", { class: "muted small" }, "Log your weight in check-ins to see a trend."));
    return;
  }
  const W = 300,
    H = 110,
    pad = 8;
  const ys = points.map((p) => showWeight(p.kg));
  const min = Math.min(...ys) - 0.5,
    max = Math.max(...ys) + 0.5;
  const t0 = Date.parse(points[0].date),
    t1 = Date.parse(points.at(-1).date) || t0 + 1;
  const x = (d) => pad + ((Date.parse(d) - t0) / (t1 - t0 || 1)) * (W - 2 * pad);
  const y = (v) => H - pad - ((v - min) / (max - min)) * (H - 2 * pad);
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("class", "spark");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `Weight from ${round1(ys[0])} to ${round1(ys.at(-1))} ${unit}`);
  const line = document.createElementNS(ns, "polyline");
  line.setAttribute("points", points.map((p, i) => `${x(p.date)},${y(ys[i])}`).join(" "));
  svg.append(line);
  points.forEach((p, i) => {
    const dot = document.createElementNS(ns, "circle");
    dot.setAttribute("cx", x(p.date));
    dot.setAttribute("cy", y(ys[i]));
    dot.setAttribute("r", "2.5");
    const title = document.createElementNS(ns, "title");
    title.textContent = `${p.date}: ${round1(ys[i])} ${unit}`;
    dot.append(title);
    svg.append(dot);
  });
  const rate = state.trend.kgPerWeek;
  fill(
    box,
    h(
      "p",
      { class: "stat" },
      `${round1(ys.at(-1))} ${unit}`,
      rate === null
        ? null
        : h(
            "span",
            { class: "muted small" },
            ` ${rate > 0 ? "+" : ""}${round1(showWeight(rate))} ${unit}/week`,
          ),
    ),
    svg,
  );
}

function renderHistory() {
  const items = [...state.history].reverse().slice(0, 14);
  $("#history").replaceChildren(
    ...(items.length
      ? items.map((d) =>
          h(
            "li",
            {},
            h(
              "span",
              { class: "date" },
              new Date(`${d.date}T12:00:00`).toLocaleDateString(undefined, {
                weekday: "short",
                month: "short",
                day: "numeric",
              }),
            ),
            h("span", {}, d.title),
            h("span", { class: `status ${d.status ?? "none"}` }, d.status ?? "no check-in"),
          ),
        )
      : [
          h(
            "li",
            { class: "muted small" },
            "Plans and check-ins from the last few weeks show here.",
          ),
        ]),
  );
}

// ---------- Travel mode ----------

const shortDate = (iso) =>
  new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** Days from one "YYYY-MM-DD" to another. */
const daysBetween = (from, to) =>
  Math.round((new Date(`${to}T12:00:00`) - new Date(`${from}T12:00:00`)) / 86_400_000);

function renderTravel() {
  const trip = state.trip ?? null;
  $("#travel-active").hidden = !trip;
  $("#travel-form").hidden = Boolean(trip);
  $("#travel-banner").hidden = !trip;
  if (!trip) {
    fill($("#travel-summary"));
    fill($("#travel-banner"));
    return;
  }
  const equipment = TRAVEL_EQUIPMENT[trip.equipment] ?? label(trip.equipment);
  const food = FOOD_SOURCES[trip.primaryFoodSource] ?? label(trip.primaryFoodSource);
  const day = Math.min(
    trip.durationDays,
    Math.max(1, daysBetween(trip.startDate, state.today) + 1),
  );
  const bar = h("span");
  bar.style.width = `${Math.round((day / trip.durationDays) * 100)}%`; // CSSOM, allowed by the CSP
  fill(
    $("#travel-summary"),
    h("p", {}, h("strong", {}, trip.location)),
    h(
      "p",
      { class: "muted small" },
      `${shortDate(trip.startDate)} – ${shortDate(trip.endDate)} · day ${day} of ${trip.durationDays}`,
    ),
    h("div", { class: "bar trip-progress" }, bar),
    h(
      "p",
      { class: "small" },
      `Equipment: ${equipment}${trip.equipmentNotes ? ` (${trip.equipmentNotes})` : ""}`,
    ),
    h("p", { class: "small" }, `Food: ${food}${trip.foodNotes ? ` (${trip.foodNotes})` : ""}`),
  );
  fill(
    $("#travel-banner"),
    `Travel mode: ${trip.location} until ${shortDate(trip.endDate)}. Workouts use ${equipment.toLowerCase()} and meals come from ${food.toLowerCase()}. Your home profile is unchanged.`,
  );
  const planning = state.planning?.includes(dayDate());
  $("#travel-plan").disabled = Boolean(planning);
  $("#travel-plan").textContent = `Build trip plan for ${shortDate(dayDate())}`;
}

function travelMessage(text, isError = false) {
  $("#travel-msg").textContent = text;
  $("#travel-msg").className = isError ? "error small" : "muted small";
}

async function startTrip(event) {
  event.preventDefault();
  const f = event.target;
  const body = {
    location: f.location.value.trim(),
    durationDays: Number(f.durationDays.value),
    equipment: f.equipment.value,
    equipmentNotes: f.equipmentNotes.value.trim(),
    primaryFoodSource: f.primaryFoodSource.value,
    foodNotes: f.foodNotes.value.trim(),
  };
  try {
    await api("POST", "/api/travel", body);
    state = await api("GET", "/api/state");
  } catch (error) {
    travelMessage(
      `Couldn't start the trip: ${(error.problems ?? [error.message]).join("; ")}`,
      true,
    );
    return;
  }
  f.reset();
  travelMessage("Trip started. Upcoming plans will be built for the trip.");
  renderDashboard();
}

async function endTrip() {
  try {
    await api("POST", "/api/travel/end", {});
    state = await api("GET", "/api/state");
  } catch (error) {
    travelMessage(`Couldn't end the trip: ${error.message}`, true);
    return;
  }
  travelMessage("Welcome home. Upcoming plans use your home profile again.");
  renderDashboard();
}

async function buildTripPlan() {
  const date = dayDate();
  building = true;
  state.planning = [...(state.planning ?? []), date];
  renderDashboard();
  try {
    const plan = await api("POST", "/api/travel/plan", { date });
    state = await api("GET", "/api/state");
    state.plans[date] = plan;
    travelMessage(`Trip plan ready for ${shortDate(date)}.`);
  } catch (error) {
    state = await api("GET", "/api/state");
    travelMessage(`Couldn't build the trip plan: ${error.message}`, true);
  } finally {
    building = false;
  }
  renderDashboard();
}

async function buildPlan() {
  const date = dayDate();
  building = true;
  state.planning = [...(state.planning ?? []), date];
  renderDashboard();
  try {
    const plan = await api("POST", "/api/plan", { date });
    state = await api("GET", "/api/state");
    state.plans[date] = plan;
  } catch (error) {
    state = await api("GET", "/api/state");
    renderDashboard();
    $("#plan-status").textContent = `Couldn't build the plan: ${error.message}`;
    $("#plan-status").className = "error";
    return;
  } finally {
    building = false;
  }
  $("#plan-status").className = "muted";
  renderDashboard();
}

// ---------- Shopping list ----------

let shopping = null;
let generatingShopping = false;

/** The week's list starts on the next planned day. */
const shoppingStart = () => state.next;

function renderShopping() {
  const start = shoppingStart();
  const current = shopping?.startDate === start ? shopping : null;
  const end = new Date(`${start}T12:00:00`);
  end.setDate(end.getDate() + 6);
  const fmt = (d) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  $("#shopping-range").textContent = `${fmt(new Date(`${start}T12:00:00`))} – ${fmt(end)} (7 days)`;
  $("#build-shopping").disabled = generatingShopping;
  $("#build-shopping").textContent = current ? "Regenerate" : "Generate shopping list";
  if (!generatingShopping) {
    $("#shopping-status").textContent = current
      ? `${current.items.filter((i) => i.checked).length} of ${current.items.length} items checked off`
      : "No list yet. Generating plans any days that are missing, so it can take a while.";
  }
  if (!current) {
    fill($("#shopping-summary"));
    fill($("#shopping-items"));
    return;
  }
  const lines = [];
  if (current.budget !== null) {
    lines.push(
      current.estimatedCost === null
        ? `Your food budget for these days: ${money(current.budget)} (${current.budgetNote}). The meals have no cost estimate to compare.`
        : `Estimated cost ${money(current.estimatedCost)} (the model's estimate) against your food budget of ${money(current.budget)} (${current.budgetNote}): ${
            current.withinBudget ? "within budget" : "over budget"
          }.`,
    );
  } else {
    lines.push("No food budget is set on your profile, so cost isn't checked.");
  }
  fill(
    $("#shopping-summary"),
    lines.map((l) => h("p", { class: "muted small" }, l)),
    current.warnings.length
      ? h("div", { class: "banner warn" }, list(current.warnings, "plain"))
      : null,
  );
  fill(
    $("#shopping-items"),
    current.items.map((item) => {
      const box = h("input", { type: "checkbox", "aria-label": `Got ${item.name}` });
      box.checked = item.checked;
      box.addEventListener("change", () => toggleShoppingItem(item.key, box.checked, box));
      return h(
        "li",
        { class: item.checked ? "done" : "" },
        h(
          "label",
          {},
          box,
          h("span", { class: "amount" }, item.amount),
          h("span", { class: "name" }, item.name),
        ),
        item.flags.length
          ? h("span", { class: "small error" }, `May conflict: ${item.flags.join(", ")}`)
          : null,
      );
    }),
  );
}

async function loadShopping() {
  try {
    shopping = await api("GET", `/api/shopping-list?startDate=${shoppingStart()}`);
  } catch {
    shopping = null;
  }
  renderShopping();
}

async function buildShopping() {
  const start = shoppingStart();
  generatingShopping = true;
  $("#shopping-status").textContent = "Building the list… planning any missing days.";
  $("#shopping-status").className = "muted small";
  renderShopping();
  try {
    shopping = await api("POST", "/api/shopping-list", { startDate: start, days: 7 });
    state = await api("GET", "/api/state");
  } catch (error) {
    generatingShopping = false;
    renderShopping();
    $("#shopping-status").textContent = `Couldn't build the list: ${error.message}`;
    $("#shopping-status").className = "error small";
    return;
  }
  generatingShopping = false;
  renderDashboard();
}

async function toggleShoppingItem(key, checked, box) {
  const startDate = shopping.startDate;
  try {
    shopping = await api("PUT", "/api/shopping-list/check", { startDate, key, checked });
    renderShopping();
  } catch (error) {
    box.checked = !checked;
    $("#shopping-status").textContent = `Couldn't save that: ${error.message}`;
    $("#shopping-status").className = "error small";
  }
}

async function loadModels() {
  try {
    const accounts = await api("GET", "/api/models");
    const linked = accounts.filter((a) => a.linked);
    $("#models-line").textContent = linked.length
      ? `Models: ${linked.map((a) => a.label).join(", ")}`
      : "No model linked. Run `npm start -- status` to see how to link one.";
  } catch {
    $("#models-line").textContent = "";
  }
}

// ---------- Start ----------

async function loadInitialView() {
  state = await api("GET", "/api/state");
  if (state.user) currentUser = state.user;
  if (!state.profile) {
    fillProfile(null);
    show("profile");
    return;
  }
  // The next scheduled day, unless only today has a plan so far.
  const day = !state.plans[state.next] && state.plans[state.today] ? state.today : state.next;
  selectedDay = day === state.today ? "today" : "tomorrow";
  renderDashboard();
  show("dashboard");
  loadModels();
  loadShopping();
}

async function initializeSession() {
  if (isNativeShell() && !serverUrl) {
    $("#loading").hidden = true;
    toggleServerPanel(true);
    showServerStatus("Enter your coach server URL to connect.");
    return;
  }

  try {
    const session = await api("GET", "/api/auth/session");
    if (!session.authenticated) {
      setAuthMode("login");
      show("auth");
      return;
    }
    currentUser = session.user ?? null;
  } catch (error) {
    if (serverUrl && error.status === undefined) {
      toggleServerPanel(true);
      showServerStatus(`Couldn't reach server at ${serverUrl}: ${error.message}`, true);
      setAuthMode("login");
      show("auth");
      return;
    }
    if (error.status !== 404) throw error;
  }

  await loadInitialView();
}

function selectServer(url) {
  writeStorage(SERVER_URL_KEY, url);
  if (readStorage(SERVER_URL_KEY) === url) window.location.reload();
  else showServerStatus("The app could not save the server URL on this device.", true);
}

async function saveServerConfig(event) {
  event.preventDefault();
  if (!isNativeShell()) return;
  const f = $("#server-form");
  const saveBtn = $("#server-save");
  showServerStatus("");
  let normalized;
  try {
    normalized = normalizeServerUrl(f.serverUrl.value);
  } catch (error) {
    showServerStatus(error.message, true);
    return;
  }
  if (!normalized) {
    selectServer("");
    return;
  }
  saveBtn.disabled = true;
  $("#server-reset").disabled = true;
  try {
    const res = await fetch(`${normalized}/api/health`, { credentials: "omit", redirect: "error" });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `Health check returned ${res.status}`);
    }
    selectServer(normalized);
  } catch (error) {
    showServerStatus(`Couldn't connect to ${normalized}: ${error.message}`, true);
  } finally {
    saveBtn.disabled = false;
    $("#server-reset").disabled = false;
  }
}

async function start() {
  syncServerUi();
  $("#server-settings-btn").addEventListener("click", () => {
    toggleServerPanel($("#server-panel").hidden);
  });
  $("#server-close").addEventListener("click", () => toggleServerPanel(false));
  $("#server-form").addEventListener("submit", saveServerConfig);
  $("#server-reset").addEventListener("click", () => selectServer(""));
  $("#auth-form").addEventListener("submit", submitAuth);
  document
    .querySelectorAll(".auth-tabs [data-auth-mode]")
    .forEach((b) => b.addEventListener("click", () => setAuthMode(b.dataset.authMode)));
  $("#sign-out").addEventListener("click", signOutUser);
  $("#profile-form").addEventListener("submit", saveProfile);
  $("#profile-form").otPtEnrolled.addEventListener("change", syncOtPtVisibility);
  $("#profile-form").units.addEventListener("change", () => {
    const f = $("#profile-form");
    const toImp = f.units.value === "imperial";
    const conv = (input, factor) => {
      if (input.value !== "")
        input.value = round1(toImp ? input.value / factor : input.value * factor);
    };
    conv(f.height, CM_PER_IN);
    conv(f.weight, KG_PER_LB);
    conv(f.targetWeight, KG_PER_LB);
    setUnitLabels();
  });
  $("#records-file").addEventListener("change", async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    if (file.size > 200_000) {
      alert("That file is over 200 KB. Paste the relevant parts instead.");
      return;
    }
    const area = $("#profile-form").medicalNotes;
    area.value = [area.value.trim(), `--- ${file.name} ---\n${await file.text()}`]
      .filter(Boolean)
      .join("\n\n");
  });
  $("#checkin-form").addEventListener("submit", saveCheckIn);
  $("#build-plan").addEventListener("click", buildPlan);
  $("#build-shopping").addEventListener("click", buildShopping);
  $("#travel-form").addEventListener("submit", startTrip);
  $("#travel-end").addEventListener("click", endTrip);
  $("#travel-plan").addEventListener("click", buildTripPlan);
  document.querySelectorAll(".day-switch [data-day]").forEach((b) =>
    b.addEventListener("click", () => {
      selectedDay = b.dataset.day;
      renderDashboard();
    }),
  );
  document.querySelectorAll("nav [data-view]").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.view === "profile") fillProfile(state?.profile ?? null);
      else renderDashboard();
      show(b.dataset.view);
    }),
  );

  await initializeSession();
}

start().catch((error) => {
  $("#loading").textContent = `Couldn't load: ${error.message}`;
});
