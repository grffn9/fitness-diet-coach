import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, test } from "node:test";
import { promisify } from "node:util";
import {
  createTempDir,
  getFreePort,
  registerAndSignIn,
  removeTempDir,
  REPO_ROOT,
  SessionClient,
} from "./helpers.ts";

const execFileAsync = promisify(execFile);

async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function findFiles(dir: string, predicate: (name: string) => boolean): Promise<string[]> {
  if (!(await exists(dir))) return [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      results.push(...(await findFiles(full, predicate)));
    } else if (predicate(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe("Docker container, mobile PWA, Capacitor sideloading, and CLI smoke", () => {
  const cleanups: (() => Promise<void>)[] = [];

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  test("Dockerfile and docker-compose.yml exist and configure APP_DATA_DIR persistence and healthcheck", async () => {
    const dockerfilePath = path.join(REPO_ROOT, "Dockerfile");
    const composePath = path.join(REPO_ROOT, "docker-compose.yml");

    assert.ok(await exists(dockerfilePath), "Dockerfile must exist");
    assert.ok(await exists(composePath), "docker-compose.yml must exist");

    const dockerfile = await fs.readFile(dockerfilePath, "utf8");
    const compose = await fs.readFile(composePath, "utf8");

    assert.match(dockerfile, /HEALTHCHECK|health/i, "Dockerfile should define a healthcheck");
    assert.match(compose, /APP_DATA_DIR/i, "docker-compose.yml should configure APP_DATA_DIR");
    assert.match(compose, /volumes:/i, "docker-compose.yml should persist data via volumes");

    // If Docker daemon is running, verify full container build, health, multi-user UI, and persistence
    let dockerReady: boolean;
    try {
      await execFileAsync("docker", ["info"], { timeout: 5000 });
      dockerReady = true;
    } catch {
      dockerReady = false;
    }

    if (dockerReady) {
      const tag = `fdc-acceptance-${Date.now()}`;
      const container1 = `${tag}-c1`;
      const container2 = `${tag}-c2`;
      const dataDir = await createTempDir("fdc-docker-data-");
      cleanups.push(() => removeTempDir(dataDir));

      await execFileAsync("docker", ["build", "-t", tag, "."], {
        cwd: REPO_ROOT,
        timeout: 180_000,
      });
      cleanups.push(async () => {
        await execFileAsync("docker", ["rmi", "-f", tag]).catch(() => {});
      });

      const port1 = await getFreePort();
      await execFileAsync(
        "docker",
        [
          "run",
          "-d",
          "--name",
          container1,
          "-p",
          `${port1}:4317`,
          "-e",
          "APP_DATA_DIR=/data",
          "-v",
          `${dataDir}:/data`,
          tag,
        ],
        { cwd: REPO_ROOT },
      );
      cleanups.push(async () => {
        await execFileAsync("docker", ["rm", "-f", container1]).catch(() => {});
      });

      const base1 = `http://127.0.0.1:${port1}`;
      const deadline = Date.now() + 20_000;
      let up = false;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(`${base1}/`);
          if (r.status === 200) {
            up = true;
            break;
          }
        } catch {
          // starting
        }
        await new Promise((r) => setTimeout(r, 300));
      }
      assert.ok(up, "Containerized app should serve UI");

      const user = new SessionClient(base1);
      await registerAndSignIn(user, "dockeruser", "docker-pass-1234");
      await execFileAsync("docker", ["rm", "-f", container1]);

      // Start a fresh container on the same APP_DATA_DIR volume and verify user persists
      const port2 = await getFreePort();
      await execFileAsync(
        "docker",
        [
          "run",
          "-d",
          "--name",
          container2,
          "-p",
          `${port2}:4317`,
          "-e",
          "APP_DATA_DIR=/data",
          "-v",
          `${dataDir}:/data`,
          tag,
        ],
        { cwd: REPO_ROOT },
      );
      cleanups.push(async () => {
        await execFileAsync("docker", ["rm", "-f", container2]).catch(() => {});
      });

      const base2 = `http://127.0.0.1:${port2}`;
      const deadline2 = Date.now() + 20_000;
      while (Date.now() < deadline2) {
        try {
          const r = await fetch(`${base2}/`);
          if (r.status === 200) break;
        } catch {
          // starting
        }
        await new Promise((r) => setTimeout(r, 300));
      }

      const returningUser = new SessionClient(base2);
      const login1 = await returningUser.json("POST", "/api/auth/login", {
        username: "dockeruser",
        password: "docker-pass-1234",
      });
      const loginStatus =
        login1.status === 404
          ? (
              await returningUser.json("POST", "/api/login", {
                username: "dockeruser",
                password: "docker-pass-1234",
              })
            ).status
          : login1.status;
      assert.equal(loginStatus, 200, "User account should persist across container restarts");
    }
  });

  test("public/ has a valid PWA manifest, mobile responsive CSS, and no innerHTML", async () => {
    const indexHtml = await fs.readFile(path.join(REPO_ROOT, "public", "index.html"), "utf8");
    assert.match(indexHtml, /<meta[^>]+name=["']viewport["']/i);
    assert.match(indexHtml, /rel=["']manifest["']/i, "index.html must link a PWA manifest");

    const manifestMatch = indexHtml.match(/href=["']\/?([^"']*manifest[^"']*)["']/i);
    assert.ok(manifestMatch && manifestMatch[1], "Manifest href must be present");
    const manifestPath = path.join(REPO_ROOT, "public", manifestMatch[1]);
    assert.ok(
      await exists(manifestPath),
      `Manifest file ${manifestMatch[1]} must exist in public/`,
    );

    const manifest = JSON.parse(await fs.readFile(manifestPath, "utf8")) as Record<string, unknown>;
    assert.ok(typeof manifest.name === "string" && manifest.name.length > 0);
    assert.ok(typeof manifest.start_url === "string");
    assert.ok(typeof manifest.display === "string");
    assert.ok(Array.isArray(manifest.icons) && manifest.icons.length > 0);

    const styles = await fs.readFile(path.join(REPO_ROOT, "public", "styles.css"), "utf8");
    assert.match(styles, /@media\s*\(/i, "styles.css should include responsive media queries");

    const appJs = await fs.readFile(path.join(REPO_ROOT, "public", "app.js"), "utf8");
    assert.doesNotMatch(appJs, /innerHTML/, "public/app.js must never use innerHTML");
  });

  test("Capacitor config, Android SDK project, and iOS Xcode project exist for sideloading", async () => {
    const capConfigs = ["capacitor.config.json", "capacitor.config.ts", "capacitor.config.mjs"];
    const hasCapConfig = (
      await Promise.all(capConfigs.map((f) => exists(path.join(REPO_ROOT, f))))
    ).some(Boolean);
    assert.ok(hasCapConfig, "Capacitor config file must exist");

    const androidGradle = await findFiles(path.join(REPO_ROOT, "android"), (n) =>
      /^build\.gradle(\.kts)?$/.test(n),
    );
    const androidManifest = await findFiles(
      path.join(REPO_ROOT, "android"),
      (n) => n === "AndroidManifest.xml",
    );
    assert.ok(androidGradle.length > 0, "android/ must contain Gradle build files");
    assert.ok(androidManifest.length > 0, "android/ must contain AndroidManifest.xml");

    const iosProj = await findFiles(path.join(REPO_ROOT, "ios"), (n) => n === "project.pbxproj");
    assert.ok(iosProj.length > 0, "ios/ must contain an Xcode project.pbxproj");
  });

  test("CLI status command continues to work", async () => {
    const { stdout } = await execFileAsync(
      process.execPath,
      [path.join(REPO_ROOT, "src", "main.ts"), "status"],
      { cwd: REPO_ROOT },
    );
    assert.ok(stdout.trim().length > 0, "status command should print account status");
  });
});
