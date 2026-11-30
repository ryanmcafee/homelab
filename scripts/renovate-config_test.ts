#!/usr/bin/env -S bun test
/**
 * Group assignments of the real .github/renovate.json5: packageRules apply in
 * order and a later groupName overrides an earlier one, so a broad group listed
 * after a narrow one silently steals its packages.
 *
 *   bun test scripts/renovate-config_test.ts
 */

import { readFileSync } from "node:fs";
import { expect, test } from "bun:test";

interface PackageRule {
  groupName?: string;
  matchPackageNames?: string[];
  matchDatasources?: string[];
  matchFileNames?: string[];
  matchManagers?: string[];
}

interface Dependency {
  depName: string;
  datasource: string;
  packageFile: string;
  manager: string;
}

function isStringList(value: unknown): value is string[] | undefined {
  return (
    value === undefined ||
    (Array.isArray(value) && value.every((item) => typeof item === "string"))
  );
}

function isPackageRule(value: unknown): value is PackageRule {
  if (typeof value !== "object" || value === null) return false;
  const rule: Record<string, unknown> = { ...value };
  return (
    (rule.groupName === undefined || typeof rule.groupName === "string") &&
    isStringList(rule.matchPackageNames) &&
    isStringList(rule.matchDatasources) &&
    isStringList(rule.matchFileNames) &&
    isStringList(rule.matchManagers)
  );
}

function loadPackageRules(): PackageRule[] {
  const parsed: unknown = Bun.JSON5.parse(
    readFileSync(new URL("../.github/renovate.json5", import.meta.url), "utf8"),
  );
  const rules =
    typeof parsed === "object" && parsed !== null && "packageRules" in parsed
      ? parsed.packageRules
      : undefined;
  if (!Array.isArray(rules) || !rules.every(isPackageRule)) {
    throw new Error(".github/renovate.json5 has no valid packageRules array");
  }
  return rules;
}

const packageRules = loadPackageRules();

function matchesPattern(pattern: string, value: string): boolean {
  const regex = pattern.match(/^\/(.*)\/$/);
  return regex ? new RegExp(regex[1]).test(value) : pattern === value;
}

function matchesGlob(pattern: string, value: string): boolean {
  return new Bun.Glob(pattern).match(value);
}

function matchesList(
  patterns: string[] | undefined,
  value: string,
  matches: (pattern: string, value: string) => boolean,
): boolean {
  if (!patterns) return true;
  const negated = patterns.filter((p) => p.startsWith("!"));
  const positive = patterns.filter((p) => !p.startsWith("!"));
  if (negated.some((p) => matches(p.slice(1), value))) return false;
  return positive.length === 0 || positive.some((p) => matches(p, value));
}

function groupOf(dep: Dependency): string | undefined {
  let group: string | undefined;
  for (const rule of packageRules) {
    const applies =
      matchesList(rule.matchPackageNames, dep.depName, matchesPattern) &&
      matchesList(rule.matchDatasources, dep.datasource, (a, b) => a === b) &&
      matchesList(rule.matchManagers, dep.manager, (a, b) => a === b) &&
      matchesList(rule.matchFileNames, dep.packageFile, matchesGlob);
    if (applies && rule.groupName) group = rule.groupName;
  }
  return group;
}

const litellmPins: Dependency[] = [
  "configuration/versions.yaml",
  "charts/applications/values.yaml",
].flatMap((packageFile) =>
  ["ghcr.io/berriai/litellm", "ghcr.io/berriai/litellm/chart/litellm"].map(
    (depName) => ({
      depName,
      datasource: "docker",
      packageFile,
      manager: "regex",
    }),
  ),
);

test.each(litellmPins)(
  "$packageFile $depName bumps in the LiteLLM group",
  (dep) => {
    expect(groupOf(dep)).toBe("LiteLLM");
  },
);

test("other docker images outside versions.yaml stay in Container images", () => {
  expect(
    groupOf({
      depName: "ghcr.io/example/tool",
      datasource: "docker",
      packageFile: "Dockerfile.toolchain",
      manager: "dockerfile",
    }),
  ).toBe("Container images");
});
