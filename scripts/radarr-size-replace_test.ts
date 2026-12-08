#!/usr/bin/env -S bun test
/**
 * Unit tests for charts/radarr-config/files/arr-size-replace.ts. The API side is
 * an in-process fetch stand-in; nothing talks to a cluster.
 *
 *   bun test scripts/radarr-size-replace_test.ts
 */

import { test } from "bun:test";
import {
  isUpgradeRejection,
  main,
  oversizedMovies,
  pickCandidate,
  queueSummary,
  readReplaceConfig,
} from "../charts/radarr-config/files/arr-size-replace.ts";
import { assert, assertEquals, assertThrows } from "./lib/assert.ts";

const GIB = 1024 ** 3;
const caps = [
  { resolution: 2160, mbPerMinute: 340 },
  { resolution: 1080, mbPerMinute: 128 },
];
const env = { ARR_URL: "http://radarr:7878", ARR_API_KEY: "k" };

const quality = (name: string, resolution: number) => ({
  quality: { id: 1, name, resolution },
});

function movie(
  id: number,
  sizeGB: number | null,
  qualityName = "Remux-2160p",
  resolution = 2160,
  runtime = 120,
): Record<string, unknown> {
  return {
    id,
    title: `Movie ${id}`,
    runtime,
    ...(sizeGB === null
      ? {}
      : {
          movieFile: {
            id: id * 10,
            size: sizeGB * GIB,
            relativePath: `Movie ${id}.mkv`,
            quality: quality(qualityName, resolution),
          },
        }),
  };
}

function release(
  title: string,
  sizeGB: number,
  rejections: unknown[],
  releaseWeight: number,
): Record<string, unknown> {
  return {
    guid: `guid-${title}`,
    indexerId: 2,
    title,
    size: sizeGB * GIB,
    quality: quality("Bluray-2160p", 2160),
    rejections,
    releaseWeight,
  };
}

const NOT_UPGRADE =
  "Existing file on disk is of equal or higher preference: Remux-2160p v1";

test("readReplaceConfig applies the defaults", () => {
  const config = readReplaceConfig([], env, () => "");
  assert(config !== "help");
  assertEquals(config, {
    url: "http://radarr:7878",
    apiKey: "k",
    dryRun: false,
    caps,
    qualities: ["Remux-2160p"],
    limit: 0,
    maxQueueBytes: 100 * GIB,
    timeBudgetSeconds: 0,
    searchTimeoutSeconds: 300,
  });
});

test("readReplaceConfig reads flags, lists and the API key from config.xml", () => {
  const config = readReplaceConfig(
    ["--dry-run", "--url", "http://r:7878/"],
    {
      QUALITIES: "Remux-2160p, Remux-1080p",
      LIMIT: "5",
      MAX_QUEUE_GB: "50",
      TIME_BUDGET_SECONDS: "3600",
      MAX_MB_PER_MINUTE: "2160=300",
    },
    () => "<Config><ApiKey>abc</ApiKey></Config>",
  );
  assert(config !== "help");
  assertEquals(config.url, "http://r:7878");
  assertEquals(config.apiKey, "abc");
  assertEquals(config.dryRun, true);
  assertEquals(config.qualities, ["Remux-2160p", "Remux-1080p"]);
  assertEquals(config.limit, 5);
  assertEquals(config.maxQueueBytes, 50 * GIB);
  assertEquals(config.timeBudgetSeconds, 3600);
  assertEquals(config.caps, [{ resolution: 2160, mbPerMinute: 300 }]);
});

test("readReplaceConfig rejects bad numbers, empty qualities and unknown flags", () => {
  assertThrows(() => readReplaceConfig([], { ...env, LIMIT: "-1" }, () => ""));
  assertThrows(() =>
    readReplaceConfig([], { ...env, MAX_QUEUE_GB: "0" }, () => ""),
  );
  assertThrows(() =>
    readReplaceConfig([], { ...env, QUALITIES: " , " }, () => ""),
  );
  assertThrows(() => readReplaceConfig(["--force"], env, () => ""));
  assertThrows(() => readReplaceConfig([], {}, () => ""));
  assertEquals(
    readReplaceConfig(["--help"], {}, () => ""),
    "help",
  );
});

test("isUpgradeRejection accepts only rejections caused by the existing file", () => {
  assert(isUpgradeRejection(NOT_UPGRADE));
  assert(
    isUpgradeRejection(
      "Existing file on disk has a equal or higher Custom Format score: -10000",
    ),
  );
  assert(
    isUpgradeRejection(
      "Existing file on disk meets quality cutoff: WEB 2160p (WEBDL-2160p, WEBRip-2160p)",
    ),
  );
  assert(isUpgradeRejection({ reason: NOT_UPGRADE, type: "permanent" }));
  assert(!isUpgradeRejection("Release is blocklisted"));
  assert(!isUpgradeRejection("Remux-2160p is not wanted in profile"));
  assert(
    !isUpgradeRejection(
      "Custom Formats Oversize, Remux have score -10000 below Movie's profile minimum 0",
    ),
  );
  assert(!isUpgradeRejection("80.0 GB is larger than maximum allowed 42.5 GB"));
});

test("oversizedMovies selects files above the cap in the chosen qualities, largest first", () => {
  const movies = [
    movie(1, 60),
    movie(2, 90),
    movie(3, 30),
    movie(4, null),
    movie(5, 30, "Remux-1080p", 1080),
    movie(6, 50, "Bluray-2160p"),
    movie(7, 45, "Remux-2160p", 2160, 0),
  ];
  const targets = oversizedMovies(movies, caps, ["Remux-2160p"], new Set([1]));
  assertEquals(
    targets.map((t) => [t.movieId, t.fileId]),
    [
      [2, 20],
      [7, 70],
    ],
  );
  assertEquals(targets[0]?.capBytes, 340 * 1024 ** 2 * 120);
  assertEquals(
    oversizedMovies(movies, caps, ["Remux-1080p"], new Set()).map(
      (t) => t.movieId,
    ),
    [5],
  );
});

test("pickCandidate takes Radarr's best-ranked release under the cap with only upgrade rejections", () => {
  const cap = 40 * GIB;
  const releases = [
    release(
      "remux",
      80,
      [NOT_UPGRADE, "Remux-2160p is not wanted in profile"],
      0,
    ),
    release("too-big", 45, [NOT_UPGRADE], 1),
    release("blocked", 20, [NOT_UPGRADE, "Release is blocklisted"], 2),
    release("second", 25, [NOT_UPGRADE], 9),
    release("best", 30, [NOT_UPGRADE], 5),
    release("clean", 22, [], 7),
  ];
  assertEquals(pickCandidate(releases, cap)?.title, "best");
  assertEquals(
    pickCandidate(releases.slice(0, 3), cap),
    null,
    "every release is disqualified",
  );
  const unweighted = [
    { ...release("first", 30, [NOT_UPGRADE], 0), releaseWeight: undefined },
    { ...release("later", 20, [NOT_UPGRADE], 0), releaseWeight: undefined },
  ];
  assertEquals(pickCandidate(unweighted, cap)?.title, "first");
  assertEquals(pickCandidate([release("empty", 0, [], 0)], cap), null);
});

test("queueSummary sums the queue and lists its movies", () => {
  const summary = queueSummary({
    records: [
      { movieId: 1, size: 10 * GIB },
      { movieId: 2, size: 5 * GIB },
      { size: 1 * GIB },
    ],
  });
  assertEquals(summary.bytes, 16 * GIB);
  assertEquals([...summary.movieIds], [1, 2]);
});

interface Call {
  method: string;
  path: string;
  body?: unknown;
}

function fakeRadarr(
  state: {
    movies: Record<string, unknown>[];
    queue?: Record<string, unknown>[];
    releases?: Record<number, Record<string, unknown>[]>;
    failPost?: boolean;
  },
  clock: { now: number } = { now: 0 },
) {
  const calls: Call[] = [];
  const fetcher: typeof fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const path = url.pathname.replace(/^\/api\/v3/, "");
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, path: `${path}${url.search}`, body });
      const json = (value: unknown) =>
        new Response(JSON.stringify(value), { status: 200 });
      if (method === "POST" && path === "/release") {
        return state.failPost
          ? new Response("indexer down", { status: 400 })
          : json({});
      }
      if (method === "DELETE" && path.startsWith("/moviefile/")) {
        return json({});
      }
      if (method !== "GET") return new Response("no", { status: 405 });
      switch (path) {
        case "/movie":
          return json(state.movies);
        case "/queue":
          return json({ records: state.queue ?? [] });
        case "/release": {
          clock.now += 60_000;
          const id = Number(url.searchParams.get("movieId"));
          return json(state.releases?.[id] ?? []);
        }
      }
      return new Response("not found", { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );
  return { fetcher, calls };
}

const writes = (calls: Call[]) => calls.filter((c) => c.method !== "GET");

test("main grabs the candidate, then deletes the oversized file", async () => {
  const { fetcher, calls } = fakeRadarr({
    movies: [movie(1, 60), movie(2, 30), movie(3, 80, "Remux-1080p", 1080)],
    releases: { 1: [release("best", 30, [NOT_UPGRADE], 1)] },
  });
  assertEquals(await main([], env, fetcher), 0);
  assertEquals(writes(calls), [
    {
      method: "POST",
      path: "/release",
      body: { guid: "guid-best", indexerId: 2 },
    },
    { method: "DELETE", path: "/moviefile/10", body: undefined },
  ]);
});

test("main keeps the file when no release qualifies", async () => {
  const { fetcher, calls } = fakeRadarr({
    movies: [movie(1, 60)],
    releases: { 1: [release("blocked", 20, ["Release is blocklisted"], 0)] },
  });
  assertEquals(await main([], env, fetcher), 0);
  assertEquals(writes(calls), []);
});

test("main keeps the file and fails when the grab fails", async () => {
  const { fetcher, calls } = fakeRadarr({
    movies: [movie(1, 60)],
    releases: { 1: [release("best", 30, [NOT_UPGRADE], 1)] },
    failPost: true,
  });
  assertEquals(await main([], env, fetcher), 1);
  assertEquals(
    writes(calls).map((c) => c.method),
    ["POST"],
  );
});

test("main --dry-run searches and writes nothing", async () => {
  const { fetcher, calls } = fakeRadarr({
    movies: [movie(1, 60), movie(2, 70)],
    releases: {
      1: [release("a", 30, [NOT_UPGRADE], 1)],
      2: [release("b", 30, [NOT_UPGRADE], 1)],
    },
  });
  assertEquals(await main(["--dry-run"], env, fetcher), 0);
  assertEquals(writes(calls), []);
  assertEquals(calls.filter((c) => c.path.startsWith("/release")).length, 2);
});

test("main skips movies already queued and stops at the queue size", async () => {
  const { fetcher, calls } = fakeRadarr({
    movies: [movie(1, 90), movie(2, 80), movie(3, 70), movie(4, 60)],
    queue: [
      { movieId: 1, size: 20 * GIB },
      { movieId: 9, size: 50 * GIB },
    ],
    releases: {
      2: [release("b", 35, [NOT_UPGRADE], 1)],
      3: [release("c", 30, [NOT_UPGRADE], 1)],
      4: [release("d", 30, [NOT_UPGRADE], 1)],
    },
  });
  assertEquals(await main([], { ...env, MAX_QUEUE_GB: "100" }, fetcher), 0);
  assertEquals(
    writes(calls).map((c) => `${c.method} ${c.path}`),
    ["POST /release", "DELETE /moviefile/20"],
  );
  assert(!calls.some((c) => c.path === "/release?movieId=1"));
});

test("main stops at the limit", async () => {
  const { fetcher, calls } = fakeRadarr({
    movies: [movie(1, 90), movie(2, 80)],
    releases: {
      1: [release("a", 30, [NOT_UPGRADE], 1)],
      2: [release("b", 30, [NOT_UPGRADE], 1)],
    },
  });
  assertEquals(await main([], { ...env, LIMIT: "1" }, fetcher), 0);
  assertEquals(
    writes(calls).map((c) => `${c.method} ${c.path}`),
    ["POST /release", "DELETE /moviefile/10"],
  );
});

test("main stops starting replacements once the time budget is spent", async () => {
  const clock = { now: 0 };
  const { fetcher, calls } = fakeRadarr(
    {
      movies: [movie(1, 90), movie(2, 80)],
      releases: {
        1: [release("a", 30, [NOT_UPGRADE], 1)],
        2: [release("b", 30, [NOT_UPGRADE], 1)],
      },
    },
    clock,
  );
  assertEquals(
    await main(
      [],
      { ...env, TIME_BUDGET_SECONDS: "30" },
      fetcher,
      () => clock.now,
    ),
    0,
  );
  assertEquals(calls.filter((c) => c.path.startsWith("/release?")).length, 1);
  assertEquals(
    writes(calls).map((c) => c.method),
    [],
    "the search outlasted the budget, so nothing was started",
  );
});
