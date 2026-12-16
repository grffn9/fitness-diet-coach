import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const REPO_ROOT = path.resolve(import.meta.dirname, "..");

export async function createTempDir(prefix = "fdc-acceptance-"): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), prefix));
}

export async function removeTempDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true });
}

export async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Could not determine free port")));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export interface RecordedModelRequest {
  url: string;
  body: Record<string, unknown>;
}

export interface FakeModelServer {
  baseUrl: string;
  requests: RecordedModelRequest[];
  close: () => Promise<void>;
}

export async function startFakeModelServer(
  responder: (req: RecordedModelRequest, index: number) => string | Record<string, unknown>,
): Promise<FakeModelServer> {
  const requests: RecordedModelRequest[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req as AsyncIterable<Buffer>) {
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString("utf8");
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      parsed = { raw };
    }
    const record: RecordedModelRequest = { url: req.url ?? "/", body: parsed };
    const idx = requests.push(record) - 1;
    const reply = responder(record, idx);
    const content = typeof reply === "string" ? reply : JSON.stringify(reply);

    if (parsed.stream) {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      const chunkPayload = JSON.stringify({
        id: `chatcmpl-${idx}`,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }],
      });
      const endPayload = JSON.stringify({
        id: `chatcmpl-${idx}`,
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      });
      res.write(`data: ${chunkPayload}\n\n`);
      res.write(`data: ${endPayload}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: `chatcmpl-${idx}`,
        object: "chat.completion",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      }),
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const addr = server.address() as net.AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export async function writeTestConnections(
  dir: string,
  baseUrl: string,
  mode: "openai" | "cli-only" = "openai",
): Promise<string> {
  const file = path.join(dir, "connections.yaml");
  const yaml =
    mode === "cli-only"
      ? [
          "accounts:",
          "  claude:",
          "    label: Claude CLI",
          "    kind: subscription",
          "backends:",
          "  - id: claude-cli-only",
          "    label: Claude CLI Only",
          "    account: claude",
          "    adapter: claude-cli",
          "    model: claude-opus-5-5",
          "",
        ].join("\n")
      : [
          "accounts:",
          "  test-openai:",
          "    label: Test OpenAI",
          "    kind: api",
          "backends:",
          "  - id: test-openai-model",
          "    label: Test OpenAI Model",
          "    account: test-openai",
          "    adapter: openai",
          `    baseUrl: ${baseUrl}`,
          "    apiKeyEnv: TEST_OPENAI_KEY",
          "    model: test-model",
          "",
        ].join("\n");
  await fs.writeFile(file, yaml, "utf8");
  return file;
}

export interface RunningCoachServer {
  baseUrl: string;
  port: number;
  proc: ChildProcess;
  logs: string[];
  close: () => Promise<void>;
}

export async function startCoachServer(options: {
  dataDir: string;
  configFile: string;
  env?: Record<string, string>;
}): Promise<RunningCoachServer> {
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs: string[] = [];

  const proc = spawn(
    process.execPath,
    [path.join(REPO_ROOT, "src", "main.ts"), "serve", "--port", String(port)],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        APP_DATA_DIR: options.dataDir,
        APP_CONFIG: options.configFile,
        TEST_OPENAI_KEY: "test-key",
        ...options.env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  proc.stdout?.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));
  proc.stderr?.on("data", (chunk: Buffer) => logs.push(chunk.toString("utf8")));

  const deadline = Date.now() + 15_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Coach server exited early (${proc.exitCode}):\n${logs.join("")}`);
    }
    try {
      const res = await fetch(`${baseUrl}/`);
      if (res.status > 0) {
        ready = true;
        break;
      }
    } catch {
      // Server still starting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!ready) {
    proc.kill();
    throw new Error(`Coach server timed out on ${baseUrl}:\n${logs.join("")}`);
  }

  return {
    baseUrl,
    port,
    proc,
    logs,
    close: async () => {
      if (proc.exitCode === null) {
        proc.kill();
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 3000);
          proc.once("exit", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    },
  };
}

export class SessionClient {
  readonly baseUrl: string;
  private cookies = new Map<string, string>();

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl;
  }

  private cookieHeader(): string {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
  }

  private captureCookies(res: Response): void {
    const getSetCookie = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
    const rawCookies = getSetCookie ? getSetCookie.call(res.headers) : [];
    for (const line of rawCookies) {
      const first = line.split(";")[0] ?? "";
      const eq = first.indexOf("=");
      if (eq > 0) {
        const name = first.slice(0, eq).trim();
        const val = first.slice(eq + 1).trim();
        if (val === "" || /max-age=0/i.test(line)) {
          this.cookies.delete(name);
        } else {
          this.cookies.set(name, val);
        }
      }
    }
  }

  async request(
    method: string,
    urlPath: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<Response> {
    const headers: Record<string, string> = { ...extraHeaders };
    const cookie = this.cookieHeader();
    if (cookie) headers.cookie = cookie;
    if (body !== undefined && !headers["content-type"]) {
      headers["content-type"] = "application/json";
    }
    const res = await fetch(`${this.baseUrl}${urlPath}`, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    this.captureCookies(res);
    return res;
  }

  async json<T = unknown>(
    method: string,
    urlPath: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    const res = await this.request(method, urlPath, body);
    let data: T;
    try {
      data = (await res.json()) as T;
    } catch {
      data = null as T;
    }
    return { status: res.status, data };
  }
}

/** Try standard REST auth paths so acceptance tests don't depend on internal route naming. */
export async function postFirstAvailable(
  client: SessionClient,
  paths: string[],
  body: Record<string, unknown>,
): Promise<{ path: string; status: number; data: unknown } | null> {
  for (const p of paths) {
    const res = await client.json("POST", p, body);
    if (res.status !== 404) {
      return { path: p, status: res.status, data: res.data };
    }
  }
  return null;
}

export async function registerAndSignIn(
  client: SessionClient,
  username: string,
  password: string,
): Promise<void> {
  const reg = await postFirstAvailable(
    client,
    ["/api/auth/register", "/api/register", "/api/users/register", "/api/signup"],
    { username, password },
  );
  if (!reg || reg.status < 200 || reg.status >= 300) {
    throw new Error(
      `Registration failed for ${username}: ${reg ? `${reg.path} -> ${reg.status}` : "no auth register endpoint found"}`,
    );
  }
  // If registration didn't set a session cookie, sign in explicitly.
  const state = await client.json<{ authenticated?: boolean }>("GET", "/api/state");
  if (state.status === 401 || state.status === 403 || state.data?.authenticated === false) {
    const login = await postFirstAvailable(
      client,
      ["/api/auth/login", "/api/login", "/api/auth/signin", "/api/signin"],
      { username, password },
    );
    if (!login || login.status < 200 || login.status >= 300) {
      throw new Error(
        `Sign-in failed for ${username}: ${login ? `${login.path} -> ${login.status}` : "no auth login endpoint found"}`,
      );
    }
  }
}

export async function signOut(client: SessionClient): Promise<void> {
  const res = await postFirstAvailable(
    client,
    ["/api/auth/logout", "/api/logout", "/api/auth/signout", "/api/signout"],
    {},
  );
  if (!res || res.status < 200 || res.status >= 300) {
    throw new Error(
      `Sign-out failed: ${res ? `${res.path} -> ${res.status}` : "no auth logout endpoint found"}`,
    );
  }
}
