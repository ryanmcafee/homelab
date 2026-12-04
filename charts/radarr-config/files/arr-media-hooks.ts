#!/usr/bin/env bun
/**
 * arr-media-hooks.ts
 *
 * Keeps Sonarr or Radarr wired to media-normalize.ts
 * (docs/runbooks/media-normalize.md). Runs from a ConfigMap in the stock
 * oven/bun image next to arr-import-sweep.ts, whose API client it reuses; the
 * two chart copies are identical.
 *
 * 1. Media management: Import Extra Files on, with every extension in
 *    EXTRA_FILE_EXTENSIONS, so the .srt sidecars NZBGet writes are imported.
 * 2. A Custom Script connection HOOK_NAME running HOOK_SCRIPT_PATH on import
 *    and on upgrade only (created, or updated when it drifted). Saving makes
 *    the app run the script once with eventtype Test, so the app's pod must
 *    already mount the script.
 *
 * Idempotent: a compliant app gets no write. --dry-run reports and writes nothing.
 *
 * Environment (flags override):
 *   ARR_URL               e.g. http://sonarr.media.svc.cluster.local:8989 (--url)
 *   ARR_API_KEY           API key; else read from CONFIG_XML (<ApiKey>)
 *   CONFIG_XML            default /app-config/config.xml
 *   DRY_RUN               true: report, change nothing (--dry-run)
 *   HOOK_NAME             default Media Normalize
 *   HOOK_SCRIPT_PATH      default /media-normalize/media-normalize.ts
 *   EXTRA_FILE_EXTENSIONS comma-separated, default srt
 */

import { readFileSync } from "node:fs";
import { Client, log } from "./arr-import-sweep.ts";

export interface HooksConfig {
  url: string;
  apiKey: string;
  dryRun: boolean;
  hookName: string;
  scriptPath: string;
  extensions: string[];
}

type Json = Record<string, unknown>;

const HELP = `Usage: bun arr-media-hooks.ts [--url URL] [--dry-run]

Turns on Import Extra Files (srt) and keeps a Custom Script connection that
runs media-normalize.ts on import and upgrade. --dry-run reports the changes
and writes nothing. Environment: see the header of this file.`;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const records = (value: unknown): Json[] =>
  Array.isArray(value) ? value.filter(isRecord) : [];

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

export function readHooksConfig(
  argv: string[],
  env: Record<string, string | undefined>,
  readFile: (path: string) => string,
): HooksConfig | "help" {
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
  return {
    url: url.replace(/\/+$/, ""),
    apiKey,
    dryRun,
    hookName: env.HOOK_NAME || "Media Normalize",
    scriptPath: env.HOOK_SCRIPT_PATH || "/media-normalize/media-normalize.ts",
    extensions: splitExtensions(env.EXTRA_FILE_EXTENSIONS || "srt"),
  };
}

const splitExtensions = (value: string) =>
  value
    .split(/[,;\s]+/)
    .map((ext) => ext.trim().replace(/^\./, "").toLowerCase())
    .filter(Boolean);

/** The media management body to PUT, or null when it already complies. */
export function mediaManagementUpdate(
  current: Json,
  extensions: string[],
): Json | null {
  const present = splitExtensions(
    typeof current.extraFileExtensions === "string"
      ? current.extraFileExtensions
      : "",
  );
  const missing = extensions.filter((ext) => !present.includes(ext));
  if (current.importExtraFiles === true && missing.length === 0) return null;
  const listed =
    typeof current.extraFileExtensions === "string"
      ? current.extraFileExtensions.trim()
      : "";
  return {
    ...current,
    importExtraFiles: true,
    extraFileExtensions: [listed, ...missing].filter(Boolean).join(","),
  };
}

const EVENTS = new Set(["onDownload", "onUpgrade"]);

export function desiredNotification(
  schema: Json,
  existing: Json | undefined,
  name: string,
  scriptPath: string,
): Json {
  const base: Json = existing ? { ...existing } : { ...schema, tags: [] };
  for (const [key, value] of Object.entries(schema)) {
    if (/^on[A-Z]/.test(key) && typeof value === "boolean") {
      base[key] = EVENTS.has(key);
    }
  }
  const values: Record<string, string> = { path: scriptPath, arguments: "" };
  base.name = name;
  base.fields = records(schema.fields).map((field) => {
    const key = typeof field.name === "string" ? field.name : "";
    return key in values ? { ...field, value: values[key] } : field;
  });
  return base;
}

const fieldValue = (notification: Json, name: string) =>
  records(notification.fields).find((field) => field.name === name)?.value;

export function notificationMatches(existing: Json, desired: Json): boolean {
  for (const [key, value] of Object.entries(desired)) {
    if (/^on[A-Z]/.test(key) && existing[key] !== value) return false;
  }
  return (
    existing.name === desired.name &&
    fieldValue(existing, "path") === fieldValue(desired, "path")
  );
}

async function ensureMediaManagement(
  client: Client,
  config: HooksConfig,
): Promise<void> {
  const current = await client.request("GET", "/config/mediamanagement");
  if (!isRecord(current)) throw new Error("media management is not an object");
  const update = mediaManagementUpdate(current, config.extensions);
  if (!update) return;
  const summary = `import extra files (${update.extraFileExtensions})`;
  if (config.dryRun) {
    log("INFO", `would enable ${summary}`);
    return;
  }
  await client.request("PUT", `/config/mediamanagement/${current.id}`, update);
  log("OK", `enabled ${summary}`);
}

async function ensureHook(client: Client, config: HooksConfig): Promise<void> {
  const existing = records(await client.request("GET", "/notification")).find(
    (n) => n.name === config.hookName,
  );
  const schema = records(
    await client.request("GET", "/notification/schema"),
  ).find((s) => s.implementation === "CustomScript");
  if (!schema) throw new Error("no CustomScript notification schema");
  const desired = desiredNotification(
    schema,
    existing,
    config.hookName,
    config.scriptPath,
  );
  if (existing && notificationMatches(existing, desired)) return;
  const verb = existing ? "update" : "create";
  const summary = `custom script ${config.hookName} -> ${config.scriptPath} (import, upgrade)`;
  if (config.dryRun) {
    log("INFO", `would ${verb} ${summary}`);
    return;
  }
  if (existing) {
    await client.request("PUT", `/notification/${existing.id}`, desired);
  } else {
    await client.request("POST", "/notification", desired, { once: true });
  }
  log("OK", `${verb}d ${summary}`);
}

export async function enforce(
  config: HooksConfig,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const client = new Client(
    `${config.url}/api/v3`,
    { "X-Api-Key": config.apiKey },
    fetcher,
  );
  let failed = 0;
  const steps: [
    string,
    (client: Client, config: HooksConfig) => Promise<void>,
  ][] = [
    ["media management", ensureMediaManagement],
    ["custom script", ensureHook],
  ];
  for (const [what, step] of steps) {
    try {
      await step(client, config);
    } catch (error) {
      failed++;
      log("ERROR", `${what}: ${errorMessage(error)}`);
    }
  }
  log(
    failed ? "ERROR" : "OK",
    `done: ${failed} failed${config.dryRun ? " (dry run)" : ""}`,
  );
  return failed > 0 ? 1 : 0;
}

export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  try {
    const config = readHooksConfig(argv, env, (path) =>
      readFileSync(path, "utf8"),
    );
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
