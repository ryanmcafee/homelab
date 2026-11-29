/**
 * ci-fail-fast.ts
 *
 * Checks that every job of a pull_request-triggered workflow ends with the
 * fail-fast step (.github/actions/cancel-pr-ci-on-failure), which cancels the
 * PR head's other in-flight runs once the job fails. The step never cancels
 * its own run, so the failing job concludes `failure` instead of `cancelled`
 * and ci-autofix.yml sees it. ci-fail-fast_test.ts runs the check on the real
 * tree.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "./lib/yaml.ts";

export const WORKFLOWS_DIR = ".github/workflows";
export const AUTOFIX_WORKFLOW = "ci-autofix.yml";
export const ACTION_PATH = ".github/actions/cancel-pr-ci-on-failure/action.yml";
export const FAIL_FAST_USES = "./.github/actions/cancel-pr-ci-on-failure";
export const FAIL_FAST_IF = "failure() && github.event_name == 'pull_request'";
/** The workflow the action never cancels. */
export const PROTECTED_WORKFLOW = "Upgrade verification";

export interface Workflow {
  file: string;
  doc: Record<string, unknown>;
}

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dictOf(value: unknown): Dict {
  return isDict(value) ? value : {};
}

function stepsOf(job: Dict): Dict[] {
  return Array.isArray(job.steps) ? job.steps.filter(isDict) : [];
}

export function workflowName(workflow: Workflow): string {
  return typeof workflow.doc.name === "string"
    ? workflow.doc.name
    : workflow.file;
}

export function isPullRequestTriggered(doc: Dict): boolean {
  const on = doc.on;
  if (typeof on === "string") return on === "pull_request";
  if (Array.isArray(on)) return on.includes("pull_request");
  return isDict(on) && "pull_request" in on;
}

function checksOutWorkspaceRoot(step: Dict): boolean {
  return (
    typeof step.uses === "string" &&
    step.uses.startsWith("actions/checkout@") &&
    dictOf(step.with).path === undefined
  );
}

/** Label-triggered cold draws report a measured verdict, not a PR check, so they never cancel PR CI. */
export const EXEMPT_JOBS: Readonly<Record<string, readonly string[]>> = {
  "kind-cold-draw.yml": ["resolve", "draw"],
  "toolchain-bootstrap.yml": ["cold-install"],
};

/**
 * A local action needs the repository in the workspace, and a push-only job
 * never sees a pull_request event, so neither needs the step.
 */
export function isExempt(job: Dict): boolean {
  return (
    !stepsOf(job).some(checksOutWorkspaceRoot) ||
    job.if === "github.event_name == 'push'"
  );
}

export function parseAutofixWorkflows(autofix: Dict): string[] {
  const workflows = dictOf(dictOf(autofix.on).workflow_run).workflows;
  if (!Array.isArray(workflows) || workflows.length === 0) {
    throw new Error(
      `${AUTOFIX_WORKFLOW}: on.workflow_run.workflows is missing or empty`,
    );
  }
  return workflows.map(String);
}

function jobFindings(
  where: string,
  job: Dict,
  topPermissions: unknown,
): string[] {
  const findings: string[] = [];
  const last = stepsOf(job).at(-1) ?? {};
  if (last.uses !== FAIL_FAST_USES) {
    return [`${where}: the last step must be \`uses: ${FAIL_FAST_USES}\``];
  }
  if (last.if !== FAIL_FAST_IF) {
    findings.push(`${where}: the fail-fast step needs \`if: ${FAIL_FAST_IF}\``);
  }
  if (last["continue-on-error"] !== true) {
    findings.push(`${where}: the fail-fast step needs continue-on-error: true`);
  }
  if (last.with !== undefined) {
    findings.push(`${where}: the fail-fast step takes no inputs`);
  }
  const permissions = dictOf(job.permissions ?? topPermissions);
  if (permissions.actions !== "write") {
    findings.push(
      `${where}: the token needs \`actions: write\` (job or workflow permissions) to cancel runs`,
    );
  }
  return findings;
}

/** Every way the workflows disagree with the fail-fast contract. */
export function failFastFindings(
  workflows: readonly Workflow[],
  autofixWorkflows: readonly string[],
): string[] {
  const names = new Set(workflows.map(workflowName));
  const findings = autofixWorkflows
    .filter((name) => !names.has(name))
    .map(
      (name) =>
        `${AUTOFIX_WORKFLOW}: listens to "${name}", which no workflow is named`,
    );
  for (const workflow of workflows) {
    if (!isPullRequestTriggered(workflow.doc)) continue;
    for (const [id, job] of Object.entries(dictOf(workflow.doc.jobs))) {
      if (!isDict(job) || isExempt(job)) continue;
      if (EXEMPT_JOBS[workflow.file]?.includes(id)) continue;
      findings.push(
        ...jobFindings(
          `${workflow.file} job ${id}`,
          job,
          workflow.doc.permissions,
        ),
      );
    }
  }
  return findings;
}

/** The workflow name the action's PROTECTED_WORKFLOW env never cancels. */
export function actionProtectedWorkflow(action: Dict): string | undefined {
  const steps = dictOf(action.runs).steps;
  if (!Array.isArray(steps)) return undefined;
  for (const step of steps) {
    const value = dictOf(dictOf(step).env).PROTECTED_WORKFLOW;
    if (typeof value === "string") return value;
  }
  return undefined;
}

export function readYaml(path: string): Dict {
  return dictOf(parse(readFileSync(path, "utf8")));
}

export function readWorkflows(dir = WORKFLOWS_DIR): Workflow[] {
  return readdirSync(dir)
    .filter((file) => /\.ya?ml$/.test(file))
    .sort()
    .map((file) => ({ file, doc: readYaml(join(dir, file)) }));
}
