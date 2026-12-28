import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { ROOT } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import { createServer } from "../src/server.ts";
import type { Store } from "../src/store.ts";
import { OT, withExtras } from "./checkin-harness.ts";
import { meals, profile, scriptedAsker, WORKOUT } from "./helpers.ts";
import { all, openPage } from "./page-harness.ts";

// A check-in the server saved, on a page that then couldn't read the state again. The shipped
// public/app.js is really started, in front of a real server whose clock the test moves.

const MONDAY = "2026-12-21";
const TUESDAY = "2026-12-22";
const words = (date: string, options: Intl.DateTimeFormatOptions) =>
  new Date(`${date}T12:00:00`).toLocaleDateString(undefined, options);
const named = (date: string) => words(date, { weekday: "long", month: "short", day: "numeric" });
const today = (date: string) => `today, ${words(date, { month: "short", day: "numeric" })}`;

let server: ReturnType<typeof createServer>;
let base = "";
let clock = new Date();
let ana: { cookie: string; store: Store };
let ben: { cookie: string; store: Store };

const at = (date: string, time: string) => (clock = new Date(`${date}T${time}:00`));

async function signUp(auth: AuthStore, username: string) {
  const res = await fetch(`${base}/api/auth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password: "long-password-123" }),
  });
  const { user } = (await res.json()) as { user: { id: string } };
  const store = auth.storeFor(user.id);
  store.saveProfile(profile({ name: username, maxSessionsPerDay: 3 }));
  store.savePlan(withExtras(MONDAY, [OT]));
  store.savePlan(withExtras(TUESDAY, []));
  return { cookie: res.headers.get("set-cookie")!.split(";")[0]!, store };
}

beforeEach(async () => {
  at(MONDAY, "21:00");
  const auth = new AuthStore(":memory:");
  const { asker } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2700, 150)));
  server = createServer({
    app: { status: async () => [] },
    auth,
    asker,
    publicDir: path.join(ROOT, "public"),
    log: () => {},
    now: () => clock,
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  ana = await signUp(auth, "ana");
  ben = await signUp(auth, "ben");
});
afterEach(() => server.close());

type Page = Awaited<ReturnType<typeof openPage>>;
const open = () => openPage(base, { cookie: ana.cookie });

/** The connection drops for every read of the state until it's back. */
function dropRefresh(page: Page) {
  page.control.intercept = (method, url) => {
    if (method === "GET" && url === "/api/state") throw new TypeError("Failed to fetch");
    return null;
  };
  return () => (page.control.intercept = () => null);
}

test("the next day opens a fresh form after a save whose refresh failed", async () => {
  const page = await open();
  await page.type("mealNotes", "Loved the curry");
  const back = dropRefresh(page);
  await page.save();
  assert.equal(page.message(), "Saved. Readiness will refresh when you reload the page.");
  assert.equal(ana.store.checkIn(MONDAY)?.mealNotes, "Loved the curry");
  assert.equal(page.form.mealNotes!.value, "Loved the curry");

  back();
  at(TUESDAY, "07:30");
  await page.wake();
  assert.equal(page.day(), today(TUESDAY));
  assert.equal(page.$("#checkin-held").hidden, true);
  assert.equal(page.form.mealNotes!.value, "");
  assert.equal(page.message(), "");
  await page.type("energy", "2");
  await page.save();
  assert.equal(ana.store.checkIn(TUESDAY)?.energy, 2);
  assert.equal(ana.store.checkIn(MONDAY)?.energy, undefined);
});

test("the saved answers stay in the form when the page is drawn again before it can refresh", async () => {
  ana.store.saveCheckIn({ date: MONDAY, energy: 4, pain: "left knee" });
  const page = await open();
  await page.type("energy", "2");
  await page.type("pain", "");
  const [status] = all(page.$("#extra-session-checkins"), (n) => n.tagName === "SELECT");
  status!.value = "done";
  dropRefresh(page);
  await page.save();
  await page.run(() => page.eval("renderDashboard()"));
  assert.equal(page.form.energy!.value, 2);
  assert.equal(page.form.pain!.value, "");
  await page.save();
  const saved = ana.store.checkIn(MONDAY)!;
  assert.equal(saved.energy, 2);
  assert.equal("pain" in saved, false);
  assert.deepEqual(
    saved.extraSessions?.map((s) => s.status),
    ["done"],
  );
});

for (const during of ["POST /api/checkin", "GET /api/state"]) {
  test(`what is typed during ${during} is kept as a draft when the refresh fails`, async () => {
    const page = await open();
    await page.type("mealNotes", "Loved the curry");
    const held = page.hold(during);
    const saving = page.save();
    await held.answered;
    page.form.mealNotes!.value = "Loved the curry, less salt";
    for (const listener of page.form.listeners.input!) listener({ target: page.form });
    const back = dropRefresh(page);
    held.release(
      during.startsWith("GET") ? Response.json({ error: "Down" }, { status: 502 }) : undefined,
    );
    await saving;
    assert.match(page.message(), /^Saved\./);
    assert.equal(ana.store.checkIn(MONDAY)?.mealNotes, "Loved the curry");

    back();
    at(TUESDAY, "07:30");
    await page.wake();
    assert.equal(page.day(), named(MONDAY));
    assert.equal(page.$("#checkin-held").hidden, false);
    assert.equal(page.form.mealNotes!.value, "Loved the curry, less salt");
    await page.save();
    assert.equal(ana.store.checkIn(MONDAY)?.mealNotes, "Loved the curry, less salt");
    assert.equal(page.day(), today(TUESDAY));
  });
}

test("an earlier day's check-in makes way for today's though the refresh failed", async () => {
  ana.store.saveCheckIn({ date: TUESDAY, energy: 5 });
  const page = await open();
  await page.type("mealNotes", "Loved the curry");
  at(TUESDAY, "00:01");
  await page.tick();
  assert.equal(page.day(), named(MONDAY));
  dropRefresh(page);
  await page.save();
  assert.equal(ana.store.checkIn(MONDAY)?.mealNotes, "Loved the curry");
  assert.equal(page.day(), today(TUESDAY));
  assert.equal(page.$("#checkin-held").hidden, true);
  assert.equal(page.form.mealNotes!.value, "");
  assert.equal(page.form.energy!.value, 5);
  assert.equal(
    page.message(),
    `Saved to ${named(MONDAY)}. The form is now for today. Readiness will refresh when you reload the page.`,
  );
});

test("a check-in that wasn't saved is still kept for its day", async () => {
  const page = await open();
  await page.type("mealNotes", "Loved the curry");
  page.control.intercept = (method) => {
    if (method === "POST") throw new TypeError("Failed to fetch");
    return null;
  };
  await page.save();
  page.control.intercept = () => null;
  at(TUESDAY, "07:30");
  await page.wake();
  assert.equal(page.day(), named(MONDAY));
  assert.equal(page.form.mealNotes!.value, "Loved the curry");
});

for (const during of ["POST /api/checkin", "GET /api/state"]) {
  test(`a late ${during} from the last person leaves the next one's draft alone`, async () => {
    const page = await open();
    await page.type("mealNotes", "Loved the curry");
    const held = page.hold(during);
    const saving = page.save();
    await held.answered;
    // Only the page's own state matters here, so ben signs in without the sign-in form.
    page.eval("resetUserState()");
    page.control.intercept = () => null;
    const theirs = await (
      await fetch(`${base}/api/state`, { headers: { cookie: ben.cookie } })
    ).json();
    page.eval(`state = ${JSON.stringify(theirs)}; renderDashboard();`);
    page.form.mealNotes!.value = "Mine";
    for (const listener of page.form.listeners.input!) listener({ target: page.form });
    held.release(
      during.startsWith("GET") ? Response.json({ error: "Down" }, { status: 502 }) : undefined,
    );
    await saving;
    assert.equal(page.form.mealNotes!.value, "Mine");
    assert.equal(page.message(), "");
    assert.equal(page.eval("state.checkIns.length"), 0);
    assert.notEqual(page.eval("checkInDraft"), null);
  });
}
