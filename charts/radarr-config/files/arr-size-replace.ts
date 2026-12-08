#!/usr/bin/env bun
/**
 * arr-size-replace.ts
 *
 * Replaces Radarr movie files above the global size cap of arr-size-policy.ts
 * with a smaller release (docs/runbooks/radarr-size-replace.md). Radarr never
 * does this itself: a smaller release of a lower quality is not an upgrade.
 * Runs from a ConfigMap in the stock oven/bun image next to arr-size-policy.ts
 * and arr-import-sweep.ts, whose cap and API client it reuses.
 *
 * 1. Selects movies whose file is above the cap and of one of QUALITIES,
 *    largest first, skipping movies already in the queue.
 * 2. Searches each (GET /release?movieId=) and takes Radarr's best-ranked
 *    release no larger than the cap whose only rejections come from the
 *    existing file ("Existing file on disk ..."). None: the file is kept.
 * 3. Grabs it (POST /release), then deletes the old file for good
 *    (DELETE /moviefile/{id}; Radarr has no recycle bin here), so the
 *    download imports as the movie's only file. A failed grab keeps the file.
 * 4. Stops starting replacements at LIMIT, once the queue holds MAX_QUEUE_GB,
 *    or after TIME_BUDGET_SECONDS. Re-runnable: replaced movies are queued or
 *    below the cap.
 *
 * --dry-run searches and reports and writes nothing.
 *
 * Environment (flags override):
 *   ARR_URL               e.g. http://radarr.media.svc.cluster.local:7878 (--url)
 *   ARR_API_KEY           API key; else read from CONFIG_XML (<ApiKey>)
 *   CONFIG_XML            default /app-config/config.xml
 *   DRY_RUN               true: report, change nothing (--dry-run)
 *   MAX_MB_PER_MINUTE     default "2160=340,1080=128", as in arr-size-policy.ts
 *   QUALITIES             default Remux-2160p; comma-separated file quality names
 *   LIMIT                 default 0 (none): replacements started per run
 *   MAX_QUEUE_GB          default 100: no new replacement once the queue holds this much
 *   TIME_BUDGET_SECONDS   default 0 (none): no new replacement after this long
 *   SEARCH_TIMEOUT_SECONDS default 300: per interactive search
 */

import { readFileSync } from "node:fs";
import { Client, log } from "./arr-import-sweep.ts";
import {
  globalCapBytes,
  parseResolutionCaps,
  type ResolutionCap,
} from "./arr-size-policy.ts";

export interface ReplaceConfig {
  url: string;
  apiKey: string;
  dryRun: boolean;
  caps: ResolutionCap[];
  qualities: string[];
  limit: number;
  maxQueueBytes: number;
  timeBudgetSeconds: number;
  searchTimeoutSeconds: number;
}

export interface Target {
  movieId: number;
  title: string;
  fileId: number;
  size: number;
  capBytes: number;
  quality: string;
}

export interface Candidate {
  guid: string;
  indexerId: number;
  title: string;
  size: number;
  quality: string;
}

const GIB = 1024 ** 3;

const HELP = `Usage: bun arr-size-replace.ts [--url URL] [--dry-run]

Replaces Radarr movie files of QUALITIES above the global size cap
(MAX_MB_PER_MINUTE x runtime) with Radarr's best-ranked release under the cap:
grabs it, then permanently deletes the old file. Stops at LIMIT replacements,
MAX_QUEUE_GB queued or TIME_BUDGET_SECONDS. --dry-run searches, reports and
writes nothing. Environment: see the header of this file.`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

const numOr = (value: unknown, fallback: number): number =>
  typeof value === "number" ? value : fallback;

function qualityOf(holder: unknown): { name: string; resolution: number } {
  const inner =
    isRecord(holder) && isRecord(holder.quality) ? holder.quality : {};
  return {
    name: typeof inner.name === "string" ? inner.name : "Unknown",
    resolution: numOr(inner.resolution, Number.MAX_SAFE_INTEGER),
  };
}

const gb = (bytes: number): string => `${(bytes / GIB).toFixed(1)} GB`;

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function nonNegative(raw: string | undefined, fallback: number, name: string) {
  const value = raw === undefined || raw === "" ? fallback : Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a number of 0 or more, got "${raw}"`);
  }
  return value;
}

export function readReplaceConfig(
  argv: string[],
  env: Record<string, string | undefined>,
  readFile: (path: string) => string,
): ReplaceConfig | "help" {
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
  const qualities = (env.QUALITIES || "Remux-2160p")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (qualities.length === 0) {
    throw new Error(`QUALITIES lists no quality: "${env.QUALITIES}"`);
  }
  const limit = nonNegative(env.LIMIT, 0, "LIMIT");
  if (!Number.isInteger(limit)) {
    throw new Error(`LIMIT must be a whole number, got "${env.LIMIT}"`);
  }
  const maxQueueGB = nonNegative(env.MAX_QUEUE_GB, 100, "MAX_QUEUE_GB");
  if (maxQueueGB === 0) throw new Error("MAX_QUEUE_GB must be above 0");
  const searchTimeoutSeconds = nonNegative(
    env.SEARCH_TIMEOUT_SECONDS,
    300,
    "SEARCH_TIMEOUT_SECONDS",
  );
  if (searchTimeoutSeconds === 0) {
    throw new Error("SEARCH_TIMEOUT_SECONDS must be above 0");
  }
  return {
    url: url.replace(/\/+$/, ""),
    apiKey,
    dryRun,
    caps: parseResolutionCaps(env.MAX_MB_PER_MINUTE || "2160=340,1080=128"),
    qualities,
    limit,
    maxQueueBytes: maxQueueGB * GIB,
    timeBudgetSeconds: nonNegative(
      env.TIME_BUDGET_SECONDS,
      0,
      "TIME_BUDGET_SECONDS",
    ),
    searchTimeoutSeconds,
  };
}

/** True when the rejection only says the file on disk is as good or better. */
export function isUpgradeRejection(rejection: unknown): boolean {
  const reason = isRecord(rejection) ? rejection.reason : rejection;
  return (
    typeof reason === "string" &&
    /^Existing file on disk\b|not an upgrade/i.test(reason)
  );
}

/** Movie files of the qualities above the cap, largest first; queued movies are left alone. */
export function oversizedMovies(
  movies: Record<string, unknown>[],
  caps: ResolutionCap[],
  qualities: string[],
  queuedMovieIds: Set<number>,
): Target[] {
  const wanted = new Set(qualities);
  return movies
    .flatMap((movie) => {
      const file = movie.movieFile;
      const movieId = numOr(movie.id, -1);
      if (!isRecord(file) || queuedMovieIds.has(movieId)) return [];
      const size = numOr(file.size, 0);
      const quality = qualityOf(file.quality);
      if (!wanted.has(quality.name)) return [];
      const capBytes = globalCapBytes(
        { maxMbPerMinute: caps },
        quality.resolution,
        numOr(movie.runtime, 0),
      );
      if (size <= capBytes) return [];
      return [
        {
          movieId,
          title: String(movie.title ?? ""),
          fileId: numOr(file.id, -1),
          size,
          capBytes,
          quality: quality.name,
        },
      ];
    })
    .sort((a, b) => b.size - a.size);
}

/** Radarr's best-ranked release no larger than the cap and rejected only for the file on disk. */
export function pickCandidate(
  releases: Record<string, unknown>[],
  capBytes: number,
): Candidate | null {
  const ranked = releases
    .map((release, index) => ({ release, index }))
    .filter(({ release }) => {
      const size = numOr(release.size, 0);
      const rejections = Array.isArray(release.rejections)
        ? release.rejections
        : [];
      return (
        size > 0 &&
        size <= capBytes &&
        typeof release.guid === "string" &&
        typeof release.indexerId === "number" &&
        rejections.every(isUpgradeRejection)
      );
    })
    .sort(
      (a, b) =>
        numOr(a.release.releaseWeight, a.index) -
          numOr(b.release.releaseWeight, b.index) || a.index - b.index,
    );
  const best = ranked[0]?.release;
  if (!best) return null;
  return {
    guid: String(best.guid),
    indexerId: numOr(best.indexerId, -1),
    title: String(best.title ?? ""),
    size: numOr(best.size, 0),
    quality: qualityOf(best.quality).name,
  };
}

export function queueSummary(raw: unknown): {
  bytes: number;
  movieIds: Set<number>;
} {
  const list = isRecord(raw) ? records(raw.records) : [];
  return {
    bytes: list.reduce((sum, record) => sum + numOr(record.size, 0), 0),
    movieIds: new Set(
      list.flatMap((record) =>
        typeof record.movieId === "number" ? [record.movieId] : [],
      ),
    ),
  };
}

interface Tally {
  replaced: number;
  kept: number;
  failed: number;
  freedBytes: number;
  queuedBytes: number;
}

function stopReason(
  config: ReplaceConfig,
  tally: Tally,
  elapsedSeconds: number,
): string | null {
  if (config.limit > 0 && tally.replaced >= config.limit) {
    return `limit of ${config.limit} replacements reached`;
  }
  if (tally.queuedBytes >= config.maxQueueBytes) {
    return `queue holds ${gb(tally.queuedBytes)}, at or above ${gb(config.maxQueueBytes)}`;
  }
  if (
    config.timeBudgetSeconds > 0 &&
    elapsedSeconds >= config.timeBudgetSeconds
  ) {
    return `time budget of ${config.timeBudgetSeconds}s spent`;
  }
  return null;
}

async function replaceOne(
  client: Client,
  config: ReplaceConfig,
  target: Target,
  candidate: Candidate,
  tally: Tally,
): Promise<void> {
  const what = `${target.title}: ${target.quality} ${gb(target.size)} -> ${candidate.quality} ${gb(candidate.size)} ${candidate.title}`;
  if (config.dryRun) {
    log("INFO", `would replace ${what}`);
  } else {
    await client.request(
      "POST",
      "/release",
      { guid: candidate.guid, indexerId: candidate.indexerId },
      { once: true },
    );
    log("OK", `grabbed ${candidate.title} (${gb(candidate.size)})`);
    try {
      await client.request("DELETE", `/moviefile/${target.fileId}`, undefined, {
        once: true,
      });
    } catch (error) {
      throw new Error(
        `grabbed, but deleting file ${target.fileId} failed; delete it in Radarr before the download imports: ${message(error)}`,
      );
    }
    log(
      "OK",
      `deleted ${target.title} file ${target.fileId} (${gb(target.size)})`,
    );
  }
  tally.replaced++;
  tally.freedBytes += target.size - candidate.size;
  tally.queuedBytes += candidate.size;
}

export async function replace(
  config: ReplaceConfig,
  fetcher: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<number> {
  const started = now();
  const headers = { "X-Api-Key": config.apiKey };
  const client = new Client(`${config.url}/api/v3`, headers, fetcher);
  const searchTimeout = config.searchTimeoutSeconds * 1000;
  const searchClient = new Client(
    `${config.url}/api/v3`,
    headers,
    Object.assign(
      (input: string | URL | Request, init?: RequestInit) =>
        fetcher(input, { ...init, signal: AbortSignal.timeout(searchTimeout) }),
      { preconnect: fetcher.preconnect },
    ),
  );
  const movies = records(await client.request("GET", "/movie"));
  const queue = queueSummary(
    await client.request(
      "GET",
      "/queue?page=1&pageSize=1000&includeUnknownMovieItems=true",
    ),
  );
  const targets = oversizedMovies(
    movies,
    config.caps,
    config.qualities,
    queue.movieIds,
  );
  const overBytes = targets.reduce((sum, t) => sum + t.size, 0);
  log(
    "INFO",
    `${targets.length} ${config.qualities.join("/")} movie files above the cap (${gb(overBytes)}); queue holds ${gb(queue.bytes)}`,
  );
  const tally: Tally = {
    replaced: 0,
    kept: 0,
    failed: 0,
    freedBytes: 0,
    queuedBytes: queue.bytes,
  };
  const elapsed = () => (now() - started) / 1000;
  for (const target of targets) {
    let stop = stopReason(config, tally, elapsed());
    if (stop) {
      log("INFO", `stopping: ${stop}`);
      break;
    }
    try {
      const releases = records(
        await searchClient.request("GET", `/release?movieId=${target.movieId}`),
      );
      const candidate = pickCandidate(releases, target.capBytes);
      if (!candidate) {
        tally.kept++;
        log(
          "INFO",
          `${target.title}: no release under ${gb(target.capBytes)} of ${releases.length} found, kept ${gb(target.size)}`,
        );
        continue;
      }
      stop = stopReason(config, tally, elapsed());
      if (stop) {
        log("INFO", `stopping before ${target.title}: ${stop}`);
        break;
      }
      await replaceOne(client, config, target, candidate, tally);
    } catch (error) {
      tally.failed++;
      log("ERROR", `${target.title}: ${message(error)}`);
    }
  }
  log(
    tally.failed ? "ERROR" : "OK",
    `done: ${tally.replaced} replaced (${gb(tally.freedBytes)} freed once imported), ${tally.kept} kept without a release, ${tally.failed} failed${config.dryRun ? " (dry run)" : ""}`,
  );
  return tally.failed > 0 ? 1 : 0;
}

export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<number> {
  try {
    const config = readReplaceConfig(argv, env, (path) =>
      readFileSync(path, "utf8"),
    );
    if (config === "help") {
      process.stdout.write(`${HELP}\n`);
      return 0;
    }
    return await replace(config, fetcher, now);
  } catch (error) {
    log("ERROR", message(error));
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main(Bun.argv.slice(2), process.env));
}
