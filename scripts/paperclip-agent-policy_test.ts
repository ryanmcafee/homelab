#!/usr/bin/env -S bun test
/**
 * Unit tests for charts/paperclip/files/paperclip-agent-policy.ts. The API side
 * is a real Bun.serve stand-in for Paperclip; nothing talks to a cluster.
 *
 *   bun test scripts/paperclip-agent-policy_test.ts
 */

import { afterAll, beforeAll, beforeEach, test } from "bun:test";
import {
  enforce,
  type PolicyConfig,
  parseAgents,
  plannedRuntimeConfig,
  readConfig,
} from "../charts/paperclip/files/paperclip-agent-policy.ts";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "./lib/assert.ts";

const ACTIVE = "11111111-1111-1111-1111-111111111111";
const ARCHIVED = "22222222-2222-2222-2222-222222222222";
const API_KEY = "test-board-key";

const COMPANIES = [
  { id: ACTIVE, name: "Acme", status: "active" },
  { id: ARCHIVED, name: "Old", status: "archived" },
];

function agent(id: string, runtimeConfig: unknown, status = "idle") {
  return { id, name: `agent ${id}`, status, runtimeConfig };
}

const AGENTS = [
  agent("a1", {
    heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 4 },
  }),
  agent("a2", { heartbeat: { maxConcurrentRuns: 1 } }),
  agent("a3", {}),
  agent("a4", { heartbeat: { maxConcurrentRuns: 20 } }, "terminated"),
  agent("a5", {
    aiConnection: { id: "c1" },
    heartbeat: { intervalSec: 300, maxConcurrentRuns: 20 },
  }),
];

let server: ReturnType<typeof Bun.serve>;
let patches: { path: string; body: unknown }[] = [];
let failPatchFor = "";
let patchAttempts = 0;
// GET path -> how the next N requests to it misbehave before it answers.
let flaky: Record<string, { mode: "slow" | "503"; remaining: number }> = {};
let getAttempts: Record<string, number> = {};

const TEST_TIMEOUT_MS = 100;

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.method === "GET") {
        getAttempts[url.pathname] = (getAttempts[url.pathname] ?? 0) + 1;
      }
      if (req.headers.get("authorization") !== `Bearer ${API_KEY}`) {
        return Response.json({ error: "Unauthorized" }, { status: 401 });
      }
      if (req.method === "PATCH") {
        patchAttempts++;
        if (url.pathname === `/api/agents/${failPatchFor}`) {
          return Response.json({ error: "Forbidden" }, { status: 403 });
        }
        patches.push({ path: url.pathname, body: await req.json() });
        return Response.json({});
      }
      const fault = flaky[url.pathname];
      if (fault !== undefined && fault.remaining > 0) {
        fault.remaining--;
        if (fault.mode === "503") {
          return Response.json({ error: "unavailable" }, { status: 503 });
        }
        await Bun.sleep(TEST_TIMEOUT_MS * 3);
      }
      const routes: Record<string, unknown> = {
        "/api/companies": COMPANIES,
        [`/api/companies/${ACTIVE}/agents`]: AGENTS,
      };
      const body = routes[url.pathname];
      return body === undefined
        ? Response.json({ error: "not found" }, { status: 404 })
        : Response.json(body);
    },
  });
});

afterAll(() => {
  server.stop(true);
});

beforeEach(() => {
  patches = [];
  failPatchFor = "";
  patchAttempts = 0;
  flaky = {};
  getAttempts = {};
});

function config(overrides: Partial<PolicyConfig> = {}): PolicyConfig {
  return {
    baseUrl: `http://localhost:${server.port}/api`,
    apiKey: API_KEY,
    maxConcurrentRuns: 1,
    requestTimeoutMs: 2000,
    maxRetries: 2,
    retryDelayMs: 10,
    dryRun: false,
    ...overrides,
  };
}

const quiet = () => {};

test("parseAgents rejects payloads that are not arrays of agents", () => {
  assertThrows(() => parseAgents({ agents: [] }), Error, "agents");
  assertThrows(() => parseAgents([{ id: 1 }]), Error, "agents");
});

test("plannedRuntimeConfig keeps every other key and only sets the cap", () => {
  assertEquals(
    plannedRuntimeConfig(
      {
        aiConnection: { id: "c1" },
        heartbeat: { intervalSec: 300, maxConcurrentRuns: 20 },
      },
      1,
    ),
    {
      aiConnection: { id: "c1" },
      heartbeat: { intervalSec: 300, maxConcurrentRuns: 1 },
    },
  );
  assertEquals(plannedRuntimeConfig(null, 1), {
    heartbeat: { maxConcurrentRuns: 1 },
  });
  assertEquals(
    plannedRuntimeConfig({ heartbeat: { maxConcurrentRuns: 1 } }, 1),
    null,
  );
});

test("enforce patches only live agents above or without the cap", async () => {
  const result = await enforce(config(), quiet);
  assertEquals(result, { checked: 4, updated: 3, failed: 0 });
  assertEquals(patches.map((p) => p.path).sort(), [
    "/api/agents/a1",
    "/api/agents/a3",
    "/api/agents/a5",
  ]);
  const a1 = patches.find((p) => p.path === "/api/agents/a1");
  assertEquals(a1?.body, {
    runtimeConfig: {
      heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 1 },
    },
  });
});

test("enforce in dry-run mode reports changes without patching", async () => {
  const lines: string[] = [];
  const result = await enforce(config({ dryRun: true }), (m) => lines.push(m));
  assertEquals(result.updated, 3);
  assertEquals(patches, []);
  assertStringIncludes(lines.join("\n"), "dry-run");
});

test("enforce counts a rejected patch and still updates the others", async () => {
  failPatchFor = "a3";
  const lines: string[] = [];
  const result = await enforce(config(), (m) => lines.push(m));
  assertEquals(result, { checked: 4, updated: 2, failed: 1 });
  assertStringIncludes(lines.join("\n"), "HTTP 403");
  // a1, a3 and a5 get one PATCH each; the rejected one is not retried.
  assertEquals(patchAttempts, 3);
});

test("enforce retries a timed-out GET and succeeds", async () => {
  flaky["/api/companies"] = { mode: "slow", remaining: 1 };
  const lines: string[] = [];
  const result = await enforce(
    config({ requestTimeoutMs: TEST_TIMEOUT_MS }),
    (m) => lines.push(m),
  );
  assertEquals(result, { checked: 4, updated: 3, failed: 0 });
  assertEquals(getAttempts["/api/companies"], 2);
  assertEquals(patches.length, 3);
  assertStringIncludes(lines.join("\n"), "GET /companies attempt 1/3 failed");
});

test("enforce retries a 503 GET", async () => {
  flaky[`/api/companies/${ACTIVE}/agents`] = { mode: "503", remaining: 2 };
  const result = await enforce(config(), quiet);
  assertEquals(result, { checked: 4, updated: 3, failed: 0 });
  assertEquals(getAttempts[`/api/companies/${ACTIVE}/agents`], 3);
});

test("enforce gives up after maxRetries", async () => {
  flaky["/api/companies"] = { mode: "503", remaining: 10 };
  await assertRejects(
    () => enforce(config({ maxRetries: 2 }), quiet),
    Error,
    "HTTP 503",
  );
  assertEquals(getAttempts["/api/companies"], 3);
  assertEquals(patches, []);
});

test("enforce gives up on a GET that keeps timing out", async () => {
  flaky["/api/companies"] = { mode: "slow", remaining: 10 };
  await assertRejects(
    () =>
      enforce(
        config({ requestTimeoutMs: TEST_TIMEOUT_MS, maxRetries: 1 }),
        quiet,
      ),
    Error,
  );
  assertEquals(getAttempts["/api/companies"], 2);
});

test("enforce does not retry when maxRetries is 0", async () => {
  flaky["/api/companies"] = { mode: "503", remaining: 1 };
  await assertRejects(
    () => enforce(config({ maxRetries: 0 }), quiet),
    Error,
    "HTTP 503",
  );
  assertEquals(getAttempts["/api/companies"], 1);
});

test("a 401 or 404 GET is not retried", async () => {
  await assertRejects(
    () => enforce(config({ apiKey: "wrong" }), quiet),
    Error,
    "HTTP 401",
  );
  assertEquals(getAttempts["/api/companies"], 1);
  await assertRejects(
    () =>
      enforce(
        config({ baseUrl: `http://localhost:${server.port}/nope` }),
        quiet,
      ),
    Error,
    "HTTP 404",
  );
  assertEquals(getAttempts["/nope/companies"], 1);
});

test("enforce fails fast without an API key or with a bad key", async () => {
  await assertRejects(
    () => enforce(config({ apiKey: "" }), quiet),
    Error,
    "PAPERCLIP_API_KEY",
  );
  await assertRejects(
    () => enforce(config({ apiKey: "wrong" }), quiet),
    Error,
    "HTTP 401",
  );
  assert(patches.length === 0);
});

test("readConfig applies defaults and validates the cap", () => {
  const cfg = readConfig({
    PAPERCLIP_API_URL: "http://paperclip:3100/api/",
    PAPERCLIP_API_KEY: "k",
  });
  assertEquals(cfg.baseUrl, "http://paperclip:3100/api");
  assertEquals(cfg.maxConcurrentRuns, 1);
  assertEquals(cfg.dryRun, false);
  assertEquals(cfg.requestTimeoutMs, 30000);
  assertEquals(cfg.maxRetries, 2);
  assertEquals(cfg.retryDelayMs, 1000);
  assertEquals(
    readConfig({ PAPERCLIP_API_URL: "http://x/api", REQUEST_RETRIES: "0" })
      .maxRetries,
    0,
  );
  for (const bad of ["-1", "1.5", "x", "11"]) {
    assertThrows(
      () =>
        readConfig({ PAPERCLIP_API_URL: "http://x/api", REQUEST_RETRIES: bad }),
      Error,
      "REQUEST_RETRIES",
    );
  }
  assertThrows(
    () =>
      readConfig({
        PAPERCLIP_API_URL: "http://x/api",
        REQUEST_TIMEOUT_MS: "0",
      }),
    Error,
    "REQUEST_TIMEOUT_MS",
  );
  assertEquals(
    readConfig({ PAPERCLIP_API_URL: "http://x/api", DRY_RUN: "true" }).dryRun,
    true,
  );
  assertThrows(
    () =>
      readConfig({
        PAPERCLIP_API_URL: "http://x/api",
        MAX_CONCURRENT_RUNS: "51",
      }),
    Error,
    "MAX_CONCURRENT_RUNS",
  );
  assertThrows(() => readConfig({}), Error, "PAPERCLIP_API_URL");
});
