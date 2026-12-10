#!/usr/bin/env bun

/**
 * policy-test.ts
 *
 * Fixture test runner for the conftest/Rego policies in tests/policy/.
 *
 * For every tests/policy/negative/<rule-id>.yaml (whose first line is a
 * `# expect: <rule-id>` header) this asserts conftest reports at least one
 * failure whose message is prefixed `[<rule-id>]`. For every
 * tests/policy/positive/*.yaml this asserts conftest reports zero failures.
 *
 * This complements (does not replace) the Rego unit tests run by
 * `conftest verify -p tests/policy`.
 *
 * Usage:
 *   bun scripts/policy-test.ts
 *   bun scripts/policy-test.ts --help
 *   bun scripts/policy-test.ts --policy-dir tests/policy --fixtures-dir tests/policy
 *   bun scripts/policy-test.ts --conftest .tools/conftest
 *
 * Exit codes: 0 = all fixtures behave as expected; 1 = any mismatch.
 */

import { readdir, readFile, stat } from "node:fs/promises";
import { isNotFound } from "./lib/errors.ts";

// ============================================================================
// Logging
// ============================================================================
const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
const red = (s: string) => `\x1b[31m${s}\x1b[0m`;

const log = {
  info: (msg: string) => console.log(`${cyan("INFO")}  ${msg}`),
  ok: (msg: string) => console.log(`${green("OK")}    ${msg}`),
  error: (msg: string) => console.error(`${red("ERROR")} ${msg}`),
};

// ============================================================================
// CLI args
// ============================================================================
interface Args {
  help: boolean;
  policyDir: string;
  fixturesDir: string;
  conftest: string;
}

// requireValue returns argv[i], failing with exit 2 if it's missing or is
// itself another flag (e.g. `--policy-dir --conftest x`, or `--policy-dir`
// as the last argument) — a bare value-taking flag with nothing after it is
// an argument error, not "use the default".
function requireValue(argv: string[], i: number, flag: string): string {
  const v = argv[i];
  if (v === undefined || v.startsWith("--")) {
    log.error(`${flag} requires a value`);
    process.exit(2);
  }
  return v;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    help: false,
    policyDir: "tests/policy",
    fixturesDir: "tests/policy",
    conftest: "conftest",
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") {
      args.help = true;
    } else if (a === "--policy-dir") {
      args.policyDir = requireValue(argv, ++i, "--policy-dir");
    } else if (a.startsWith("--policy-dir=")) {
      args.policyDir = a.slice("--policy-dir=".length);
    } else if (a === "--fixtures-dir") {
      args.fixturesDir = requireValue(argv, ++i, "--fixtures-dir");
    } else if (a.startsWith("--fixtures-dir=")) {
      args.fixturesDir = a.slice("--fixtures-dir=".length);
    } else if (a === "--conftest") {
      args.conftest = requireValue(argv, ++i, "--conftest");
    } else if (a.startsWith("--conftest=")) {
      args.conftest = a.slice("--conftest=".length);
    } else {
      log.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return args;
}

function printHelp(): void {
  console.log(`policy-test.ts — conftest/Rego policy fixture test runner

Usage:
  bun scripts/policy-test.ts [flags]

Flags:
  --help, -h             Show this help and exit 0
  --policy-dir <dir>      Rego policy directory (default: tests/policy)
  --fixtures-dir <dir>    Directory containing negative/ and positive/ fixtures
                          (default: tests/policy)
  --conftest <path>       conftest binary to invoke (default: conftest)

Behavior:
  For each <fixtures-dir>/negative/<rule-id>.yaml (first line "# expect: <rule-id>"),
  asserts conftest reports a failure whose message starts with "[<rule-id>]".
  For each <fixtures-dir>/positive/*.yaml, asserts conftest reports zero failures.

Exit codes:
  0  All fixtures matched their expectation
  1  Any fixture mismatched, or conftest could not be run
  2  Argument error
`);
}

// ============================================================================
// conftest invocation
// ============================================================================
interface ConftestFailure {
  msg: string;
}

interface ConftestResult {
  filename: string;
  namespace: string;
  successes?: number;
  failures?: ConftestFailure[];
}

async function runConftest(
  conftestBin: string,
  policyDir: string,
  dataFile: string,
  file: string,
): Promise<ConftestResult[]> {
  const cmd = Bun.spawn(
    [
      conftestBin,
      "test",
      "-p",
      policyDir,
      "--all-namespaces",
      "--data",
      dataFile,
      "-o",
      "json",
      file,
    ],
    { stdin: "inherit", stdout: "pipe", stderr: "pipe" },
  );
  const [stdoutText, stderrText, code] = await Promise.all([
    new Response(cmd.stdout).text(),
    new Response(cmd.stderr).text(),
    cmd.exited,
  ]);

  // conftest test exits non-zero both on policy failures (expected — that's
  // what we're testing for) and on real errors (missing binary, bad Rego).
  // Only a real error produces no parseable JSON on stdout.
  let parsed: ConftestResult[];
  try {
    parsed = JSON.parse(stdoutText);
  } catch {
    throw new Error(
      `conftest failed to run against ${file} (exit ${code}):\n${
        stderrText || stdoutText
      }`,
    );
  }
  return parsed;
}

function allFailureMessages(results: ConftestResult[]): string[] {
  const out: string[] = [];
  for (const r of results) {
    for (const f of r.failures ?? []) out.push(f.msg);
  }
  return out;
}

// ============================================================================
// Rule coverage
// ============================================================================
// Kept in sync by hand with the rule ids implemented across
// tests/policy/*.rego (see tests/policy/README.md's rule table). A rule
// with no negative fixture at all would mean nothing ever proves it fires.
const ALL_RULE_IDS = [
  "workflows-auth",
  "workflows-metrics",
  "grafana-sidecar-reload",
  "app-finalizer",
  "app-sync-wave",
  "app-ssa",
  "app-automated",
  "image-latest",
  "container-resources",
  "inline-secret",
  "hostname-domain",
  "appset-finalizer",
  "appset-ssa",
  "appset-project",
  "appset-automated",
  "openclaw-envfrom",
  "openclaw-dead-credential",
  "openclaw-credential-ref",
  "openclaw-provider-unwired",
  "openclaw-state-perms",
];

// ============================================================================
// Fixture discovery
// ============================================================================
async function listYamlFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (
        entry.isFile() &&
        entry.name.endsWith(".yaml") &&
        !entry.name.startsWith("_")
      ) {
        out.push(`${dir}/${entry.name}`);
      }
    }
  } catch (err) {
    if (isNotFound(err)) return [];
    throw err;
  }
  out.sort();
  return out;
}

async function expectedRuleId(file: string): Promise<string> {
  const text = await readFile(file, "utf8");
  const firstLine = text.split("\n", 1)[0];
  const m = firstLine.match(/^#\s*expect:\s*(\S+)\s*$/);
  if (!m) {
    throw new Error(
      `${file}: first line must be "# expect: <rule-id>", got ${JSON.stringify(
        firstLine,
      )}`,
    );
  }
  return m[1];
}

// ============================================================================
// Test cases
// ============================================================================
interface CaseResult {
  name: string;
  kind: "negative" | "positive";
  expect: string;
  ok: boolean;
  detail: string;
}

async function runNegativeCase(
  args: Args,
  file: string,
  dataFile: string,
): Promise<CaseResult> {
  const expect = await expectedRuleId(file);
  const name = file.split("/").pop()!;
  try {
    const results = await runConftest(
      args.conftest,
      args.policyDir,
      dataFile,
      file,
    );
    const messages = allFailureMessages(results);
    const prefix = `[${expect}]`;
    const matched = messages.some((m) => m.startsWith(prefix));
    if (matched) {
      return { name, kind: "negative", expect, ok: true, detail: "" };
    }
    const got =
      messages.length > 0 ? messages.join("; ") : "(no failures reported)";
    return {
      name,
      kind: "negative",
      expect,
      ok: false,
      detail: `expected a failure prefixed "${prefix}", got: ${got}`,
    };
  } catch (err) {
    return {
      name,
      kind: "negative",
      expect,
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function runPositiveCase(
  args: Args,
  file: string,
  dataFile: string,
): Promise<CaseResult> {
  const name = file.split("/").pop()!;
  try {
    const results = await runConftest(
      args.conftest,
      args.policyDir,
      dataFile,
      file,
    );
    const messages = allFailureMessages(results);
    if (messages.length === 0) {
      return { name, kind: "positive", expect: "(none)", ok: true, detail: "" };
    }
    return {
      name,
      kind: "positive",
      expect: "(none)",
      ok: false,
      detail: `expected zero failures, got: ${messages.join("; ")}`,
    };
  } catch (err) {
    return {
      name,
      kind: "positive",
      expect: "(none)",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

// ============================================================================
// Results table
// ============================================================================
function printResultsTable(results: CaseResult[]): void {
  console.log("");
  console.log("Policy Fixture Results");
  console.log("=======================");
  const pad = (s: string, n: number) =>
    s + " ".repeat(Math.max(0, n - s.length));
  console.log(
    `${pad("Kind", 10)}${pad("Fixture", 28)}${pad("Expect", 20)}Result`,
  );
  console.log(
    `${pad("----", 10)}${pad("-------", 28)}${pad("------", 20)}------`,
  );
  for (const r of results) {
    const cell = r.ok ? green("PASS") : red("FAIL");
    console.log(
      `${pad(r.kind, 10)}${pad(r.name, 28)}${pad(r.expect, 20)}${cell}`,
    );
  }
  console.log("");
  for (const r of results) {
    if (!r.ok) console.log(red(`--- ${r.name}: ${r.detail}`));
  }
}

// ============================================================================
// Main
// ============================================================================
async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    return 0;
  }

  const negativeDir = `${args.fixturesDir}/negative`;
  const positiveDir = `${args.fixturesDir}/positive`;
  const dataFile = `${negativeDir}/_data.yaml`;

  try {
    await stat(dataFile);
  } catch {
    log.error(`missing ${dataFile} (needed for --data)`);
    return 1;
  }

  const negativeFiles = await listYamlFiles(negativeDir);
  const positiveFiles = await listYamlFiles(positiveDir);

  if (negativeFiles.length === 0) {
    log.error(`no fixtures found under ${negativeDir}`);
    return 1;
  }

  log.info(
    `Running ${negativeFiles.length} negative and ${positiveFiles.length} positive fixture(s) with ${args.conftest}`,
  );

  const results: CaseResult[] = [];

  // Rule coverage: every rule id in ALL_RULE_IDS must have at least one
  // negative fixture that expects it (a fixture like
  // exempt-missing-reason.yaml can expect a rule id other than its own
  // filename, so this reads each fixture's "# expect:" header rather than
  // just checking filenames).
  const coveredRuleIds = new Set<string>();
  for (const f of negativeFiles) {
    coveredRuleIds.add(await expectedRuleId(f));
  }
  for (const ruleId of ALL_RULE_IDS) {
    const ok = coveredRuleIds.has(ruleId);
    results.push({
      name: "(rule coverage)",
      kind: "negative",
      expect: ruleId,
      ok,
      detail: ok
        ? ""
        : `no negative fixture under ${negativeDir} expects "${ruleId}"`,
    });
  }

  for (const f of negativeFiles) {
    results.push(await runNegativeCase(args, f, dataFile));
  }
  for (const f of positiveFiles) {
    results.push(await runPositiveCase(args, f, dataFile));
  }

  printResultsTable(results);

  const allOk = results.every((r) => r.ok);
  if (allOk) {
    log.ok(`All ${results.length} policy fixtures behaved as expected`);
    return 0;
  }
  const failCount = results.filter((r) => !r.ok).length;
  log.error(
    `${failCount} of ${results.length} policy fixtures mismatched — see table above`,
  );
  return 1;
}

if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (err) {
    log.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
