import http from "node:http";
import type { AddressInfo } from "node:net";
import type { ProfileKey } from "../src/ai-profiles.ts";

export const PROFILE_TOKEN = "coach.fake-service-token";

/** Made-up keys in the shape the real ones have, built so that secret scanners ignore them. */
export const anthropicKey = (who: string) => `sk-ant-${`${who}-fake-`.repeat(4)}`;
export const geminiKey = (who: string) => `AIza${`${who}-fake-`.repeat(6)}`.slice(0, 60);
export const openaiKey = (who: string) => `sk-${`${who}-fake-`.repeat(4)}`;
export const openrouterKey = (who: string) => `sk-or-${`${who}-fake-`.repeat(4)}`;
export const copilotToken = (who: string) => `gho_${`${who}_fake_`.repeat(4)}`;
/** A token for the owner's plans, as ai-profiles makes one: plans.<base64url>.<64 hex>. */
export const plansToken = (who: string) =>
  `plans.${Buffer.from(`{"e":"${who}@example.com"}`).toString("base64url")}.${"ab".repeat(32)}`;

const PROVIDERS: Record<string, string> = {
  ANTHROPIC_API_KEY: "anthropic",
  GEMINI_API_KEY: "gemini",
  OPENAI_API_KEY: "openai",
  OPENROUTER_API_KEY: "openrouter",
  COPILOT_GITHUB_TOKEN: "copilot",
  AI_PLANS_KEY: "plans",
};

export interface SeenRequest {
  method?: string;
  url?: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Stands in for the ai-profiles service: POST /v1/ai, answering from `people` by email. */
export async function fakeProfileService() {
  const people = new Map<string, ProfileKey[]>();
  const requests: SeenRequest[] = [];
  const service = {
    people,
    requests,
    url: "",
    /** Answers instead of a profile, to play an outage or a broken service. */
    broken: null as ((res: http.ServerResponse) => void) | null,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      if (service.broken) return service.broken(res);
      const known = req.method === "POST" && req.url === "/v1/ai";
      if (!known || req.headers.authorization !== `Bearer ${PROFILE_TOKEN}`) {
        return res.writeHead(401).end("{}");
      }
      const keys = people.get((JSON.parse(body) as { email: string }).email) ?? [];
      const connections = keys.map(({ env, key }) => ({ provider: PROVIDERS[env], env, key }));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ version: 1, connections, preferred: connections[0]?.provider ?? null }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  service.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return service;
}

/** Answers every request with a status, as a failing service would. */
export const failing = (status: number) => (res: http.ServerResponse) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: { message: "Saved AI profiles can't be reached right now." } }));
};
