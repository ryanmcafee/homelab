#!/usr/bin/env bun
/**
 * arr-size-policy.ts
 *
 * Caps the size of every Radarr movie carrying one tag
 * (docs/runbooks/radarr-size-policy.md). Runs from a ConfigMap in the stock
 * oven/bun image next to arr-import-sweep.ts, whose API client it reuses.
 *
 * 1. Ensures a custom format OVERSIZE_FORMAT_NAME matching releases larger
 *    than MAX_MOVIE_GB.
 * 2. Ensures a quality profile PROFILE_NAME, cloned from BASE_PROFILE when
 *    missing, that scores the format OVERSIZE_FORMAT_SCORE; no other profile
 *    is scored.
 * 3. Moves every movie tagged TAG onto that profile.
 * 4. Removes and blocklists queued downloads of tagged movies larger than the
 *    cap; Radarr then searches again under the new profile.
 * 5. Warns about tagged movie files larger than the cap (never deletes them).
 *
 * Idempotent: a compliant app gets no write. --dry-run reports and writes nothing.
 *
 * Environment (flags override):
 *   ARR_URL                e.g. http://radarr.media.svc.cluster.local:7878 (--url)
 *   ARR_API_KEY            API key; else read from CONFIG_XML (<ApiKey>)
 *   CONFIG_XML             default /app-config/config.xml
 *   DRY_RUN                true: report, change nothing (--dry-run)
 *   TAG                    default christmas
 *   MAX_MOVIE_GB           default 10 (Radarr's GB: 1024^3 bytes)
 *   PROFILE_NAME           default "Christmas (max <MAX_MOVIE_GB> GB)"
 *   BASE_PROFILE           default "4K > 1080p (English)"; cloned when PROFILE_NAME is missing
 *   OVERSIZE_FORMAT_NAME   default Oversize
 *   OVERSIZE_FORMAT_SCORE  default -10000; must be negative
 */

import { readFileSync } from "node:fs";
import { Client, log } from "./arr-import-sweep.ts";

export interface SizePolicy {
  maxMovieGB: number;
  tag: string;
  profileName: string;
  baseProfileName: string;
  formatName: string;
  score: number;
}

export interface SizeConfig {
  url: string;
  apiKey: string;
  dryRun: boolean;
  policy: SizePolicy;
}

export interface QueueRecord {
  id: number;
  movieId: number;
  title: string;
  size: number;
}

export interface MovieFile {
  movieId: number;
  title: string;
  relativePath: string;
  size: number;
}

const GIB = 1024 ** 3;
const SIZE_SPEC = "SizeSpecification";
const SIZE_SPEC_MAX_GB = 1000;

const HELP = `Usage: bun arr-size-policy.ts [--url URL] [--dry-run]

Caps Radarr movies tagged TAG at MAX_MOVIE_GB: a custom format rejecting larger
releases scored only in a dedicated quality profile (cloned from BASE_PROFILE),
every tagged movie moved onto it and larger queued downloads blocklisted.
--dry-run reports the changes and writes nothing. Environment: see the header
of this file.`;

export function readSizeConfig(
  argv: string[],
  env: Record<string, string | undefined>,
  readFile: (path: string) => string,
): SizeConfig | "help" {
  let dryRun = env.DRY_RUN === "true";
  let url = env.ARR_URL ?? "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--url" && argv[i + 1] !== undefined) {
      url = argv[++i] ?? "";
    } else {
      throw new Error(`unknown or incomplete argument ${arg} (see --help)`);
    }
  }
  if (!url) throw new Error("ARR_URL/--url is required");
  let apiKey = env.ARR_API_KEY ?? "";
  if (!apiKey) {
    const configXml = env.CONFIG_XML || "/app-config/config.xml";
    apiKey = /<ApiKey>([^<]+)<\/ApiKey>/.exec(readFile(configXml))?.[1] ?? "";
    if (!apiKey)
      throw new Error(`no ARR_API_KEY and no <ApiKey> in ${configXml}`);
  }
  const rawScore = env.OVERSIZE_FORMAT_SCORE || "-10000";
  const score = Number(rawScore);
  if (!Number.isInteger(score) || score >= 0) {
    throw new Error(
      `OVERSIZE_FORMAT_SCORE must be a negative integer, got "${rawScore}"`,
    );
  }
  const rawMax = env.MAX_MOVIE_GB || "10";
  const maxMovieGB = Number(rawMax);
  if (
    !Number.isFinite(maxMovieGB) ||
    maxMovieGB <= 0 ||
    maxMovieGB >= SIZE_SPEC_MAX_GB
  ) {
    throw new Error(
      `MAX_MOVIE_GB must be a number above 0 and below ${SIZE_SPEC_MAX_GB}, got "${rawMax}"`,
    );
  }
  const profileName = env.PROFILE_NAME || `Christmas (max ${maxMovieGB} GB)`;
  const baseProfileName = env.BASE_PROFILE || "4K > 1080p (English)";
  if (profileName === baseProfileName) {
    throw new Error("PROFILE_NAME must differ from BASE_PROFILE");
  }
  return {
    url: url.replace(/\/+$/, ""),
    apiKey,
    dryRun,
    policy: {
      maxMovieGB,
      tag: env.TAG || "christmas",
      profileName,
      baseProfileName,
      formatName: env.OVERSIZE_FORMAT_NAME || "Oversize",
      score,
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function num(value: unknown, what: string): number {
  if (typeof value !== "number") throw new Error(`${what} is not a number`);
  return value;
}

function fieldValue(spec: Record<string, unknown>, name: string): unknown {
  return records(spec.fields).find((field) => field.name === name)?.value;
}

/** True when the format is exactly the size specification of the policy. */
export function formatMatches(
  format: Record<string, unknown>,
  policy: SizePolicy,
): boolean {
  const specs = records(format.specifications);
  const size = specs[0];
  return (
    specs.length === 1 &&
    size !== undefined &&
    size.implementation === SIZE_SPEC &&
    size.negate === false &&
    size.required === true &&
    fieldValue(size, "min") === policy.maxMovieGB &&
    fieldValue(size, "max") === SIZE_SPEC_MAX_GB
  );
}

export function desiredSpecifications(
  policy: SizePolicy,
): Record<string, unknown>[] {
  return [
    {
      name: `Larger than ${policy.maxMovieGB} GB`,
      implementation: SIZE_SPEC,
      negate: false,
      required: true,
      fields: [
        { name: "min", value: policy.maxMovieGB },
        { name: "max", value: SIZE_SPEC_MAX_GB },
      ],
    },
  ];
}

/** The profile with the format scored and a line per change. */
export function scoreProfile<T extends Record<string, unknown>>(
  raw: T,
  formatId: number,
  policy: SizePolicy,
): { profile: T; changes: string[] } {
  const profile = structuredClone(raw);
  const formatItems = records(profile.formatItems);
  const existing = formatItems.find((item) => item.format === formatId);
  if (existing?.score === policy.score) return { profile, changes: [] };
  const was = existing ? String(existing.score) : "unset";
  const next = existing
    ? formatItems.map((item) =>
        item === existing ? { ...item, score: policy.score } : item,
      )
    : [
        ...formatItems,
        { format: formatId, name: policy.formatName, score: policy.score },
      ];
  return {
    profile: { ...profile, formatItems: next },
    changes: [`score format ${policy.formatName} ${policy.score} (was ${was})`],
  };
}

/** A copy of the base profile without its id, under a new name. */
export function cloneProfile(
  base: Record<string, unknown>,
  name: string,
): Record<string, unknown> {
  const { id: _id, ...rest } = structuredClone(base);
  return { ...rest, name };
}

const hasTag = (movie: Record<string, unknown>, tagId: number): boolean =>
  Array.isArray(movie.tags) && movie.tags.includes(tagId);

/** Ids of tagged movies not yet on the profile (every tagged movie while it does not exist). */
export function moviesToMove(
  movies: Record<string, unknown>[],
  tagId: number,
  profileId: number | null,
): number[] {
  return movies
    .filter(
      (movie) => hasTag(movie, tagId) && movie.qualityProfileId !== profileId,
    )
    .map((movie) => num(movie.id, "movie.id"));
}

const capBytes = (policy: SizePolicy): number => policy.maxMovieGB * GIB;

export function oversizedQueue(
  raw: unknown,
  movieIds: Set<number>,
  policy: SizePolicy,
): QueueRecord[] {
  const list = isRecord(raw) ? records(raw.records) : [];
  return list
    .map((record) => ({
      id: num(record.id, "queue.id"),
      movieId: typeof record.movieId === "number" ? record.movieId : -1,
      title: String(record.title ?? ""),
      size: typeof record.size === "number" ? record.size : 0,
    }))
    .filter(
      (record) =>
        movieIds.has(record.movieId) && record.size > capBytes(policy),
    );
}

export function oversizedFiles(
  movies: Record<string, unknown>[],
  tagId: number,
  policy: SizePolicy,
): MovieFile[] {
  return movies.flatMap((movie) => {
    const file = movie.movieFile;
    if (!hasTag(movie, tagId) || !isRecord(file)) return [];
    const size = typeof file.size === "number" ? file.size : 0;
    if (size <= capBytes(policy)) return [];
    return [
      {
        movieId: num(movie.id, "movie.id"),
        title: String(movie.title ?? ""),
        relativePath: String(file.relativePath ?? ""),
        size,
      },
    ];
  });
}

const gb = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GB`;

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface Tally {
  updated: number;
  failed: number;
}

async function ensureFormat(
  client: Client,
  config: SizeConfig,
): Promise<number | null> {
  const { policy, dryRun } = config;
  const formats = records(await client.request("GET", "/customformat"));
  const current = formats.find((format) => format.name === policy.formatName);
  if (current && formatMatches(current, policy)) {
    return num(current.id, "customformat.id");
  }
  const verb = current ? "update" : "create";
  const what = `custom format ${policy.formatName} (> ${policy.maxMovieGB} GB)`;
  if (dryRun) {
    log("INFO", `would ${verb} ${what}`);
    return current ? num(current.id, "customformat.id") : null;
  }
  const body = {
    ...(current ?? { includeCustomFormatWhenRenaming: false }),
    name: policy.formatName,
    specifications: desiredSpecifications(policy),
  };
  const saved = current
    ? await client.request(
        "PUT",
        `/customformat/${num(current.id, "customformat.id")}`,
        body,
      )
    : await client.request("POST", "/customformat", body);
  if (!isRecord(saved))
    throw new Error(`${verb} custom format returned no object`);
  log("OK", `${verb}d ${what}`);
  return num(saved.id, "customformat.id");
}

async function ensureProfile(
  client: Client,
  config: SizeConfig,
  formatId: number,
  tally: Tally,
): Promise<number | null> {
  const { policy, dryRun } = config;
  const profiles = records(await client.request("GET", "/qualityprofile"));
  const current = profiles.find((p) => p.name === policy.profileName);
  if (current) {
    const id = num(current.id, "profile.id");
    const { profile, changes } = scoreProfile(current, formatId, policy);
    if (changes.length === 0) return id;
    const summary = `profile ${policy.profileName}: ${changes.join("; ")}`;
    if (dryRun) {
      log("INFO", `would update ${summary}`);
      return id;
    }
    await client.request("PUT", `/qualityprofile/${id}`, profile);
    tally.updated++;
    log("OK", `updated ${summary}`);
    return id;
  }
  const base = profiles.find((p) => p.name === policy.baseProfileName);
  if (!base) {
    throw new Error(
      `base profile ${policy.baseProfileName} not found to clone ${policy.profileName} from`,
    );
  }
  const { profile } = scoreProfile(
    cloneProfile(base, policy.profileName),
    formatId,
    policy,
  );
  const summary = `profile ${policy.profileName} from ${policy.baseProfileName} with ${policy.formatName} ${policy.score}`;
  if (dryRun) {
    log("INFO", `would create ${summary}`);
    return null;
  }
  const saved = await client.request("POST", "/qualityprofile", profile);
  if (!isRecord(saved)) throw new Error("create profile returned no object");
  tally.updated++;
  log("OK", `created ${summary}`);
  return num(saved.id, "profile.id");
}

async function moveMovies(
  client: Client,
  config: SizeConfig,
  movieIds: number[],
  profileId: number | null,
  tally: Tally,
): Promise<void> {
  if (movieIds.length === 0) return;
  const summary = `${movieIds.length} ${config.policy.tag} movies to profile ${config.policy.profileName}`;
  if (config.dryRun || profileId === null) {
    log("INFO", `would move ${summary}`);
    return;
  }
  await client.request("PUT", "/movie/editor", {
    movieIds,
    qualityProfileId: profileId,
    moveFiles: false,
  });
  tally.updated++;
  log("OK", `moved ${summary}`);
}

async function enforceQueue(
  client: Client,
  config: SizeConfig,
  oversized: QueueRecord[],
  tally: Tally,
): Promise<void> {
  for (const record of oversized) {
    const summary = `queued ${record.title} (${gb(record.size)})`;
    if (config.dryRun) {
      log("INFO", `would remove and blocklist ${summary}`);
      continue;
    }
    try {
      await client.request(
        "DELETE",
        `/queue/${record.id}?removeFromClient=true&blocklist=true&skipRedownload=false`,
        undefined,
        { once: true },
      );
      tally.updated++;
      log("OK", `removed and blocklisted ${summary}`);
    } catch (error) {
      tally.failed++;
      log("ERROR", `${summary}: ${message(error)}`);
    }
  }
}

export async function enforce(
  config: SizeConfig,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const { policy } = config;
  const client = new Client(
    `${config.url}/api/v3`,
    { "X-Api-Key": config.apiKey },
    fetcher,
  );
  const tally: Tally = { updated: 0, failed: 0 };
  const formatId = await ensureFormat(client, config);
  const profileId = await ensureProfile(client, config, formatId ?? -1, tally);
  const tag = records(await client.request("GET", "/tag")).find(
    (entry) => entry.label === policy.tag,
  );
  if (!tag) {
    log("WARN", `no tag ${policy.tag}: no movie to cap`);
  } else {
    const tagId = num(tag.id, "tag.id");
    const movies = records(await client.request("GET", "/movie"));
    const tagged = new Set(
      movies
        .filter((movie) => hasTag(movie, tagId))
        .map((movie) => num(movie.id, "movie.id")),
    );
    log("INFO", `${tagged.size} movies tagged ${policy.tag}`);
    await moveMovies(
      client,
      config,
      moviesToMove(movies, tagId, profileId),
      profileId,
      tally,
    );
    const queue = await client.request(
      "GET",
      "/queue?page=1&pageSize=1000&includeUnknownMovieItems=false",
    );
    await enforceQueue(
      client,
      config,
      oversizedQueue(queue, tagged, policy),
      tally,
    );
    for (const file of oversizedFiles(movies, tagId, policy)) {
      log(
        "WARN",
        `${file.title}: file ${file.relativePath} is ${gb(file.size)}, above ${policy.maxMovieGB} GB; replace it by hand`,
      );
    }
  }
  log(
    tally.failed ? "ERROR" : "OK",
    `done: ${tally.updated} changes, ${tally.failed} failed${config.dryRun ? " (dry run)" : ""}`,
  );
  return tally.failed > 0 ? 1 : 0;
}

export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  try {
    const config = readSizeConfig(argv, env, (path) =>
      readFileSync(path, "utf8"),
    );
    if (config === "help") {
      process.stdout.write(`${HELP}\n`);
      return 0;
    }
    return await enforce(config, fetcher);
  } catch (error) {
    log("ERROR", message(error));
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main(Bun.argv.slice(2), process.env));
}
