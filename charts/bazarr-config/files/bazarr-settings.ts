#!/usr/bin/env bun
/**
 * bazarr-settings.ts
 *
 * Keeps Bazarr fetching an external .srt for every movie and episode
 * (docs/apps/bazarr.md). Runs from a ConfigMap in the stock oven/bun image.
 *
 * 1. Sonarr and Radarr connections (in-cluster Services, their API keys).
 * 2. The opensubtitles.com provider with the account from 1Password, added to
 *    the enabled providers (others are kept). Skipped without credentials.
 * 3. LANGUAGE enabled and a language profile PROFILE_NAME (created once, other
 *    profiles kept), the default for new series and movies and assigned to
 *    every series and movie that has no profile.
 * 4. Embedded PGS and VobSub tracks do not count as subtitles, so Bazarr fetches
 *    an .srt for files that only have image subtitles.
 * 5. Post-processing: POSTPROCESSING_CMD after each download, which queues the
 *    media file for media-normalize.ts so its image subtitles are stripped.
 *
 * Idempotent: a compliant Bazarr gets no write. --dry-run reports and writes nothing.
 *
 * Environment (flags override):
 *   BAZARR_URL              default http://bazarr.media.svc.cluster.local:6767
 *   BAZARR_API_KEY          else auth.apikey from BAZARR_CONFIG
 *   BAZARR_CONFIG           default /bazarr-config/config/config.yaml
 *   SONARR_HOST, SONARR_PORT, SONARR_API_KEY   default sonarr.media.svc.cluster.local, 8989
 *   RADARR_HOST, RADARR_PORT, RADARR_API_KEY   default radarr.media.svc.cluster.local, 7878
 *   OPENSUBTITLES_USERNAME, OPENSUBTITLES_PASSWORD
 *   LANGUAGE                default en
 *   PROFILE_NAME            default English
 *   POSTPROCESSING_CMD      default runs media-normalize.ts --queue {{episode}}
 *   DRY_RUN                 true: report, change nothing (--dry-run)
 */

import { readFileSync } from "node:fs";

type Json = Record<string, unknown>;

interface Service {
  host: string;
  port: number;
  apiKey: string;
}

export interface Desired {
  language: string;
  profileName: string;
  postprocessingCmd: string;
  sonarr: Service;
  radarr: Service;
  opensubtitles: { username: string; password: string };
}

interface Config {
  url: string;
  apiKey: string;
  dryRun: boolean;
  desired: Desired;
}

const COLORS = { INFO: "\x1b[36m", OK: "\x1b[32m", ERROR: "\x1b[31m" };

function log(level: keyof typeof COLORS, message: string): void {
  const line = `${new Date().toISOString()} ${COLORS[level]}${level}\x1b[0m ${message}\n`;
  (level === "ERROR" ? process.stderr : process.stdout).write(line);
}

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const records = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const HELP = `Usage: bun bazarr-settings.ts [--dry-run]

Wires Bazarr to Sonarr, Radarr and opensubtitles.com, keeps an English
language profile on every series and movie and runs media-normalize after each
subtitle download. --dry-run reports the changes and writes nothing.
Environment: see the header of this file.`;

export const DEFAULT_POSTPROCESSING_CMD =
  "/opt/media-tools/bun /media-normalize/media-normalize.ts --queue {{episode}}";

export function apiKeyFromConfig(yaml: string): string {
  let inAuth = false;
  for (const line of yaml.split("\n")) {
    if (/^\S/.test(line)) inAuth = /^auth:\s*$/.test(line);
    const match = inAuth ? /^\s+apikey:\s*['"]?([^'"\s]+)/.exec(line) : null;
    if (match) return match[1];
  }
  return "";
}

const port = (value: string | undefined, fallback: number) => {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) ? parsed : fallback;
};

export function readConfig(
  argv: string[],
  env: Record<string, string | undefined>,
  readFile: (path: string) => string,
): Config | "help" {
  let dryRun = env.DRY_RUN === "true";
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--dry-run") dryRun = true;
    else throw new Error(`unknown argument ${arg} (see --help)`);
  }
  let apiKey = env.BAZARR_API_KEY ?? "";
  if (!apiKey) {
    const path = env.BAZARR_CONFIG || "/bazarr-config/config/config.yaml";
    apiKey = apiKeyFromConfig(readFile(path));
    if (!apiKey)
      throw new Error(`no BAZARR_API_KEY and no auth.apikey in ${path}`);
  }
  return {
    url: (
      env.BAZARR_URL || "http://bazarr.media.svc.cluster.local:6767"
    ).replace(/\/+$/, ""),
    apiKey,
    dryRun,
    desired: {
      language: env.LANGUAGE || "en",
      profileName: env.PROFILE_NAME || "English",
      postprocessingCmd: env.POSTPROCESSING_CMD || DEFAULT_POSTPROCESSING_CMD,
      sonarr: {
        host: env.SONARR_HOST || "sonarr.media.svc.cluster.local",
        port: port(env.SONARR_PORT, 8989),
        apiKey: env.SONARR_API_KEY ?? "",
      },
      radarr: {
        host: env.RADARR_HOST || "radarr.media.svc.cluster.local",
        port: port(env.RADARR_PORT, 7878),
        apiKey: env.RADARR_API_KEY ?? "",
      },
      opensubtitles: {
        username: env.OPENSUBTITLES_USERNAME ?? "",
        password: env.OPENSUBTITLES_PASSWORD ?? "",
      },
    },
  };
}

/** Settings as "section.key" -> value, for the parts that can be configured. */
export function desiredSettings(
  desired: Desired,
  profileId: number,
  currentProviders: string[],
): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  const apps = [
    ["sonarr", desired.sonarr, "serie"],
    ["radarr", desired.radarr, "movie"],
  ] satisfies [string, Service, string][];
  for (const [app, service, kind] of apps) {
    if (!service.apiKey) continue;
    fields[`general.use_${app}`] = true;
    fields[`${app}.ip`] = service.host;
    fields[`${app}.port`] = service.port;
    fields[`${app}.base_url`] = "/";
    fields[`${app}.ssl`] = false;
    fields[`${app}.apikey`] = service.apiKey;
    fields[`general.${kind}_default_enabled`] = true;
    fields[`general.${kind}_default_profile`] = profileId;
  }
  const { username, password } = desired.opensubtitles;
  if (username && password) {
    fields["general.enabled_providers"] = currentProviders.includes(
      "opensubtitlescom",
    )
      ? currentProviders
      : [...currentProviders, "opensubtitlescom"];
    fields["opensubtitlescom.username"] = username;
    fields["opensubtitlescom.password"] = password;
    fields["opensubtitlescom.use_hash"] = true;
  }
  fields["general.use_embedded_subs"] = true;
  fields["general.ignore_pgs_subs"] = true;
  fields["general.ignore_vobsub_subs"] = true;
  fields["general.use_postprocessing"] = true;
  fields["general.postprocessing_cmd"] = desired.postprocessingCmd;
  return fields;
}

const comparable = (value: unknown): string =>
  Array.isArray(value) ? JSON.stringify(value.map(String)) : String(value);

export function settingsChanges(
  current: Json,
  desired: Record<string, unknown>,
): Record<string, unknown> {
  const changes: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(desired)) {
    const [section, name] = key.split(".");
    const sectionValues = current[section];
    const now = isRecord(sectionValues) ? sectionValues[name] : undefined;
    if (now === undefined || comparable(now) !== comparable(value)) {
      changes[key] = value;
    }
  }
  return changes;
}

export function profilesUpdate(
  profiles: Json[],
  name: string,
  language: string,
): { id: number; profiles: Json[] | null } {
  const existing = profiles.find((p) => p.name === name);
  if (existing && typeof existing.profileId === "number") {
    return { id: existing.profileId, profiles: null };
  }
  const id =
    Math.max(
      0,
      ...profiles.map((p) =>
        typeof p.profileId === "number" ? p.profileId : 0,
      ),
    ) + 1;
  const profile = {
    profileId: id,
    name,
    cutoff: null,
    items: [
      {
        id: 1,
        language,
        audio_exclude: "False",
        audio_only_include: "False",
        hi: "False",
        forced: "False",
      },
    ],
    mustContain: [],
    mustNotContain: [],
    originalFormat: false,
  };
  return { id, profiles: [...profiles, profile] };
}

export function enabledLanguagesUpdate(
  languages: Json[],
  code: string,
): string[] | null {
  const enabled = languages
    .filter((l) => l.enabled === true && typeof l.code2 === "string")
    .map((l) => String(l.code2));
  return enabled.includes(code) ? null : [...enabled, code];
}

class Bazarr {
  constructor(
    private readonly url: string,
    private readonly apiKey: string,
    private readonly fetcher: typeof fetch,
  ) {}

  private async call(path: string, init: RequestInit = {}): Promise<unknown> {
    const response = await this.fetcher(`${this.url}${path}`, {
      ...init,
      signal: AbortSignal.timeout(60_000),
      headers: { "X-API-KEY": this.apiKey, ...init.headers },
    });
    if (!response.ok) {
      throw new Error(
        `${init.method ?? "GET"} ${path}: HTTP ${response.status}`,
      );
    }
    const body = await response.text();
    return body ? JSON.parse(body) : null;
  }

  get(path: string) {
    return this.call(path);
  }

  post(path: string, form: URLSearchParams) {
    return this.call(path, {
      method: "POST",
      body: form.toString(),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    });
  }
}

const formValue = (value: unknown): string[] =>
  Array.isArray(value) ? value.map(String) : [String(value)];

function settingsForm(
  changes: Record<string, unknown>,
  languages: string[] | null,
  profiles: Json[] | null,
): URLSearchParams {
  const form = new URLSearchParams();
  for (const [key, value] of Object.entries(changes)) {
    const name = `settings-${key.replace(".", "-")}`;
    for (const item of formValue(value)) form.append(name, item);
  }
  for (const code of languages ?? []) form.append("languages-enabled", code);
  if (profiles) form.append("languages-profiles", JSON.stringify(profiles));
  return form;
}

async function assignProfiles(
  bazarr: Bazarr,
  config: Config,
  profileId: number,
): Promise<void> {
  const kinds = [
    ["series", "sonarrSeriesId", "seriesid", config.desired.sonarr],
    ["movies", "radarrId", "radarrid", config.desired.radarr],
  ] satisfies [string, string, string, Service][];
  for (const [path, idField, formField, service] of kinds) {
    if (!service.apiKey) continue;
    const body = await bazarr.get(`/api/${path}?start=0&length=-1`);
    const items = records(isRecord(body) ? body.data : []);
    const ids = items
      .filter((item) => item.profileId === null || item.profileId === undefined)
      .map((item) => item[idField])
      .filter((id) => typeof id === "number");
    if (ids.length === 0) continue;
    if (config.dryRun) {
      log("INFO", `would assign profile ${profileId} to ${ids.length} ${path}`);
      continue;
    }
    const form = new URLSearchParams();
    for (const id of ids) {
      form.append(formField, String(id));
      form.append("profileid", String(profileId));
    }
    await bazarr.post(`/api/${path}`, form);
    log("OK", `assigned profile ${profileId} to ${ids.length} ${path}`);
  }
}

export async function enforce(
  config: Config,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const bazarr = new Bazarr(config.url, config.apiKey, fetcher);
  const { desired } = config;
  if (!desired.opensubtitles.username || !desired.opensubtitles.password) {
    log(
      "ERROR",
      "no opensubtitles.com account: add username and password to the 1Password item (docs/apps/bazarr.md)",
    );
  }
  const profiles = profilesUpdate(
    records(await bazarr.get("/api/system/languages/profiles")),
    desired.profileName,
    desired.language,
  );
  const languages = enabledLanguagesUpdate(
    records(await bazarr.get("/api/system/languages")),
    desired.language,
  );
  const current = await bazarr.get("/api/system/settings");
  if (!isRecord(current)) throw new Error("settings are not an object");
  const general = isRecord(current.general) ? current.general : {};
  const providers = Array.isArray(general.enabled_providers)
    ? general.enabled_providers.map(String)
    : [];
  const changes = settingsChanges(
    current,
    desiredSettings(desired, profiles.id, providers),
  );
  const keys = Object.keys(changes).filter((k) => !/password|apikey/.test(k));
  const summary = [
    ...keys,
    ...Object.keys(changes)
      .filter((k) => /password|apikey/.test(k))
      .map((k) => `${k} (secret)`),
    ...(languages ? [`languages ${languages.join(",")}`] : []),
    ...(profiles.profiles ? [`profile ${desired.profileName}`] : []),
  ];
  if (summary.length > 0) {
    if (config.dryRun) {
      log("INFO", `would set ${summary.join(", ")}`);
    } else {
      await bazarr.post(
        "/api/system/settings",
        settingsForm(changes, languages, profiles.profiles),
      );
      log("OK", `set ${summary.join(", ")}`);
    }
  }
  await assignProfiles(bazarr, config, profiles.id);
  log("OK", `done${config.dryRun ? " (dry run)" : ""}`);
  return desired.opensubtitles.username && desired.opensubtitles.password
    ? 0
    : 1;
}

export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  try {
    const config = readConfig(argv, env, (path) => readFileSync(path, "utf8"));
    if (config === "help") {
      process.stdout.write(`${HELP}\n`);
      return 0;
    }
    return await enforce(config, fetcher);
  } catch (error) {
    log("ERROR", errorMessage(error));
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main(Bun.argv.slice(2), process.env));
}
