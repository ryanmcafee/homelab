#!/usr/bin/env bun
/**
 * nzbget-janitor.ts
 *
 * Keeps a full NZBGet download disk from stalling the queue
 * (docs/runbooks/nzbget-janitor.md). Runs from a ConfigMap in the stock
 * oven/bun image with NZBGet's downloads volume mounted at the same path.
 *
 * 1. Deletes InterDir entries named `<name>.#<NZBID>` whose NZBID is not in the
 *    queue (listgroups) and whose mtime is older than GRACE_HOURS. Entries of
 *    queued NZBIDs and entries without an `.#<NZBID>` suffix are never touched.
 * 2. Resumes the download queue (resumedownload) when it is paused, the newest
 *    pause-related log entry is NZBGet's "Low disk space ... Pausing download"
 *    warning, that warning was not already resumed once (STATE_FILE), and the
 *    InterDir filesystem has at least RESUME_FREE_GB free. A manual pause, a
 *    scheduler pause or a pause whose warning left the log buffer stays paused.
 *
 * --dry-run reports every decision and deletes, resumes and writes nothing.
 *
 * Environment (flags override):
 *   NZBGET_URL         e.g. http://nzbget.media.svc.cluster.local:10057 (--url)
 *   NZBGET_USERNAME    ControlUsername; else read from NZBGET_CONF
 *   NZBGET_PASSWORD    ControlPassword; else read from NZBGET_CONF
 *   NZBGET_CONF        default /nzbget-config/nzbget.conf
 *   DOWNLOADS_PATH     NZBGet's downloads mount, default /downloads
 *   INTER_DIR          default: NZBGet's InterDir option (config RPC)
 *   GRACE_HOURS        default 6
 *   RESUME_FREE_GB     default 50 (GiB)
 *   LOG_ENTRIES        newest log entries searched for the pause cause, default 1000
 *   STATE_FILE         default DOWNLOADS_PATH/.nzbget-janitor.json
 *   DRY_RUN            true: report, change nothing (--dry-run)
 */

import {
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative } from "node:path";

const COLORS = {
  INFO: "\x1b[36m",
  OK: "\x1b[32m",
  ERROR: "\x1b[31m",
} as const;
const RESET = "\x1b[0m";

export function log(level: keyof typeof COLORS, message: string): void {
  const line = `${new Date().toISOString()} ${COLORS[level]}${level}${RESET} ${message}\n`;
  (level === "ERROR" ? process.stderr : process.stdout).write(line);
}

const GIB = 1024 ** 3;
const HOUR_MS = 3_600_000;

export interface JanitorConfig {
  url: string;
  username: string;
  password: string;
  downloadsPath: string;
  interDir: string;
  graceMs: number;
  resumeFreeBytes: number;
  logEntries: number;
  stateFile: string;
  dryRun: boolean;
}

const HELP = `Usage: bun nzbget-janitor.ts [--url URL] [--dry-run]

Deletes NZBGet intermediate directories whose NZBID left the queue more than
GRACE_HOURS ago, then resumes a download queue that NZBGet paused for low disk
space once RESUME_FREE_GB are free. A manual pause is left alone. --dry-run
reports every decision and changes nothing. Environment: see the header of
this file.`;

/** Key=value options of an nzbget.conf; comments and blank lines are skipped. */
export function parseNzbgetConf(text: string): Map<string, string> {
  const options = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    options.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return options;
}

function positiveNumber(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number, got "${raw}"`);
  }
  return value;
}

export function readJanitorConfig(
  argv: string[],
  env: Record<string, string | undefined>,
  readFile: (path: string) => string,
): JanitorConfig | "help" {
  let dryRun = env.DRY_RUN === "true";
  let url = env.NZBGET_URL ?? "";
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
  if (!url) throw new Error("NZBGET_URL/--url is required");

  let username = env.NZBGET_USERNAME ?? "";
  let password = env.NZBGET_PASSWORD ?? "";
  if (!username || !password) {
    const confPath = env.NZBGET_CONF || "/nzbget-config/nzbget.conf";
    const conf = parseNzbgetConf(readFile(confPath));
    username ||= conf.get("ControlUsername") ?? "";
    password ||= conf.get("ControlPassword") ?? "";
    if (!username) throw new Error(`no ControlUsername in ${confPath}`);
  }

  const downloadsPath = (env.DOWNLOADS_PATH || "/downloads").replace(
    /\/+$/,
    "",
  );
  return {
    url: url.replace(/\/+$/, ""),
    username,
    password,
    downloadsPath,
    interDir: env.INTER_DIR ?? "",
    graceMs: positiveNumber("GRACE_HOURS", env.GRACE_HOURS || "6") * HOUR_MS,
    resumeFreeBytes:
      positiveNumber("RESUME_FREE_GB", env.RESUME_FREE_GB || "50") * GIB,
    logEntries: Math.floor(
      positiveNumber("LOG_ENTRIES", env.LOG_ENTRIES || "1000"),
    ),
    stateFile: env.STATE_FILE || join(downloadsPath, ".nzbget-janitor.json"),
    dryRun,
  };
}

/** The NZBID of an intermediate directory name `<name>.#<NZBID>`, else null. */
export function intermediateId(name: string): number | null {
  const match = /\.#(\d+)$/.exec(name);
  return match?.[1] ? Number(match[1]) : null;
}

export interface DirEntry {
  name: string;
  isDirectory: boolean;
  mtimeMs: number;
}

export interface CleanupPlan {
  remove: DirEntry[];
  queued: DirEntry[];
  young: DirEntry[];
  foreign: DirEntry[];
}

export function planCleanup(
  entries: DirEntry[],
  queuedIds: ReadonlySet<number>,
  nowMs: number,
  graceMs: number,
): CleanupPlan {
  const plan: CleanupPlan = { remove: [], queued: [], young: [], foreign: [] };
  for (const entry of entries) {
    const id = intermediateId(entry.name);
    if (!entry.isDirectory || id === null) plan.foreign.push(entry);
    else if (queuedIds.has(id)) plan.queued.push(entry);
    else if (nowMs - entry.mtimeMs < graceMs) plan.young.push(entry);
    else plan.remove.push(entry);
  }
  return plan;
}

export interface LogEntry {
  id: number;
  kind: string;
  time: number;
  text: string;
}

const LOW_DISK = /^Low disk space on .+\. Pausing download$/;
const OTHER_PAUSE_EVENTS = [
  /^Scheduler: (pausing|unpausing) download$/,
  /^(Pausing|Unpausing) download/,
  /^Autoresume$/,
];

/**
 * The low-disk warning when it is the newest pause-related log entry, else
 * null. NZBGet does not log RPC pauses; the caller's state file covers those.
 */
export function lowDiskPause(entries: LogEntry[]): LogEntry | null {
  const newestFirst = [...entries].sort((a, b) => b.id - a.id);
  for (const entry of newestFirst) {
    if (entry.kind === "WARNING" && LOW_DISK.test(entry.text)) return entry;
    if (OTHER_PAUSE_EVENTS.some((pattern) => pattern.test(entry.text))) {
      return null;
    }
  }
  return null;
}

export interface ResumeState {
  logId: number;
  logTime: number;
}

export interface ResumeInput {
  paused: boolean;
  warning: LogEntry | null;
  state: ResumeState | null;
  freeBytes: number;
  resumeFreeBytes: number;
}

export function decideResume(input: ResumeInput): {
  resume: boolean;
  reason: string;
} {
  const freeGB = (input.freeBytes / GIB).toFixed(1);
  const needGB = (input.resumeFreeBytes / GIB).toFixed(1);
  if (!input.paused) return { resume: false, reason: "download is running" };
  const { warning, state } = input;
  if (!warning) {
    return {
      resume: false,
      reason: "paused, but not by a low-disk warning in the log: left paused",
    };
  }
  if (state && state.logId === warning.id && state.logTime === warning.time) {
    return {
      resume: false,
      reason: `paused again after the janitor resumed low-disk warning #${warning.id}: left paused`,
    };
  }
  if (input.freeBytes < input.resumeFreeBytes) {
    return {
      resume: false,
      reason: `paused for low disk space; ${freeGB} GB free, below ${needGB} GB`,
    };
  }
  return {
    resume: true,
    reason: `paused for low disk space (log #${warning.id}); ${freeGB} GB free, at least ${needGB} GB`,
  };
}

export class NzbgetClient {
  constructor(
    private readonly url: string,
    private readonly username: string,
    private readonly password: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  async call(method: string, params: unknown[] = []): Promise<unknown> {
    const auth = Buffer.from(`${this.username}:${this.password}`).toString(
      "base64",
    );
    const response = await this.fetcher(`${this.url}/jsonrpc`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${auth}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ method, params, id: 1 }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      throw new Error(
        `NZBGet ${method}: HTTP ${response.status} ${response.statusText}`,
      );
    }
    const body: unknown = await response.json();
    if (!isRecord(body)) throw new Error(`NZBGet ${method}: no JSON object`);
    if (body.error) {
      throw new Error(`NZBGet ${method}: ${JSON.stringify(body.error)}`);
    }
    return body.result;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function records(value: unknown, what: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw new Error(`${what} is not an array`);
  return value.filter(isRecord);
}

export async function queuedIds(client: NzbgetClient): Promise<Set<number>> {
  const groups = records(await client.call("listgroups", [0]), "listgroups");
  return new Set(
    groups.map((group) => {
      if (typeof group.NZBID !== "number") {
        throw new Error("listgroups entry without a numeric NZBID");
      }
      return group.NZBID;
    }),
  );
}

export async function recentLog(
  client: NzbgetClient,
  count: number,
): Promise<LogEntry[]> {
  return records(await client.call("log", [0, count]), "log").map((entry) => ({
    id: Number(entry.ID),
    kind: String(entry.Kind ?? ""),
    time: Number(entry.Time),
    text: String(entry.Text ?? ""),
  }));
}

async function configuredInterDir(client: NzbgetClient): Promise<string> {
  const options = records(await client.call("config"), "config");
  const value = options.find((option) => option.Name === "InterDir")?.Value;
  return typeof value === "string" ? value : "";
}

/** Throws unless dir is an absolute path strictly inside downloadsPath. */
export function assertInside(dir: string, downloadsPath: string): void {
  const rel = relative(downloadsPath, dir);
  if (!isAbsolute(dir) || !rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(
      `InterDir ${dir} is not inside the mounted downloads path ${downloadsPath}`,
    );
  }
}

export interface Host {
  now(): number;
  list(dir: string): DirEntry[];
  remove(path: string): void;
  freeBytes(path: string): number;
  readState(path: string): ResumeState | null;
  writeState(path: string, state: ResumeState): void;
}

export const nodeHost: Host = {
  now: () => Date.now(),
  list: (dir) =>
    readdirSync(dir, { withFileTypes: true }).map((entry) => ({
      name: entry.name,
      isDirectory: entry.isDirectory(),
      mtimeMs: statSync(join(dir, entry.name)).mtimeMs,
    })),
  remove: (path) => rmSync(path, { recursive: true, force: true }),
  freeBytes: (path) => {
    const stats = statfsSync(path);
    return Number(stats.bavail) * Number(stats.bsize);
  },
  readState: (path) => {
    if (!existsSync(path)) return null;
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) &&
      typeof parsed.logId === "number" &&
      typeof parsed.logTime === "number"
      ? { logId: parsed.logId, logTime: parsed.logTime }
      : null;
  },
  writeState: (path, state) =>
    writeFileSync(path, `${JSON.stringify(state)}\n`),
};

const gb = (bytes: number) => `${(bytes / GIB).toFixed(1)} GB`;

function cleanup(
  config: JanitorConfig,
  host: Host,
  interDir: string,
  queued: Set<number>,
): number {
  const plan = planCleanup(
    host.list(interDir),
    queued,
    host.now(),
    config.graceMs,
  );
  log(
    "INFO",
    `${interDir}: ${plan.remove.length} orphaned, ${plan.queued.length} queued, ${plan.young.length} within the grace period, ${plan.foreign.length} not NZBGet's`,
  );
  let failed = 0;
  for (const entry of plan.remove) {
    const path = join(interDir, entry.name);
    const age = ((host.now() - entry.mtimeMs) / HOUR_MS).toFixed(1);
    if (config.dryRun) {
      log("INFO", `would delete ${path} (NZBID not queued, idle ${age}h)`);
      continue;
    }
    try {
      host.remove(path);
      log("OK", `deleted ${path} (NZBID not queued, idle ${age}h)`);
    } catch (error) {
      failed++;
      log(
        "ERROR",
        `delete ${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return failed;
}

export async function run(
  config: JanitorConfig,
  host: Host = nodeHost,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const client = new NzbgetClient(
    config.url,
    config.username,
    config.password,
    fetcher,
  );
  const interDir = config.interDir || (await configuredInterDir(client));
  let failed = 0;
  if (interDir) {
    assertInside(interDir, config.downloadsPath);
    failed += cleanup(config, host, interDir, await queuedIds(client));
  } else {
    log("INFO", "NZBGet has no InterDir: nothing to clean up");
  }

  const status = await client.call("status");
  if (!isRecord(status)) throw new Error("NZBGet status: no JSON object");
  const paused = status.DownloadPaused === true;
  const freeBytes = host.freeBytes(interDir || config.downloadsPath);
  const warning = paused
    ? lowDiskPause(await recentLog(client, config.logEntries))
    : null;
  const decision = decideResume({
    paused,
    warning,
    state: paused ? host.readState(config.stateFile) : null,
    freeBytes,
    resumeFreeBytes: config.resumeFreeBytes,
  });
  if (!decision.resume || !warning) {
    log("INFO", `not resuming: ${decision.reason}`);
  } else if (config.dryRun) {
    log("INFO", `would resume download: ${decision.reason}`);
  } else {
    if ((await client.call("resumedownload")) !== true) {
      throw new Error("NZBGet resumedownload did not return true");
    }
    host.writeState(config.stateFile, {
      logId: warning.id,
      logTime: warning.time,
    });
    log("OK", `resumed download: ${decision.reason}`);
  }
  log(
    failed ? "ERROR" : "OK",
    `done: ${gb(freeBytes)} free, ${failed} failed deletions${config.dryRun ? " (dry run)" : ""}`,
  );
  return failed > 0 ? 1 : 0;
}

export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  host: Host = nodeHost,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  try {
    const config = readJanitorConfig(argv, env, (path) =>
      readFileSync(path, "utf8"),
    );
    if (config === "help") {
      process.stdout.write(`${HELP}\n`);
      return 0;
    }
    return await run(config, host, fetcher);
  } catch (error) {
    log("ERROR", error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main(Bun.argv.slice(2), process.env));
}
