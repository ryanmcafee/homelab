#!/usr/bin/env -S bun test
/**
 * Unit tests for charts/radarr-config/files/arr-size-policy.ts. The API side is
 * an in-process fetch stand-in; nothing talks to a cluster.
 *
 *   bun test scripts/radarr-size-policy_test.ts
 */

import { test } from "bun:test";
import {
  capDefinition,
  cloneProfile,
  desiredSpecifications,
  formatMatches,
  globalCapBytes,
  main,
  mbPerMinuteFor,
  moviesToMove,
  oversizedFiles,
  oversizedQueue,
  parseDefinition,
  readSizeConfig,
  type SizePolicy,
  scoreProfile,
} from "../charts/radarr-config/files/arr-size-policy.ts";
import { assert, assertEquals, assertThrows } from "./lib/assert.ts";

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

const policy: SizePolicy = {
  maxMbPerMinute: [
    { resolution: 2160, mbPerMinute: 340 },
    { resolution: 1080, mbPerMinute: 128 },
  ],
  maxMovieGB: 10,
  tag: "christmas",
  profileName: "Christmas (max 10 GB)",
  baseProfileName: "4K > 1080p (English)",
  formatName: "Oversize",
  score: -10000,
};

const env = { ARR_URL: "http://radarr:7878", ARR_API_KEY: "k" };

test("readSizeConfig applies the defaults", () => {
  const config = readSizeConfig([], env, () => "");
  assert(config !== "help");
  assertEquals(config.policy, policy);
  assertEquals(config.dryRun, false);
});

test("readSizeConfig reads the API key from config.xml and --dry-run", () => {
  const config = readSizeConfig(
    ["--dry-run"],
    { ARR_URL: "http://radarr:7878/" },
    () => "<Config><ApiKey>abc</ApiKey></Config>",
  );
  assert(config !== "help");
  assertEquals(
    [config.apiKey, config.url, config.dryRun],
    ["abc", "http://radarr:7878", true],
  );
});

test("readSizeConfig names the profile after the cap and rejects invalid values", () => {
  const config = readSizeConfig([], { ...env, MAX_MOVIE_GB: "8" }, () => "");
  assert(config !== "help");
  assertEquals(config.policy.profileName, "Christmas (max 8 GB)");
  for (const bad of [
    { MAX_MOVIE_GB: "0" },
    { MAX_MOVIE_GB: "1000" },
    { MAX_MOVIE_GB: "x" },
    { OVERSIZE_FORMAT_SCORE: "5" },
    { PROFILE_NAME: "4K > 1080p (English)" },
  ]) {
    assertThrows(() => readSizeConfig([], { ...env, ...bad }, () => ""));
  }
  assertThrows(() => readSizeConfig([], {}, () => ""));
});

test("readSizeConfig parses the per-resolution caps, largest resolution first", () => {
  const config = readSizeConfig(
    [],
    { ...env, MAX_MB_PER_MINUTE: "720=60, 2160=300,1080=100" },
    () => "",
  );
  assert(config !== "help");
  assertEquals(config.policy.maxMbPerMinute, [
    { resolution: 2160, mbPerMinute: 300 },
    { resolution: 1080, mbPerMinute: 100 },
    { resolution: 720, mbPerMinute: 60 },
  ]);
  for (const bad of ["", "2160", "2160=0", "2160=x", "p=10", "2160=1,2160=2"]) {
    assertThrows(() =>
      readSizeConfig([], { ...env, MAX_MB_PER_MINUTE: bad || " " }, () => ""),
    );
  }
});

test("mbPerMinuteFor picks the cap of the largest resolution at or below the quality", () => {
  assertEquals(
    [2160, 4320, 1080, 720, 0].map((r) => mbPerMinuteFor(policy, r)),
    [340, 340, 128, 128, 128],
  );
});

test("globalCapBytes multiplies the cap by the runtime and assumes two hours when unknown", () => {
  assertEquals(globalCapBytes(policy, 2160, 100), 340 * 100 * MIB);
  assertEquals(globalCapBytes(policy, 1080, 0), 128 * 120 * MIB);
});

const definition = (
  resolution: number,
  maxSize: number | null,
  preferredSize: number | null = null,
) =>
  parseDefinition({
    id: 30,
    title: `Bluray-${resolution}p`,
    quality: { id: 7, name: `Bluray-${resolution}p`, resolution },
    minSize: 0,
    maxSize,
    preferredSize,
  });

test("capDefinition caps an unlimited or larger maximum by resolution", () => {
  const uhd = capDefinition(definition(2160, null), policy);
  assertEquals(uhd.changes, ["max unlimited -> 340 MB/min"]);
  assertEquals(uhd.definition.maxSize, 340);
  assertEquals(uhd.definition.quality, {
    id: 7,
    name: "Bluray-2160p",
    resolution: 2160,
  });
  assertEquals(capDefinition(definition(1080, 400, 200), policy).changes, [
    "max 400 -> 128 MB/min",
    "preferred 200 -> 128 MB/min",
  ]);
  assertEquals(capDefinition(definition(720, 100, 95), policy).changes, []);
  const tooBig = { ...definition(1080, null), minSize: 150 };
  assertThrows(() => capDefinition(tooBig, policy));
});

test("formatMatches only accepts the exact size specification", () => {
  const format = {
    name: "Oversize",
    specifications: desiredSpecifications(policy),
  };
  assert(formatMatches(format, policy));
  assert(!formatMatches(format, { ...policy, maxMovieGB: 8 }));
  const negated = structuredClone(format);
  const first = negated.specifications[0];
  assert(first !== undefined);
  first.negate = true;
  assert(!formatMatches(negated, policy));
  assert(!formatMatches({ specifications: [] }, policy));
});

test("scoreProfile sets the score once", () => {
  const profile = {
    id: 7,
    name: "4K",
    formatItems: [{ format: 3, name: "Not English", score: -10000 }],
  };
  const added = scoreProfile(profile, 6, policy);
  assertEquals(added.changes, ["score format Oversize -10000 (was unset)"]);
  assertEquals(added.profile.formatItems.length, 2);
  assertEquals(scoreProfile(added.profile, 6, policy).changes, []);
  const zero = {
    ...profile,
    formatItems: [{ format: 6, name: "Oversize", score: 0 }],
  };
  assertEquals(scoreProfile(zero, 6, policy).changes, [
    "score format Oversize -10000 (was 0)",
  ]);
});

test("cloneProfile keeps everything but the id and the name", () => {
  const base = {
    id: 7,
    name: "4K > 1080p (English)",
    cutoff: 1003,
    minFormatScore: 0,
    items: [{ quality: { id: 19 }, allowed: true, items: [] }],
    formatItems: [{ format: 3, name: "Not English", score: -10000 }],
  };
  const clone = cloneProfile(base, "Christmas (max 10 GB)");
  assertEquals(clone, {
    name: "Christmas (max 10 GB)",
    cutoff: 1003,
    minFormatScore: 0,
    items: base.items,
    formatItems: base.formatItems,
  });
  assert(clone.items !== base.items);
});

const movie = (
  id: number,
  tags: number[],
  qualityProfileId: number,
  fileGB?: number,
) => ({
  id,
  title: `Movie ${id}`,
  tags,
  qualityProfileId,
  runtime: 120,
  hasFile: fileGB !== undefined,
  ...(fileGB === undefined
    ? {}
    : {
        movieFile: { relativePath: `movie-${id}.mkv`, size: fileGB * GIB },
      }),
});

test("moviesToMove picks tagged movies on another profile", () => {
  const movies = [
    movie(1, [1], 7),
    movie(2, [1, 4], 9),
    movie(3, [4], 7),
    movie(4, [], 7),
  ];
  assertEquals(moviesToMove(movies, 1, 9), [1]);
  assertEquals(moviesToMove(movies, 1, null), [1, 2]);
});

const quality = (resolution: number) => ({
  quality: { id: 7, name: `Bluray-${resolution}p`, resolution },
});

test("oversizedQueue flags tagged movies above the tag cap and every movie above the global cap", () => {
  const queue = {
    records: [
      { id: 50, movieId: 1, title: "Grinch.2160p", size: 85 * GIB },
      { id: 51, movieId: 1, title: "exact", size: 10 * GIB },
      { id: 52, movieId: 3, title: "untagged", size: 30 * GIB },
      { id: 53, movieId: 2, title: "Love.Actually", size: 66 * GIB },
      {
        id: 54,
        movieId: 3,
        title: "Notting.Hill.UHD.BluRay",
        size: 96 * GIB,
        quality: quality(2160),
      },
      {
        id: 55,
        movieId: 3,
        title: "Crime.101.1080p.BluRay",
        size: 16 * GIB,
        quality: quality(1080),
      },
      {
        id: 56,
        movieId: 4,
        title: "Long.Movie.2160p",
        size: 50 * GIB,
        quality: quality(2160),
      },
    ],
  };
  const runtimes = new Map([
    [1, 120],
    [2, 120],
    [3, 120],
    [4, 180],
  ]);
  assertEquals(
    oversizedQueue(queue, new Set([1, 2]), runtimes, policy).map((r) => [
      r.id,
      r.reason,
    ]),
    [
      [50, "above the christmas cap of 10 GB"],
      [53, "above the christmas cap of 10 GB"],
      [54, "above the global cap of 39.8 GB"],
      [55, "above the global cap of 15.0 GB"],
    ],
  );
});

test("oversizedFiles lists tagged movie files above the cap", () => {
  const movies = [
    movie(1, [1], 7, 12),
    movie(2, [1], 7, 9.8),
    movie(3, [4], 7, 40),
    movie(4, [1], 7),
  ];
  assertEquals(
    oversizedFiles(movies, 1, policy).map((f) => f.movieId),
    [1],
  );
});

interface Call {
  method: string;
  path: string;
  body?: unknown;
}

function fakeRadarr(
  overrides: {
    formats?: unknown;
    profiles?: unknown;
    definitions?: unknown;
    tags?: unknown;
  } = {},
) {
  const calls: Call[] = [];
  const state = {
    tags: overrides.tags ?? [{ id: 1, label: "christmas" }],
    formats: overrides.formats ?? [
      { id: 3, name: "Remux", specifications: [] },
    ],
    profiles: overrides.profiles ?? [
      {
        id: 7,
        name: "4K > 1080p (English)",
        cutoff: 1003,
        minFormatScore: 0,
        items: [],
        formatItems: [{ format: 3, name: "Remux", score: -10000 }],
      },
    ],
    definitions: overrides.definitions ?? [
      {
        id: 30,
        title: "Bluray-2160p",
        quality: { id: 19, name: "Bluray-2160p", resolution: 2160 },
        minSize: 0,
        maxSize: null,
        preferredSize: null,
      },
      {
        id: 31,
        title: "WEBDL-720p",
        quality: { id: 5, name: "WEBDL-720p", resolution: 720 },
        minSize: 0,
        maxSize: 100,
        preferredSize: 95,
      },
    ],
    movies: [movie(1, [1], 7, 4), movie(2, [1], 7, 12), movie(3, [], 7)],
    queue: {
      records: [
        { id: 50, movieId: 1, title: "Grinch.2160p", size: 85 * GIB },
        { id: 51, movieId: 3, title: "untagged", size: 30 * GIB },
        {
          id: 52,
          movieId: 3,
          title: "Notting.Hill.UHD.BluRay",
          size: 96 * GIB,
          quality: quality(2160),
        },
      ],
    },
  };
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
      if (method === "POST" && path === "/customformat")
        return json({ ...body, id: 6 });
      if (method === "POST" && path === "/qualityprofile")
        return json({ ...body, id: 9 });
      if (method !== "GET") return json(body ?? {});
      switch (path) {
        case "/tag":
          return json(state.tags);
        case "/customformat":
          return json(state.formats);
        case "/qualityprofile":
          return json(state.profiles);
        case "/movie":
          return json(state.movies);
        case "/queue":
          return json(state.queue);
        case "/qualitydefinition":
          return json(state.definitions);
      }
      return new Response("not found", { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );
  return { fetcher, calls };
}

const writes = (calls: Call[]) => calls.filter((call) => call.method !== "GET");

const BLOCKLIST = "?removeFromClient=true&blocklist=true&skipRedownload=false";

test("main caps quality definitions, creates the format and profile, moves tagged movies and blocklists oversized downloads", async () => {
  const { fetcher, calls } = fakeRadarr();
  assertEquals(await main([], env, fetcher), 0);
  const sent = writes(calls);
  assertEquals(
    sent.map((call) => `${call.method} ${call.path}`),
    [
      "PUT /qualitydefinition/30",
      "POST /customformat",
      "POST /qualityprofile",
      "PUT /movie/editor",
      `DELETE /queue/50${BLOCKLIST}`,
      `DELETE /queue/52${BLOCKLIST}`,
    ],
  );
  assertEquals(sent[0]?.body, {
    id: 30,
    title: "Bluray-2160p",
    quality: { id: 19, name: "Bluray-2160p", resolution: 2160 },
    minSize: 0,
    maxSize: 340,
    preferredSize: null,
  });
  assertEquals(sent[2]?.body, {
    name: "Christmas (max 10 GB)",
    cutoff: 1003,
    minFormatScore: 0,
    items: [],
    formatItems: [
      { format: 3, name: "Remux", score: -10000 },
      { format: 6, name: "Oversize", score: -10000 },
    ],
  });
  assertEquals(sent[3]?.body, {
    movieIds: [1, 2],
    qualityProfileId: 9,
    moveFiles: false,
  });
});

test("main leaves a compliant Radarr alone and never scores other profiles", async () => {
  const format = {
    id: 6,
    name: "Oversize",
    specifications: desiredSpecifications(policy),
  };
  const base = {
    id: 7,
    name: "4K > 1080p (English)",
    items: [],
    formatItems: [{ format: 6, name: "Oversize", score: 0 }],
  };
  const christmas = {
    id: 9,
    name: "Christmas (max 10 GB)",
    items: [],
    formatItems: [{ format: 6, name: "Oversize", score: -10000 }],
  };
  const { fetcher, calls } = fakeRadarr({
    formats: [format],
    profiles: [base, christmas],
    definitions: [],
  });
  assertEquals(await main([], env, fetcher), 0);
  assertEquals(
    writes(calls).map((call) => `${call.method} ${call.path}`),
    [
      "PUT /movie/editor",
      `DELETE /queue/50${BLOCKLIST}`,
      `DELETE /queue/52${BLOCKLIST}`,
    ],
  );
});

test("main enforces the global cap when no movie carries the tag", async () => {
  const { fetcher, calls } = fakeRadarr({ tags: [] });
  assertEquals(await main([], env, fetcher), 0);
  assertEquals(
    writes(calls)
      .filter((call) => call.path.startsWith("/queue"))
      .map((call) => call.path),
    [`/queue/50${BLOCKLIST}`, `/queue/52${BLOCKLIST}`],
  );
});

test("main fails when the base profile is missing but still enforces the global cap", async () => {
  const { fetcher, calls } = fakeRadarr({ profiles: [] });
  assertEquals(await main([], env, fetcher), 1);
  const paths = writes(calls).map((call) => call.path);
  assert(!paths.includes("/movie/editor"));
  assert(paths.includes("/qualitydefinition/30"));
  assert(paths.includes(`/queue/52${BLOCKLIST}`));
});

test("main --dry-run sends no write", async () => {
  const { fetcher, calls } = fakeRadarr();
  assertEquals(await main(["--dry-run"], env, fetcher), 0);
  assertEquals(writes(calls), []);
});
