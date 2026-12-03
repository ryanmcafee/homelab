import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { parse, stringify } from "./lib/yaml.ts";
import { checkBoundary, githubExpression } from "./toolchain-policy";

const workflowToken = `GITHUB_TOKEN: ${githubExpression("github.token")}`;

const workflow = readFileSync(
  new URL("../.github/workflows/toolchain-bootstrap.yml", import.meta.url),
  "utf8",
);
const dockerfile = readFileSync(
  new URL("../Dockerfile.toolchain", import.meta.url),
  "utf8",
);

function withUbuntu(text: string, release: string): string {
  return text.replace(/ubuntu:\d+\.\d+/, `ubuntu:${release}`);
}

test("committed workflow and Dockerfile satisfy the boundary", () => {
  expect(checkBoundary(workflow, dockerfile)).toEqual([]);
});

const mutations: [string, (text: string) => string][] = [
  ["write token", (s) => s.replace("contents: read", "contents: write")],
  [
    "credential persistence",
    (s) => s.replace("persist-credentials: false", "persist-credentials: true"),
  ],
  [
    "floating checkout",
    (s) => s.replace(/actions\/checkout@[a-f0-9]+/, "actions/checkout@main"),
  ],
  [
    "old host Task step",
    (s) =>
      s.replace(
        "git archive HEAD | docker build --secret id=github_token,env=GITHUB_TOKEN --no-cache --platform linux/amd64 --progress plain -f Dockerfile.toolchain -",
        "task toolchain:check",
      ),
  ],
  [
    "host mise action",
    (s) => `${s}\n      - uses: jdx/mise-action@${"a".repeat(40)}\n`,
  ],
  [
    "cache action",
    (s) => `${s}\n      - uses: actions/cache@${"a".repeat(40)}\n`,
  ],
  [
    "secret forwarding",
    (s) => s.replace(" --no-cache", " --secret id=example --no-cache"),
  ],
  [
    "socket mount",
    (s) => s.replace(" --no-cache", " --mount /var/run/docker.sock --no-cache"),
  ],
  [
    "SSH forwarding",
    (s) => s.replace(" --no-cache", " --ssh default --no-cache"),
  ],
  [
    "host network",
    (s) => s.replace(" --no-cache", " --network host --no-cache"),
  ],
  [
    "build credential argument",
    (s) => s.replace(" --no-cache", " --build-arg TOKEN=sentinel --no-cache"),
  ],
  ["no pipefail", (s) => s.replace("set -o pipefail", "set +o pipefail")],
  [
    "repository secret as build token",
    (s) =>
      s.replace(
        githubExpression("github.token"),
        githubExpression("secrets.HOMELAB_BOT_TOKEN"),
      ),
  ],
  [
    "extra build step environment",
    (s) =>
      s.replace(workflowToken, `${workflowToken}\n          EXTRA: sentinel`),
  ],
  [
    "token secret dropped from the build",
    (s) => s.replace("--secret id=github_token,env=GITHUB_TOKEN ", ""),
  ],
  [
    "workflow token environment",
    (s) => `${s}\nenv:\n  TOKEN: harmless-sentinel\n`,
  ],
  [
    "privileged runner",
    (s) => s.replace("runs-on: ubuntu-latest", "runs-on: self-hosted"),
  ],
  [
    "write-all permissions",
    (s) =>
      s.replace("permissions:\n  contents: read", "permissions: write-all"),
  ],
  [
    "pull_request_target",
    (s) => s.replace("pull_request:", "pull_request_target:"),
  ],
];
for (const [name, mutate] of mutations) {
  test(`reject ${name}`, () => {
    expect(checkBoundary(mutate(workflow), dockerfile).length).toBeGreaterThan(
      0,
    );
  });
}
for (const [name, mutate] of [
  ["mutable base", (s: string) => s.replace(/@sha256:[a-f0-9]{64}/, "")],
  ["interim release base", (s: string) => withUbuntu(s, "25.10")],
  ["odd-year April base", (s: string) => withUbuntu(s, "25.04")],
  ["non-Ubuntu base", (s: string) => s.replace(/ubuntu:[\d.]+/, "debian:13")],
  [
    "second base",
    (s: string) =>
      `${s}\nFROM ubuntu:24.04@sha256:${"a".repeat(64)}\nRUN true\n`,
  ],
  [
    "checksum ignored",
    (s: string) => s.replace("sha256sum -c - &&", "sha256sum -c -;"),
  ],
  [
    "chmod before check",
    (s: string) =>
      s.replace(
        "RUN curl -fLsS",
        "RUN chmod +x /usr/local/bin/mise && curl -fLsS",
      ),
  ],
  ["mise before download", (s: string) => `RUN mise --version\n${s}`],
  [
    "secret mount",
    (s: string) => `${s}\nRUN --mount=type=secret,id=sentinel true\n`,
  ],
  [
    "required token mount",
    (s: string) =>
      `${s}\nRUN --mount=type=secret,id=github_token,required=true true\n`,
  ],
  [
    "token mount beside another mount",
    (s: string) =>
      `${s}\nRUN --mount=type=secret,id=github_token,required=false --mount=type=ssh true\n`,
  ],
] as const) {
  test(`reject Dockerfile ${name}`, () => {
    expect(checkBoundary(workflow, mutate(dockerfile)).length).toBeGreaterThan(
      0,
    );
  });
}
for (const release of ["24.04", "26.04", "28.04"]) {
  test(`accept Ubuntu ${release} LTS base`, () => {
    expect(checkBoundary(workflow, withUbuntu(dockerfile, release))).toEqual(
      [],
    );
  });
}
test("parsed YAML allows formatting changes", () => {
  expect(checkBoundary(stringify(parse(workflow)), dockerfile)).toEqual([]);
});
test("malformed YAML fails loudly", () => {
  expect(checkBoundary("jobs: [", dockerfile)).toEqual([
    "workflow: invalid YAML; fix parsing before boundary review",
  ]);
});
