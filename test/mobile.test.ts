import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import vm from "node:vm";
import { ROOT } from "../src/app.ts";
import { AuthStore } from "../src/auth.ts";
import {
  createServer,
  DEFAULT_MOBILE_ORIGINS,
  isAllowedRequest,
  parseAllowedOrigins,
} from "../src/server.ts";
import { meals, scriptedAsker, WORKOUT } from "./helpers.ts";

const execFileAsync = promisify(execFile);

function rawRequest(
  port: number,
  method: string,
  urlPath: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path: urlPath, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

test("PWA manifest, icons, mobile viewport metadata, and responsive CSS are valid", () => {
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const css = readFileSync(path.join(ROOT, "public", "styles.css"), "utf8");
  const manifestRaw = readFileSync(path.join(ROOT, "public", "manifest.webmanifest"), "utf8");
  const manifest = JSON.parse(manifestRaw) as {
    name?: string;
    short_name?: string;
    start_url?: string;
    display?: string;
    background_color?: string;
    theme_color?: string;
    icons?: Array<{ src: string; sizes?: string; type?: string }>;
  };

  assert.ok(manifest.name);
  assert.ok(manifest.short_name);
  assert.equal(manifest.start_url, "/");
  assert.equal(manifest.display, "standalone");
  assert.match(manifest.theme_color ?? "", /^#[0-9a-fA-F]{6}$/);
  assert.match(manifest.background_color ?? "", /^#[0-9a-fA-F]{6}$/);
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
  for (const icon of manifest.icons) {
    assert.ok(icon.src.startsWith("/"));
    assert.ok(existsSync(path.join(ROOT, "public", icon.src.slice(1))), `Missing icon ${icon.src}`);
  }

  assert.match(
    html,
    /<meta\s+name="viewport"\s+content="width=device-width,\s*initial-scale=1[^"]*viewport-fit=cover"/,
  );
  assert.match(html, /<meta\s+name="theme-color"/);
  assert.match(html, /<meta\s+name="apple-mobile-web-app-capable"\s+content="yes"/);
  assert.match(html, /<link\s+rel="manifest"\s+href="\/manifest\.webmanifest"/);
  assert.match(html, /<link\s+rel="apple-touch-icon"/);
  assert.equal(/\sstyle=/.test(html), false);

  assert.match(html, /id="server-settings-btn"[^>]*hidden/);
  assert.match(html, /id="server-panel"[^>]*hidden/);
  assert.match(html, /id="server-form"/);
  assert.match(html, /name="serverUrl"/);

  assert.match(css, /overflow-x:\s*clip/);
  assert.match(css, /\.table-wrap/);
  assert.match(css, /@media\s*\(max-width:\s*720px\)/);
  assert.match(css, /@media\s*\(max-width:\s*600px\)/);
  assert.match(css, /env\(safe-area-inset-/);
});

type ClientRequest = { url: string; options: RequestInit };

function loadClient(
  storage: Map<string, string>,
  native: boolean,
  respond: (url: string) => Promise<unknown> = async () => ({ ok: true }),
) {
  const source = readFileSync(path.join(ROOT, "public", "app.js"), "utf8");
  assert.equal(source.includes("innerHTML"), false);
  const serverButton = { hidden: true, classList: { toggle() {} } };
  const serverPanel = { hidden: true };
  const serverForm = { serverUrl: { value: "" } };
  const elements = new Map<string, object>([
    ["#server-settings-btn", serverButton],
    ["#server-panel", serverPanel],
    ["#server-form", serverForm],
    ["#server-status", {}],
    ["#server-save", {}],
    ["#server-reset", {}],
    ["#auth-form", { username: { value: "tester" }, password: { value: "test-password" } }],
    ["#auth-submit", {}],
    ["#auth-error", {}],
  ]);
  const requests: ClientRequest[] = [];
  let reloads = 0;
  const visits: string[] = [];
  const context = vm.createContext({
    URL,
    window: {
      Capacitor: { isNativePlatform: () => native },
      location: {
        protocol: "http:",
        reload: () => reloads++,
        assign: (url: string) => visits.push(url),
      },
    },
    document: { querySelector: (selector: string) => elements.get(selector) },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
    fetch: async (url: string, options: RequestInit) => {
      requests.push({ url, options });
      const answer = await respond(url);
      return answer instanceof Response ? answer : Response.json(answer);
    },
  });
  // Exercise the shipped request and form handlers without mounting the dashboard.
  vm.runInContext(source.slice(0, source.lastIndexOf("start().catch")), context);
  vm.runInContext("loadInitialView = async () => {}; syncServerUi();", context);
  const client = context as {
    normalizeServerUrl: (raw: string) => string;
    isNativeShell: () => boolean;
    resolveApiUrl: (path: string) => string;
    api: (method: string, path: string) => Promise<unknown>;
    initializeSession: () => Promise<void>;
    signOutUser: () => Promise<void>;
    submitAuth: (event: { preventDefault(): void }) => Promise<void>;
    saveServerConfig: (event: { preventDefault(): void }) => Promise<void>;
    toggleServerPanel: (open: boolean) => void;
  };
  return {
    client,
    requests,
    visits,
    serverButton,
    serverPanel,
    serverForm,
    reloads: () => reloads,
  };
}

test("app.js preserves same-origin browser defaults and supports a configured native server", async () => {
  const storage = new Map([["fdc_server_url", "http://192.168.1.50:4317/"]]);
  const browser = loadClient(storage, false);
  assert.equal(browser.client.isNativeShell(), false);
  assert.equal(browser.client.resolveApiUrl("/api/state"), "/api/state");
  browser.client.toggleServerPanel(true);
  assert.equal(browser.serverButton.hidden, true);
  assert.equal(browser.serverPanel.hidden, true);
  await browser.client.api("GET", "/api/state");
  assert.equal(browser.requests[0]?.url, "/api/state");
  assert.equal(new Headers(browser.requests[0]?.options.headers).has("authorization"), false);
  assert.equal(browser.requests[0]?.options.credentials ?? "same-origin", "same-origin");

  const native = loadClient(storage, true);
  assert.equal(native.client.isNativeShell(), true);
  native.client.toggleServerPanel(true);
  assert.equal(native.serverButton.hidden, false);
  assert.equal(native.serverPanel.hidden, false);
  assert.equal(native.client.resolveApiUrl("/api/state"), "http://192.168.1.50:4317/api/state");
  const { normalizeServerUrl } = native.client;
  assert.equal(normalizeServerUrl("  http://192.168.1.50:4317///  "), "http://192.168.1.50:4317");
  assert.equal(
    normalizeServerUrl("https://coach.example.com/app/"),
    "https://coach.example.com/app",
  );
  assert.equal(normalizeServerUrl("   "), "");
  assert.throws(() => normalizeServerUrl("not-a-url"), /http:\/\/ or https:\/\//);
  assert.throws(() => normalizeServerUrl("ftp://example.com"), /http:\/\/ or https:\/\//);
});

test("behind Cloudflare Access, the page signs out there and explains an expired sign-in", async () => {
  let expired = false;
  const page = loadClient(new Map(), false, async (url) => {
    if (expired) return new Response("", { status: 401 });
    if (url !== "/api/auth/session") return { ok: true };
    const user = { id: "1", username: "sam@example.com" };
    return { authenticated: true, user, logoutUrl: "/cdn-cgi/access/logout" };
  });
  await page.client.initializeSession();
  // Access answers an expired fetch with 401, not a redirect, only when it sees this header.
  const headers = new Headers(page.requests[0]?.options.headers);
  assert.equal(headers.get("x-requested-with"), "XMLHttpRequest");

  expired = true;
  await assert.rejects(page.client.api("PUT", "/api/profile"), /sign-in has expired/);
  assert.equal(page.reloads(), 0, "a half-filled form must survive");

  await page.client.signOutUser();
  assert.deepEqual(page.visits, ["/cdn-cgi/access/logout"]);

  // The phone app's cross-origin requests must not need a header the server's CORS rules refuse.
  const native = loadClient(new Map([["fdc_server_url", "http://192.168.1.50:4317"]]), true);
  await native.client.api("GET", "/api/state");
  assert.equal(new Headers(native.requests[0]?.options.headers).has("x-requested-with"), false);
});

test("a sign-in completing after a server switch keeps each server's credential separate", async () => {
  const serverA = "http://coach.local:4317";
  const serverB = "http://coach.local:4318";
  const storage = new Map([
    ["fdc_server_url", serverA],
    ["fdc_session_token", "legacy-token"],
  ]);
  const loginA = Promise.withResolvers<{ token: string }>();
  const pageA = loadClient(storage, true, async (url) =>
    url === serverA + "/api/auth/login" ? loginA.promise : { ok: true },
  );
  const submit = { preventDefault() {} };
  const pending = pageA.client.submitAuth(submit);
  pageA.serverForm.serverUrl.value = serverB;
  await pageA.client.saveServerConfig(submit);
  assert.equal(pageA.reloads(), 1);
  assert.equal(pageA.requests[1]?.url, serverB + "/api/health");
  assert.equal(pageA.requests[1]?.options.credentials, "omit");
  assert.equal(new Headers(pageA.requests[1]?.options.headers).has("authorization"), false);

  const pageB = loadClient(storage, true, async () => ({ token: "token-b" }));
  await pageB.client.submitAuth(submit);
  assert.equal(pageB.requests[0]?.url, serverB + "/api/auth/login");
  assert.equal(new Headers(pageB.requests[0]?.options.headers).has("authorization"), false);
  loginA.resolve({ token: "token-a" });
  await pending;

  for (const [page, server, token] of [
    [pageA, serverA, "token-a"],
    [pageB, serverB, "token-b"],
  ] as const) {
    await page.client.api("GET", "/api/state");
    const request = page.requests.at(-1)!;
    assert.equal(request.url, server + "/api/state");
    assert.equal(new Headers(request.options.headers).get("authorization"), `Bearer ${token}`);
    assert.equal(request.options.credentials, "omit");
  }
});

test("Capacitor config, native projects, and web bundle sync script are valid", async () => {
  const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    scripts?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  for (const dep of ["@capacitor/core", "@capacitor/cli", "@capacitor/android", "@capacitor/ios"]) {
    assert.ok(pkg.devDependencies?.[dep], `Missing Capacitor devDependency ${dep}`);
  }
  assert.ok(pkg.scripts?.["mobile:sync"], "Missing mobile:sync script in package.json");

  const capConfig = JSON.parse(readFileSync(path.join(ROOT, "capacitor.config.json"), "utf8")) as {
    appId?: string;
    appName?: string;
    webDir?: string;
  };
  assert.ok(capConfig.appId && /^[a-z0-9.]+$/i.test(capConfig.appId));
  assert.ok(capConfig.appName);
  assert.equal(capConfig.webDir, "public");

  // Android and iOS project files exist for local sideloading
  assert.ok(existsSync(path.join(ROOT, "android", "app", "build.gradle")));
  assert.ok(existsSync(path.join(ROOT, "android", "app", "src", "main", "AndroidManifest.xml")));
  assert.ok(existsSync(path.join(ROOT, "android", "gradlew")));
  assert.ok(existsSync(path.join(ROOT, "ios", "App", "App.xcodeproj", "project.pbxproj")));
  assert.ok(existsSync(path.join(ROOT, "ios", "App", "App", "Info.plist")));
  assert.ok(existsSync(path.join(ROOT, "ios", "App", "CapApp-SPM", "Package.swift")));

  const iosPlist = readFileSync(path.join(ROOT, "ios", "App", "App", "Info.plist"), "utf8");
  assert.match(iosPlist, /NSAppTransportSecurity/);

  if (process.platform !== "win32") accessSync(path.join(ROOT, "android/gradlew"), constants.X_OK);
  const gradle = readFileSync(path.join(ROOT, "android/app/build.gradle"), "utf8");
  assert.equal(gradle.match(/applicationId\s+"([^"]+)"/)?.[1], capConfig.appId);
  const androidTest = readFileSync(
    path.join(
      ROOT,
      "android/app/src/androidTest/java/com/getcapacitor/myapp/ExampleInstrumentedTest.java",
    ),
    "utf8",
  );
  assert.equal(
    androidTest.match(/assertEquals\("([^"]+)",\s*appContext\.getPackageName\(\)/)?.[1],
    capConfig.appId,
  );

  // Running the web bundle sync script populates both native public asset directories
  if (process.platform === "win32") {
    await execFileAsync("cmd.exe", ["/c", "npm", "run", "mobile:sync"], { cwd: ROOT });
  } else {
    await execFileAsync("npm", ["run", "mobile:sync"], { cwd: ROOT });
  }

  for (const asset of [
    "index.html",
    "styles.css",
    "app.js",
    "manifest.webmanifest",
    "icon.svg",
    "icon-192.png",
    "icon-512.png",
    "fonts/archivo-latin.woff2",
  ]) {
    assert.ok(
      existsSync(path.join(ROOT, "android", "app", "src", "main", "assets", "public", asset)),
      `Android synced web bundle missing ${asset}`,
    );
    assert.ok(
      existsSync(path.join(ROOT, "ios", "App", "App", "public", asset)),
      `iOS synced web bundle missing ${asset}`,
    );
  }
});

test("server serves manifest/icons and handles Capacitor mobile-origin CORS and Bearer auth", async () => {
  assert.deepEqual(parseAllowedOrigins(undefined), [...DEFAULT_MOBILE_ORIGINS]);
  assert.deepEqual(parseAllowedOrigins("none"), []);
  const customOrigins = parseAllowedOrigins("https://mobile.example.com/");
  assert.ok(customOrigins.includes("https://mobile.example.com"));
  assert.ok(customOrigins.includes("capacitor://localhost"));

  assert.equal(isAllowedRequest("192.168.1.50:4317", "capacitor://localhost", true), true);
  assert.equal(isAllowedRequest("192.168.1.50:4317", "https://localhost", true), true);
  assert.equal(isAllowedRequest("192.168.1.50:4317", "http://localhost", true), true);
  assert.equal(isAllowedRequest("192.168.1.50:4317", "https://evil.example", true), false);

  const auth = new AuthStore(":memory:");
  const { asker } = scriptedAsker((agent) => (agent === "exercise" ? WORKOUT : meals(2200, 140)));
  const server = createServer({
    app: { status: async () => [] },
    auth,
    asker,
    host: "0.0.0.0",
    allowedOrigins: [...DEFAULT_MOBILE_ORIGINS, "https://app.capacitor.local"],
    publicDir: path.join(ROOT, "public"),
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const host = `192.168.1.50:${port}`;

  try {
    // Manifest & CSP header
    const manifestRes = await rawRequest(port, "GET", "/manifest.webmanifest", { host });
    assert.equal(manifestRes.status, 200);
    assert.match(String(manifestRes.headers["content-type"] ?? ""), /application\/manifest\+json/);
    assert.match(
      String(manifestRes.headers["content-security-policy"] ?? ""),
      /manifest-src 'self'/,
    );
    assert.equal(manifestRes.headers["access-control-allow-origin"], undefined);

    // Preflight OPTIONS from Capacitor iOS origin
    const preflight = await rawRequest(port, "OPTIONS", "/api/auth/login", {
      host,
      origin: "capacitor://localhost",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type, authorization",
    });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers["access-control-allow-origin"], "capacitor://localhost");
    assert.equal(preflight.headers["access-control-allow-credentials"], "true");
    assert.match(String(preflight.headers["access-control-allow-methods"] ?? ""), /PUT/);
    assert.match(String(preflight.headers["access-control-allow-headers"] ?? ""), /Authorization/i);

    // Same-host, different-scheme Capacitor origins still receive CORS headers
    const sameHostCapacitor = await rawRequest(port, "GET", "/api/health", {
      host: "localhost",
      origin: "capacitor://localhost",
    });
    assert.equal(sameHostCapacitor.status, 200);
    assert.equal(sameHostCapacitor.headers["access-control-allow-origin"], "capacitor://localhost");
    assert.equal(sameHostCapacitor.headers["access-control-allow-credentials"], "true");

    const sameHostHttps = await rawRequest(port, "OPTIONS", "/api/state", {
      host: "localhost",
      origin: "https://localhost",
      "access-control-request-method": "GET",
      "access-control-request-headers": "authorization",
    });
    assert.equal(sameHostHttps.status, 204);
    assert.equal(sameHostHttps.headers["access-control-allow-origin"], "https://localhost");
    assert.match(String(sameHostHttps.headers["access-control-allow-headers"]), /Authorization/i);

    const trueSameOrigin = await rawRequest(port, "GET", "/api/health", {
      host: "localhost:80",
      origin: "http://localhost",
    });
    assert.equal(trueSameOrigin.status, 200);
    assert.equal(trueSameOrigin.headers["access-control-allow-origin"], undefined);

    const proxiedHttpsCrossScheme = await rawRequest(port, "GET", "/api/health", {
      host: "localhost",
      origin: "http://localhost",
      "x-forwarded-proto": "https",
    });
    assert.equal(proxiedHttpsCrossScheme.status, 200);
    assert.equal(
      proxiedHttpsCrossScheme.headers["access-control-allow-origin"],
      "http://localhost",
    );

    // Unconfigured cross-origin rejected with 403 and no CORS header
    const rejected = await rawRequest(port, "GET", "/api/health", {
      host,
      origin: "https://untrusted.example",
    });
    assert.equal(rejected.status, 403);
    assert.equal(rejected.headers["access-control-allow-origin"], undefined);
    const unlistedScheme = await rawRequest(port, "GET", "/api/health", {
      host,
      origin: `https://${host}`,
    });
    assert.equal(unlistedScheme.status, 403);
    assert.equal(unlistedScheme.headers["access-control-allow-origin"], undefined);

    // 401 still carries CORS headers for configured Capacitor origin so WebView can read it
    const unauth = await rawRequest(port, "GET", "/api/state", {
      host,
      origin: "https://localhost",
    });
    assert.equal(unauth.status, 401);
    assert.equal(unauth.headers["access-control-allow-origin"], "https://localhost");

    // Register via Capacitor origin and authenticate with returned Bearer token
    const reg = await rawRequest(
      port,
      "POST",
      "/api/auth/register",
      {
        host,
        origin: "https://app.capacitor.local",
        "content-type": "application/json",
      },
      JSON.stringify({ username: "mobileuser", password: "mobile-password-123" }),
    );
    assert.equal(reg.status, 201);
    assert.equal(reg.headers["access-control-allow-origin"], "https://app.capacitor.local");
    const regBody = JSON.parse(reg.body) as { authenticated: boolean; token?: string };
    assert.equal(regBody.authenticated, true);
    assert.ok(regBody.token && regBody.token.length >= 32);

    const stateRes = await rawRequest(port, "GET", "/api/state", {
      host,
      origin: "http://localhost",
      authorization: `Bearer ${regBody.token}`,
    });
    assert.equal(stateRes.status, 200);
    assert.equal(stateRes.headers["access-control-allow-origin"], "http://localhost");
    const stateJson = JSON.parse(stateRes.body) as { user?: { username: string } };
    assert.equal(stateJson.user?.username, "mobileuser");

    // Logout invalidates the Bearer token
    const logoutRes = await rawRequest(port, "POST", "/api/auth/logout", {
      host,
      origin: "capacitor://localhost",
      authorization: `Bearer ${regBody.token}`,
    });
    assert.equal(logoutRes.status, 200);

    const afterLogout = await rawRequest(port, "GET", "/api/state", {
      host,
      origin: "capacitor://localhost",
      authorization: `Bearer ${regBody.token}`,
    });
    assert.equal(afterLogout.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("the footer links to the bug report form in a new tab", () => {
  const html = readFileSync(path.join(ROOT, "public", "index.html"), "utf8");
  const footer = html.match(/<footer[\s\S]*?<\/footer>/)?.[0] ?? "";
  const link = footer.match(/<a\s[^>]*>\s*Report a bug\s*<\/a\s*>/)?.[0];
  assert.ok(link, "footer has a Report a bug link");
  assert.ok(link.includes('href="https://apps.griffinmunhall.com/report?app=fitness-diet-coach"'));
  assert.ok(link.includes('target="_blank"'));
  assert.ok(link.includes('rel="noopener"'));
});
