#!/usr/bin/env -S bun test
/**
 * Unit tests for charts/nzbget-config/files/nzbget-janitor.ts. NZBGet's
 * JSON-RPC is an in-process fetch stand-in and the filesystem a fake Host;
 * nothing talks to a cluster.
 *
 *   bun test scripts/nzbget-janitor_test.ts
 */

import { test } from "bun:test";
import {
  assertInside,
  type DirEntry,
  decideResume,
  type Host,
  intermediateId,
  type JanitorConfig,
  type LogEntry,
  lowDiskPause,
  main,
  parseNzbgetConf,
  planCleanup,
  type ResumeState,
  readJanitorConfig,
  run,
} from "../charts/nzbget-config/files/nzbget-janitor.ts";
import { assert, assertEquals, assertThrows } from "./lib/assert.ts";

const GIB = 1024 ** 3;
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 7, 12);

const lowDisk = (id: number): LogEntry => ({
  id,
  kind: "WARNING",
  time: 1000 + id,
  text: "Low disk space on /downloads/intermediate. Pausing download",
});
const info = (id: number, text: string): LogEntry => ({
  id,
  kind: "INFO",
  time: 1000 + id,
  text,
});

test("parseNzbgetConf reads Key=value lines and skips comments", () => {
  const conf = parseNzbgetConf(
    "# ControlUsername=commented\nControlUsername=nzbget\n\nControlPassword = a=b \nbroken\n",
  );
  assertEquals(conf.get("ControlUsername"), "nzbget");
  assertEquals(conf.get("ControlPassword"), "a=b");
  assertEquals(conf.has("broken"), false);
});

test("readJanitorConfig reads credentials from nzbget.conf and applies defaults", () => {
  const config = readJanitorConfig(
    [],
    { NZBGET_URL: "http://nzbget:10057/" },
    (path) => {
      assertEquals(path, "/nzbget-config/nzbget.conf");
      return "ControlUsername=nzbget\nControlPassword=secret\n";
    },
  );
  assert(config !== "help");
  assertEquals(config, {
    url: "http://nzbget:10057",
    username: "nzbget",
    password: "secret",
    downloadsPath: "/downloads",
    interDir: "",
    graceMs: 6 * HOUR,
    resumeFreeBytes: 50 * GIB,
    logEntries: 1000,
    stateFile: "/downloads/.nzbget-janitor.json",
    dryRun: false,
  });
});

test("readJanitorConfig prefers env credentials and honours flags", () => {
  const config = readJanitorConfig(
    ["--url", "http://other:1", "--dry-run"],
    {
      NZBGET_URL: "http://nzbget:10057",
      NZBGET_USERNAME: "u",
      NZBGET_PASSWORD: "p",
      GRACE_HOURS: "0.5",
      RESUME_FREE_GB: "10",
    },
    () => {
      throw new Error("must not read nzbget.conf");
    },
  );
  assert(config !== "help");
  assertEquals(config.url, "http://other:1");
  assertEquals(config.dryRun, true);
  assertEquals(config.graceMs, 0.5 * HOUR);
  assertEquals(config.resumeFreeBytes, 10 * GIB);
});

test("readJanitorConfig rejects bad input and answers --help", () => {
  assertEquals(
    readJanitorConfig(["--help"], {}, () => ""),
    "help",
  );
  assertThrows(() => readJanitorConfig([], {}, () => ""), Error, "NZBGET_URL");
  assertThrows(
    () => readJanitorConfig([], { NZBGET_URL: "http://x" }, () => "Foo=1"),
    Error,
    "no ControlUsername",
  );
  assertThrows(
    () =>
      readJanitorConfig(
        [],
        {
          NZBGET_URL: "http://x",
          NZBGET_USERNAME: "u",
          NZBGET_PASSWORD: "p",
          GRACE_HOURS: "-1",
        },
        () => "",
      ),
    Error,
    "GRACE_HOURS",
  );
  assertThrows(
    () => readJanitorConfig(["--bogus"], { NZBGET_URL: "http://x" }, () => ""),
    Error,
    "unknown",
  );
});

test("intermediateId parses the .#NZBID suffix only", () => {
  assertEquals(intermediateId("Some.Movie.2160p.#1234"), 1234);
  assertEquals(intermediateId("Some.Movie.#12.extra"), null);
  assertEquals(intermediateId("no-id"), null);
  assertEquals(intermediateId(".#"), null);
});

test("planCleanup removes only old directories whose NZBID is not queued", () => {
  const entries: DirEntry[] = [
    { name: "queued.#1", isDirectory: true, mtimeMs: NOW - 48 * HOUR },
    { name: "orphan.#2", isDirectory: true, mtimeMs: NOW - 7 * HOUR },
    { name: "fresh.#3", isDirectory: true, mtimeMs: NOW - HOUR },
    { name: "manual-folder", isDirectory: true, mtimeMs: NOW - 48 * HOUR },
    { name: "file.#4", isDirectory: false, mtimeMs: NOW - 48 * HOUR },
  ];
  const plan = planCleanup(entries, new Set([1]), NOW, 6 * HOUR);
  assertEquals(
    plan.remove.map((e) => e.name),
    ["orphan.#2"],
  );
  assertEquals(
    plan.queued.map((e) => e.name),
    ["queued.#1"],
  );
  assertEquals(
    plan.young.map((e) => e.name),
    ["fresh.#3"],
  );
  assertEquals(
    plan.foreign.map((e) => e.name),
    ["manual-folder", "file.#4"],
  );
});

test("lowDiskPause returns the warning when it is the newest pause event", () => {
  const entries = [info(1, "Adding collection x to queue"), lowDisk(2)];
  assertEquals(lowDiskPause(entries)?.id, 2);
  assertEquals(
    lowDiskPause([lowDisk(2), info(3, "Collection y removed from history")])
      ?.id,
    2,
  );
});

test("lowDiskPause respects a later scheduler, post-processing or console pause", () => {
  for (const text of [
    "Scheduler: pausing download",
    "Pausing download before post-processing",
    "Unpausing download",
    "Autoresume",
  ]) {
    assertEquals(lowDiskPause([lowDisk(2), info(3, text)]), null, text);
  }
  assertEquals(lowDiskPause([info(1, "Adding collection x to queue")]), null);
});

const decide = (overrides: Partial<Parameters<typeof decideResume>[0]>) =>
  decideResume({
    paused: true,
    warning: lowDisk(7),
    state: null,
    freeBytes: 80 * GIB,
    resumeFreeBytes: 50 * GIB,
    ...overrides,
  });

test("decideResume resumes a low-disk pause once enough space is free", () => {
  assertEquals(decide({}).resume, true);
  assertEquals(decide({ paused: false }).resume, false);
  assertEquals(decide({ warning: null }).resume, false);
  assertEquals(decide({ freeBytes: 49 * GIB }).resume, false);
});

test("decideResume leaves a pause alone after it already resumed that warning", () => {
  const warning = lowDisk(7);
  const handled: ResumeState = { logId: warning.id, logTime: warning.time };
  const result = decide({ warning, state: handled });
  assertEquals(result.resume, false);
  assert(result.reason.includes("paused again"));
  assertEquals(
    decide({ warning, state: { logId: 7, logTime: 1 } }).resume,
    true,
    "a restarted NZBGet reuses log ids",
  );
});

test("assertInside rejects an InterDir outside the downloads mount", () => {
  assertInside("/downloads/intermediate", "/downloads");
  assertThrows(() => assertInside("/downloads", "/downloads"), Error);
  assertThrows(() => assertInside("/data/intermediate", "/downloads"), Error);
  assertThrows(() => assertInside("intermediate", "/downloads"), Error);
});

interface FakeNzbget {
  fetcher: typeof fetch;
  calls: string[];
  auth: string[];
}

function fakeNzbget(results: Record<string, unknown>): FakeNzbget {
  const calls: string[] = [];
  const auth: string[] = [];
  const fetcher: typeof fetch = Object.assign(
    async (_input: string | URL | Request, init?: RequestInit) => {
      const body: unknown = JSON.parse(String(init?.body));
      const method =
        typeof body === "object" && body !== null && "method" in body
          ? String(body.method)
          : "";
      calls.push(method);
      auth.push(new Headers(init?.headers).get("Authorization") ?? "");
      if (!(method in results)) {
        return Response.json({ error: { message: `no ${method}` } });
      }
      return Response.json({ result: results[method] });
    },
    { preconnect: fetch.preconnect },
  );
  return { fetcher, calls, auth };
}

interface FakeHost extends Host {
  removed: string[];
  state: ResumeState | null;
}

function fakeHost(entries: DirEntry[], freeBytes: number): FakeHost {
  const host: FakeHost = {
    removed: [],
    state: null,
    now: () => NOW,
    list: () => entries,
    remove: (path) => {
      host.removed.push(path);
    },
    freeBytes: () => freeBytes,
    readState: () => host.state,
    writeState: (_path, state) => {
      host.state = state;
    },
  };
  return host;
}

const baseConfig: JanitorConfig = {
  url: "http://nzbget:10057",
  username: "nzbget",
  password: "secret",
  downloadsPath: "/downloads",
  interDir: "",
  graceMs: 6 * HOUR,
  resumeFreeBytes: 50 * GIB,
  logEntries: 1000,
  stateFile: "/downloads/.nzbget-janitor.json",
  dryRun: false,
};

const incident = (paused: boolean, log: LogEntry[]) => ({
  config: [{ Name: "InterDir", Value: "/downloads/intermediate" }],
  listgroups: [{ NZBID: 10 }],
  status: { DownloadPaused: paused },
  log: log.map((entry) => ({
    ID: entry.id,
    Kind: entry.kind,
    Time: entry.time,
    Text: entry.text,
  })),
  resumedownload: true,
});

const incidentEntries: DirEntry[] = [
  { name: "Queued.#10", isDirectory: true, mtimeMs: NOW - 30 * HOUR },
  { name: "Orphan.#9", isDirectory: true, mtimeMs: NOW - 30 * HOUR },
];

test("run deletes orphans, then resumes a low-disk pause and records it", async () => {
  const nzbget = fakeNzbget(incident(true, [lowDisk(5)]));
  const host = fakeHost(incidentEntries, 103 * GIB);
  assertEquals(await run(baseConfig, host, nzbget.fetcher), 0);
  assertEquals(host.removed, ["/downloads/intermediate/Orphan.#9"]);
  assertEquals(nzbget.calls, [
    "config",
    "listgroups",
    "status",
    "log",
    "resumedownload",
  ]);
  assertEquals(
    nzbget.auth[0],
    `Basic ${Buffer.from("nzbget:secret").toString("base64")}`,
  );
  assertEquals(host.state, { logId: 5, logTime: 1005 });

  const again = fakeNzbget(incident(true, [lowDisk(5)]));
  assertEquals(await run(baseConfig, host, again.fetcher), 0);
  assert(
    !again.calls.includes("resumedownload"),
    "a manual pause after the resume is respected",
  );
});

test("run leaves a manual pause paused", async () => {
  const nzbget = fakeNzbget(
    incident(true, [lowDisk(5), info(6, "Scheduler: pausing download")]),
  );
  const host = fakeHost(incidentEntries, 103 * GIB);
  assertEquals(await run(baseConfig, host, nzbget.fetcher), 0);
  assert(!nzbget.calls.includes("resumedownload"));
  assertEquals(host.state, null);
});

test("run --dry-run deletes, resumes and records nothing", async () => {
  const nzbget = fakeNzbget(incident(true, [lowDisk(5)]));
  const host = fakeHost(incidentEntries, 103 * GIB);
  assertEquals(
    await run({ ...baseConfig, dryRun: true }, host, nzbget.fetcher),
    0,
  );
  assertEquals(host.removed, []);
  assert(!nzbget.calls.includes("resumedownload"));
  assertEquals(host.state, null);
});

test("run deletes nothing when the queue cannot be read", async () => {
  const results: Record<string, unknown> = incident(false, []);
  delete results.listgroups;
  const nzbget = fakeNzbget(results);
  const host = fakeHost(incidentEntries, 103 * GIB);
  assertEquals(
    await main(
      [],
      {
        NZBGET_URL: "http://nzbget:10057",
        NZBGET_USERNAME: "u",
        NZBGET_PASSWORD: "p",
      },
      host,
      nzbget.fetcher,
    ),
    1,
  );
  assertEquals(host.removed, []);
});

test("run refuses an InterDir outside the downloads mount", async () => {
  const results = {
    ...incident(false, []),
    config: [{ Name: "InterDir", Value: "/data/intermediate" }],
  };
  const host = fakeHost(incidentEntries, 103 * GIB);
  assertEquals(
    await main(
      [],
      {
        NZBGET_URL: "http://nzbget:10057",
        NZBGET_USERNAME: "u",
        NZBGET_PASSWORD: "p",
      },
      host,
      fakeNzbget(results).fetcher,
    ),
    1,
  );
  assertEquals(host.removed, []);
});

test("run reports a failed deletion with exit 1 and still checks the pause", async () => {
  const nzbget = fakeNzbget(incident(false, []));
  const host = fakeHost(incidentEntries, 103 * GIB);
  host.remove = () => {
    throw new Error("EACCES");
  };
  assertEquals(await run(baseConfig, host, nzbget.fetcher), 1);
  assert(nzbget.calls.includes("status"));
});
