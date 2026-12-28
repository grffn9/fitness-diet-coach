// The profile page and dashboard. Model text is always set with textContent, never as HTML.

const $ = (selector) => document.querySelector(selector);
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const CONDITIONS = {
  hypertension: "High blood pressure",
  heart_condition: "Heart condition",
  type1_diabetes: "Type 1 diabetes",
  type2_diabetes: "Type 2 diabetes",
  kidney_disease: "Kidney disease",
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
const LOCATION_TYPES = { gym: "Gym", home: "Home", both: "Both gym and home" };
const PROFILE_EQUIPMENT = {
  full_gym: "Full gym",
  home_barbell: "Home gym with barbell",
  dumbbells: "Dumbbells",
  bands: "Resistance bands",
  bodyweight: "Bodyweight only",
};
const MAX_OTHER_PLACES = 6;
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
/** Set when the server signs people in through Cloudflare Access instead of a password. */
let logoutUrl = "";
/** Why no AI answers this account right now, or "" when one does. */
let aiOff = "";
/** Where this account's person changes the AI in their profile, when the server has profiles. */
let aiPage = "";
/** What the link there says, or "" when going there wouldn't help. */
let aiLink = "";
/** The last failed build, shown until its day gets another plan: { date, error, planAt }. */
let buildFailure = null;
/** "today", "tomorrow", or "past" for the earlier day in `pastDay`. */
let selectedDay = "today";
/** The past day chosen in the calendar, as GET /api/day sends it. */
let pastDay = null;
/** The day the dashboard was last laid out as today, or "" before it first shows. */
let shownDay = "";
let sessionEpoch = 0;
/** Set while the check-in form holds something unsaved, so a refresh doesn't fill it in again. */
let checkInDraft = null;
/**
 * The day the check-in form is for, that day's plan, and the units its weight is in. An unsaved
 * form stays on its day.
 */
let checkInForm = { date: "", plan: null, units: "metric" };
/**
 * The check-in answers the saved day may hold, from filling in the form or sending it. Only these
 * are cleared when left empty, so an answer saved on another device since then isn't lost.
 */
let savedAnswers = new Set();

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

/**
 * Redraws part of the page while someone may be using it. When the control they are on is drawn
 * again, the new one gets the focus, and a field its cursor. If it's gone, nothing gets the focus.
 */
function keepFocus(render) {
  const el = document.activeElement;
  if (!el) {
    render();
    return;
  }
  const field = ["INPUT", "SELECT", "TEXTAREA"].includes(el.tagName);
  const same = (other) =>
    ["name", "aria-label"].every((key) => other.getAttribute(key) === el.getAttribute(key)) &&
    (field || other.textContent === el.textContent);
  const alike = () => [...document.querySelectorAll(el.tagName)].filter(same);
  const before = alike();
  const { selectionStart, selectionEnd } = el;
  render();
  if (el.isConnected) return;
  const after = alike();
  // With one more or one fewer like it, the same place could be another meal's button.
  if (after.length !== before.length) return;
  const next = after[before.indexOf(el)];
  if (!next) return;
  next.focus({ preventScroll: true });
  if (typeof selectionStart === "number") next.setSelectionRange(selectionStart, selectionEnd);
  else if (next.type === "number") {
    // A number field doesn't say where its cursor was. Setting its value moves it to the end.
    const { value } = next;
    next.value = "";
    next.value = value;
  }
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

/** Calls the server. A `quiet` request nobody asked for leaves an expired sign-in for the next one. */
async function api(method, url, body, { quiet = false } = {}) {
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
  } else {
    // Makes Cloudflare Access answer 401 once its sign-in has expired, not redirect to a login page.
    headers["x-requested-with"] = "XMLHttpRequest";
  }
  const epoch = sessionEpoch;
  const res = await fetch(resolveApiUrl(url), options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && logoutUrl) {
      // Stay on the page, so a half-filled form survives signing in again.
      data.error =
        "Your sign-in has expired. Open this page in a new tab to sign in, then try again here.";
    } else if (
      res.status === 401 &&
      !quiet &&
      // A late reply to someone who has signed out says nothing about who is signed in now.
      epoch === sessionEpoch &&
      url !== "/api/auth/login" &&
      url !== "/api/auth/register"
    ) {
      if (tokenKey && readStorage(tokenKey) === token) writeStorage(tokenKey, "");
      resetUserState();
      show("auth");
      showAuthError(data.error || "Please sign in to continue.");
    }
    const error = new Error(data.error || `Request failed (${res.status})`);
    error.problems = data.problems;
    error.status = res.status;
    error.code = data.code;
    error.requiresMenuText = Boolean(data.requiresMenuText);
    error.requiresDescription = Boolean(data.requiresDescription);
    error.inProfile = Boolean(data.inProfile);
    throw error;
  }
  return data;
}

/** Counts the reads and saves of the state in the order the page made them. */
let stateClock = 0;
/** The latest save or refresh, by that count. A read asked for before it may not know of it. */
let stateFrom = 0;

/** Reads the state, or gives null when a save or a later read came back while it was on its way. */
async function readState(options) {
  const asked = ++stateClock;
  const next = await api("GET", "/api/state", undefined, options);
  if (asked < stateFrom) return null;
  stateFrom = asked;
  return next;
}

/** Reads the state after a save, asking again when the reply is out of date by the time it's here. */
async function refreshState() {
  const epoch = sessionEpoch;
  stateFrom = ++stateClock;
  let next = null;
  while (!next && epoch === sessionEpoch) next = await readState();
  return next;
}

/**
 * Sends a save the server answers with the state. That answer may not know of another save or
 * refresh that came back first, so the state is then read again.
 */
async function saveState(method, url, body) {
  const epoch = sessionEpoch;
  const asked = ++stateClock;
  const next = await api(method, url, body);
  if (epoch !== sessionEpoch) return next;
  if (asked < stateFrom) return (await refreshState().catch(() => null)) ?? state;
  stateFrom = ++stateClock;
  return next;
}

/** The saved profile's units, which the dashboard shows. The profile form goes by its own. */
const savedUnits = () => state?.profile?.units ?? "metric";
const imperial = () => savedUnits() === "imperial";
const showWeight = (kg) => (imperial() ? kg / KG_PER_LB : kg);
const round1 = (n) => Math.round(n * 10) / 10;

/** The kg or cm behind each weight or height box the page filled in, and what the box showed. */
const filledMeasures = new Map();

/** Shows a kg or cm value in a box in these units. `perUnit` is KG_PER_LB or CM_PER_IN. */
function fillMeasure(input, units, metric, perUnit) {
  const shown = metric ? round1(units === "imperial" ? metric / perUnit : metric) : "";
  input.value = shown;
  filledMeasures.set(input, { units, shown, metric });
}

/**
 * Reads a weight or height box as kg or cm, or "" when it's empty. A box still showing what it was
 * filled with gives back that exact value, so saving or changing units never shifts it.
 */
function readMeasure(input, units, perUnit) {
  if (input.value === "") return "";
  const typed = Number(input.value);
  const filled = filledMeasures.get(input);
  if (filled?.units === units && filled.shown === typed) return filled.metric;
  // 0.1 lb is only 0.045 kg, so pounds need a second decimal to read back as they were typed.
  return units === "imperial" ? Math.round(typed * perUnit * 100) / 100 : round1(typed);
}

const label = (id) => id.replace(/_/g, " ");
/** A split's name in words, with its letter as a capital: "full_body_a" is "full body A". */
const sessionLabel = (id) => label(id).replace(/ [a-z]$/, (letter) => letter.toUpperCase());

function setUnitLabel(unit, text) {
  document.querySelectorAll(`[data-unit="${unit}"]`).forEach((el) => {
    el.textContent = text;
  });
}

/** Labels the profile form with the units picked on it, saved or not. */
function setProfileUnitLabels() {
  const imp = $("#profile-form").units.value === "imperial";
  setUnitLabel("height", imp ? "Height (in)" : "Height (cm)");
  setUnitLabel("weight", imp ? "Weight (lb)" : "Weight (kg)");
  setUnitLabel("target", imp ? "Target weight (lb, optional)" : "Target weight (kg, optional)");
}

/**
 * Puts the check-in form in the saved profile's units. A weight typed before they changed is
 * converted, so the same weight is saved.
 */
function syncCheckInUnits() {
  const units = savedUnits();
  const box = $("#checkin-form").weight;
  if (checkInForm.units !== units && box.value !== "") {
    fillMeasure(box, units, readMeasure(box, checkInForm.units, KG_PER_LB), KG_PER_LB);
  }
  checkInForm.units = units;
  setUnitLabel("checkin-weight", units === "imperial" ? "Weight (lb)" : "Weight (kg)");
}

function show(view) {
  $("#loading").hidden = true;
  $("#auth-view").hidden = view !== "auth";
  $("#profile-view").hidden = view !== "profile";
  $("#dashboard-view").hidden = view !== "dashboard";
  $("#workout-view").hidden = view !== "workout";
  if (view !== "workout" && player) stopPlayer();
  const authed = view !== "auth";
  document.querySelector('[data-view="dashboard"]').hidden = !authed || !state?.profile;
  document.querySelector('[data-view="profile"]').hidden = !authed;
  $("#sign-out").hidden = !authed || !currentUser;
  $("#user-badge").hidden = !authed || !currentUser;
  $("#user-badge").textContent = currentUser ? `Signed in as ${currentUser.username}` : "";
  document.querySelectorAll("nav [data-view]").forEach((b) => {
    b.classList.toggle("active", b.dataset.view === view);
  });
  window.scrollTo({ top: 0, behavior: "instant" });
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
  sessionEpoch += 1;
  if (polling) {
    clearInterval(polling);
    polling = null;
  }
  state = null;
  currentUser = null;
  selectedDay = "today";
  pastDay = null;
  shownDay = "";
  closeCalendar();
  building = false;
  buildFailure = null;
  $("#profile-form").reset();
  filledMeasures.clear();
  profilePage = 0;
  profileReached = 0;
  for (const button of [$("#profile-next"), $("#profile-done")]) {
    if (button) button.disabled = false;
  }
  $("#checkin-form").reset();
  checkInDraft = null;
  checkInForm = { date: "", plan: null, units: "metric" };
  const checkInSave = $("#checkin-save");
  if (checkInSave) checkInSave.disabled = false;
  $("#external-workouts")?.replaceChildren();
  $("#therapies")?.replaceChildren();
  $("#readiness")?.replaceChildren();
  $("#profile-errors").hidden = true;
  $("#checkin-msg").textContent = "";
  $("#models-line").textContent = "";
  fill($("#workout-card"));
  stopPlayer();
  justFinished = null;
  renderFinishedNote();
  fill($("#meals-card"));
  mealLog = null;
  mealLogReadId += 1;
  rebalance = null;
  mealSwap = null;
  mealSwapNotice = "";
  fill($("#weight-chart"));
  fill($("#past-checkin"));
  fill($("#history"));
  shopping = null;
  shoppingRead = { status: "loading" };
  shoppingMeals = "";
  $("#retry-shopping").hidden = true;
  $("#update-shopping").hidden = true;
  generatingShopping = false;
  clearShoppingRows();
  fill($("#shopping-summary"));
  $("#shopping-status").textContent = "";
  $("#travel-form").reset();
  $("#travel-msg").textContent = "";
  $("#stay-form").reset();
  $("#stay-msg").textContent = "";
  $("#place-msg").textContent = "";
  fill($("#stay-list"));
  $("#place-bar").hidden = true;
  $("#place-stale").hidden = true;
  $("#training-stale").hidden = true;
  placeRows = [];
  $("#other-places").replaceChildren();
  fill($("#travel-summary"));
  fill($("#travel-banner"));
  $("#travel-banner").hidden = true;
  dining = null;
  diningImage = null;
  diningSubmitting = false;
  activeDiningRecord = null;
  if ($("#dining-submit")) $("#dining-submit").disabled = false;
  $("#dining-form").reset();
  clearDiningImage();
  $("#dining-status").textContent = "";
  $("#dining-prompt").hidden = true;
  $("#dining-prompt").textContent = "";
  $("#dining-image-note").hidden = true;
  $("#dining-image-meta").hidden = true;
  $("#dining-trip-pill").hidden = true;
  $("#dining-travel-toggle").hidden = true;
  delete $("#dining-link-travel").dataset.userTouched;
  fill($("#dining-macros"));
  fill($("#dining-eaten-slots"));
  fill($("#dining-results"));
  fill($("#dining-history"));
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
  if (logoutUrl) {
    window.location.assign(logoutUrl);
    return;
  }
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

// ---------- Other places to train ----------

/** The rows for the profile's other places, each with its id and its controls. */
let placeRows = [];

function selectOf(options, value) {
  const select = h(
    "select",
    {},
    Object.entries(options).map(([key, text]) => h("option", { value: key }, text)),
  );
  select.value = value;
  return select;
}

/** Adds a row for another place, filled from `place` or blank for a new one. */
function addPlaceRow(place) {
  const entry = {
    id: place?.id ?? "",
    legend: h("legend"),
    // No name attributes: the form already has a "name" field for the person.
    name: h("input", { maxlength: "60", placeholder: "e.g. Parents' house", required: true }),
    trainingLocation: selectOf(LOCATION_TYPES, place?.trainingLocation ?? "home"),
    equipment: selectOf(PROFILE_EQUIPMENT, place?.equipment ?? "bodyweight"),
    homeEquipment: h("textarea", { rows: "2", placeholder: "e.g. dumbbells to 25 kg, bench" }),
    gymEquipment: h("textarea", { rows: "2", placeholder: "e.g. hotel gym, cable machine" }),
    // Left blank, the place cooks and eats as the main location does.
    cookingMinutes: h("input", {
      type: "number",
      min: "5",
      max: "240",
      placeholder: "Same as main location",
    }),
    foodSource: selectOf({ "": "Same as main location", ...FOOD_SOURCES }, place?.foodSource ?? ""),
  };
  entry.name.value = place?.name ?? "";
  entry.cookingMinutes.value = place?.cookingMinutes ?? "";
  entry.homeEquipment.value = place?.homeEquipment ?? "";
  entry.gymEquipment.value = place?.gymEquipment ?? "";
  entry.row = h(
    "fieldset",
    { class: "place-row" },
    entry.legend,
    h(
      "div",
      { class: "grid" },
      h("label", {}, "Name", entry.name),
      h("label", {}, "Gym or home", entry.trainingLocation),
      h("label", {}, "Primary equipment", entry.equipment),
    ),
    h(
      "div",
      { class: "grid" },
      h("label", {}, "Home equipment", entry.homeEquipment),
      h("label", {}, "Gym equipment", entry.gymEquipment),
    ),
    h(
      "div",
      { class: "grid" },
      h("label", {}, "Cooking time per day (minutes)", entry.cookingMinutes),
      h("label", {}, "Main food source", entry.foodSource),
    ),
    h("button", { type: "button", onclick: () => removePlaceRow(entry) }, "Remove location"),
  );
  placeRows.push(entry);
  $("#other-places")?.append(entry.row);
  syncPlaceRows();
  if (!place) entry.name.focus();
}

function removePlaceRow(entry) {
  placeRows = placeRows.filter((row) => row !== entry);
  entry.row.remove();
  syncPlaceRows();
  $("#add-place")?.focus?.();
}

/** Numbers the rows after the main place, and stops at the most places a profile can have. */
function syncPlaceRows() {
  placeRows.forEach((row, i) => {
    row.legend.textContent = `Location ${i + 2}`;
  });
  const add = $("#add-place");
  if (add) add.disabled = placeRows.length >= MAX_OTHER_PLACES;
}

/**
 * Gives the rows a save sent the ids the server saved them under, so a new location stays the same
 * one, dates included, on the next save. The server keeps the locations in the order sent.
 */
function keepPlaceIds(sentRows, saved) {
  sentRows.forEach((row, i) => {
    row.id = saved?.otherPlaces?.[i]?.id ?? row.id;
  });
}

/** The weekday chips only matter when the user picks the days. */
function syncTrainingDays() {
  const coach = $("#profile-form").trainingDaysMode.value === "coach";
  const chipsBox = $("#training-days");
  const note = $("#coach-days-note");
  if (chipsBox) chipsBox.hidden = coach;
  if (note) note.hidden = !coach;
}

/** Profile numbers the user can leave to the coach; each has a "<name>Auto" checkbox. */
const COACH_FIELDS = [
  "sessionMinutes",
  "maxSessionsPerDay",
  "mealsPerDay",
  "cookingMinutes",
  "eatingMinutes",
];

/** Greys out each number the user has left to the coach. */
function syncCoachChoices() {
  const f = $("#profile-form");
  for (const key of COACH_FIELDS) f[key].disabled = f[`${key}Auto`].checked;
}

/** The most PT and OT programs a profile holds, as the server allows. */
const MAX_THERAPIES = 20;

function syncTherapyButton() {
  $("#add-therapy").disabled = $("#therapies").children.length >= MAX_THERAPIES;
}

/** Adds a PT or OT program to the profile form, blank and attended when none is given. */
function addTherapyRow(therapy) {
  const row = $("#therapy-row").content.firstElementChild.cloneNode(true);
  const field = (name) => row.querySelector(`[name="${name}"]`);
  if (therapy) {
    field("therapyKind").value = therapy.kind;
    field("therapyActive").checked = therapy.active;
    field("therapyCondition").value = therapy.condition;
    field("therapyExercises").value = therapy.recommendedExercises;
    field("therapyRestrictions").value = therapy.clinicianRestrictions;
  }
  row.querySelector("[data-remove-therapy]").addEventListener("click", () => {
    row.remove();
    syncTherapyButton();
    $("#add-therapy").focus();
  });
  $("#therapies").append(row);
  syncTherapyButton();
  if (!therapy) field("therapyKind").focus();
}

function fillTherapies(therapies) {
  fill($("#therapies"));
  for (const therapy of therapies) addTherapyRow(therapy);
  syncTherapyButton();
}

/** Wide on purpose: it only decides whether to offer a field that can be left empty. */
const PREGNANCY_WORDS =
  /pregnan|expecting|expectant|trimester|gestation|\b(gdm|g\.d\.m|gest\.?\s+diab|(weeks?|wks?|months?)\s+along\b)/i;

/** Whether a ticked condition, or anything written about their health, may mean a pregnancy. */
function mayBePregnant() {
  const f = $("#profile-form");
  const ticked = [...f.querySelectorAll('input[name="conditions"]:checked')];
  if (ticked.some((box) => box.value === "pregnancy")) return true;
  const programs = readTherapies().flatMap((t) => [t.condition, t.clinicianRestrictions]);
  return [f.injuries.value, f.medications.value, f.medicalNotes.value, ...programs].some((text) =>
    PREGNANCY_WORDS.test(text),
  );
}

function syncDueDate() {
  $("#due-date").hidden = !mayBePregnant();
}

function readTherapies() {
  return Array.from($("#therapies").children, (row) => {
    const field = (name) => row.querySelector(`[name="${name}"]`);
    return {
      kind: field("therapyKind").value,
      active: field("therapyActive").checked,
      condition: field("therapyCondition").value,
      recommendedExercises: field("therapyExercises").value,
      clinicianRestrictions: field("therapyRestrictions").value,
    };
  });
}

// ---------- Profile pages ----------
// The profile asks one section (fieldset) per page and saves each page as you leave it. Until the
// first setup is finished the pages save to a draft, so the coach never plans from half a profile.

/** The form's sections in order, one page each. Empty until setupProfilePages runs. */
let profilePages = [];
let profileStepButtons = [];
let profilePage = 0;
/** During first setup, the furthest page reached; the list can't open pages past it yet. */
let profileReached = 0;

const settingUp = () => !state?.profile;

function setupProfilePages() {
  profilePages = [...$("#profile-form").querySelectorAll(":scope > fieldset")];
  profileStepButtons = profilePages.map((fieldset, i) =>
    h(
      "button",
      { type: "button", class: "step", onclick: () => goToProfilePage(i) },
      fieldset.querySelector("legend")?.textContent ?? `Section ${i + 1}`,
    ),
  );
  fill(
    $("#profile-steps"),
    profileStepButtons.map((button) => h("li", {}, button)),
  );
}

/** Opens the profile view's form: the saved profile, else the setup draft at its furthest page. */
function openProfile() {
  const draft = settingUp() ? state?.draft : null;
  fillProfile(state?.profile ?? draft?.profile ?? null);
  profileReached = draft?.step ?? 0;
  showProfilePage(profileReached);
}

function showProfilePage(index) {
  const total = profilePages.length;
  if (!total) return;
  profilePage = Math.max(0, Math.min(index, total - 1));
  const setup = settingUp();
  if (setup) profileReached = Math.max(profileReached, profilePage);
  const last = profilePage === total - 1;
  profilePages.forEach((fieldset, i) => {
    fieldset.hidden = i !== profilePage;
  });
  profileStepButtons.forEach((button, i) => {
    button.disabled = setup && i > profileReached;
    if (i === profilePage) button.setAttribute("aria-current", "step");
    else button.removeAttribute("aria-current");
  });
  // On a phone the sections are one row that scrolls sideways, so bring the current one into it.
  const step = profileStepButtons[profilePage];
  if (step) $("#profile-steps").scrollLeft = step.offsetLeft - 16;
  $("#profile-step-count").textContent = `Section ${profilePage + 1} of ${total}`;
  const progress = $("#profile-progress");
  progress.setAttribute("aria-valuemin", "0");
  progress.setAttribute("aria-valuemax", String(total));
  progress.setAttribute("aria-valuenow", String(profilePage + 1));
  $("#profile-progress-bar").style.width = `${((profilePage + 1) / total) * 100}%`;
  $("#profile-setup-note").hidden = !setup;
  $("#profile-back").hidden = profilePage === 0;
  $("#profile-done").hidden = setup || last;
  $("#profile-next").textContent = !last
    ? "Save and continue"
    : setup
      ? "Finish setup"
      : "Save and go to dashboard";
  $("#profile-errors").hidden = true;
  syncPlacesCard();
}

/** Saves this page, then opens another; a problem keeps this page open with the reasons. */
function goToProfilePage(index) {
  if (index === profilePage) return;
  return saveProfile({ preventDefault() {}, submitter: null }, index);
}

function profileBack() {
  showProfilePage(profilePage - 1);
  window.scrollTo?.({ top: 0, behavior: "instant" });
  $("#profile-step-count").focus?.();
}

function fillProfile(p) {
  const f = $("#profile-form");
  // Start from the form defaults so missing fields cannot retain a previous profile's values.
  f.reset();
  const days = p?.trainingDays ?? [1, 3, 5];
  chips(
    $("#training-days"),
    "trainingDays",
    Object.fromEntries(WEEKDAYS.map((d, i) => [i, d])),
    days,
  );
  chips($("#conditions"), "conditions", CONDITIONS, p?.conditions ?? []);
  chips($("#constraints"), "constraints", CONSTRAINTS, p?.constraints ?? []);
  placeRows = [];
  $("#other-places")?.replaceChildren();
  for (const place of p?.otherPlaces ?? []) addPlaceRow(place);
  syncPlaceRows();
  $("#profile-title").textContent = state?.profile ? "Your profile" : "Set up your profile";
  fillTherapies(p?.therapies ?? []);
  if (!p) {
    setProfileUnitLabels();
    syncCoachChoices();
    syncTrainingDays();
    syncDueDate();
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
    "trainingDaysMode",
    "placeName",
    "trainingLocation",
    "equipment",
    "homeEquipment",
    "gymEquipment",
    "activityLevel",
    "preferredSplit",
    "injuries",
    "medications",
    "medicalNotes",
    "dietStyle",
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
  for (const key of COACH_FIELDS) {
    const auto = p[key] === "auto";
    f[`${key}Auto`].checked = auto;
    // Left to the coach, the box keeps its default number for when the user takes it back.
    if (!auto && p[key] !== undefined && p[key] !== null) f[key].value = p[key];
  }
  syncCoachChoices();
  fillMeasure(f.height, p.units, p.heightCm, CM_PER_IN);
  fillMeasure(f.weight, p.units, p.weightKg, KG_PER_LB);
  fillMeasure(f.targetWeight, p.units, p.targetWeightKg, KG_PER_LB);
  f.foodBudgetAmount.value = p.foodBudgetAmount ?? "";
  f.drinksPerWeek.value = p.drinksPerWeek ?? "";
  f.pregnancyDueDate.value = p.pregnancyDueDate ?? "";
  syncDueDate();
  f.doctorCleared.checked = p.doctorCleared;
  syncTrainingDays();
  setProfileUnitLabels();
}

function readProfile() {
  const f = $("#profile-form");
  const n = (v) => (v === "" ? "" : Number(v));
  const coach = (key) => (f[`${key}Auto`].checked ? "auto" : n(f[key].value));
  const checked = (name) =>
    [...f.querySelectorAll(`input[name="${name}"]:checked`)].map((i) => i.value);
  return {
    name: f.name.value,
    units: f.units.value,
    age: n(f.age.value),
    sex: f.sex.value,
    heightCm: readMeasure(f.height, f.units.value, CM_PER_IN),
    weightKg: readMeasure(f.weight, f.units.value, KG_PER_LB),
    goal: f.goal.value,
    targetWeightKg: readMeasure(f.targetWeight, f.units.value, KG_PER_LB),
    goalNotes: f.goalNotes.value,
    experience: f.experience.value,
    trainingDaysMode: f.trainingDaysMode.value,
    trainingDays: checked("trainingDays").map(Number),
    sessionMinutes: coach("sessionMinutes"),
    maxSessionsPerDay: coach("maxSessionsPerDay"),
    placeName: f.placeName.value,
    trainingLocation: f.trainingLocation.value,
    equipment: f.equipment.value,
    homeEquipment: f.homeEquipment.value,
    gymEquipment: f.gymEquipment.value,
    otherPlaces: placeRows.map((row) => ({
      id: row.id,
      name: row.name.value,
      trainingLocation: row.trainingLocation.value,
      equipment: row.equipment.value,
      homeEquipment: row.homeEquipment.value,
      gymEquipment: row.gymEquipment.value,
      // Food settings left as the main location's are sent as nothing, as the server saves them.
      ...(row.cookingMinutes.value === ""
        ? {}
        : { cookingMinutes: Number(row.cookingMinutes.value) }),
      ...(row.foodSource.value ? { foodSource: row.foodSource.value } : {}),
    })),
    preferredSplit: f.preferredSplit.value,
    activityLevel: f.activityLevel.value,
    conditions: checked("conditions"),
    injuries: f.injuries.value,
    medications: f.medications.value,
    medicalNotes: f.medicalNotes.value,
    // Off the form, it is cleared, so an old date can't come back with a later pregnancy.
    pregnancyDueDate: (mayBePregnant() && f.pregnancyDueDate.value) || null,
    doctorCleared: f.doctorCleared.checked,
    therapies: readTherapies(),
    dietStyle: f.dietStyle.value,
    constraints: checked("constraints"),
    allergies: f.allergies.value,
    dislikes: f.dislikes.value,
    favoriteMeals: f.favoriteMeals.value,
    mealsPerDay: coach("mealsPerDay"),
    cookingMinutes: coach("cookingMinutes"),
    eatingMinutes: coach("eatingMinutes"),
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

/**
 * Saves the profile form. With pages, `target` is the page to open next (the next one by
 * default); the last page, or "Save and go to dashboard", finishes and opens the dashboard.
 */
async function saveProfile(event, target) {
  event.preventDefault();
  const errors = $("#profile-errors");
  errors.hidden = true;
  const button = event.submitter;
  if (button) button.disabled = true;
  const last = profilePage >= profilePages.length - 1;
  const finishing = target === undefined && (last || button?.id === "profile-done");
  const destination = target ?? profilePage + 1;
  const epoch = sessionEpoch;
  try {
    const first = !state?.profile;
    // A copy, since rows can be added or removed while the save is on its way.
    const sentRows = [...placeRows];
    let next;
    if (first && !finishing) {
      // A draft keeps the furthest page reached, so setup resumes there after a reload.
      const step = Math.max(profileReached, destination);
      next = await saveState("PUT", "/api/profile/draft", { profile: readProfile(), step });
    } else {
      next = await saveState("PUT", "/api/profile", readProfile());
    }
    if (epoch !== sessionEpoch) return;
    state = next;
    keepPlaceIds(sentRows, state.profile ?? state.draft?.profile);
    if (!finishing) {
      showProfilePage(destination);
      window.scrollTo?.({ top: 0, behavior: "instant" });
      $("#profile-step-count").focus?.();
      return;
    }
    selectedDay = state.next === state.today ? "today" : "tomorrow";
    renderDashboard();
    show("dashboard");
    loadDining();
    loadShopping();
    if (first) {
      loadModels();
      buildPlan();
    }
  } catch (error) {
    if (epoch !== sessionEpoch) return;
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
    errors.scrollIntoView({ block: "center" });
  } finally {
    if (button && epoch === sessionEpoch) button.disabled = false;
  }
}

// ---------- Dashboard ----------

const viewingPast = () => selectedDay === "past";
const dayDate = () =>
  viewingPast() ? pastDay.date : selectedDay === "today" ? state.today : state.tomorrow;
const currentPlan = () => (viewingPast() ? pastDay.plan : (state.plans?.[dayDate()] ?? null));
const currentIntake = () => (viewingPast() ? pastDay.intake : (state.intake?.[dayDate()] ?? null));

// The dashboard's tabs share one day and one plan; only what's shown below them changes.
const DASH_TABS = ["exercise", "diet", "checkin", "away"];
const DASH_TAB_KEY = "fdc_dash_tab";

/** Shows one tab's panel and remembers it, so the dashboard reopens there. */
function selectTab(name, focus = false) {
  if (!DASH_TABS.includes(name)) return;
  writeStorage(DASH_TAB_KEY, name);
  document.querySelectorAll(".dash-tabs [data-tab]").forEach((tab) => {
    const on = tab.dataset.tab === name;
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
    if (on && focus) tab.focus();
  });
  document.querySelectorAll("[data-panel]").forEach((panel) => {
    panel.hidden = panel.dataset.panel !== name;
  });
}

/** Opens a tab someone picked. From far down the last one, the new one starts at its top. */
function openTab(name, focus = false) {
  selectTab(name, focus);
  const panel = $(`#panel-${name}`);
  if (panel.getBoundingClientRect?.().top < 0) {
    panel.scrollIntoView({ block: "start", behavior: "instant" });
  }
}

const TAB_KEYS = {
  ArrowRight: (i) => i + 1,
  ArrowLeft: (i) => i - 1,
  Home: () => 0,
  End: () => DASH_TABS.length - 1,
};

function setupDashTabs() {
  document.querySelectorAll(".dash-tabs [data-tab]").forEach((tab) => {
    tab.addEventListener("click", () => openTab(tab.dataset.tab));
    tab.addEventListener("keydown", (event) => {
      const move = TAB_KEYS[event.key];
      if (!move) return;
      event.preventDefault();
      const n = DASH_TABS.length;
      const i = move(DASH_TABS.indexOf(tab.dataset.tab));
      openTab(DASH_TABS[(i + n) % n], true);
    });
  });
  const saved = readStorage(DASH_TAB_KEY);
  selectTab(DASH_TABS.includes(saved) ? saved : "exercise");
}

const tabLink = (name, text) =>
  h("button", { type: "button", class: "link", onclick: () => openTab(name, true) }, text);

/** A large number with its quiet unit, which also names it. */
const fact = (name, value, unit) =>
  h(
    "div",
    {},
    h("dt", { class: "sr-only" }, name),
    h("dd", {}, h("strong", {}, value), h("span", { class: "muted small" }, unit)),
  );

/** Each coach's tab names what the other planned for the same day, one tap away. */
function renderTabLinks(plan) {
  // A past day's targets are the ones its plan was made for; today's say nothing about it.
  const t =
    plan?.meals.targets ??
    (viewingPast() ? null : (state.targetsByDate?.[dayDate()] ?? state.targets));
  fill(
    $("#exercise-link"),
    h("h2", {}, "Daily targets"),
    t
      ? h(
          "dl",
          { class: "facts" },
          fact("Calories", t.calories, "kcal"),
          fact("Protein", t.proteinG, "g protein"),
          fact("Carbs", t.carbsG, "g carbs"),
          fact("Fat", t.fatG, "g fat"),
        )
      : h("p", { class: "muted" }, "No targets were saved for this day."),
    tabLink("diet", "See meals →"),
  );
  const w = plan?.workout;
  fill(
    $("#diet-link"),
    h("h2", {}, w?.rest ? "Rest day" : "Workout"),
    h(
      "p",
      { class: w ? "" : "muted" },
      !w
        ? viewingPast()
          ? "No workout was saved."
          : "No workout planned yet."
        : `${w.title}${!w.rest && w.durationMinutes ? ` · ${w.durationMinutes} min` : ""}`,
    ),
    tabLink("exercise", "See workout →"),
  );
}

/** True when the server has moved to another day since the dashboard was laid out. */
const dayTurned = () => Boolean(shownDay) && state.today !== shownDay;

/**
 * Moves the page to the server's new day. What was typed for the old day keeps that day: see
 * renderCheckIn() and mealLogSection(). Anything that only made sense on the old day is dropped.
 */
function startNewDay() {
  const before = shownDay;
  shownDay = state.today;
  selectedDay = "today";
  pastDay = null;
  closeCalendar();
  rebalance = null;
  mealSwapNotice = "";
  if (!checkInDraft) $("#checkin-msg").textContent = "";
  const { photo, reading, note, estimate, busy, edit } = mealLog ?? {};
  if (!edit && !photo && !reading && !note?.trim() && !estimate && !busy) mealLog = null;
  dining = null;
  fill($("#dining-eaten-slots"));
  const eaten = $("#dining-form");
  for (const [field] of EATEN_FIELDS) if (eaten[field]) eaten[field].value = "";
  const stay = $("#stay-form");
  for (const field of [stay.stayFrom, stay.stayTo]) if (field.value === before) field.value = "";
  loadDining();
  loadShopping();
}

/** How often an open page asks the server whether the day has changed. */
const DAY_CHECK_MS = 60_000;

/** Shows the new day once the server's date has moved on. Until then, nothing is redrawn. */
async function checkDay() {
  // A guided workout stays on its day. Leaving it checks again.
  if (document.hidden || player || !state?.profile) return;
  const epoch = sessionEpoch;
  const next = await readState({ quiet: true }).catch(() => null);
  if (epoch !== sessionEpoch || player) return;
  if (!next?.profile || next.today <= state.today) return;
  state = next;
  if (!$("#dashboard-view").hidden) keepFocus(renderDashboard);
}

/** The state the whole dashboard was last drawn from, as JSON. */
let drawnState = "";

function renderDashboard() {
  if (dayTurned()) startNewDay();
  shownDay = state.today;
  drawnState = JSON.stringify(state);
  const p = state.profile;
  const date = new Date(`${dayDate()}T12:00:00`);
  const pretty = date.toLocaleDateString(undefined, {
    weekday: "long",
    month: "short",
    day: "numeric",
    year: dayDate().slice(0, 4) === state.today.slice(0, 4) ? undefined : "numeric",
  });
  $("#greeting").textContent = `${p.name ? `${p.name}, here's` : "Here's"} ${pretty}`;
  const plan = currentPlan();
  const past = viewingPast();
  const split = plan?.split ?? (past ? null : state.split);
  $("#split-line").textContent = split ? `${split.label} · ${split.why}` : "";
  $("#clearance").hidden = past || !state.needsClearance;
  $("#calendar-toggle").className = past ? "current" : "";
  document.querySelectorAll(".day-switch [data-day]").forEach((b) => {
    b.setAttribute("aria-selected", String(b.dataset.day === selectedDay));
  });

  renderPlanStatus();
  $("#build-plan").textContent = plan ? "Rebuild" : "Build plan";
  $("#build-plan").className = plan && !planIsForOtherPlace() ? "" : "primary";
  $("#build-plan").disabled = Boolean(state.planning?.includes(dayDate()));
  $("#build-plan").hidden = past;

  renderTravel();
  renderPlaces();
  renderTabLinks(plan);
  renderWorkout(plan);
  renderMeals(plan);
  renderCheckIn();
  renderPastCheckIn();
  renderWeight();
  renderHistory();
  renderShopping();
  checkShoppingMeals();
  renderDining();
  if (state.planning?.length && !building) pollWhilePlanning();
}

const plannedAt = (plan) =>
  `Planned ${new Date(plan.createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`;

function renderPlanStatus() {
  const p = state.profile;
  const plan = currentPlan();
  if (viewingPast()) {
    $("#plan-status").className = "muted";
    fill($("#plan-status"), plan ? plannedAt(plan) : "No plan was saved for this day.");
    return;
  }
  const planning = state.planning?.includes(dayDate());
  const failed =
    !planning && buildFailure?.date === dayDate() && buildFailure.planAt === plan?.createdAt;
  $("#plan-status").className = failed ? "error" : "muted";
  if (failed) {
    fill($("#plan-status"), ...withProfileLink("Couldn't build the plan", buildFailure.error));
    return;
  }
  const text = planning
    ? "Planning… the agents are writing this day."
    : plan
      ? `${plannedAt(plan)}${aiOff ? "" : nextAutoPlanText(p)}`
      : aiOff
        ? `No plan yet. ${aiOff}`
        : `No plan yet. One is built automatically ${
            p.planMode === "evening" ? "each evening for the next day" : "each morning"
          } at ${p.planTime}, or build it now.`;
  fill($("#plan-status"), text, aiOff && !plan && !planning && profileLink());
}

/**
 * When the scheduler next builds a plan. A day that already has a plan, built by hand or ahead,
 * is skipped by the scheduler, so this names the first run that will build something.
 */
function nextAutoPlanText(p) {
  const next = state.nextAutoPlan;
  if (!next) return "";
  if (next.due) return " · next automatic plan any minute now";
  const evening = p.planMode === "evening";
  const when =
    next.day === state.today
      ? evening
        ? "tonight"
        : "this morning"
      : next.day === state.tomorrow
        ? evening
          ? "tomorrow evening"
          : "tomorrow morning"
        : `${new Date(`${next.day}T00:00`).toLocaleDateString(undefined, { weekday: "long" })} ${
            evening ? "evening" : "morning"
          }`;
  return ` · next automatic plan ${when} at ${p.planTime}`;
}

/** A link to this person's AI profile, with a space before it, or nothing. */
const profileLink = (text = aiLink) =>
  text && aiPage ? [" ", h("a", { href: aiPage, target: "_blank", rel: "noopener" }, text)] : [];

/** What failed and why, with a link to the AI profile when that's where to put it right. */
const withProfileLink = (what, error) => [
  `${what}: ${error.problems?.join("; ") || error.message}`,
  ...(error.inProfile ? profileLink("Open your AI profile") : []),
];

let building = false;
let polling = null;

/** A scheduled plan may be building on the server: refresh until it's done. */
function pollWhilePlanning() {
  if (polling) return;
  const epoch = sessionEpoch;
  polling = setInterval(async () => {
    const next = await readState().catch(() => null);
    if (!next || epoch !== sessionEpoch) return;
    // A guided workout stays on its day, so the new one waits until it's left.
    if (player && next.today !== state.today) return;
    if (!next.planning?.length) {
      clearInterval(polling);
      polling = null;
    }
    state = next;
    // Most replies say nothing new, and drawing those would interrupt someone who is typing.
    if ($("#dashboard-view").hidden || JSON.stringify(state) === drawnState) return;
    keepFocus(renderDashboard);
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

/** One session of the day at a glance: what it is, what it works, and a way in. */
function renderWorkout(plan) {
  const card = $("#workout-card");
  if (!plan) {
    fill(
      card,
      h("h2", {}, "Workout"),
      h(
        "p",
        { class: "empty muted" },
        viewingPast()
          ? "No workout was saved for this day."
          : "No session for this day yet. It shows here once the plan is built.",
      ),
    );
    return;
  }
  const w = plan.workout;
  const [main, ...extras] = sessionsOf(plan);
  fill(
    card,
    h(
      "div",
      { class: "card-head" },
      h(
        "div",
        {},
        h("p", { class: "eyebrow" }, w.rest ? "Recovery" : sessionLabel(w.sessionType)),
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
    plan.place ? h("p", { class: "muted small" }, `Planned for ${plan.place.name}`) : null,
    sessionSummary(main),
    viewingPast() ? sessionRecord(main) : null,
    w.cautions.length ? h("div", { class: "banner warn" }, list(w.cautions, "plain")) : null,
    sessionActions(plan, main),
    w.rationale ? h("p", { class: "why" }, w.rationale) : null,
    extras.map((session) => extraSession(plan, session)),
    h("p", { class: "muted small" }, `Written by ${plan.models.exercise}`),
  );
}

/** A session at another time of day, such as OT kept apart from the workout or a nightly stretch. */
function extraSession(plan, session) {
  const { timing, title, durationMinutes, notes } = session;
  return h(
    "section",
    { class: "extra-session" },
    h(
      "div",
      { class: "card-head" },
      h(
        "div",
        {},
        h("p", { class: "eyebrow" }, timing || (viewingPast() ? "Later that day" : "Later today")),
        h("h3", {}, title),
      ),
      durationMinutes ? h("span", { class: "pill" }, `${durationMinutes} min`) : null,
    ),
    sessionSummary(session),
    viewingPast() ? sessionRecord(session) : null,
    notes ? h("p", { class: "muted small" }, notes) : null,
    sessionActions(plan, session),
  );
}

const count = (n, noun) => [n, n === 1 ? noun : `${noun}s`];

/** How much there is, the muscles it works and the exercises' names. The rest is in the walk-through. */
function sessionSummary({ exercises }) {
  if (!exercises.length) return null;
  const muscles = new Map(
    exercises.flatMap((e) => e.muscles ?? []).map((m) => [m.toLowerCase(), m.toLowerCase()]),
  );
  return [
    h(
      "dl",
      { class: "facts session-facts" },
      fact("Exercises", ...count(exercises.length, "exercise")),
      fact(
        "Sets",
        ...count(
          exercises.reduce((sum, e) => sum + e.sets, 0),
          "set",
        ),
      ),
    ),
    muscles.size ? h("p", {}, `Works ${[...muscles.values()].join(", ")}`) : null,
    viewingPast() ? null : h("p", { class: "muted" }, exercises.map((e) => e.name).join(" · ")),
  ];
}

/** Everything a past session held, to read: it can't be walked through any more. */
function sessionRecord({ steps }) {
  return h(
    "ul",
    { class: "plain session-record" },
    steps.map(({ title, items, exercise: e }) =>
      h(
        "li",
        {},
        h("strong", {}, title),
        h(
          "div",
          { class: "muted" },
          items
            ? items.join(" · ")
            : [`${e.sets} × ${e.reps}`, e.intensity, e.rest && `rest ${e.rest}`]
                .filter(Boolean)
                .join(" · "),
        ),
        e?.notes ? h("div", { class: "muted small" }, e.notes) : null,
      ),
    ),
  );
}

/** Start or resume, or that it's done with a way to the check-in. Only today's can be started. */
function sessionActions(plan, session) {
  if (plan.date !== state.today || !session.steps.length) return null;
  const saved = progressOf(session);
  const report = reportedStatus(session);
  if (saved?.finished || report === "done" || (session.rest && report === "rest")) {
    return h(
      "div",
      { class: "actions session-actions" },
      h("span", { class: "status done" }, "Done"),
      report
        ? null
        : h("button", { type: "button", onclick: () => openTab("checkin", true) }, "Check in"),
    );
  }
  const main = session.key === MAIN_SESSION;
  const what = main ? session.noun : session.title;
  return h(
    "div",
    { class: "actions session-actions" },
    h(
      "button",
      { type: "button", class: main ? "primary" : "", onclick: () => startSession(session) },
      `${saved ? "Resume" : "Start"} ${what}`,
    ),
    saved
      ? h("span", { class: "muted small" }, `Step ${saved.step + 1} of ${session.steps.length}`)
      : null,
  );
}

// ---------- Guided workout ----------

// The main workout's key among the day's sessions. Extra sessions' keys never hold a colon.
const MAIN_SESSION = "main:workout";

/** The session being walked through: { session, date, step, set, resting, restUntil, skipped }. */
let player = null;
let playerTimer = null;
/** The session just finished, while the check-in asks about it: { title, date }. */
let justFinished = null;

/** The day's sessions, the main one first, each with the steps its walk-through takes. */
function sessionsOf(plan) {
  const w = plan.workout;
  const extras = w.extraSessions ?? [];
  const keys = extraSessionKeys(extras);
  const steps = (exercises) => exercises.map((exercise) => ({ title: exercise.name, exercise }));
  return [
    {
      ...w,
      key: MAIN_SESSION,
      noun: w.rest ? "routine" : "workout",
      steps: [
        ...(w.warmup.length ? [{ title: "Warm-up", items: w.warmup }] : []),
        ...steps(w.exercises),
        ...(w.cooldown.length ? [{ title: "Cool-down", items: w.cooldown }] : []),
      ],
    },
    ...extras.map((s, i) => ({ ...s, key: keys[i], noun: "workout", steps: steps(s.exercises) })),
  ];
}

/** What today's check-in says about a session, or "" when it says nothing. */
function reportedStatus(session) {
  const checkIn = state.checkIns?.find((c) => c.date === state.today);
  const report =
    session.key === MAIN_SESSION
      ? checkIn?.workout
      : checkIn?.extraSessions?.find((r) => r.key === session.key)?.status;
  return report ?? "";
}

// Progress stays on this device, per account and for one day. It holds places and marks only,
// never what the plan says.
const progressKey = () => `fdc_workout:${serverUrl}:${currentUser?.id ?? ""}`;

function readProgress(date) {
  try {
    const saved = JSON.parse(readStorage(progressKey()));
    return saved?.date === date && saved.sessions ? saved.sessions : {};
  } catch {
    return {};
  }
}

/** A short mark of a session's content, so progress on a plan that was rebuilt doesn't carry over. */
function sessionMark(session) {
  let mark = 0;
  for (const char of JSON.stringify([session.title, session.steps])) {
    mark = (Math.imul(mark, 31) + char.codePointAt(0)) | 0;
  }
  return mark;
}

/** Where this session was left that day, or null when it wasn't started or its plan changed. */
function progressOf(session, date = state.today) {
  const saved = readProgress(date)[session.key];
  return saved?.mark === sessionMark(session) && session.steps[saved.step] ? saved : null;
}

function saveProgress(finished = false) {
  const { session, date, step, set, resting, restUntil, skipped } = player;
  const entry = { mark: sessionMark(session), step, set, resting, restUntil, skipped, finished };
  const sessions = { ...readProgress(date), [session.key]: entry };
  writeStorage(progressKey(), JSON.stringify({ date, sessions }));
}

/**
 * The seconds of rest a coach's text asks for: 0 for none, null when it gives no time. A range
 * gives its longer end, because the rest can always be cut short.
 */
function restSeconds(text) {
  const rest = String(text ?? "")
    .trim()
    .toLowerCase();
  if (/^(|-|–|—|none|no rest|n\/a)$/.test(rest)) return 0;
  const clock = /(?:\d+:\d{2}\s*(?:-|–|—|to)\s*)?(\d+):(\d{2})/.exec(rest);
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
  const both = /(\d+)\s*m(?:ins?|inutes?)?\s*(?:and\s*)?(\d+)\s*s(?:ecs?|econds?)?(?![a-z])/.exec(
    rest,
  );
  if (both) return Number(both[1]) * 60 + Number(both[2]);
  // Without a unit, a small number can only mean minutes.
  const inSeconds = (amount, unit) =>
    Math.round((unit ? unit[0] === "m" : amount <= 10) ? amount * 60 : amount);
  const bare = /^(?:[\d.]+\s*(?:-|–|—|to)\s*)?(\d+(?:\.\d+)?)$/.exec(rest);
  if (bare) return inSeconds(Number(bare[1]));
  const timed =
    /(?:\d+(?:\.\d+)?\s*(?:m(?:ins?|inutes?)?|s(?:ecs?|econds?)?)?\s*(?:-|–|—|to)\s*)?(\d+(?:\.\d+)?)\s*(m(?:ins?|inutes?)?|s(?:ecs?|econds?)?)(?![a-z])/.exec(
      rest,
    );
  return timed ? inSeconds(Number(timed[1]), timed[2]) : null;
}

const clockText = (seconds) =>
  `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
const restLeft = () => Math.max(0, Math.ceil((player.restUntil - Date.now()) / 1000));

// Whether a rest ends with a sound is chosen per device, whoever is signed in.
const REST_SOUND_KEY = "fdc_rest_sound";
let restSoundOff = readStorage(REST_SOUND_KEY) === "off";
/** The Web Audio context of the open walk-through, or null without sound. */
let restAudio = null;

/** Gets the sound ready. Browsers only allow that during a tap, so taps that lead to a rest call it. */
function readyRestSound() {
  if (restSoundOff || !globalThis.AudioContext) return;
  try {
    restAudio ??= new globalThis.AudioContext();
    // A phone pauses it when the page is hidden or a call comes in.
    if (restAudio.state !== "running") restAudio.resume().catch(() => {});
  } catch {
    // Without sound, the timer still works.
  }
}

/** Two short rising tones. Paused audio is skipped, or they would play whenever it came back. */
function playRestSound() {
  if (restSoundOff || restAudio?.state !== "running") return;
  for (const [delay, pitch] of [
    [0, 660],
    [0.2, 880],
  ]) {
    const from = restAudio.currentTime + delay;
    const tone = restAudio.createOscillator();
    const volume = restAudio.createGain();
    tone.frequency.value = pitch;
    // Fading in and out keeps the tone from clicking.
    volume.gain.setValueAtTime(0, from);
    volume.gain.linearRampToValueAtTime(0.5, from + 0.02);
    volume.gain.setValueAtTime(0.5, from + 0.12);
    volume.gain.linearRampToValueAtTime(0, from + 0.18);
    tone.connect(volume).connect(restAudio.destination);
    tone.start(from);
    tone.stop(from + 0.2);
  }
}

const restSoundLabel = () => (restSoundOff ? "Turn on rest sound" : "Mute rest sound");

function toggleRestSound(event) {
  restSoundOff = !restSoundOff;
  writeStorage(REST_SOUND_KEY, restSoundOff ? "off" : "");
  readyRestSound();
  fill(event.target, restSoundLabel());
}

/** Keeps the screen on during a walk-through. The browser drops this when the page is hidden. */
let wakeLock = null;
const screenHeld = () => Boolean(wakeLock && !wakeLock.released);

async function keepScreenAwake() {
  if (!player || screenHeld()) return;
  try {
    const lock = await globalThis.navigator?.wakeLock?.request("screen");
    // By now the workout may have been left, or another request answered first.
    if (player && !screenHeld()) wakeLock = lock ?? null;
    else await lock?.release();
  } catch {
    // Refused, on low battery for example. The screen sleeps as it would have.
  }
}

function letScreenSleep() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

function startSession(session) {
  const saved = progressOf(session);
  player = {
    session,
    date: state.today,
    step: saved?.step ?? 0,
    set: saved?.set ?? 1,
    resting: saved?.resting ?? false,
    restUntil: saved?.restUntil ?? null,
    skipped: saved?.skipped ?? [],
  };
  if (player.resting && player.restUntil && !restLeft()) nextSet();
  readyRestSound();
  show("workout");
  playerChanged();
}

/** Forgets the open walk-through. Its place is saved, so it can be resumed. */
function stopPlayer() {
  clearInterval(playerTimer);
  playerTimer = null;
  player = null;
  letScreenSleep();
  restAudio?.close().catch(() => {});
  restAudio = null;
  fill($("#workout-player"));
  $("#player-status").textContent = "";
}

function leavePlayer() {
  stopPlayer();
  renderDashboard();
  show("dashboard");
  checkDay();
}

/** Saves the place, runs the rest timer only while resting, and shows the step from its top. */
function playerChanged(status = "") {
  saveProgress();
  keepScreenAwake();
  clearInterval(playerTimer);
  playerTimer = player.resting && player.restUntil ? setInterval(tickRest, 250) : null;
  renderPlayer();
  $("#player-status").textContent = status;
  $("#player-title")?.focus();
  window.scrollTo({ top: 0, behavior: "instant" });
}

/** Counts down against the clock, so a phone that slept through the rest catches up. */
function tickRest() {
  const left = restLeft();
  if (left) {
    playerClock.textContent = clockText(left);
    return;
  }
  nextSet();
  globalThis.navigator?.vibrate?.(300);
  playRestSound();
  const { sets } = player.session.steps[player.step].exercise;
  playerChanged(`Rest over. Set ${player.set} of ${sets}.`);
}

function nextSet() {
  Object.assign(player, { set: player.set + 1, resting: false, restUntil: null });
}

function finishSet() {
  readyRestSound();
  const seconds = restSeconds(player.session.steps[player.step].exercise.rest);
  if (seconds === 0) nextSet();
  else {
    player.resting = true;
    player.restUntil = seconds ? Date.now() + seconds * 1000 : null;
  }
  playerChanged();
}

function nextStep() {
  if (player.step === player.session.steps.length - 1) {
    finishSession();
    return;
  }
  Object.assign(player, { step: player.step + 1, set: 1, resting: false, restUntil: null });
  playerChanged();
}

function skipExercise() {
  player.skipped = [...player.skipped, player.step];
  nextStep();
}

function previousStep() {
  if (player.resting) Object.assign(player, { resting: false, restUntil: null });
  else if (player.set > 1) player.set -= 1;
  else {
    player.step -= 1;
    const wasSkipped = player.skipped.includes(player.step);
    player.set = wasSkipped ? 1 : (player.session.steps[player.step].exercise?.sets ?? 1);
    player.skipped = player.skipped.filter((step) => step !== player.step);
  }
  playerChanged();
}

/** The check-in answer a finished walk-through suggests. The person can still change it. */
const finishedStatus = (session, skipped) =>
  session.rest ? "rest" : skipped.length ? "partial" : "done";

/**
 * Opens the check-in with this session's answer filled in. Nothing is sent until they save. A
 * workout that ran past midnight is checked in on the day it was planned for.
 */
function finishSession() {
  const { session, skipped, date } = player;
  saveProgress(true);
  justFinished = { title: session.title, date };
  // An earlier day's unsaved check-in is still open: this answer is filled in once that's dealt with.
  const fits = checkInForm.date === date;
  if (fits && date !== state.today) keepCheckIn();
  leavePlayer();
  if (fits) {
    setCheckInStatus(session, finishedStatus(session, skipped));
    keepCheckIn();
  }
  openTab("checkin");
  $(fits ? "#checkin-finished" : "#checkin-held").focus();
}

function setCheckInStatus(session, status) {
  if (session.key === MAIN_SESSION) $("#checkin-form").workout.value = status;
  else {
    const field = extraSessionFields.find(({ key }) => key === session.key);
    if (field) field.status.value = status;
  }
}

/** The status the check-in form holds for a session, or "" when it's empty. */
const formStatus = (session) =>
  (session.key === MAIN_SESSION
    ? $("#checkin-form").workout
    : extraSessionFields.find(({ key }) => key === session.key)?.status
  )?.value ?? "";

/** The sessions finished on the form's day whose check-in answer the person left empty. */
function finishedLeftEmpty() {
  const { date } = checkInForm;
  const plan = state.plans?.[date] ?? checkInForm.plan;
  if (!plan) return [];
  return sessionsOf(plan).filter((s) => progressOf(s, date)?.finished && !formStatus(s));
}

/** Remembers that these finished sessions were saved without an answer, so none is suggested. */
function stopSuggesting(finished, date) {
  if (!finished.length) return;
  const sessions = readProgress(date);
  for (const { key } of finished) if (sessions[key]) sessions[key].leftEmpty = true;
  writeStorage(progressKey(), JSON.stringify({ date, sessions }));
}

/** Fills in the sessions finished today that the saved check-in doesn't mention yet. */
function fillFinishedSessions() {
  const plan = state.plans?.[state.today];
  if (!plan) return;
  for (const session of sessionsOf(plan)) {
    const saved = progressOf(session);
    if (saved?.finished && !saved.leftEmpty && !reportedStatus(session)) {
      setCheckInStatus(session, finishedStatus(session, saved.skipped));
    }
  }
}

function renderFinishedNote() {
  const note = $("#checkin-finished");
  const shown = justFinished?.date === checkInForm.date;
  note.hidden = !shown;
  fill(
    note,
    shown
      ? [
          h("p", {}, h("strong", {}, `${justFinished.title} complete. `), "How did it go?"),
          h(
            "button",
            {
              type: "button",
              onclick: () => {
                justFinished = null;
                renderFinishedNote();
                openTab("exercise", true);
              },
            },
            "Do it later",
          ),
        ]
      : null,
  );
}

/** The countdown's own element, so a tick changes only its text. */
let playerClock = null;

function renderPlayer() {
  const { session, step, set, resting } = player;
  const { title, items, exercise } = session.steps[step];
  const total = session.steps.length;
  const bar = h("span");
  bar.style.width = `${Math.round((step / total) * 100)}%`;
  const next = session.steps[step + 1];
  const button = (text, onclick, cls = "") =>
    h("button", { type: "button", class: cls, onclick }, text);
  const more = exercise && set < exercise.sets;
  fill(
    $("#workout-player"),
    h(
      "div",
      { class: "card-head" },
      h("p", { class: "muted" }, `${session.title} · Step ${step + 1} of ${total}`),
      button("Leave", leavePlayer, "link"),
    ),
    h("div", { class: "progress", "aria-hidden": "true" }, bar),
    h("h1", { id: "player-title", tabindex: "-1" }, title),
    step === 0 && session.cautions?.length
      ? h("div", { class: "banner warn" }, list(session.cautions, "plain"))
      : null,
    items ? list(items, "plain player-list") : null,
    exercise && !resting ? exerciseDetail(exercise) : null,
    exercise && (resting || exercise.sets > 1)
      ? h(
          "div",
          { class: "player-set" },
          resting ? restPanel(exercise) : h("p", {}, `Set ${set} of ${exercise.sets}`),
          globalThis.AudioContext ? button(restSoundLabel(), toggleRestSound, "link") : null,
        )
      : null,
    h(
      "div",
      { class: "actions player-actions" },
      resting
        ? button(
            `Start set ${set + 1} now`,
            () => {
              nextSet();
              playerChanged();
            },
            "primary",
          )
        : more
          ? button(`Set ${set} done`, finishSet, "primary")
          : button(next ? `Next: ${next.title}` : `Finish ${session.noun}`, nextStep, "primary"),
      step > 0 || set > 1 || resting ? button("Back", previousStep) : null,
      exercise ? button("Skip exercise", skipExercise, "link") : null,
    ),
    // While resting, the timer leads and the instructions follow it.
    resting ? exerciseDetail(exercise) : null,
  );
}

/** What an exercise works, how to do it, and today's numbers for it. */
function exerciseDetail(e) {
  const detail = (name, value) =>
    value ? h("div", {}, h("dt", { class: "muted small" }, name), h("dd", {}, value)) : null;
  return [
    e.muscles?.length ? h("p", { class: "player-muscles" }, `Works ${e.muscles.join(", ")}`) : null,
    e.description ? h("p", {}, e.description) : null,
    !e.muscles?.length && !e.description
      ? h(
          "p",
          { class: "muted small" },
          "This plan was written before plans had muscles and descriptions. The next one will.",
        )
      : null,
    e.notes ? h("p", {}, h("strong", {}, "Today: "), e.notes) : null,
    h(
      "dl",
      { class: "player-facts" },
      detail("Reps", e.reps),
      detail("Effort or load", e.intensity),
      detail("Rest", e.sets > 1 ? e.rest : ""),
    ),
  ];
}

function restPanel(exercise) {
  playerClock = player.restUntil
    ? h("p", { class: "player-clock", role: "timer" }, clockText(restLeft()))
    : null;
  return [
    h("p", {}, playerClock ? "Rest" : `Rest: ${exercise.rest}`),
    playerClock,
    h("p", { class: "muted" }, `Next: set ${player.set + 1} of ${exercise.sets}`),
    playerClock
      ? h(
          "button",
          {
            type: "button",
            onclick: () => {
              player.restUntil += 15_000;
              saveProgress();
              playerClock.textContent = clockText(restLeft());
            },
          },
          "Add 15 seconds",
        )
      : null,
  ];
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
      h("span", {}, h("strong", {}, value), ` / ${target} ${unit}`),
    ),
    h("div", { class: "bar" }, fill),
  );
}

function renderMeals(plan) {
  const card = $("#meals-card");
  const intake = currentIntake();
  // Meals are logged on the day they were eaten, so only today's can be (the API also takes earlier days).
  const canLog = dayDate() === state.today;
  if (!plan && viewingPast()) {
    fill(
      card,
      h("h2", {}, "Meals"),
      h("p", { class: "muted" }, "No meals were planned for this day."),
      pastMealLog(intake),
    );
    return;
  }
  if (!plan) {
    const t = state.targetsByDate?.[dayDate()] ?? state.targets;
    fill(
      card,
      h("h2", {}, "Meals"),
      h(
        "p",
        { class: "muted" },
        `Daily target: ${t.calories} kcal · ${t.proteinG} g protein · ${t.carbsG} g carbs · ${t.fatG} g fat`,
      ),
      intake?.logged.length
        ? h("p", { class: "small" }, `Logged so far: ${intake.totals.calories} kcal`)
        : null,
      list(t.why, "muted small plain"),
      canLog ? mealLogSection(intake) : null,
    );
    return;
  }
  const m = plan.meals;
  const hasLogs = Boolean(intake?.logged.length);
  // Today's and tomorrow's meals can be changed, but not while the coach is still writing them.
  const canSwap = dayDate() >= state.today && !state.planning?.includes(dayDate());
  // With logged meals, the bars count them in place of the planned meals they replaced.
  const sum = (key) =>
    hasLogs ? intake.totals[key] : m.meals.reduce((s, meal) => s + (meal[key] || 0), 0);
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
    m.targets.caution ? h("p", { class: "banner warn" }, m.targets.caution) : null,
    m.targetsNote ? h("p", { class: "banner warn" }, m.targetsNote) : null,
    hasLogs
      ? h(
          "p",
          { class: "muted small" },
          "The totals count your logged meals in place of the planned meals they replaced.",
        )
      : null,
    m.rebalanced
      ? h(
          "p",
          { class: "muted small" },
          `Rebalanced after a logged meal: ${m.rebalanced.replaced.join(", ")} replanned by ${m.rebalanced.model}.`,
          m.rebalanced.note ? ` ${m.rebalanced.note}` : null,
        )
      : null,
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
    m.meals.length ? mealGuidance(m.guidance) : null,
    mealsInOrder(m, intake, canLog, canSwap),
    canSwap ? mealSwapSection(intake, Boolean(m.open)) : null,
    canLog ? rebalanceSection() : null,
    canLog ? mealLogSection(intake) : null,
    viewingPast() ? pastMealLog(intake) : null,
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
    plan.models.diet ? h("p", { class: "muted small" }, `Written by ${plan.models.diet}`) : null,
  );
}

/** The day's meals, with a question in place of each one not chosen yet, in eating order. */
function mealsInOrder(m, intake, canLog, canSwap) {
  const cards = m.meals.map((meal, i) => ({
    time: meal.suggestedTime,
    card: renderMeal(meal, i, intake, canLog, canSwap),
  }));
  for (const slot of m.open ?? []) {
    cards.push({ time: slot.suggestedTime, card: askMeal(slot, intake, canSwap) });
  }
  // "HH:MM" sorts as text. A meal without a time, such as an extra, comes last.
  const order = (time) => time || "99:99";
  return cards.sort((a, b) => order(a.time).localeCompare(order(b.time))).map(({ card }) => card);
}

/** Asks what the person wants for a meal, or shows the form or the meal they are choosing. */
function askMeal(slot, intake, canSwap) {
  const s =
    canSwap && mealSwap?.date === dayDate() && mealSwap.slot === slot.slot ? mealSwap : null;
  const start = (mode) => {
    openMealSwap(mode, "extra", slot.slot);
    // Any meal needs nothing more from the person, so one tap asks for it.
    return mode === "any" ? writeMeal() : undefined;
  };
  let answer = null;
  if (s) answer = s.proposal ? mealProposal(s) : mealSwapForm(s, intake);
  else if (canSwap) {
    answer = h(
      "div",
      { class: "meal-actions" },
      SLOT_MODES.map(([mode, text]) =>
        h(
          "button",
          { type: "button", disabled: Boolean(mealSwap?.busy), onclick: () => start(mode) },
          text,
        ),
      ),
    );
  }
  return h(
    "div",
    { class: "meal meal-ask" },
    h(
      "p",
      { class: "eyebrow" },
      h("time", { class: "meal-time" }, slot.suggestedTime),
      " · ",
      slot.slot,
    ),
    s?.proposal ? null : h("h3", {}, canSwap ? "What do you want?" : "Not chosen"),
    answer,
  );
}

const money = (n) => (Math.round(n * 100) / 100).toFixed(2);

/** The day's budget, cooking time, eating time and drinking limit next to the plan's totals. */
function mealGuidance(g) {
  if (!g) return null;
  const when = viewingPast() ? "that day" : "today";
  const items = [
    g.dailyBudget !== null
      ? `Budget: ${g.estimatedCost !== null ? `about ${money(g.estimatedCost)} of ` : ""}${money(g.dailyBudget)} a day${g.budgetNote ? ` (${g.budgetNote})` : ""}`
      : `Budget: none set${g.estimatedCost !== null ? `, about ${money(g.estimatedCost)} ${when}` : ""}`,
    g.cookingMinutes === null
      ? `Cooking: ${g.totalPrepMinutes} min ${when}, left to the coach`
      : `Cooking: ${g.totalPrepMinutes} of ${g.cookingMinutes} min ${when}`,
    g.eatingMinutes === null
      ? "Eating: left to the coach"
      : `Eating: up to ${g.eatingMinutes} min a meal`,
    `Drinks: ${g.drinks} of ${g.maxDrinks}. ${g.drinkingNote}`,
  ];
  const over =
    (g.dailyBudget !== null &&
      g.estimatedCost !== null &&
      g.estimatedCost > g.dailyBudget * 1.05) ||
    (g.cookingMinutes !== null && g.totalPrepMinutes > g.cookingMinutes) ||
    g.drinks > g.maxDrinks;
  return h(
    "div",
    { class: `meal-guidance${over ? " over" : ""}` },
    h("p", { class: "eyebrow" }, "Budget & time"),
    list(items, "plain small"),
  );
}

/**
 * One meal: its eating time, macros, prep, eating time, cost, drink, ingredients and recipe. With
 * `canLog`, it offers to log what was eaten instead; once replaced, it says by what. With
 * `canSwap`, it offers to change the meal, or to undo a change the person made.
 */
function renderMeal(meal, index, intake, canLog, canSwap = false) {
  const replacedBy = intake?.planned?.[index]?.replacedBy ?? null;
  const replacement = replacedBy ? intake.logged.find((log) => log.id === replacedBy) : null;
  const recipe = meal.recipe ?? [];
  const facts = [
    `${meal.proteinG} g protein · ${meal.carbsG} g carbs · ${meal.fatG} g fat`,
    // A meal of the person's own has no prep time unless they say so.
    meal.prepMinutes || !meal.swap ? `${meal.prepMinutes} min prep` : null,
    meal.eatingMinutes ? `${meal.eatingMinutes} min to eat` : null,
    typeof meal.estimatedCost === "number" ? `about ${money(meal.estimatedCost)}` : null,
  ].filter(Boolean);
  return h(
    "div",
    { class: replacement ? "meal replaced" : "meal" },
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
      h("p", { class: "meal-kcal" }, h("strong", {}, meal.calories), " kcal"),
    ),
    h("p", { class: "muted small" }, facts.join(" · ")),
    meal.swap ? swapNote(meal.swap) : null,
    meal.drink
      ? h(
          "p",
          { class: "muted small" },
          `Drink: ${meal.drink}${meal.alcoholDrinks ? ` (${meal.alcoholDrinks} standard drink${meal.alcoholDrinks === 1 ? "" : "s"})` : ""}`,
        )
      : null,
    meal.ingredients.length
      ? h(
          "details",
          {},
          h(
            "summary",
            {},
            `${meal.ingredients.length} ingredient${meal.ingredients.length === 1 ? "" : "s"}`,
          ),
          list(meal.ingredients, "ingredients"),
        )
      : null,
    recipe.length
      ? h(
          "details",
          { class: "recipe" },
          h("summary", {}, `Recipe · ${recipe.length} step${recipe.length === 1 ? "" : "s"}`),
          h(
            "ol",
            { class: "recipe-steps" },
            recipe.map((step) => h("li", {}, step)),
          ),
        )
      : null,
    meal.instructions && !recipe.length ? h("p", { class: "small" }, meal.instructions) : null,
    replacement
      ? h(
          "p",
          { class: "small replaced-by" },
          `Replaced by ${replacement.title} · ${replacement.calories} kcal`,
        )
      : canLog || canSwap
        ? h(
            "p",
            { class: "meal-actions" },
            canLog
              ? h(
                  "button",
                  { type: "button", onclick: () => openMealLog(index) },
                  "Ate something else",
                )
              : null,
            canSwap
              ? h(
                  "button",
                  {
                    type: "button",
                    onclick: () => openMealSwap(mealSwap?.mode ?? "pantry", index),
                  },
                  "Change this meal",
                )
              : null,
            canSwap && meal.swap
              ? h(
                  "button",
                  { type: "button", onclick: () => undoMealSwap(index, meal) },
                  meal.swap.slot ? "Choose again" : meal.swap.original ? "Undo swap" : "Remove",
                )
              : null,
          )
        : null,
  );
}

// ---------- Calendar ----------

/** How a workout went, short enough for a day in the calendar. */
const CALENDAR_STATUS = { done: "Done", partial: "Part", skipped: "Skip", rest: "Rest" };

/** The open calendar's month ("YYYY-MM") and its saved days by date, or null when it's closed. */
let calendar = null;
/** Counts choices of a day, so a slow answer never replaces a later choice. */
let dayRequest = 0;

const isoDay = (month, day) => `${month}-${String(day).padStart(2, "0")}`;

function calendarMessage(text, isError = false) {
  $("#calendar-msg").textContent = text;
  $("#calendar-msg").className = isError ? "error small" : "muted small";
}

function closeCalendar() {
  calendar = null;
  $("#calendar").hidden = true;
  $("#calendar-toggle").setAttribute("aria-expanded", "false");
}

/** Opens the calendar on the month being viewed, or closes it. */
async function toggleCalendar() {
  if (calendar) {
    dayRequest += 1;
    closeCalendar();
    return;
  }
  const opened = { month: dayDate().slice(0, 7), days: new Map() };
  calendar = opened;
  $("#calendar").hidden = false;
  $("#calendar-toggle").setAttribute("aria-expanded", "true");
  calendarMessage("Loading your past days…");
  renderCalendar();
  try {
    const { days } = await api("GET", "/api/days");
    if (calendar !== opened) return;
    opened.days = new Map(days.map((day) => [day.date, day]));
    calendarMessage(days.length ? "" : "Days show here once they've passed.");
    renderCalendar();
  } catch (error) {
    if (calendar === opened) calendarMessage(error.message, true);
  }
}

function moveCalendar(months) {
  const [year, month] = calendar.month.split("-").map(Number);
  const to = new Date(year, month - 1 + months, 1, 12);
  calendar.month = `${to.getFullYear()}-${String(to.getMonth() + 1).padStart(2, "0")}`;
  renderCalendar();
}

function renderCalendar() {
  const { month, days } = calendar;
  const [year, number] = month.split("-").map(Number);
  const first = new Date(year, number - 1, 1, 12);
  $("#calendar-month").textContent = first.toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });
  const earliest = [state.today, ...days.keys()].sort()[0];
  $("#calendar-prev").disabled = month <= earliest.slice(0, 7);
  $("#calendar-next").disabled = month >= state.tomorrow.slice(0, 7);
  // December 2023 began on a Friday, so its 3rd to 9th run from Sunday to Saturday.
  const weekdays = Array.from({ length: 7 }, (_, i) =>
    new Date(2023, 11, 3 + i, 12).toLocaleDateString(undefined, { weekday: "short" }),
  );
  fill(
    $("#calendar-days"),
    weekdays.map((name) => h("span", { class: "weekday", "aria-hidden": "true" }, name)),
    Array.from({ length: first.getDay() }, () => h("span")),
    Array.from({ length: new Date(year, number, 0, 12).getDate() }, (_, i) =>
      calendarDay(isoDay(month, i + 1), days),
    ),
  );
}

/** One day: a button to view it, off when nothing was saved, with how its workout went. */
function calendarDay(date, days) {
  const day = days.get(date);
  const near = date === state.today || date === state.tomorrow;
  const name = new Date(`${date}T12:00:00`).toLocaleDateString(undefined, {
    weekday: "long",
    month: "long",
    day: "numeric",
  });
  const status = near
    ? date === state.today
      ? "today"
      : "tomorrow"
    : day
      ? (day.status ?? "no workout check-in")
      : "nothing saved";
  return h(
    "button",
    {
      type: "button",
      "data-date": date,
      disabled: !near && !day,
      "aria-label": [name, day?.title, status].filter(Boolean).join(", "),
      "aria-current": date === state.today ? "date" : null,
      "aria-pressed": String(date === dayDate()),
      onclick: () => chooseDay(date),
    },
    h("span", {}, String(Number(date.slice(8)))),
    day?.status ? h("span", { class: `status ${day.status}` }, CALENDAR_STATUS[day.status]) : null,
  );
}

/** Views a day: today and tomorrow are already here, and an earlier one is fetched. */
async function chooseDay(date) {
  const request = ++dayRequest;
  const epoch = sessionEpoch;
  let chosen = date === state.today ? "today" : "tomorrow";
  if (date < state.today) {
    if (calendar) calendarMessage(`Opening ${shortDate(date)}…`);
    try {
      const day = await api("GET", `/api/day?date=${encodeURIComponent(date)}`);
      if (request !== dayRequest || epoch !== sessionEpoch) return;
      pastDay = day;
      chosen = "past";
    } catch (error) {
      if (request === dayRequest && epoch === sessionEpoch) calendarMessage(error.message, true);
      return;
    }
  }
  selectedDay = chosen;
  const wasOpen = Boolean(calendar);
  closeCalendar();
  renderDashboard();
  // The day's button is gone with the calendar, so the keyboard goes back to what opened it.
  if (wasOpen) $("#calendar-toggle").focus();
}

// ---------- Meal log ----------

const MAX_MEAL_PHOTO_BYTES = 4 * 1024 * 1024;
const MEAL_PHOTO_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);
/** Phone photos are scaled to this many pixels on the long side, which keeps them under 4 MB. */
const MEAL_PHOTO_EDGE = 1600;
/** The numbers a person can correct before approving: key, label, unit, max and step. */
const MEAL_NUMBERS = [
  ["calories", "Calories", "kcal", 10000, 1],
  ["proteinG", "Protein", "g", 1000, 1],
  ["carbsG", "Carbs", "g", 2000, 1],
  ["fatG", "Fat", "g", 1000, 1],
  ["fiberG", "Fiber", "g", 500, 1],
  ["sugarG", "Sugar", "g", 2000, 1],
  ["sodiumMg", "Sodium", "mg", 50000, 10],
  ["alcoholDrinks", "Alcohol", "standard drinks", 20, 0.5],
];

/**
 * The meal being logged, or null when the form is closed. It lives outside the DOM so a refresh of
 * the dashboard keeps the photo, the note and any numbers changed during review.
 */
let mealLog = null;
let mealLogReadId = 0;

/**
 * An id for one meal being logged, sent each time it's tried so the server can tell a repeat from
 * a second meal. crypto.randomUUID is missing on plain-http pages, and this needn't be secret.
 */
const newRequestId = () =>
  `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;

function openMealLog(replaces) {
  mealLog = {
    requestId: newRequestId(),
    date: state.today,
    replaces: replaces ?? "extra",
    photo: null,
    photoName: "",
    reading: false,
    note: "",
    busy: false,
    message: [],
    isError: false,
    estimate: null,
    draft: null,
  };
  renderMeals(currentPlan());
}

function closeMealLog() {
  mealLog = null;
  mealLogReadId += 1;
  renderMeals(currentPlan());
}

function setMealLogMessage(message, isError = false) {
  if (!mealLog) return;
  mealLog.message = Array.isArray(message) ? message : [message];
  mealLog.isError = isError;
}

/** Base64 of a blob or file, without its data-URL prefix. */
function base64Of(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(new Error("Could not read that photo."));
    reader.readAsDataURL(blob);
  });
}

/**
 * The photo as a JPEG at most MEAL_PHOTO_EDGE pixels on its long side, or null when the browser
 * can't decode it. This also turns an iPhone's HEIC photo into a JPEG the models can read.
 */
async function shrinkPhoto(file) {
  if (typeof globalThis.createImageBitmap !== "function") return null;
  try {
    const bitmap = await globalThis.createImageBitmap(file);
    const scale = Math.min(1, MEAL_PHOTO_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bitmap.width * scale);
    canvas.height = Math.round(bitmap.height * scale);
    canvas.getContext("2d").drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
    return blob ? { mime: "image/jpeg", data: await base64Of(blob) } : null;
  } catch {
    return null;
  }
}

/**
 * A chosen meal photo ready to send: `{ photo }` with its mime and base64, or `{ error }` saying
 * why it can't be used. Shared by the meal log and swapping in your own meal.
 */
async function mealPhotoOf(file) {
  const shrunk = await shrinkPhoto(file);
  if (shrunk) return { photo: shrunk };
  const mime = file.type === "image/jpg" ? "image/jpeg" : file.type;
  if (!MEAL_PHOTO_MIMES.has(mime))
    return { error: "Please choose a JPEG, PNG, GIF or WebP photo." };
  if (file.size > MAX_MEAL_PHOTO_BYTES) {
    return { error: "That photo is over 4 MB. Please use a smaller one." };
  }
  const data = await base64Of(file).catch(() => null);
  return data ? { photo: { mime, data } } : { error: "Could not read that photo." };
}

async function readMealPhoto(event) {
  const file = event.target.files?.[0];
  if (!mealLog || !file) return;
  const epoch = sessionEpoch;
  const readId = ++mealLogReadId;
  const current = mealLog;
  current.photo = null;
  current.photoName = `Loading ${file.name}…`;
  current.reading = true;
  setMealLogMessage("");
  renderMeals(currentPlan());
  const { photo, error } = await mealPhotoOf(file);
  if (epoch !== sessionEpoch || readId !== mealLogReadId || mealLog !== current) return;
  if (error) setMealLogMessage(error, true);
  current.reading = false;
  current.photo = photo ? { name: file.name, ...photo } : null;
  current.photoName = photo ? file.name : "";
  renderMeals(currentPlan());
}

function clearMealPhoto() {
  if (!mealLog) return;
  mealLogReadId += 1;
  mealLog.photo = null;
  mealLog.photoName = "";
  mealLog.reading = false;
  renderMeals(currentPlan());
}

/** Asks the model for an estimate. Nothing is logged until the person approves it. */
async function estimateMealPhoto() {
  const sent = mealLog;
  if (!sent || sent.busy) return;
  if (sent.reading) {
    setMealLogMessage("Still loading the photo. Try again in a moment.");
    renderMeals(currentPlan());
    return;
  }
  if (!sent.photo && !sent.note.trim()) {
    setMealLogMessage("Take a photo of the meal or describe it first.", true);
    renderMeals(currentPlan());
    return;
  }
  const epoch = sessionEpoch;
  sent.busy = true;
  setMealLogMessage(sent.photo ? "Looking at the photo…" : "Estimating…");
  renderMeals(currentPlan());
  try {
    const estimate = await api("POST", "/api/meal-log/estimate", {
      date: sent.date,
      description: sent.note.trim(),
      replaces: sent.meal ?? null,
      ...(sent.photo ? { photo: sent.photo } : {}),
    });
    if (epoch !== sessionEpoch || mealLog !== sent) return;
    sent.estimate = estimate;
    sent.draft = draftOf(estimate);
    setMealLogMessage("");
  } catch (error) {
    if (epoch !== sessionEpoch || mealLog !== sent) return;
    if (error.requiresDescription) {
      mealLogReadId += 1;
      sent.photo = null;
      sent.photoName = "";
      setMealLogMessage(error.message, true);
    } else {
      setMealLogMessage(withProfileLink("Couldn't estimate the meal", error), true);
    }
  } finally {
    if (mealLog === sent) sent.busy = false;
    if (epoch === sessionEpoch) renderMeals(currentPlan());
  }
}

/** Logs the estimate as the person left it, then shows the day with it counted. */
async function approveMealLog() {
  const sent = mealLog;
  if (!sent?.estimate || sent.busy) return;
  const { estimate, draft } = sent;
  const numbers = draftNumbers(draft);
  const title = draft.title.trim();
  const edited =
    title !== estimate.title || MEAL_NUMBERS.some(([key]) => numbers[key] !== estimate[key]);
  const epoch = sessionEpoch;
  sent.busy = true;
  setMealLogMessage("Logging…");
  renderMeals(currentPlan());
  try {
    const next = await saveState("POST", "/api/meal-log", {
      requestId: sent.requestId,
      date: estimate.date,
      title,
      replaces: estimate.source === "menu" ? (sent.meal ?? null) : estimate.replaces,
      items: estimate.items,
      source: estimate.source,
      model: estimate.model,
      edited,
      ...numbers,
    });
    if (epoch !== sessionEpoch) return;
    delete next.logged;
    state = next;
    if (mealLog === sent) mealLog = null;
    rebalance = null;
    afterMealLogChange();
  } catch (error) {
    if (epoch !== sessionEpoch || mealLog !== sent) return;
    setMealLogMessage(error.problems?.join("; ") || error.message, true);
  } finally {
    if (mealLog === sent) sent.busy = false;
    if (epoch === sessionEpoch) renderMeals(currentPlan());
  }
}

async function removeMealLog(log) {
  const epoch = sessionEpoch;
  try {
    const next = await saveState(
      "DELETE",
      `/api/meal-log?date=${encodeURIComponent(log.date)}&id=${encodeURIComponent(log.id)}`,
    );
    if (epoch !== sessionEpoch) return;
    state = next;
    rebalance = null;
    afterMealLogChange();
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    if (!mealLog) openMealLog("extra");
    setMealLogMessage(`Couldn't remove ${log.title}: ${error.message}`, true);
    renderMeals(currentPlan());
  }
}

/** The review step's fields for a draft: the meal's name and its numbers, as text being typed. */
function draftOf(meal) {
  const draft = { title: meal.title };
  for (const [key] of MEAL_NUMBERS) draft[key] = String(meal[key] ?? 0);
  return draft;
}

/** The draft's numbers, with an emptied field counted as 0. */
function draftNumbers(draft) {
  const numbers = {};
  for (const [key] of MEAL_NUMBERS) numbers[key] = draft[key] === "" ? 0 : Number(draft[key]);
  return numbers;
}

/** Opens a logged meal's saved values in the review step's fields, to correct them. */
function openMealEdit(log) {
  mealLog = {
    edit: { id: log.id, date: log.date, title: log.title },
    busy: false,
    message: [],
    isError: false,
    draft: draftOf(log),
  };
  renderMeals(currentPlan());
}

/** Numbers a menu recommendation doesn't give, left empty in its review for the person to fill. */
const MENU_UNKNOWN = ["fiberG", "sugarG", "sodiumMg"];

/**
 * Opens today's meal log review with a dish Going out to eat recommended. As with a photo
 * estimate, nothing is logged until the person approves it, and the model isn't asked again.
 */
function orderDiningItem(item, record) {
  const estimate = {
    date: state.today,
    replaces: null,
    title: item.name,
    items: [],
    calories: item.calories,
    proteinG: item.proteinG,
    carbsG: item.carbsG,
    fatG: item.fatG,
    fiberG: 0,
    sugarG: 0,
    sodiumMg: 0,
    alcoholDrinks: item.alcoholDrinks ?? 0,
    notes: "",
    warnings: item.warnings ?? [],
    source: "menu",
    model: record.model,
    venue: record.venue,
  };
  mealLog = {
    requestId: newRequestId(),
    date: estimate.date,
    replaces: "extra",
    photo: null,
    photoName: "",
    reading: false,
    note: "",
    busy: false,
    message: [],
    isError: false,
    estimate,
    draft: draftOf(estimate),
  };
  for (const key of MENU_UNKNOWN) mealLog.draft[key] = "";
  if (selectedDay === "today") renderMeals(currentPlan());
  else {
    selectedDay = "today";
    renderDashboard();
  }
  selectTab("diet");
  $("#meals-card").scrollIntoView({ block: "start" });
}

/** Saves the corrected numbers over the logged meal. Nothing is estimated again. */
async function saveMealEdit() {
  const sent = mealLog;
  if (!sent?.edit || sent.busy) return;
  const { edit, draft } = sent;
  const epoch = sessionEpoch;
  sent.busy = true;
  setMealLogMessage("Saving…");
  renderMeals(currentPlan());
  try {
    const next = await saveState(
      "PUT",
      `/api/meal-log?date=${encodeURIComponent(edit.date)}&id=${encodeURIComponent(edit.id)}`,
      { title: draft.title.trim(), ...draftNumbers(draft) },
    );
    if (epoch !== sessionEpoch) return;
    delete next.logged;
    state = next;
    if (mealLog === sent) mealLog = null;
    rebalance = null;
    afterMealLogChange();
  } catch (error) {
    if (epoch !== sessionEpoch || mealLog !== sent) return;
    setMealLogMessage(error.problems?.join("; ") || error.message, true);
  } finally {
    if (mealLog === sent) sent.busy = false;
    if (epoch === sessionEpoch) renderMeals(currentPlan());
  }
}

/** Logged meals change the meals card, the history and what dining says is left today. */
function afterMealLogChange() {
  if (dayTurned()) {
    renderDashboard();
    return;
  }
  renderMeals(currentPlan());
  renderHistory();
  checkShoppingMeals();
  if (dining) loadDining();
}

const macroLine = (n) => `${n.calories} kcal · ${n.proteinG}P ${n.carbsG}C ${n.fatG}F`;

/** Which planned meal each logged one was counted in place of, by the logged meal's id. */
const replacedTitles = (intake) =>
  new Map((intake?.planned ?? []).filter((m) => m.replacedBy).map((m) => [m.replacedBy, m.title]));

/** One logged meal's title and numbers, with any buttons to change it. */
function loggedMeal(log, instead, ...buttons) {
  return h(
    "div",
    { class: "logged-meal" },
    h(
      "div",
      {},
      h("h3", {}, log.title),
      h(
        "p",
        { class: "muted small" },
        `${macroLine(log)} · ${instead ? `instead of ${instead}` : "extra"}${log.edited ? " · edited" : ""}`,
      ),
    ),
    buttons.length ? h("div", { class: "actions" }, buttons) : null,
  );
}

/** A past day's logged meals, to read only. */
function pastMealLog(intake) {
  if (!intake?.logged.length) return null;
  const replaced = replacedTitles(intake);
  return h(
    "section",
    { class: "meal-log" },
    h("p", { class: "eyebrow" }, "Logged meals"),
    intake.logged.map((log) => loggedMeal(log, replaced.get(log.id))),
  );
}

/** Today's logged meals and the form to log another. */
function mealLogSection(intake) {
  const logs = intake?.logged ?? [];
  // A meal removed elsewhere, or a day that has rolled over, closes its edit.
  if (mealLog?.edit && !logs.some((log) => log.id === mealLog.edit.id)) mealLog = null;
  // A log replaces a planned meal only when the day counted it in that meal's place.
  const replaced = replacedTitles(intake);
  return h(
    "section",
    { class: "meal-log" },
    // h() flattens one level of children, so the logged meals are spread, not nested.
    logs.length ? h("p", { class: "eyebrow" }, "Logged meals") : null,
    ...logs.map((log) =>
      mealLog?.edit?.id === log.id
        ? mealEditForm(mealLog)
        : loggedMeal(
            log,
            replaced.get(log.id),
            h("button", { type: "button", onclick: () => openMealEdit(log) }, "Edit"),
            h("button", { type: "button", onclick: () => removeMealLog(log) }, "Remove"),
          ),
    ),
    mealLog?.edit
      ? null
      : mealLog
        ? mealLog.estimate
          ? mealReview(mealLog, intake)
          : mealCapture(mealLog, intake)
        : h(
            "div",
            { class: "meal-log-open" },
            h(
              "p",
              { class: "muted small" },
              "Ate something that isn't on the plan? Photograph it and the coach estimates it for you to check.",
            ),
            h("button", { type: "button", onclick: () => openMealLog("extra") }, "Log a meal"),
          ),
  );
}

function mealLogStatus(log) {
  return h(
    "p",
    { class: log.isError ? "error small" : "muted small", role: "status" },
    ...log.message,
  );
}

/** Says which day a meal goes to when it was started before midnight, or nothing. */
const mealLogDay = (log) =>
  log.date === state.today
    ? null
    : h(
        "p",
        { class: "banner warn" },
        `You started this on ${dayInWords(log.date)}. It will be logged on that day.`,
      );

/**
 * The choice of which of today's planned meals, not yet replaced, a logged one was eaten instead
 * of. `log.meal` keeps the chosen one, so it still holds once the day's plan is off the page.
 */
function replacesField(log, intake) {
  if (log.date !== state.today) {
    return h("p", {}, log.meal ? `Eaten instead of ${log.meal.title}.` : "An extra meal.");
  }
  const planned = intake?.planned ?? [];
  // A meal saved without the page hearing of it may already stand in for its own choice.
  const open = planned
    .map((meal, i) => ({ meal, i }))
    .filter(({ meal }) => !meal.replacedBy || meal.replacedBy === log.requestId);
  if (log.replaces !== "extra" && !open.some(({ i }) => String(i) === String(log.replaces))) {
    log.replaces = "extra";
  }
  const choose = (choice) => {
    log.replaces = choice;
    const meal = choice === "extra" ? null : planned[Number(choice)];
    log.meal = meal ? { slot: meal.slot, title: meal.title } : null;
  };
  choose(log.replaces);
  const select = h(
    "select",
    { name: "mealReplaces", onchange: (event) => choose(event.target.value) },
    open.map(({ meal, i }) => h("option", { value: String(i) }, `${meal.slot}: ${meal.title}`)),
    h("option", { value: "extra" }, "Nothing, it was an extra meal"),
  );
  select.value = String(log.replaces);
  return h("label", {}, "Eaten instead of", select);
}

/** Step one: which meal it replaced, the photo and a note. */
function mealCapture(log, intake) {
  const note = h("textarea", {
    name: "mealNote",
    rows: "2",
    maxlength: "2000",
    placeholder: "e.g. cooked in butter, left half the rice",
    oninput: (event) => (log.note = event.target.value),
  });
  note.value = log.note;
  return h(
    "div",
    { class: "meal-log-form" },
    h("p", { class: "eyebrow" }, "Log a meal"),
    mealLogDay(log),
    replacesField(log, intake),
    h(
      "label",
      { class: "file" },
      "Photo of the meal",
      h("input", { type: "file", name: "mealPhoto", accept: "image/*", onchange: readMealPhoto }),
    ),
    log.photoName
      ? h(
          "div",
          { class: "dining-image-meta" },
          h("span", { class: "small muted" }, log.photoName),
          h("button", { type: "button", onclick: clearMealPhoto }, "Remove photo"),
        )
      : null,
    h("label", {}, "Anything the photo can't show (optional)", note),
    mealLogStatus(log),
    h(
      "div",
      { class: "actions" },
      h(
        "button",
        { type: "button", class: "primary", disabled: log.busy, onclick: estimateMealPhoto },
        log.busy ? "Estimating…" : "Estimate",
      ),
      h("button", { type: "button", onclick: closeMealLog }, "Cancel"),
    ),
  );
}

/** The meal's name and numbers as fields, shared by the review step and editing a logged meal. */
function mealFields(draft) {
  const field = (key, attrs) =>
    h("input", {
      name: key,
      value: draft[key],
      oninput: (event) => (draft[key] = event.target.value),
      ...attrs,
    });
  return [
    h("label", {}, "Meal", field("title", { type: "text", maxlength: "200" })),
    h(
      "div",
      { class: "grid" },
      MEAL_NUMBERS.map(([key, name, unit, max, step]) =>
        h(
          "label",
          {},
          `${name} (${unit})`,
          field(key, { type: "number", min: "0", max: String(max), step: String(step) }),
        ),
      ),
    ),
  ];
}

/** A logged meal opened to correct its name and numbers, in its place in the list. */
function mealEditForm(log) {
  return h(
    "div",
    { class: "meal-log-form" },
    h("p", { class: "eyebrow" }, `Edit ${log.edit.title}`),
    ...mealFields(log.draft),
    mealLogStatus(log),
    h(
      "div",
      { class: "actions" },
      h(
        "button",
        { type: "button", class: "primary", disabled: log.busy, onclick: saveMealEdit },
        log.busy ? "Saving…" : "Save changes",
      ),
      h("button", { type: "button", onclick: closeMealLog }, "Cancel"),
    ),
  );
}

/** Why an estimate's numbers may be wrong, when they still failed the app's checks. */
function numberWarnings(estimate) {
  if (!estimate?.numberWarnings?.length) return null;
  return h(
    "div",
    { class: "banner warn" },
    h("strong", {}, "These numbers may be wrong. Check them before you save:"),
    list(estimate.numberWarnings, "plain"),
  );
}

/**
 * Step two: the estimate, which the person can correct before it is logged. A dish ordered from
 * Going out to eat skips step one, so its review also asks which planned meal it replaced.
 */
function mealReview(log, intake) {
  const { estimate, draft } = log;
  const fromMenu = estimate.source === "menu";
  return h(
    "div",
    { class: "meal-log-form" },
    h("p", { class: "eyebrow" }, fromMenu ? "Log what you ordered" : "Check the estimate"),
    mealLogDay(log),
    fromMenu
      ? [
          h(
            "p",
            { class: "muted small" },
            `Recommended from the menu${estimate.venue ? ` at ${estimate.venue}` : ""} by ${estimate.model}. Change anything that's different from what you got.`,
          ),
          h(
            "p",
            { class: "muted small" },
            "The menu estimate has no fiber, sugar or sodium. Fill them in if you know them.",
          ),
          replacesField(log, intake),
        ]
      : h(
          "p",
          { class: "muted small" },
          `${estimate.confidence} confidence, from ${estimate.source === "photo" ? "the photo" : "your description"} by ${estimate.model}. Change anything that looks wrong.`,
        ),
    numberWarnings(estimate),
    estimate.warnings.length
      ? h(
          "div",
          { class: "banner danger" },
          h("strong", {}, "This may break your rules:"),
          list(estimate.warnings, "plain"),
        )
      : null,
    estimate.items.length
      ? list(
          estimate.items.map(
            (item) =>
              `${item.name}${item.portion ? `, ${item.portion}` : ""} · ${item.calories} kcal`,
          ),
          "plain small",
        )
      : null,
    estimate.notes ? h("p", { class: "why" }, estimate.notes) : null,
    ...mealFields(draft),
    mealLogStatus(log),
    h(
      "div",
      { class: "actions" },
      h(
        "button",
        { type: "button", class: "primary", disabled: log.busy, onclick: approveMealLog },
        "Log this meal",
      ),
      h("button", { type: "button", onclick: closeMealLog }, "Discard"),
    ),
  );
}

// ---------- Rebalancing the rest of today ----------

/**
 * A rebalance being asked for or waiting for an answer, or null. Like the meal log it lives outside
 * the DOM, so a refresh keeps the preview. Nothing is saved until the person accepts it.
 */
let rebalance = null;

const titles = (meals) => meals.map((meal) => meal.title).join(", ");

/** Offers to replan the meals still to come once a logged meal changed the day, or shows the preview. */
function rebalanceSection() {
  const offer = state.rebalance;
  if (rebalance?.proposal) return rebalanceReview(rebalance);
  if (!offer && !rebalance) return null;
  const toCome = offer?.mealsToCome ?? [];
  const busy = Boolean(rebalance?.busy);
  return h(
    "section",
    { class: "meal-log rebalance" },
    h("p", { class: "eyebrow" }, "Rebalance the rest of today"),
    toCome.length
      ? h(
          "p",
          { class: "muted small" },
          `What you logged changed today's totals, but ${titles(toCome)} ${toCome.length === 1 ? "was" : "were"} planned before that. The coach can replan ${toCome.length === 1 ? "it" : "them"} toward what's left of today's targets, never below sensible meals. Nothing changes until you accept.`,
        )
      : null,
    rebalance ? rebalanceStatus(rebalance) : null,
    toCome.length
      ? h(
          "div",
          { class: "actions" },
          h(
            "button",
            { type: "button", class: "primary", disabled: busy, onclick: startRebalance },
            busy ? "Rebalancing…" : "Rebalance the rest of today",
          ),
        )
      : null,
  );
}

function rebalanceStatus(r) {
  return h("p", { class: r.isError ? "error small" : "muted small", role: "status" }, ...r.message);
}

/** The rebalanced meals, for the person to accept or discard. */
function rebalanceReview(r) {
  const p = r.proposal;
  const keeps = p.keeps ?? [];
  const total = (key) => p.meals.reduce((sum, meal) => sum + (meal[key] || 0), 0);
  const left = {
    calories: Math.max(0, p.left.calories),
    proteinG: Math.max(0, p.left.proteinG),
    carbsG: Math.max(0, p.left.carbsG),
    fatG: Math.max(0, p.left.fatG),
  };
  return h(
    "section",
    { class: "meal-log rebalance" },
    h("p", { class: "eyebrow" }, "Check the rebalanced meals"),
    h(
      "p",
      { class: "muted small" },
      `In place of ${titles(p.replaces)}. ${
        keeps.length
          ? `Kept, because you chose ${keeps.length === 1 ? "it" : "them"}: ${titles(keeps)}. `
          : ""
      }${
        p.left.calories >= 0
          ? `Left of today's targets: ${macroLine(left)}.`
          : `Today is already ${-p.left.calories} kcal over its target${keeps.length ? " with what you chose" : ""}.`
      } These meals: ${macroLine({
        calories: total("calories"),
        proteinG: total("proteinG"),
        carbsG: total("carbsG"),
        fatG: total("fatG"),
      })}.`,
    ),
    p.note ? h("p", { class: "why" }, p.note) : null,
    p.warnings.length
      ? h(
          "div",
          { class: "banner danger" },
          h("strong", {}, "Check these against your constraints:"),
          list(p.warnings, "plain"),
        )
      : null,
    p.issues.length
      ? h(
          "div",
          { class: "banner warn" },
          h("strong", {}, "Check these against your budget, time and drinking limits:"),
          list(p.issues, "plain"),
        )
      : null,
    ...p.meals.map((meal, i) => renderMeal(meal, i, null, false)),
    p.rationale ? h("p", { class: "why" }, p.rationale) : null,
    h("p", { class: "muted small" }, `Written by ${p.model}`),
    rebalanceStatus(r),
    h(
      "div",
      { class: "actions" },
      h(
        "button",
        { type: "button", class: "primary", disabled: r.busy, onclick: acceptRebalanceMeals },
        r.busy ? "Saving…" : "Use these meals",
      ),
      h(
        "button",
        { type: "button", disabled: r.busy, onclick: discardRebalanceMeals },
        "Keep today's plan",
      ),
    ),
  );
}

/** Asks the coach to replan the meals still to come. Nothing is saved yet. */
async function startRebalance() {
  if (rebalance?.busy) return;
  const epoch = sessionEpoch;
  const sent = {
    busy: true,
    message: ["Replanning the rest of today…"],
    isError: false,
    proposal: null,
  };
  rebalance = sent;
  renderMeals(currentPlan());
  try {
    const proposal = await api("POST", "/api/meals/rebalance");
    if (epoch !== sessionEpoch || rebalance !== sent) return;
    sent.proposal = proposal;
    sent.message = [];
  } catch (error) {
    if (epoch !== sessionEpoch || rebalance !== sent) return;
    sent.message = withProfileLink("Couldn't rebalance the meals", error);
    sent.isError = true;
  } finally {
    if (rebalance === sent) sent.busy = false;
    if (epoch === sessionEpoch) renderMeals(currentPlan());
  }
}

/** Saves the rebalanced meals in place of the meals still to come, then shows the day. */
async function acceptRebalanceMeals() {
  const sent = rebalance;
  if (!sent?.proposal || sent.busy) return;
  const epoch = sessionEpoch;
  sent.busy = true;
  sent.message = ["Saving…"];
  sent.isError = false;
  renderMeals(currentPlan());
  try {
    const next = await saveState("POST", "/api/meals/rebalance/accept", { id: sent.proposal.id });
    if (epoch !== sessionEpoch) return;
    state = next;
    if (rebalance === sent) rebalance = null;
    afterMealLogChange();
  } catch (error) {
    if (epoch !== sessionEpoch || rebalance !== sent) return;
    sent.message = [error.message];
    sent.isError = true;
    // The day changed or the preview expired: it can't be accepted, so offer a new one.
    if (error.status === 409) sent.proposal = null;
  } finally {
    if (rebalance === sent) sent.busy = false;
    if (epoch === sessionEpoch) renderMeals(currentPlan());
  }
}

/** Drops the rebalanced meals. Today's plan was never changed, so there is nothing to undo. */
function discardRebalanceMeals() {
  const sent = rebalance;
  if (!sent?.proposal || sent.busy) return;
  rebalance = null;
  renderMeals(currentPlan());
  api("DELETE", `/api/meals/rebalance?id=${encodeURIComponent(sent.proposal.id)}`).catch(() => {});
}

// ---------- Changing a planned meal ----------

/**
 * A meal being changed, or null. Like the meal log it lives outside the DOM, so a refresh keeps
 * what was typed and a meal waiting to be added. `target` is a planned meal's index, or "extra".
 * `slot` names the meal being chosen on a day that asks, or is null.
 */
let mealSwap = null;
/** Why the last undo failed, shown in the section until something else changes. */
let mealSwapNotice = "";
/** Bumped when a swap photo is replaced or dropped, so a slow read can't land on the wrong form. */
let swapPhotoReadId = 0;

const SWAP_MODES = [
  ["pantry", "Cook from what I have"],
  ["any", "Write me any meal"],
  ["own", "Swap in my own meal"],
];
/** The same choices for a meal not chosen yet. */
const SLOT_MODES = [
  ["pantry", "Cook from my ingredients"],
  ["any", "Write me any meal"],
  ["own", "Add my own meal"],
];
/** The numbers of a meal of the person's own: key, label, unit and max. Calories are required. */
const OWN_MEAL_NUMBERS = [
  ["calories", "Calories", "kcal", 10000],
  ["proteinG", "Protein", "g", 1000],
  ["carbsG", "Carbs", "g", 2000],
  ["fatG", "Fat", "g", 1000],
];

function openMealSwap(mode, target = "extra", slot = null) {
  if (mealSwap?.busy) return;
  const sameDay = mealSwap?.date === dayDate() ? mealSwap : null;
  // What they have in serves any meal, but their own meal belongs to the slot it was typed for.
  const keep = sameDay?.slot === slot ? sameDay : null;
  mealSwap = {
    mode,
    date: dayDate(),
    target,
    slot,
    ingredients: sameDay?.ingredients ?? "",
    draft: keep?.draft ?? {
      title: "",
      calories: "",
      proteinG: "",
      carbsG: "",
      fatG: "",
      ingredients: "",
    },
    photo: keep?.photo ?? null,
    photoName: keep?.photo ? keep.photoName : "",
    reading: false,
    estimate: keep?.estimate ?? null,
    busy: false,
    message: [],
    isError: false,
    proposal: null,
  };
  mealSwapNotice = "";
  renderMeals(currentPlan());
  $("#meals-card .meal-swap")?.scrollIntoView({ block: "nearest" });
}

function closeMealSwap() {
  const sent = mealSwap;
  if (sent?.busy) return;
  mealSwap = null;
  swapPhotoReadId += 1;
  renderMeals(currentPlan());
  if (sent?.proposal) {
    api("DELETE", `/api/meals/pantry?id=${encodeURIComponent(sent.proposal.id)}`).catch(() => {});
  }
}

/** The planned meal a target names, as the API wants it, or null for an extra meal. */
function mealRefOf(s) {
  if (s.target === "extra") return null;
  const index = Number(s.target);
  const meal = state.plans?.[s.date]?.meals.meals[index];
  return meal ? { index, title: meal.title } : null;
}

/** Where a meal goes, as the API wants it: an open slot, a planned meal's place, or an extra. */
const mealPlaceOf = (s) => (s.slot ? { slot: s.slot } : { replaces: mealRefOf(s) });

/** Says a meal is the person's, and what it took the place of. */
function swapNote(swap) {
  const instead = swap.original
    ? `in place of ${swap.original.title}`
    : swap.slot
      ? "chosen by you"
      : "added as an extra meal";
  if (swap.kind === "coach") {
    return h(
      "p",
      { class: "small swapped" },
      `Picked for you by ${swap.model}${swap.slot ? "" : `, ${instead}`}.`,
    );
  }
  return h(
    "p",
    { class: "small swapped" },
    swap.kind === "own"
      ? `Your own meal, ${instead}.`
      : `Cooked from what you had, ${instead}. Written by ${swap.model}.`,
    swap.kind === "pantry" && swap.alsoNeeds.length
      ? ` Also needs: ${swap.alsoNeeds.join(", ")}.`
      : null,
  );
}

function mealSwapStatus(s) {
  return h("p", { class: s.isError ? "error small" : "muted small", role: "status" }, ...s.message);
}

/**
 * Offers to change a meal, or shows the form or the meal waiting to be added. On a day that `asks`,
 * each meal has its own choices, so this offers an extra one.
 */
function mealSwapSection(intake, asks = false) {
  // A meal being chosen for a slot is shown there.
  const s = mealSwap?.date === dayDate() && !mealSwap.slot ? mealSwap : null;
  if (s?.proposal) return mealProposal(s);
  return h(
    "section",
    { class: "meal-log meal-swap" },
    h("p", { class: "eyebrow" }, asks && !s ? "Add an extra meal" : "Change a meal"),
    mealSwapNotice ? h("p", { class: "error small", role: "status" }, mealSwapNotice) : null,
    s
      ? mealSwapForm(s, intake)
      : [
          h(
            "p",
            { class: "muted small" },
            asks
              ? "Want something besides the meals above? It's sized to leave room for the ones you haven't chosen yet."
              : "Got other food in? List what you have and the coach writes a meal from it, have it write any meal, or put in your own meal with its calories and macros. Each takes the place of a planned meal or adds an extra one, and you can undo it.",
          ),
          h(
            "div",
            { class: "actions" },
            (asks ? SLOT_MODES : SWAP_MODES).map(([mode, text]) =>
              h("button", { type: "button", onclick: () => openMealSwap(mode) }, text),
            ),
          ),
        ],
  );
}

/** Which planned meal the change takes the place of. A meal already logged over can't be picked. */
function swapTargetField(s, intake) {
  const meals = state.plans?.[s.date]?.meals.meals ?? [];
  const open = meals
    .map((meal, i) => ({ meal, i }))
    .filter(({ i }) => !intake?.planned?.[i]?.replacedBy);
  if (s.target !== "extra" && !open.some(({ i }) => String(i) === String(s.target))) {
    s.target = "extra";
  }
  const select = h(
    "select",
    { name: "swapTarget", onchange: (event) => (s.target = event.target.value) },
    open.map(({ meal, i }) => h("option", { value: String(i) }, `${meal.slot}: ${meal.title}`)),
    h("option", { value: "extra" }, "Nothing, add it as an extra meal"),
  );
  select.value = String(s.target);
  return h("label", {}, "In place of", select);
}

function mealSwapForm(s, intake) {
  const modes = h(
    "div",
    { class: "swap-modes", role: "tablist", "aria-label": "How to change the meal" },
    (s.slot ? SLOT_MODES : SWAP_MODES).map(([mode, text]) =>
      h(
        "button",
        {
          type: "button",
          role: "tab",
          "aria-selected": String(s.mode === mode),
          disabled: s.busy,
          onclick: () => {
            s.mode = mode;
            s.message = [];
            renderMeals(currentPlan());
          },
        },
        text,
      ),
    ),
  );
  return h(
    "div",
    { class: "meal-log-form" },
    modes,
    s.slot ? null : swapTargetField(s, intake),
    ...(s.mode === "own"
      ? ownMealFields(s)
      : s.mode === "any"
        ? anyMealFields(s)
        : pantryFields(s)),
    mealSwapStatus(s),
    h(
      "div",
      { class: "actions" },
      s.mode !== "own"
        ? h(
            "button",
            { type: "button", class: "primary", disabled: s.busy, onclick: writeMeal },
            s.busy ? "Writing…" : "Write a meal",
          )
        : h(
            "button",
            { type: "button", class: "primary", disabled: s.busy, onclick: saveOwnMeal },
            s.busy === true ? "Saving…" : s.slot ? "Save meal" : "Save swap",
          ),
      h("button", { type: "button", disabled: s.busy, onclick: closeMealSwap }, "Cancel"),
    ),
  );
}

/** How a meal the coach writes is sized, for the form that asks for it. */
const sizedTo = (s) =>
  s.slot
    ? "it's sized to its share of what the day has left"
    : "it's sized to the meal it replaces";

function anyMealFields(s) {
  return [
    h(
      "p",
      { class: "muted small" },
      `The coach picks the meal. It follows your allergies, diet rules and tastes, and ${sizedTo(s)}.`,
    ),
  ];
}

function pantryFields(s) {
  const have = h("textarea", {
    name: "pantryIngredients",
    rows: "3",
    maxlength: "2000",
    placeholder: "e.g. 2 chicken thighs, half a bag of spinach, rice, a lemon, feta",
    oninput: (event) => (s.ingredients = event.target.value),
  });
  have.value = s.ingredients;
  return [
    h("label", {}, "What do you have?", have),
    h(
      "p",
      { class: "muted small" },
      `One per line or separated by commas. Salt, pepper, oil and dried spices are assumed. The meal follows your allergies and diet rules, and ${sizedTo(s)}.`,
    ),
  ];
}

function ownMealFields(s) {
  const { draft } = s;
  const field = (key, attrs) =>
    h("input", {
      name: `own-${key}`,
      value: draft[key],
      oninput: (event) => (draft[key] = event.target.value),
      ...attrs,
    });
  const foods = h("textarea", {
    name: "own-ingredients",
    rows: "2",
    maxlength: "2000",
    placeholder: "e.g. 2 slices sourdough, 2 eggs, 1 avocado",
    oninput: (event) => (draft.ingredients = event.target.value),
  });
  foods.value = draft.ingredients;
  const e = s.estimate;
  const from =
    e?.source === "photo" ? (e.listed ? "the photo and your list" : "the photo") : "your list";
  return [
    h(
      "label",
      { class: "file" },
      "Photo of the meal (optional)",
      h("input", { type: "file", name: "own-photo", accept: "image/*", onchange: readSwapPhoto }),
    ),
    s.photoName
      ? h(
          "div",
          { class: "dining-image-meta" },
          h("span", { class: "small muted" }, s.photoName),
          h(
            "button",
            { type: "button", disabled: s.busy, onclick: clearSwapPhoto },
            "Remove photo",
          ),
        )
      : null,
    h("label", {}, "What's in it", foods),
    h(
      "p",
      { class: "muted small" },
      "Add a photo, list what's in it, or both, and the coach fills in the name, calories and macros for you to check. Or type them in yourself.",
    ),
    h(
      "div",
      { class: "actions" },
      h(
        "button",
        { type: "button", disabled: s.busy, onclick: estimateOwnMeal },
        s.busy === "estimating"
          ? "Estimating…"
          : e
            ? "Estimate again"
            : "Estimate calories and macros",
      ),
    ),
    e
      ? h(
          "p",
          { class: "muted small" },
          `${e.confidence} confidence, from ${from} by ${e.model}. Check the numbers below, then save the ${s.slot ? "meal" : "swap"}.`,
        )
      : null,
    numberWarnings(e),
    e?.warnings.length
      ? h(
          "div",
          { class: "banner danger" },
          h("strong", {}, "Check these against your constraints:"),
          list(e.warnings, "plain"),
        )
      : null,
    e?.notes ? h("p", { class: "why" }, e.notes) : null,
    h("label", {}, "Meal", field("title", { type: "text", maxlength: "200", required: true })),
    h(
      "div",
      { class: "grid" },
      OWN_MEAL_NUMBERS.map(([key, name, unit, max]) =>
        h(
          "label",
          {},
          `${name} (${unit})`,
          field(key, {
            type: "number",
            min: "0",
            max: String(max),
            step: "1",
            ...(key === "calories" ? { required: true } : {}),
          }),
        ),
      ),
    ),
  ];
}

async function readSwapPhoto(event) {
  const file = event.target.files?.[0];
  const current = mealSwap;
  if (!current || !file) return;
  const epoch = sessionEpoch;
  const readId = ++swapPhotoReadId;
  current.photo = null;
  current.photoName = `Loading ${file.name}…`;
  current.reading = true;
  current.message = [];
  current.isError = false;
  renderMeals(currentPlan());
  const { photo, error } = await mealPhotoOf(file);
  if (epoch !== sessionEpoch || readId !== swapPhotoReadId || mealSwap !== current) return;
  current.reading = false;
  current.photo = photo ?? null;
  current.photoName = photo ? file.name : "";
  if (error) {
    current.message = [error];
    current.isError = true;
  }
  renderMeals(currentPlan());
}

function clearSwapPhoto() {
  if (!mealSwap || mealSwap.busy) return;
  swapPhotoReadId += 1;
  mealSwap.photo = null;
  mealSwap.photoName = "";
  mealSwap.reading = false;
  renderMeals(currentPlan());
}

/**
 * Asks the model to estimate the person's own meal from its photo and what's in it, and fills the
 * form with the answer. Nothing is saved: the person checks the numbers and saves the swap.
 */
async function estimateOwnMeal() {
  const sent = mealSwap;
  if (!sent || sent.busy) return;
  const say = (message, isError = false) => {
    sent.message = [message].flat();
    sent.isError = isError;
  };
  if (sent.reading) {
    say("Still loading the photo. Try again in a moment.");
    renderMeals(currentPlan());
    return;
  }
  const { draft } = sent;
  const listed = draft.ingredients.trim();
  if (!sent.photo && !listed) {
    say("Take a photo of the meal or list what's in it first.", true);
    renderMeals(currentPlan());
    return;
  }
  const epoch = sessionEpoch;
  sent.busy = "estimating";
  say(sent.photo ? "Looking at the photo…" : "Estimating…");
  renderMeals(currentPlan());
  const named = draft.title.trim();
  try {
    // The date is left out: the estimate is the same for tomorrow's meal, and the meal log's
    // endpoint only takes today or earlier.
    const estimate = await api("POST", "/api/meal-log/estimate", {
      description: [named ? `Meal: ${named}` : "", listed ? `What's in it: ${listed}` : ""]
        .filter(Boolean)
        .join("\n"),
      ...(sent.photo ? { photo: sent.photo } : {}),
    });
    if (epoch !== sessionEpoch || mealSwap !== sent) return;
    sent.estimate = {
      confidence: estimate.confidence,
      model: estimate.model,
      source: estimate.source,
      listed: Boolean(listed),
      warnings: estimate.warnings ?? [],
      numberWarnings: estimate.numberWarnings ?? [],
      notes: estimate.notes ?? "",
    };
    if (!named) draft.title = estimate.title;
    for (const [key] of OWN_MEAL_NUMBERS) draft[key] = String(Math.round(estimate[key] ?? 0));
    // What the person listed stays as they wrote it; with only a photo, the foods the model saw
    // fill the list.
    if (!listed && estimate.items?.length) {
      draft.ingredients = estimate.items
        .map((item) => (item.portion ? `${item.name} (${item.portion})` : item.name))
        .join("\n");
    }
    sent.message = [];
  } catch (error) {
    if (epoch !== sessionEpoch || mealSwap !== sent) return;
    if (error.requiresDescription) {
      swapPhotoReadId += 1;
      sent.photo = null;
      sent.photoName = "";
      say(error.message, true);
    } else {
      say(withProfileLink("Couldn't estimate the meal", error), true);
    }
  } finally {
    if (mealSwap === sent) sent.busy = false;
    if (epoch === sessionEpoch) renderMeals(currentPlan());
  }
}

/** The meal the coach wrote on request, for the person to add to the day or discard. */
function mealProposal(s) {
  const p = s.proposal;
  return h(
    "section",
    { class: "meal-log meal-swap" },
    h("p", { class: "eyebrow" }, "Check the meal"),
    h(
      "p",
      { class: "muted small" },
      `${p.slot ? `For ${p.slot.toLowerCase()}` : p.replaces ? `In place of ${p.replaces.title}` : "As an extra meal"}. Aimed at ${macroLine(p.aim)}. This meal: ${macroLine(p.meal)}.`,
    ),
    p.note ? h("p", { class: "why" }, p.note) : null,
    p.warnings.length
      ? h(
          "div",
          { class: "banner danger" },
          h("strong", {}, "Check these against your constraints:"),
          list(p.warnings, "plain"),
        )
      : null,
    p.issues.length
      ? h(
          "div",
          { class: "banner warn" },
          h("strong", {}, "Check these against your limits:"),
          list(p.issues, "plain"),
        )
      : null,
    renderMeal(p.meal, -1, null, false),
    p.kind === "coach"
      ? null
      : h(
          "p",
          { class: "small" },
          p.alsoNeeds.length
            ? `Also needs: ${p.alsoNeeds.join(", ")}`
            : "Needs nothing you didn't list, beyond basic staples.",
        ),
    p.notes ? h("p", { class: "why" }, p.notes) : null,
    h("p", { class: "muted small" }, `Written by ${p.model}`),
    mealSwapStatus(s),
    h(
      "div",
      { class: "actions" },
      h(
        "button",
        { type: "button", class: "primary", disabled: s.busy, onclick: addPantryMeal },
        s.busy ? "Saving…" : "Add to my day",
      ),
      h("button", { type: "button", disabled: s.busy, onclick: writeMeal }, "Try another"),
      h("button", { type: "button", disabled: s.busy, onclick: closeMealSwap }, "Discard"),
    ),
  );
}

/** Asks the coach for a meal, from what the person has or any at all. Nothing is saved yet. */
async function writeMeal() {
  const sent = mealSwap;
  if (!sent || sent.busy) return;
  const epoch = sessionEpoch;
  const any = sent.mode === "any";
  if (!any && !sent.ingredients.trim()) {
    sent.message = ["List the ingredients you have."];
    sent.isError = true;
    renderMeals(currentPlan());
    return;
  }
  sent.busy = true;
  sent.message = [any ? "Writing a meal…" : "Writing a meal from what you have…"];
  sent.isError = false;
  renderMeals(currentPlan());
  try {
    const proposal = await api("POST", "/api/meals/pantry", {
      date: sent.date,
      ...mealPlaceOf(sent),
      ...(any ? { any: true } : { ingredients: sent.ingredients }),
    });
    if (epoch !== sessionEpoch || mealSwap !== sent) return;
    sent.proposal = proposal;
    sent.message = [];
  } catch (error) {
    if (epoch !== sessionEpoch || mealSwap !== sent) return;
    sent.proposal = null;
    sent.message = withProfileLink("Couldn't write a meal", error);
    sent.isError = true;
  } finally {
    if (mealSwap === sent) sent.busy = false;
    if (epoch === sessionEpoch) renderMeals(currentPlan());
  }
}

/** Puts the meal the coach wrote into the day, then shows the day. */
async function addPantryMeal() {
  const sent = mealSwap;
  if (!sent?.proposal || sent.busy) return;
  const epoch = sessionEpoch;
  sent.busy = true;
  sent.message = ["Saving…"];
  sent.isError = false;
  renderMeals(currentPlan());
  try {
    const next = await saveState("POST", "/api/meals/pantry/accept", { id: sent.proposal.id });
    if (epoch !== sessionEpoch) return;
    state = next;
    if (mealSwap === sent) mealSwap = null;
    afterMealLogChange();
  } catch (error) {
    if (epoch !== sessionEpoch || mealSwap !== sent) return;
    sent.message = [error.message];
    sent.isError = true;
    // The day changed or the meal expired: it can't be added, so go back to the form.
    if (error.status === 409) sent.proposal = null;
  } finally {
    if (mealSwap === sent) sent.busy = false;
    if (epoch === sessionEpoch) renderMeals(currentPlan());
  }
}

/** Saves the person's own meal in its slot or in place of the planned one. No model is asked. */
async function saveOwnMeal() {
  const sent = mealSwap;
  if (!sent || sent.busy) return;
  const { draft } = sent;
  const epoch = sessionEpoch;
  if (!draft.title.trim() || draft.calories === "") {
    sent.message = ["Give the meal a name and its calories."];
    sent.isError = true;
    renderMeals(currentPlan());
    return;
  }
  sent.busy = true;
  sent.message = ["Saving…"];
  sent.isError = false;
  renderMeals(currentPlan());
  const number = (v) => (v === "" ? undefined : Number(v));
  try {
    const next = await saveState("POST", "/api/meals/swap", {
      date: sent.date,
      ...mealPlaceOf(sent),
      title: draft.title.trim(),
      calories: number(draft.calories),
      proteinG: number(draft.proteinG),
      carbsG: number(draft.carbsG),
      fatG: number(draft.fatG),
      ingredients: draft.ingredients,
    });
    if (epoch !== sessionEpoch) return;
    state = next;
    if (mealSwap === sent) mealSwap = null;
    afterMealLogChange();
  } catch (error) {
    if (epoch !== sessionEpoch || mealSwap !== sent) return;
    sent.message = [error.problems?.join("; ") || error.message];
    sent.isError = true;
  } finally {
    if (mealSwap === sent) sent.busy = false;
    if (epoch === sessionEpoch) renderMeals(currentPlan());
  }
}

/** Puts the coach's meal back in place of the person's, or removes an extra they added. */
async function undoMealSwap(index, meal) {
  const epoch = sessionEpoch;
  const date = dayDate();
  mealSwapNotice = "";
  try {
    const next = await saveState(
      "DELETE",
      `/api/meals/swap?date=${encodeURIComponent(date)}&index=${index}&title=${encodeURIComponent(meal.title)}`,
    );
    if (epoch !== sessionEpoch) return;
    state = next;
    afterMealLogChange();
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    mealSwapNotice = `Couldn't undo the swap: ${error.message}`;
    renderMeals(currentPlan());
  }
}

const READINESS_LABELS = {
  unlogged: "Awaiting sleep or activity logs",
  ready: "No recovery flags",
  reduced: "Lighter training",
  recovery: "Recovery day",
};

function renderReadiness() {
  const report = state.readiness;
  const sleep = report?.latestSleep;
  fill(
    $("#readiness"),
    report
      ? h(
          "p",
          { class: "small" },
          h("strong", {}, `Readiness: ${READINESS_LABELS[report.status]}. `),
          sleep ? `Last logged sleep: ${sleep.hours} h (${sleep.date}). ` : null,
          report.externalLoad > 0
            ? `Recent external workout load: ${report.externalLoad} moderate-equivalent minutes. `
            : null,
          report.reasons.join(" "),
        )
      : null,
  );
}

function syncExternalWorkoutButton() {
  $("#add-external-workout").disabled = $("#external-workouts").children.length >= 12;
}

function addExternalWorkoutRow(workout) {
  const row = $("#external-workout-row").content.firstElementChild.cloneNode(true);
  const type = row.querySelector('[name="externalWorkoutType"]');
  if (workout) {
    type.value = workout.type;
    row.querySelector('[name="externalWorkoutMinutes"]').value = workout.durationMinutes;
    row.querySelector('[name="externalWorkoutIntensity"]').value = workout.intensity;
  }
  row.querySelector("[data-remove-workout]").addEventListener("click", () => {
    row.remove();
    keepCheckIn();
    syncExternalWorkoutButton();
    $("#add-external-workout").focus();
  });
  $("#external-workouts").append(row);
  syncExternalWorkoutButton();
  if (!workout) type.focus();
}

/** Marks the check-in form as holding something unsaved for its day. */
function keepCheckIn() {
  checkInDraft = { date: checkInForm.date };
}

/** Drops an earlier day's unsaved check-in, so the form is today's again. */
function discardCheckIn() {
  checkInDraft = null;
  if (justFinished?.date === checkInForm.date) justFinished = null;
  $("#checkin-msg").textContent = "";
  renderCheckIn();
  $("#checkin-form").workout.focus();
}

/** Says which day the check-in is saved to, and why when that isn't today. */
function renderCheckInDay() {
  const { date } = checkInForm;
  const held = date !== state.today;
  $("#checkin-date").textContent = held ? dayInWords(date) : `today, ${shortDate(date)}`;
  $("#checkin-held").hidden = !held;
  fill(
    $("#checkin-held"),
    held
      ? [
          h(
            "p",
            {},
            `This unsaved check-in is for ${dayInWords(date)} and will be saved to that day. Save or discard it to check in for today.`,
          ),
          h("button", { type: "button", onclick: discardCheckIn }, "Discard it"),
        ]
      : null,
  );
}

/**
 * Fills in the check-in form for today. A form with something unsaved is left as it is, on the day
 * it was started, and so is the form for a guided workout that ran past midnight.
 */
function renderCheckIn() {
  renderReadiness();
  const keep = Boolean(checkInDraft) || (player && player.date !== state.today);
  if (!keep || !checkInForm.date) {
    checkInForm = {
      date: state.today,
      plan: state.plans?.[state.today] ?? null,
      units: savedUnits(),
    };
  }
  syncCheckInUnits();
  renderFinishedNote();
  renderCheckInDay();
  if (keep) return;
  const f = $("#checkin-form");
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
  savedAnswers = new Set(Object.keys(existing));
  fillMeasure(f.weight, checkInForm.units, existing.weightKg, KG_PER_LB);
  $("#main-workout-title").textContent = state.plans?.[state.today]?.workout.title || "Workout";
  renderExtraSessionCheckIns(existing);
  fillFinishedSessions();
  fill($("#external-workouts"));
  for (const workout of existing.externalWorkouts ?? []) addExternalWorkoutRow(workout);
  syncExternalWorkoutButton();
}

const SORENESS_WORDS = ["None", "Mild", "Moderate", "Severe"];
const WORKOUT_WORDS = {
  done: "Done",
  partial: "Partly done",
  skipped: "Skipped",
  rest: "Rest day",
};

/** How a session went in words: "Done · RPE 7 · Pain: left knee". */
const sessionReport = (status, rpe, pain) =>
  [WORKOUT_WORDS[status], rpe == null ? null : `RPE ${rpe}`, pain ? `Pain: ${pain}` : null]
    .filter(Boolean)
    .join(" · ");

/** A past day's check-in, to read, in place of the form. */
function renderPastCheckIn() {
  const past = viewingPast();
  $("#checkin-card").hidden = past;
  $("#past-checkin").hidden = !past;
  if (!past) return;
  const c = pastDay.checkIn;
  const rows = !c
    ? []
    : [
        ["Workout", sessionReport(c.workout, c.rpe, c.pain)],
        ["Workout notes", c.workoutNotes],
        ...(c.extraSessions ?? []).map((s) => [
          s.title,
          [sessionReport(s.status, s.rpe, s.pain), s.notes].filter(Boolean).join(" · "),
        ]),
        ...(c.externalWorkouts ?? []).map((w) => [
          w.type,
          `${w.durationMinutes} min · ${w.intensity} intensity`,
        ]),
        [
          "Weight",
          c.weightKg ? `${round1(showWeight(c.weightKg))} ${imperial() ? "lb" : "kg"}` : null,
        ],
        ["Sleep", c.sleepHours == null ? null : `${c.sleepHours} h`],
        ["Energy", c.energy == null ? null : `${c.energy} of 5`],
        ["Soreness", SORENESS_WORDS[c.soreness]],
        ["Meals followed", c.mealAdherence ? sentence(c.mealAdherence) : null],
        ["Meal notes", c.mealNotes],
      ].filter(([, value]) => value);
  fill(
    $("#past-checkin"),
    h("h2", {}, "Check-in"),
    rows.length
      ? h(
          "dl",
          { class: "report" },
          rows.map(([name, value]) => h("div", {}, h("dt", {}, name), h("dd", {}, value))),
        )
      : h("p", { class: "muted" }, "No check-in was saved for this day."),
  );
}

const sentence = (word) => word[0].toUpperCase() + word.slice(1);

/** The check-in fields for the form's extra sessions, with the key and title each one reports. */
let extraSessionFields = [];

/**
 * A key for each extra session, as extraSessionKeys() in src/training.ts makes them: from the
 * title, with "-2" and so on for a title used twice. Keep the two the same.
 */
function extraSessionKeys(sessions) {
  const used = new Set();
  return sessions.map(({ title }) => {
    const base =
      String(title ?? "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, "-")
        .slice(0, 60)
        .replace(/^-+|-+$/g, "") || "session";
    let key = base;
    for (let n = 2; used.has(key); n++) key = `${base}-${n}`;
    used.add(key);
    return key;
  });
}

/**
 * A check-in block per extra session in today's plan, like the main workout's: done, partly done
 * or skipped, how hard it felt, any pain and notes. None on days without extra sessions.
 */
function renderExtraSessionCheckIns(existing) {
  const sessions = state.plans?.[state.today]?.workout.extraSessions ?? [];
  const keys = extraSessionKeys(sessions);
  const reported = new Map((existing.extraSessions ?? []).map((r) => [r.key, r]));
  extraSessionFields = sessions.map((s, i) => {
    const report = reported.get(keys[i]) ?? {};
    const status = h(
      "select",
      {},
      h("option", { value: "" }, "—"),
      h("option", { value: "done" }, "Done"),
      h("option", { value: "partial" }, "Partly done"),
      h("option", { value: "skipped" }, "Skipped"),
    );
    const rpe = h("input", { type: "number", min: "1", max: "10" });
    const pain = h("input", { placeholder: "e.g. ache in the right wrist" });
    const notes = h("textarea", { rows: "2" });
    status.value = report.status ?? "";
    rpe.value = String(report.rpe ?? "");
    pain.value = report.pain ?? "";
    notes.value = report.notes ?? "";
    const box = h(
      "fieldset",
      { class: "workout-checkin" },
      h("legend", {}, s.timing ? `${s.title} · ${s.timing}` : s.title),
      h(
        "div",
        { class: "grid two" },
        h("label", {}, "How did it go?", status),
        h("label", {}, "How hard (RPE 1-10)", rpe),
      ),
      h("label", {}, "Any pain? (not soreness)", pain),
      h("label", {}, "Notes", notes),
    );
    return { key: keys[i], title: s.title, status, rpe, pain, notes, box };
  });
  const box = $("#extra-session-checkins");
  fill(box, ...extraSessionFields.map((field) => field.box));
  box.hidden = !extraSessionFields.length;
}

/**
 * The extra-session check-ins to save: the form's, plus any kept from sessions an earlier version of
 * that day's plan had. Undefined on days without extra sessions, so those save as before. A session
 * with effort, pain or notes but no done, partly done or skipped choice is listed in `missing`.
 */
function extraSessionCheckIns() {
  if (!extraSessionFields.length) return { reports: undefined, missing: [] };
  const keys = new Set(extraSessionFields.map((field) => field.key));
  const earlier = state.checkIns.find((c) => c.date === checkInForm.date)?.extraSessions ?? [];
  const missing = extraSessionFields
    .filter(
      (field) =>
        !field.status.value &&
        (field.rpe.value !== "" || field.pain.value.trim() || field.notes.value.trim()),
    )
    .map((field) => field.title);
  const reports = extraSessionFields
    .filter((field) => field.status.value)
    .map((field) => {
      const report = { key: field.key, title: field.title, status: field.status.value };
      if (field.rpe.value !== "") report.rpe = Number(field.rpe.value);
      for (const key of ["pain", "notes"]) {
        const value = field[key].value.trim();
        if (value) report[key] = value;
      }
      return report;
    });
  // The server takes up to six reports a day (three sessions now and three kept from before).
  return { reports: [...reports, ...earlier.filter((r) => !keys.has(r.key))].slice(0, 6), missing };
}

/** The check-in's number boxes holding something the browser can't read, such as "7-". */
function unreadableNumbers(f) {
  return [
    ["RPE", f.rpe],
    ...extraSessionFields.map((field) => [`RPE (${field.title})`, field.rpe]),
    ["weight", f.weight],
    ["sleep", f.sleepHours],
    ["energy", f.energy],
  ]
    .filter(([, input]) => input.validity.badInput)
    .map(([name]) => name);
}

async function saveCheckIn(event) {
  event.preventDefault();
  const f = $("#checkin-form");
  const msg = $("#checkin-msg");
  const button = $("#checkin-save");
  if (button.disabled) return;
  const epoch = sessionEpoch;
  const draft = checkInDraft;
  const body = {
    date: checkInForm.date,
    externalWorkouts: Array.from($("#external-workouts").children, (row) => ({
      type: row.querySelector('[name="externalWorkoutType"]').value.trim(),
      durationMinutes: row.querySelector('[name="externalWorkoutMinutes"]').valueAsNumber,
      intensity: row.querySelector('[name="externalWorkoutIntensity"]').value,
    })),
  };
  const answers = {
    weightKg: f.weight.value === "" ? null : readMeasure(f.weight, checkInForm.units, KG_PER_LB),
  };
  for (const key of ["workout", "mealAdherence", "pain", "workoutNotes", "mealNotes"]) {
    answers[key] = f[key].value.trim() || null;
  }
  for (const key of ["rpe", "soreness", "energy", "sleepHours"]) {
    answers[key] = f[key].value === "" ? null : Number(f[key].value);
  }
  // An unreadable number reads as empty, which would clear the saved answer.
  const unreadable = unreadableNumbers(f);
  if (unreadable.length) {
    msg.textContent = `Enter a number for ${unreadable.join(" and ")}, or empty the box.`;
    msg.className = "small error";
    return;
  }
  const extraSessions = extraSessionCheckIns();
  if (extraSessions.missing.length) {
    msg.textContent = `Pick Done, Partly done or Skipped for ${extraSessions.missing.join(" and ")} to save how it went.`;
    msg.className = "small error";
    return;
  }
  if (extraSessions.reports) body.extraSessions = extraSessions.reports;
  for (const [key, value] of Object.entries(answers)) {
    if (value === null && !savedAnswers.has(key)) continue;
    body[key] = value; // null clears it
    savedAnswers.add(key);
  }
  const leftEmpty = finishedLeftEmpty();
  button.disabled = true;
  try {
    const saved = await api("POST", "/api/checkin", body);
    if (epoch !== sessionEpoch) return;
    // It's saved whether or not the refresh works. The state takes the server's answer, so the form
    // isn't filled in from older answers, and only something typed since then is still unsaved.
    state = {
      ...state,
      checkIns: [...state.checkIns.filter((c) => c.date !== body.date), saved],
    };
    if (checkInDraft === draft) checkInDraft = null;
    stopSuggesting(leftEmpty, body.date);
    if (justFinished?.date === body.date) justFinished = null;
    renderFinishedNote();
    const refreshed = await refreshState().catch(() => null);
    if (epoch !== sessionEpoch) return;
    if (refreshed) state = refreshed;
    renderDashboard();
    const notes =
      body.date === state.today
        ? ["Saved.", refreshed && "The next plan will use it."]
        : [`Saved to ${dayInWords(body.date)}.`, !checkInDraft && "The form is now for today."];
    if (!refreshed) notes.push("Readiness will refresh when you reload the page.");
    msg.textContent = notes.filter(Boolean).join(" ");
    msg.className = "small ok";
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    msg.textContent = error.problems?.join("; ") || error.message;
    msg.className = "small error";
  } finally {
    if (epoch === sessionEpoch) button.disabled = false;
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
    h(
      "p",
      { class: "spark-range muted small" },
      h("span", {}, shortDate(points[0].date)),
      h("span", {}, shortDate(points.at(-1).date)),
    ),
  );
}

/** How an extra session went: "Wrist OT: partial, RPE 5, pain", or just its status. */
const extraSessionInWords = (s) =>
  [
    `${s.title}: ${s.status ?? "no check-in"}`,
    s.rpe == null ? null : `RPE ${s.rpe}`,
    s.pain ? "pain" : null,
  ]
    .filter(Boolean)
    .join(", ");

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
            h(
              "span",
              {},
              d.title,
              d.eaten
                ? h("span", { class: "muted small" }, ` · ${d.eaten.calories} kcal eaten`)
                : null,
              (d.extraSessions ?? []).map((s) =>
                h("span", { class: "muted small" }, ` · ${extraSessionInWords(s)}`),
              ),
            ),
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

// ---------- Locations ----------

/** "Dec 20" for one day, "Dec 22 – Jan 12" for a range, "From Jan 12" with no end. */
const dateRange = (from, to, joiner = "–") =>
  !to
    ? `From ${shortDate(from)}`
    : from === to
      ? shortDate(from)
      : `${shortDate(from)} ${joiner} ${shortDate(to)}`;

/** The dates in a sentence: "Dec 22 to Jan 12", or "from Jan 12 until you change it". */
const stayInWords = (from, to) =>
  to ? dateRange(from, to, "to") : `from ${shortDate(from)} until you change it`;

/** The body that puts the user at a place from `from` to `to`, or from `from` on with no `to`. */
const stayBody = (placeId, from, to) =>
  to ? { placeId, from, to } : { placeId, from, open: true };

const placeNamed = (id) => state.places?.find((place) => place.id === id)?.name ?? "";
const hasOtherPlaces = () => (state.places?.length ?? 0) > 1;

/** True when the day's plan was made for a different place than the one the user is at. */
function planIsForOtherPlace() {
  const plan = currentPlan();
  if (viewingPast() || !plan || plan.travel || state.trip || !hasOtherPlaces()) return false;
  return (plan.place?.id ?? "main") !== (state.placeByDate?.[dayDate()] ?? "main");
}

/** Replaces a select's places, keeping the chosen one when it is still there. */
function fillPlaceOptions(select, places) {
  const chosen = select.value;
  select.replaceChildren(...places.map((place) => h("option", { value: place.id }, place.name)));
  if (places.some((place) => place.id === chosen)) select.value = chosen;
}

function placeMessage(el, text, isError = false) {
  fill(el, text);
  el.className = isError ? "error small" : "muted small";
}

/** How each gym-or-home choice reads in a sentence. */
const CHOICE_WORDS = {
  either: "either gym or home",
  gym: "going to the gym",
  home: "staying home",
};

/** True when the plan was made for a different gym-or-home choice than the day's. */
function choiceIsStale(plan, choice) {
  if (!plan || plan.travel) return false;
  return (plan.trainingChoice ?? "either") !== choice;
}

function renderTrainingChoice() {
  const choice = state.trainingChoiceByDate?.[dayDate()] ?? "either";
  $("#training-select").value = choice;
  $("#training-day").textContent =
    selectedDay === "today" ? "Gym or home today" : "Gym or home tomorrow";
  const plan = currentPlan();
  const stale = !viewingPast() && !state.trip && choiceIsStale(plan, choice);
  $("#training-stale").hidden = !stale;
  if (!stale) return;
  const madeFor = plan.trainingChoice
    ? `for ${plan.trainingChoice === "gym" ? "the gym" : "home"}`
    : "before you picked gym or home";
  const rebuild =
    choice === "either"
      ? "with the equipment at both"
      : choice === "gym"
        ? "for the gym"
        : "for home";
  fill(
    $("#training-stale"),
    `This plan was made ${madeFor}. Rebuild it to plan the workout ${rebuild}; the meals stay as they are.`,
  );
}

function renderPlaces() {
  const places = state.places ?? [];
  const multi = hasOtherPlaces();
  const here = state.placeByDate?.[dayDate()] ?? "main";

  // Gym or home shows for everyone; the location picker only with more than one location.
  $("#place-bar").hidden = viewingPast() || Boolean(state.trip);
  $("#place-pick").hidden = !multi;
  $("#places-edit").hidden = !multi;
  renderTrainingChoice();
  if (multi) {
    const select = $("#place-select");
    fillPlaceOptions(select, places);
    select.value = here;
    $("#place-day").textContent =
      selectedDay === "today" ? "Where you are today" : "Where you'll be tomorrow";
  }

  const stale = planIsForOtherPlace();
  $("#place-stale").hidden = !stale;
  if (stale) {
    const plan = currentPlan();
    const madeFor = plan.place?.name ?? placeNamed("main");
    fill(
      $("#place-stale"),
      `This plan was made for ${madeFor}, and you're at ${placeNamed(here)}. Rebuild it to plan with the equipment there.`,
    );
  }

  if (!multi) return;
  $("#places-intro").textContent =
    `Tell the coach which days you're at another location, such as a school break at home. Any day not listed is at ${placeNamed("main")}.`;
  const stays = state.stays ?? [];
  fill(
    $("#stay-list"),
    stays.length
      ? stays.map((stay) =>
          h(
            "li",
            {},
            h("span", { class: "date" }, dateRange(stay.from, stay.to)),
            h("span", {}, placeNamed(stay.placeId)),
            h(
              "button",
              {
                type: "button",
                "aria-label": `Remove ${placeNamed(stay.placeId)}, ${stayInWords(stay.from, stay.to)}`,
                onclick: () => setPlace(stayBody("main", stay.from, stay.to), $("#stay-msg")),
              },
              "Remove",
            ),
          ),
        )
      : h("li", { class: "muted small" }, `Every day is at ${placeNamed("main")} for now.`),
  );
  const f = $("#stay-form");
  fillPlaceOptions(f.stayPlace, places);
  if (!f.stayFrom.value) f.stayFrom.value = state.today;
  if (!f.stayTo.value) f.stayTo.value = state.today;
  f.stayTo.min = state.today;
  syncStayOpen();
}

/** "Until I change it" leaves the range with no end, so the Until date is off. */
function syncStayOpen() {
  const f = $("#stay-form");
  f.stayTo.disabled = f.stayOpen.checked;
}

/** Puts the user at a place for a range of days and shows the result. */
async function setPlace(body, msg) {
  const epoch = sessionEpoch;
  try {
    const next = await saveState("PUT", "/api/place", body);
    if (epoch !== sessionEpoch) return false;
    state = next;
  } catch (error) {
    if (epoch !== sessionEpoch) return false;
    placeMessage(
      msg,
      `Couldn't save that: ${(error.problems ?? [error.message]).join("; ")}`,
      true,
    );
    renderPlaces();
    return false;
  }
  placeMessage(msg, `Saved: ${placeNamed(body.placeId)}, ${stayInWords(body.from, body.to)}.`);
  renderDashboard();
  return true;
}

/** Saves going to the gym or staying home for the day shown. */
async function changeTrainingChoice() {
  const epoch = sessionEpoch;
  const choice = $("#training-select").value;
  const msg = $("#place-msg");
  // The other day may be on show by the time the answer comes.
  const day = selectedDay;
  try {
    const next = await saveState("PUT", "/api/training-choice", { date: dayDate(), choice });
    if (epoch !== sessionEpoch) return;
    state = next;
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    placeMessage(
      msg,
      `Couldn't save that: ${(error.problems ?? [error.message]).join("; ")}`,
      true,
    );
    renderPlaces();
    return;
  }
  placeMessage(msg, `Saved: ${CHOICE_WORDS[choice]} ${day}.`);
  renderDashboard();
}

function changeDayPlace() {
  const date = dayDate();
  setPlace({ placeId: $("#place-select").value, from: date, to: date }, $("#place-msg"));
}

async function saveStay(event) {
  event.preventDefault();
  const f = event.target;
  const to = f.stayOpen.checked ? "" : f.stayTo.value;
  const saved = await setPlace(stayBody(f.stayPlace.value, f.stayFrom.value, to), $("#stay-msg"));
  if (saved) {
    f.stayFrom.value = "";
    f.stayTo.value = "";
    f.stayOpen.checked = false;
    renderPlaces();
  }
}

/** Opens the profile at its locations, where the dates at each one are set too. */
function openPlacesOnProfile() {
  openProfile();
  show("profile");
  const section = $("#other-places").closest("fieldset");
  showProfilePage(profilePages.indexOf(section));
  section.scrollIntoView({ block: "start" });
}

/** The dates card shows under the locations page once a saved profile has a second place. */
function syncPlacesCard() {
  const page = profilePages.indexOf($("#other-places").closest("fieldset"));
  const on = !settingUp() && hasOtherPlaces() && page >= 0 && profilePage === page;
  $("#places-card").hidden = !on;
  if (on) renderPlaces();
}

// ---------- Travel mode ----------

const shortDate = (iso) =>
  new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, { month: "short", day: "numeric" });

/** A day with its weekday: "Monday, Dec 21". */
const dayInWords = (iso) =>
  new Date(`${iso}T12:00:00`).toLocaleDateString(undefined, {
    weekday: "long",
    month: "short",
    day: "numeric",
  });

/** Days from one "YYYY-MM-DD" to another. */
const daysBetween = (from, to) =>
  Math.round((new Date(`${to}T12:00:00`) - new Date(`${from}T12:00:00`)) / 86_400_000);

function renderTravel() {
  const trip = state.trip ?? null;
  $("#travel-active").hidden = !trip;
  $("#travel-form").hidden = Boolean(trip);
  $("#travel-banner").hidden = viewingPast() || !trip;
  $("#travel-plan").hidden = viewingPast();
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
  fill($("#travel-msg"), text);
  $("#travel-msg").className = isError ? "error small" : "muted small";
}

/**
 * Says a trip was started or ended. `next` is the state read after it, or null when that was lost:
 * the trip is then shown from the server's reply, and the rest of the page waits for a reload.
 */
function showTripChange(next, trip, saved) {
  state = next ?? { ...state, trip };
  travelMessage(next ? saved : `${saved} To see the updated plans, reload the page.`);
  renderDashboard();
  loadDining();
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
  const epoch = sessionEpoch;
  let saved;
  try {
    saved = await api("POST", "/api/travel", body);
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    travelMessage(
      `Couldn't start the trip: ${(error.problems ?? [error.message]).join("; ")}`,
      true,
    );
    return;
  }
  if (epoch !== sessionEpoch) return;
  const next = await refreshState().catch(() => null);
  if (epoch !== sessionEpoch) return;
  f.reset();
  showTripChange(next, saved.trip, "Trip started. Upcoming plans will be built for the trip.");
}

async function endTrip() {
  const epoch = sessionEpoch;
  let saved;
  try {
    saved = await api("POST", "/api/travel/end", {});
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    travelMessage(`Couldn't end the trip: ${error.message}`, true);
    return;
  }
  if (epoch !== sessionEpoch) return;
  const next = await refreshState().catch(() => null);
  if (epoch !== sessionEpoch) return;
  showTripChange(next, saved.trip, "Welcome home. Upcoming plans use your home profile again.");
}

/**
 * Has the plan for the day shown built, and updates `state` with how that went. Returns the day and
 * the error, if any, or null when the person who asked has signed out meanwhile.
 */
async function requestPlan(url) {
  const epoch = sessionEpoch;
  const date = dayDate();
  building = true;
  state.planning = [...(state.planning ?? []), date];
  renderDashboard();
  let plan = null;
  let error = null;
  try {
    // The day's meals are left for the person to choose.
    plan = await api("POST", url, { date, meals: "ask" });
  } catch (failure) {
    error = failure;
  }
  if (epoch !== sessionEpoch) return null;
  const next = await refreshState().catch(() => null);
  if (epoch !== sessionEpoch) return null;
  building = false;
  // Without a connection the page goes on with what it had, and stops waiting for this build.
  state = next ?? { ...state, planning: state.planning?.filter((day) => day !== date) };
  if (plan && !next) state.plans[date] = plan;
  return { date, error };
}

async function buildTripPlan() {
  const built = await requestPlan("/api/travel/plan");
  if (!built) return;
  if (built.error) {
    travelMessage(withProfileLink("Couldn't build the trip plan", built.error), true);
  } else {
    travelMessage(`Trip plan ready for ${shortDate(built.date)}.`);
  }
  renderDashboard();
  loadModels();
}

async function buildPlan() {
  const built = await requestPlan("/api/plan");
  if (!built) return;
  const { date, error } = built;
  buildFailure = error && { date, error, planAt: state.plans?.[date]?.createdAt };
  renderDashboard();
  // The build used the AI of that moment, which may not be the one this page last heard of.
  loadModels();
  if (!buildFailure) loadDining();
}

// ---------- Going Out to Eat ----------

let dining = null;
let diningImage = null;
let diningImageReadId = 0;
let diningImagePending = false;
let diningSubmitting = false;
let activeDiningRecord = null;
const MAX_DINING_IMAGE_BYTES = 4 * 1024 * 1024;
const DINING_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

/** Today's planned meals that still count: one replaced by a logged meal isn't offered. */
function todayPlannedMeals() {
  if (dining?.todayPlanMeals?.length) return dining.todayPlanMeals;
  const planned = state?.intake?.[state.today]?.planned;
  if (planned) return planned.filter((meal) => !meal.replacedBy);
  return state?.plans?.[state.today]?.meals?.meals ?? [];
}

function selectedConsumedSlots() {
  return [...document.querySelectorAll('#dining-eaten-slots input[type="checkbox"]:checked')].map(
    (box) => box.value,
  );
}

/** The dining form's boxes for what was already eaten today, and what each one holds. */
const EATEN_FIELDS = [
  ["eatenCalories", "calories"],
  ["eatenProteinG", "proteinG"],
  ["eatenCarbsG", "carbsG"],
  ["eatenFatG", "fatG"],
  ["eatenDrinks", "drinks"],
];

function readEatenInputs() {
  const f = $("#dining-form");
  const eaten = {};
  for (const [field, key] of EATEN_FIELDS) {
    const val = f[field]?.value;
    if (val !== undefined && val !== "") eaten[key] = Number(val);
  }
  return eaten;
}

function remainingDiningMacros() {
  const base = dining?.targets ?? state?.targets;
  if (!base) return null;
  const slots = new Set(selectedConsumedSlots().map((s) => s.toLowerCase()));
  let calories = base.calories;
  let proteinG = base.proteinG;
  let carbsG = base.carbsG;
  let fatG = base.fatG;
  for (const meal of todayPlannedMeals()) {
    if (slots.has(String(meal.slot).toLowerCase())) {
      calories -= meal.calories || 0;
      proteinG -= meal.proteinG || 0;
      carbsG -= meal.carbsG || 0;
      fatG -= meal.fatG || 0;
    }
  }
  // Meals logged today were eaten; the server leaves out the planned meals they replaced.
  const logged = dining?.loggedToday ?? state?.intake?.[state.today]?.loggedTotals;
  if (logged) {
    calories -= logged.calories || 0;
    proteinG -= logged.proteinG || 0;
    carbsG -= logged.carbsG || 0;
    fatG -= logged.fatG || 0;
  }
  const eaten = readEatenInputs();
  calories -= eaten.calories || 0;
  proteinG -= eaten.proteinG || 0;
  carbsG -= eaten.carbsG || 0;
  fatG -= eaten.fatG || 0;
  return {
    calories: Math.max(0, Math.round(calories)),
    proteinG: Math.max(0, Math.round(proteinG)),
    carbsG: Math.max(0, Math.round(carbsG)),
    fatG: Math.max(0, Math.round(fatG)),
  };
}

function renderDiningRemaining() {
  const rem = remainingDiningMacros();
  const box = $("#dining-macros");
  if (!rem) {
    fill(box);
    return;
  }
  const drinkLine = dining?.drinkingNote
    ? `Drinks today: ${dining.maxDrinksToday} max · ${dining.drinkingNote}`
    : null;
  fill(
    box,
    h("p", { class: "eyebrow" }, "Remaining today"),
    h(
      "p",
      { class: "small" },
      `${rem.calories} kcal · ${rem.proteinG} g protein · ${rem.carbsG} g carbs · ${rem.fatG} g fat`,
    ),
    drinkLine ? h("p", { class: "muted small" }, drinkLine) : null,
  );
}

function renderDiningItem(item, record) {
  const macros = `${item.calories} kcal · ${item.proteinG}P ${item.carbsG}C ${item.fatG}F`;
  const alcoholBadge =
    item.category === "drink" && item.alcoholDrinks > 0
      ? ` · ${item.alcoholDrinks} standard drink${item.alcoholDrinks === 1 ? "" : "s"}`
      : "";
  return h(
    "li",
    { class: "dining-item" },
    h(
      "div",
      { class: "meal-head" },
      h("h4", {}, h("span", { class: "dining-rank" }, `#${item.rank}`), item.name),
      h("span", { class: "muted small" }, `${macros}${alcoholBadge}`),
    ),
    item.description ? h("p", { class: "small" }, item.description) : null,
    item.modifications?.length
      ? h("p", { class: "small" }, `How to order: ${item.modifications.join("; ")}`)
      : null,
    item.ingredients?.length
      ? h("p", { class: "muted small" }, `Ingredients: ${item.ingredients.join(", ")}`)
      : null,
    item.why ? h("p", { class: "why" }, item.why) : null,
    item.warnings?.length
      ? h("div", { class: "banner warn" }, list(item.warnings, "plain small"))
      : null,
    h(
      "div",
      { class: "actions" },
      h(
        "button",
        { type: "button", onclick: () => orderDiningItem(item, record) },
        "I ordered this",
      ),
    ),
  );
}

function renderDiningResults(record) {
  const box = $("#dining-results");
  if (!record) {
    fill(box);
    return;
  }
  const rec = record.recommendations;
  const headerParts = [
    record.venue || "Menu recommendations",
    record.sourceType === "image"
      ? `from photo (${record.imageName || "image"})`
      : "from menu text",
    record.travel ? `Trip: ${record.travel.location}` : null,
  ].filter(Boolean);
  fill(
    box,
    h("hr"),
    h(
      "div",
      { class: "card-head" },
      h("div", {}, h("p", { class: "eyebrow" }, "Recommendations"), h("h3", {}, headerParts[0])),
      h("span", { class: "muted small" }, headerParts.slice(1).join(" · ")),
    ),
    h(
      "p",
      { class: "muted small" },
      `Matched to ${record.remainingMacros.calories} kcal (${record.remainingMacros.proteinG}P / ${record.remainingMacros.carbsG}C / ${record.remainingMacros.fatG}F) · max ${record.maxDrinksToday} alcoholic drink${record.maxDrinksToday === 1 ? "" : "s"}`,
    ),
    rec.warnings?.length
      ? h(
          "div",
          { class: "banner danger" },
          h("strong", {}, "Check these against your dietary & drinking rules:"),
          list(rec.warnings, "plain small"),
        )
      : null,
    h(
      "div",
      { class: "dining-columns" },
      h(
        "div",
        {},
        h("h3", {}, "Ranked meals"),
        rec.meals.length
          ? h(
              "ol",
              { class: "dining-list" },
              rec.meals.map((item) => renderDiningItem(item, record)),
            )
          : h("p", { class: "muted small" }, "No matching meals returned."),
      ),
      h(
        "div",
        {},
        h("h3", {}, "Ranked drinks"),
        rec.drinks.length
          ? h(
              "ol",
              { class: "dining-list" },
              rec.drinks.map((item) => renderDiningItem(item, record)),
            )
          : h("p", { class: "muted small" }, "No drink suggestions returned."),
      ),
    ),
    rec.notes ? h("p", { class: "why" }, rec.notes) : null,
    h("p", { class: "muted small" }, `Written by ${record.model}`),
  );
}

function renderDiningHistory() {
  const box = $("#dining-history");
  const records = dining?.records ?? [];
  if (!records.length) {
    fill(box);
    return;
  }
  fill(
    box,
    h("h3", {}, "Recent dining picks"),
    h(
      "ul",
      { class: "dining-history-list" },
      records.slice(0, 8).map((rec) =>
        h(
          "li",
          {},
          h(
            "span",
            { class: "small" },
            `${rec.date} · ${rec.venue || rec.menuSummary || "Menu"}${rec.travel ? ` (${rec.travel.location})` : ""}`,
          ),
          h(
            "button",
            {
              type: "button",
              onclick: () => {
                activeDiningRecord = rec;
                renderDiningResults(rec);
              },
            },
            "View",
          ),
        ),
      ),
    ),
  );
}

function syncDiningTripBanner() {
  const trip = state?.trip ?? dining?.trip ?? null;
  const pill = $("#dining-trip-pill");
  const toggle = $("#dining-travel-toggle");
  const box = $("#dining-link-travel");
  const labelEl = $("#dining-link-travel-label");
  if (!trip) {
    toggle.hidden = true;
    box.checked = false;
    pill.hidden = true;
    pill.textContent = "";
    return;
  }
  toggle.hidden = false;
  labelEl.textContent = `Link active trip: ${trip.location} (${FOOD_SOURCES[trip.primaryFoodSource] ?? label(trip.primaryFoodSource)})`;
  pill.hidden = !box.checked;
  pill.textContent = `Trip: ${trip.location}`;
}

function renderDining() {
  if (!state?.profile) return;
  const mealsList = todayPlannedMeals();
  const slotsBox = $("#dining-eaten-slots");
  const previouslyChecked = new Set(selectedConsumedSlots());
  if (mealsList.length) {
    slotsBox.hidden = false;
    fill(
      slotsBox,
      h("p", { class: "label" }, "Planned meals already eaten today"),
      h(
        "div",
        { class: "chips" },
        mealsList.map((m) =>
          h(
            "label",
            { class: "chip" },
            h("input", {
              type: "checkbox",
              name: "consumedSlots",
              value: m.slot,
              checked: previouslyChecked.has(m.slot),
            }),
            h("span", {}, `${m.slot}: ${m.title} (${m.calories} kcal)`),
          ),
        ),
      ),
    );
  } else {
    slotsBox.hidden = true;
    fill(slotsBox);
  }

  const imageNote = $("#dining-image-note");
  if (dining?.imageCapable === false) {
    imageNote.textContent =
      "Only CLI model backends are currently configured, and CLI backends cannot read menu photos. Paste menu text below or configure an API backend.";
    imageNote.hidden = false;
  } else {
    imageNote.hidden = true;
    imageNote.textContent = "";
  }

  syncDiningTripBanner();
  renderDiningRemaining();
  renderDiningResults(activeDiningRecord);
  renderDiningHistory();
}

async function loadDining() {
  const epoch = sessionEpoch;
  try {
    const data = await api("GET", "/api/dining");
    if (epoch !== sessionEpoch || !state?.profile) return;
    dining = data;
    if (!activeDiningRecord && dining.records?.length) {
      activeDiningRecord = dining.records[0];
    }
    const trip = state?.trip ?? dining?.trip ?? null;
    if (trip && !$("#dining-link-travel").dataset.userTouched) {
      $("#dining-link-travel").checked = true;
    }
  } catch {
    if (epoch !== sessionEpoch) return;
    dining = null;
  }
  if (epoch === sessionEpoch) renderDining();
}

function clearDiningImage() {
  diningImageReadId += 1;
  diningImagePending = false;
  diningImage = null;
  $("#dining-image").value = "";
  $("#dining-image-name").textContent = "";
  $("#dining-image-meta").hidden = true;
}

function readDiningImage(event) {
  const file = event.target.files?.[0];
  if (!file) {
    clearDiningImage();
    return;
  }
  const mime = file.type === "image/jpg" ? "image/jpeg" : file.type;
  if (!DINING_IMAGE_MIMES.has(mime)) {
    $("#dining-status").textContent = "Please choose a JPEG, PNG, GIF, or WebP menu photo.";
    $("#dining-status").className = "error small";
    clearDiningImage();
    return;
  }
  if (file.size > MAX_DINING_IMAGE_BYTES) {
    $("#dining-status").textContent = "That photo is over 4 MB. Please use a smaller image.";
    $("#dining-status").className = "error small";
    clearDiningImage();
    return;
  }
  const epoch = sessionEpoch;
  const readId = ++diningImageReadId;
  diningImage = null;
  diningImagePending = true;
  $("#dining-image-name").textContent = `Loading ${file.name}…`;
  $("#dining-image-meta").hidden = false;
  $("#dining-status").textContent = "";
  $("#dining-prompt").hidden = true;

  const reader = new FileReader();
  reader.onload = () => {
    if (epoch !== sessionEpoch || readId !== diningImageReadId) return;
    diningImagePending = false;
    const result = String(reader.result ?? "");
    const comma = result.indexOf(",");
    const data = comma >= 0 ? result.slice(comma + 1) : result;
    diningImage = { name: file.name, mime, data };
    $("#dining-image-name").textContent = `${file.name} (${Math.round(file.size / 1024)} KB)`;
    $("#dining-image-meta").hidden = false;
    $("#dining-status").textContent = "";
    $("#dining-prompt").hidden = true;
  };
  reader.onerror = () => {
    if (epoch !== sessionEpoch || readId !== diningImageReadId) return;
    diningImagePending = false;
    $("#dining-status").textContent = "Could not read that image file.";
    $("#dining-status").className = "error small";
    clearDiningImage();
  };
  reader.readAsDataURL(file);
}

/** Puts a just-saved record at the top of the local history so it shows without a refetch. */
function rememberDiningRecord(record) {
  if (!dining) return;
  const records = (dining.records ?? []).filter((r) => r.id !== record.id);
  dining = { ...dining, records: [record, ...records] };
}

/** Refetches dining history after a save. A failure keeps the record already shown. */
async function refreshDiningHistory(epoch) {
  try {
    const refreshed = await api("GET", "/api/dining");
    if (epoch !== sessionEpoch) return;
    dining = refreshed;
    renderDining();
  } catch {
    // The recommendation is saved and on screen; the history list catches up on the next load.
  }
}

async function submitDining(event) {
  event.preventDefault();
  if (diningSubmitting) return;
  const epoch = sessionEpoch;
  const f = $("#dining-form");
  const status = $("#dining-status");
  const promptBox = $("#dining-prompt");
  const button = $("#dining-submit");
  promptBox.hidden = true;
  promptBox.textContent = "";
  if (diningImagePending) {
    status.textContent = "Still loading the selected menu photo. Please wait a moment.";
    status.className = "muted small";
    return;
  }
  const menuText = f.menuText.value.trim();
  if (!menuText && !diningImage) {
    status.textContent = "Paste menu text or upload a menu photo first.";
    status.className = "error small";
    return;
  }
  // The photo object sent with this request, so a late 422 only clears that photo, never one the
  // user picked while the request was running.
  const submittedImage = diningImage;
  diningSubmitting = true;
  button.disabled = true;
  status.textContent = diningImage
    ? "Reading menu photo and ranking recommendations…"
    : "Analyzing menu and ranking recommendations…";
  status.className = "muted small";
  try {
    const trip = state?.trip ?? dining?.trip ?? null;
    const body = {
      venue: f.venue.value.trim(),
      date: state.today,
      menuText,
      ...(submittedImage ? { menuImage: submittedImage } : {}),
      consumedSlots: selectedConsumedSlots(),
      eaten: readEatenInputs(),
      linkTravel: trip ? Boolean($("#dining-link-travel").checked) : false,
    };
    const record = await api("POST", "/api/dining", body);
    if (epoch !== sessionEpoch) return;
    // The server has saved the record: show it now, whatever happens to the history refresh.
    activeDiningRecord = record;
    rememberDiningRecord(record);
    status.textContent = "Recommendations ready.";
    status.className = "ok small";
    renderDining();
    await refreshDiningHistory(epoch);
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    if (error.requiresMenuText) {
      if (submittedImage && diningImage === submittedImage) clearDiningImage();
      promptBox.textContent = error.message;
      promptBox.hidden = false;
      status.textContent = "";
      $("#dining-menu-text").focus();
    } else {
      fill(status, ...withProfileLink("Couldn't get recommendations", error));
      status.className = "error small";
    }
  } finally {
    if (epoch === sessionEpoch) {
      diningSubmitting = false;
      button.disabled = false;
    }
  }
}

function openDiningFromTravel(event) {
  event?.preventDefault?.();
  const box = $("#dining-link-travel");
  if (state?.trip ?? dining?.trip) {
    box.checked = true;
    box.dataset.userTouched = "1";
    syncDiningTripBanner();
  }
  $("#dining-card").scrollIntoView({ block: "start" });
  $("#dining-menu-text").focus();
}

// ---------- Shopping list ----------

let shopping = null;
/** How the last read of the saved list went: "loading", "done", or "failed" with its error. */
let shoppingRead = { status: "loading" };
let generatingShopping = false;
/** The food in the plans when the list was last read: see plannedFood(). */
let shoppingMeals = "";
/** Counts the ticks and the new lists, so a read that crossed one doesn't undo it on the page. */
let ticksMade = 0;
let listsMade = 0;

/** The food the plans on the page need, as text to compare. */
const plannedFood = () =>
  JSON.stringify(
    Object.values(state.plans).map((plan) =>
      plan?.meals.meals.map(({ ingredients, swap }) => [ingredients, swap?.kind, swap?.alsoNeeds]),
    ),
  );

/** A new list starts on the next planned day and covers a week. */
const shoppingStart = () => state.next;
const SHOPPING_DAYS = 7;

/** The list to show: it stays until its last day is over, whichever day it was made for. */
const currentShopping = () =>
  shopping && shopping.startDate <= state.next && shopping.endDate >= state.today ? shopping : null;

/** "Dec 22 – Dec 28" */
function shoppingRange(start, days) {
  const end = new Date(`${start}T12:00:00`);
  end.setDate(end.getDate() + days - 1);
  const fmt = (d) => d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  return `${fmt(new Date(`${start}T12:00:00`))} – ${fmt(end)}`;
}

/** "A", "A and B", or "A, B and C". */
const placesInWords = (names) =>
  names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

function renderShopping() {
  const start = shoppingStart();
  const current = currentShopping();
  const days = current?.days ?? SHOPPING_DAYS;
  $("#shopping-range").textContent =
    `${shoppingRange(current?.startDate ?? start, days)} (${days} ${days === 1 ? "day" : "days"})`;
  $("#build-shopping").disabled = generatingShopping;
  $("#build-shopping").textContent = !current
    ? "Generate shopping list"
    : current.startDate === start
      ? "Regenerate"
      : `New list for ${shoppingRange(start, SHOPPING_DAYS)}`;
  $("#update-shopping").hidden = !current?.outdated;
  $("#update-shopping").disabled = generatingShopping;
  const unread = !current && shoppingRead.status === "failed";
  $("#retry-shopping").hidden = !unread || generatingShopping;
  if (!generatingShopping) {
    $("#shopping-status").textContent = current
      ? `${current.items.filter((i) => i.checked).length} of ${current.items.length} items checked off`
      : unread
        ? `Couldn't load your shopping list: ${shoppingRead.error.message}`
        : shoppingRead.status === "loading"
          ? "Loading your shopping list…"
          : "No list yet. Generating plans any days that are missing, so it can take a while.";
    $("#shopping-status").className = unread ? "error small" : "muted small";
  }
  if (!current) {
    fill($("#shopping-summary"));
    clearShoppingRows();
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
  // Lists made before locations had no note; a list over two locations notes each item's.
  if (current.placeNote) lines.push(current.placeNote);
  fill(
    $("#shopping-summary"),
    current.outdated
      ? h(
          "div",
          { class: "banner warn" },
          "Your meals have changed, and this list doesn't match them. Update it to drop food you no longer need and add what's missing. What you've ticked off is remembered.",
        )
      : null,
    lines.map((l) => h("p", { class: "muted small" }, l)),
    current.warnings.length
      ? h("div", { class: "banner warn" }, list(current.warnings, "plain"))
      : null,
  );
  renderShoppingRows(current);
}

/**
 * The rows on the page, and the list they were made for. A tick only updates them, so the keyboard
 * and a screen reader stay on the item.
 */
let shoppingRows = { list: "", rows: [] };

function clearShoppingRows() {
  shoppingRows = { list: "", rows: [] };
  fill($("#shopping-items"));
}

function renderShoppingRows({ startDate, items }) {
  const list = JSON.stringify([startDate, items.map((item) => ({ ...item, checked: null }))]);
  if (list !== shoppingRows.list) {
    shoppingRows = { list, rows: items.map((item) => shoppingRow(startDate, item)) };
    fill(
      $("#shopping-items"),
      shoppingRows.rows.map(({ row }) => row),
    );
  }
  items.forEach(({ checked }, i) => {
    const { row, box } = shoppingRows.rows[i];
    box.checked = checked;
    row.className = checked ? "done" : "";
  });
}

function shoppingRow(startDate, item) {
  const box = h("input", { type: "checkbox", "aria-label": `Got ${item.name}` });
  box.addEventListener("change", () => toggleShoppingItem(startDate, item.key, box.checked, box));
  const row = h(
    "li",
    {},
    h(
      "label",
      {},
      box,
      h("span", { class: "amount" }, item.amount),
      h("span", { class: "name" }, item.name),
    ),
    item.places?.length
      ? h("span", { class: "small muted" }, `For ${placesInWords(item.places)}`)
      : null,
    item.had
      ? h("span", { class: "small muted" }, `You ticked off ${item.had} before your meals changed`)
      : null,
    item.flags.length
      ? h("span", { class: "small error" }, `May conflict: ${item.flags.join(", ")}`)
      : null,
  );
  return { row, box };
}

async function loadShopping() {
  const epoch = sessionEpoch;
  shoppingRead = { status: "loading" };
  shoppingMeals = state?.plans ? plannedFood() : "";
  const lists = listsMade;
  const ticks = savingTicks.size ? -1 : ticksMade;
  renderShopping();
  try {
    const nextShopping = await api("GET", "/api/shopping-list/current");
    if (epoch !== sessionEpoch || !state?.profile) return;
    // The reply to a list made meanwhile is the newer one.
    if (lists === listsMade) {
      const marked = ticks === ticksMade ? null : shopping;
      shopping = nextShopping;
      if (marked && marked.startDate === nextShopping?.startDate) {
        for (const { key, checked } of marked.items) {
          markShoppingItem(marked.startDate, key, checked);
        }
      }
    }
    shoppingRead = { status: "done" };
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    // The list the page already has stays while it covers the day: see currentShopping().
    shoppingRead = { status: "failed", error };
    shoppingMeals = "";
  }
  renderShopping();
}

/**
 * Reads the list again once the plans need other food, as after a swap, a rebalance or a new plan:
 * the server says whether the list still matches them.
 */
function checkShoppingMeals() {
  if (currentShopping() && plannedFood() !== shoppingMeals) loadShopping();
}

async function retryShopping() {
  await loadShopping();
  // The button was hidden meanwhile, which drops the keyboard's place on the page.
  if (document.activeElement !== document.body) return;
  const retry = $("#retry-shopping");
  (retry.hidden ? $("#build-shopping") : retry).focus({ preventScroll: true });
}

async function buildShopping() {
  const epoch = sessionEpoch;
  const start = shoppingStart();
  generatingShopping = true;
  $("#shopping-status").textContent = "Building the list… planning any missing days.";
  $("#shopping-status").className = "muted small";
  renderShopping();
  let made;
  try {
    made = await api("POST", "/api/shopping-list", { startDate: start, days: SHOPPING_DAYS });
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    generatingShopping = false;
    renderShopping();
    fill($("#shopping-status"), ...withProfileLink("Couldn't build the list", error));
    $("#shopping-status").className = "error small";
    loadModels();
    return;
  }
  if (epoch !== sessionEpoch) return;
  shopping = made;
  listsMade++;
  const next = await refreshState().catch(() => null);
  if (epoch !== sessionEpoch) return;
  state = next ?? state;
  generatingShopping = false;
  renderDashboard();
  // The list is shown from the reply, but not the days that were planned for it.
  if (!next) {
    $("#shopping-status").textContent += ". To see any newly planned days, reload the page.";
  }
  loadModels();
}

/** Makes the list again from the meals as they are now. No day is planned, so it's quick. */
async function updateShopping() {
  const epoch = sessionEpoch;
  const { startDate } = currentShopping();
  generatingShopping = true;
  $("#shopping-status").textContent = "Updating the list…";
  $("#shopping-status").className = "muted small";
  renderShopping();
  let failed = null;
  try {
    const made = await api("POST", "/api/shopping-list/update", { startDate });
    if (epoch !== sessionEpoch) return;
    shopping = made;
    listsMade++;
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    failed = error;
  }
  generatingShopping = false;
  renderShopping();
  if (failed) {
    $("#shopping-status").textContent = `Couldn't update the list: ${failed.message}`;
    $("#shopping-status").className = "error small";
  }
  // The button was off or is hidden now, which drops the keyboard's place on the page.
  if (document.activeElement !== document.body) return;
  const update = $("#update-shopping");
  (update.hidden ? $("#build-shopping") : update).focus({ preventScroll: true });
}

/** Ticks being saved. Each notes whether another was on its way too, or came after it for its item. */
const savingTicks = new Set();

/** Marks one item of the list for `startDate`, unless a new list has replaced it. */
function markShoppingItem(startDate, key, checked) {
  if (shopping?.startDate !== startDate) return;
  const items = shopping.items.map((item) => (item.key === key ? { ...item, checked } : item));
  shopping = { ...shopping, items };
}

async function toggleShoppingItem(startDate, key, checked, box) {
  const epoch = sessionEpoch;
  const tick = { key, crossed: savingTicks.size > 0, replaced: false };
  for (const other of savingTicks) {
    other.crossed = true;
    if (other.key === key) other.replaced = true;
  }
  savingTicks.add(tick);
  ticksMade++;
  // Marked now, so the reply to another tick doesn't show this one undone.
  markShoppingItem(startDate, key, checked);
  try {
    const saved = await api("PUT", "/api/shopping-list/check", { startDate, key, checked });
    // A new list may have replaced this one meanwhile.
    if (epoch !== sessionEpoch || shopping?.startDate !== startDate) return;
    // A reply that crossed another tick's may be from before that one was saved, so it only
    // counts for its own item.
    if (!tick.crossed) shopping = saved;
    else if (!tick.replaced) markShoppingItem(startDate, key, checked);
    renderShopping();
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    if (!tick.replaced) {
      markShoppingItem(startDate, key, !checked);
      box.checked = !checked;
      renderShopping();
    }
    $("#shopping-status").textContent = `Couldn't save that: ${error.message}`;
    $("#shopping-status").className = "error small";
  } finally {
    savingTicks.delete(tick);
  }
}

async function loadModels() {
  const epoch = sessionEpoch;
  const wasOff = aiOff;
  const before = aiOff + aiLink;
  let line;
  try {
    const accounts = await api("GET", "/api/models");
    if (epoch !== sessionEpoch) return;
    const linked = accounts.filter((a) => a.linked);
    const own = accounts.some((a) => a.own);
    const names = linked.map((a) => a.label).join(", ");
    line = !linked.length
      ? "No model linked. Run `npm start -- status` to see how to link one."
      : own
        ? `Your own AI: ${names}.`
        : `Models: ${names}`;
    aiOff = "";
    aiLink = own ? "Change it in your AI profile" : "";
  } catch (error) {
    if (epoch !== sessionEpoch) return;
    // 403: no AI answers this person, and one in their profile would. 503: the profile is down.
    // Anything else says nothing about whose AI it is, so the page keeps what it knew.
    if (error.status !== 403 && error.status !== 503) return;
    line = aiOff = error.message;
    aiLink = error.status === 403 ? "Open your AI profile" : "";
  }
  fill($("#models-line"), line, profileLink());
  // Having an AI again answers a build that failed for want of one (403, 503), and no other.
  if (wasOff && !aiOff && [403, 503].includes(buildFailure?.error.status)) buildFailure = null;
  if (aiOff + aiLink !== before && state?.profile) renderPlanStatus();
}

// ---------- Start ----------

async function loadInitialView() {
  const epoch = ++sessionEpoch;
  const nextState = await refreshState();
  if (epoch !== sessionEpoch) return;
  state = nextState;
  if (state.user) currentUser = state.user;
  if (!state.profile) {
    openProfile();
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
  loadDining();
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
    logoutUrl = session.logoutUrl ?? "";
    aiOff = session.aiOff ? (session.aiMessage ?? "") : "";
    aiPage = session.aiPage ?? "";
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
  setupProfilePages();
  setupDashTabs();
  $("#profile-form").addEventListener("submit", (event) => saveProfile(event));
  $("#profile-form").addEventListener("input", syncDueDate);
  $("#profile-back").addEventListener("click", profileBack);
  $("#profile-form").trainingDaysMode.addEventListener("change", syncTrainingDays);
  $("#add-place").addEventListener("click", () => addPlaceRow());
  $("#add-therapy").addEventListener("click", () => addTherapyRow());
  for (const key of COACH_FIELDS) {
    $("#profile-form")[`${key}Auto`].addEventListener("change", syncCoachChoices);
  }
  $("#profile-form").units.addEventListener("change", () => {
    const f = $("#profile-form");
    const units = f.units.value;
    const before = units === "imperial" ? "metric" : "imperial";
    const conv = (input, perUnit) => {
      if (input.value !== "")
        fillMeasure(input, units, readMeasure(input, before, perUnit), perUnit);
    };
    conv(f.height, CM_PER_IN);
    conv(f.weight, KG_PER_LB);
    conv(f.targetWeight, KG_PER_LB);
    setProfileUnitLabels();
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
    syncDueDate();
  });
  $("#checkin-form").addEventListener("submit", saveCheckIn);
  $("#checkin-form").addEventListener("input", keepCheckIn);
  $("#add-external-workout").addEventListener("click", () => {
    keepCheckIn();
    addExternalWorkoutRow();
  });
  $("#build-plan").addEventListener("click", buildPlan);
  $("#calendar-toggle").addEventListener("click", toggleCalendar);
  $("#calendar-prev").addEventListener("click", () => moveCalendar(-1));
  $("#calendar-next").addEventListener("click", () => moveCalendar(1));
  $("#build-shopping").addEventListener("click", buildShopping);
  $("#retry-shopping").addEventListener("click", retryShopping);
  $("#update-shopping").addEventListener("click", updateShopping);
  $("#place-select").addEventListener("change", changeDayPlace);
  $("#training-select").addEventListener("change", changeTrainingChoice);
  $("#stay-form").addEventListener("submit", saveStay);
  $("#stay-form").stayOpen.addEventListener("change", syncStayOpen);
  $("#places-edit").addEventListener("click", () => openPlacesOnProfile());
  $("#travel-form").addEventListener("submit", startTrip);
  $("#travel-end").addEventListener("click", endTrip);
  $("#travel-plan").addEventListener("click", buildTripPlan);
  $("#travel-dining-link").addEventListener("click", openDiningFromTravel);
  $("#dining-form").addEventListener("submit", submitDining);
  $("#dining-image").addEventListener("change", readDiningImage);
  $("#dining-image-clear").addEventListener("click", clearDiningImage);
  $("#dining-link-travel").addEventListener("change", (event) => {
    event.target.dataset.userTouched = "1";
    syncDiningTripBanner();
  });
  $("#dining-eaten-slots").addEventListener("change", renderDiningRemaining);
  $("#dining-form").addEventListener("input", renderDiningRemaining);
  // Back from the AI profile, or after an outage, the page finds out without a reload. Whose AI it
  // is depends on the person only behind Access, which is also what gives a logout address.
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && logoutUrl && state?.profile) loadModels();
    if (!document.hidden && player) {
      keepScreenAwake();
      readyRestSound();
    }
    checkDay();
  });
  setInterval(checkDay, DAY_CHECK_MS);
  document.querySelectorAll(".day-switch [data-day]").forEach((b) =>
    b.addEventListener("click", () => {
      chooseDay(b.dataset.day === "today" ? state.today : state.tomorrow);
    }),
  );
  document.querySelectorAll("nav [data-view]").forEach((b) =>
    b.addEventListener("click", () => {
      if (b.dataset.view === "profile") openProfile();
      else renderDashboard();
      show(b.dataset.view);
      checkDay(); // Leaving a guided workout this way ends its hold on the day.
    }),
  );

  await initializeSession();
}

start().catch((error) => {
  $("#loading").textContent = `Couldn't load: ${error.message}`;
});
