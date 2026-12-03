#!/usr/bin/env -S bun test
/**
 * Unit tests for charts/{sonarr,radarr}-config/files/arr-media-hooks.ts. The
 * API side is an in-process fetch stand-in; nothing talks to a cluster.
 *
 *   bun test scripts/arr-media-hooks_test.ts
 */

import { readFileSync } from "node:fs";
import { test } from "bun:test";
import {
  desiredNotification,
  main,
  mediaManagementUpdate,
  notificationMatches,
} from "../charts/sonarr-config/files/arr-media-hooks.ts";
import { assert, assertEquals } from "./lib/assert.ts";

const schema = () => ({
  implementation: "CustomScript",
  implementationName: "Custom Script",
  configContract: "CustomScriptSettings",
  onGrab: false,
  onDownload: false,
  onUpgrade: false,
  onRename: false,
  onHealthIssue: false,
  supportsOnGrab: true,
  includeHealthWarnings: false,
  fields: [
    { name: "path", value: undefined, type: "filePath" },
    { name: "arguments", value: undefined, type: "textbox" },
  ],
  tags: [],
});

const SCRIPT = "/media-normalize/media-normalize.ts";

test("mediaManagementUpdate enables extra files and adds missing extensions", () => {
  assertEquals(
    mediaManagementUpdate(
      { id: 1, importExtraFiles: false, extraFileExtensions: "nfo" },
      ["srt"],
    ),
    { id: 1, importExtraFiles: true, extraFileExtensions: "nfo,srt" },
  );
  assertEquals(
    mediaManagementUpdate(
      { id: 1, importExtraFiles: true, extraFileExtensions: "srt, .nfo" },
      ["srt"],
    ),
    null,
  );
});

test("desiredNotification fires on import and upgrade only", () => {
  const desired = desiredNotification(
    schema(),
    undefined,
    "Media Normalize",
    SCRIPT,
  );
  assertEquals(desired.name, "Media Normalize");
  assertEquals(desired.onDownload, true);
  assertEquals(desired.onUpgrade, true);
  assertEquals(desired.onGrab, false);
  assertEquals(desired.onRename, false);
  assertEquals(desired.supportsOnGrab, true);
  assertEquals(desired.fields, [
    { name: "path", value: SCRIPT, type: "filePath" },
    { name: "arguments", value: "", type: "textbox" },
  ]);
});

test("notificationMatches ignores fields the app adds and catches drift", () => {
  const desired = desiredNotification(
    schema(),
    undefined,
    "Media Normalize",
    SCRIPT,
  );
  const saved = { ...desired, id: 4, message: "ok" };
  assert(notificationMatches(saved, desired), "saved copy matches");
  assert(
    !notificationMatches({ ...saved, onUpgrade: false }, desired),
    "event drift",
  );
  assert(
    !notificationMatches(
      { ...saved, fields: [{ name: "path", value: "/other" }] },
      desired,
    ),
    "path drift",
  );
});

interface Call {
  method: string;
  path: string;
  body: unknown;
}

function fakeArr(state: {
  mediaManagement: Record<string, unknown>;
  notifications: Record<string, unknown>[];
}): { fetcher: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetcher: typeof fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const path = url.pathname.replace(/^\/api\/v3/, "");
      const method = init?.method ?? "GET";
      const body: unknown =
        typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ method, path, body });
      const json = (value: unknown) =>
        new Response(JSON.stringify(value), { status: 200 });
      if (method === "GET" && path === "/config/mediamanagement")
        return json(state.mediaManagement);
      if (method === "PUT" && path.startsWith("/config/mediamanagement/"))
        return json(body);
      if (method === "GET" && path === "/notification")
        return json(state.notifications);
      if (method === "GET" && path === "/notification/schema")
        return json([{ implementation: "Pushover" }, schema()]);
      if (method === "POST" && path === "/notification")
        return json({ ...Object(body), id: 7 });
      if (method === "PUT" && path.startsWith("/notification/"))
        return json(body);
      return new Response("not found", { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );
  return { fetcher, calls };
}

const env = { ARR_URL: "http://sonarr:8989", ARR_API_KEY: "k" };
const writes = (calls: Call[]) =>
  calls
    .filter((call) => call.method !== "GET")
    .map((call) => `${call.method} ${call.path}`);

test("main creates the hook and enables extra files on a fresh app", async () => {
  const { fetcher, calls } = fakeArr({
    mediaManagement: {
      id: 1,
      importExtraFiles: false,
      extraFileExtensions: "srt",
    },
    notifications: [{ id: 2, name: "Plex Media Server" }],
  });
  assertEquals(await main([], env, fetcher), 0);
  assertEquals(writes(calls), [
    "PUT /config/mediamanagement/1",
    "POST /notification",
  ]);
});

test("main writes nothing to a compliant app", async () => {
  const hook = {
    ...desiredNotification(schema(), undefined, "Media Normalize", SCRIPT),
    id: 7,
  };
  const { fetcher, calls } = fakeArr({
    mediaManagement: {
      id: 1,
      importExtraFiles: true,
      extraFileExtensions: "srt",
    },
    notifications: [hook],
  });
  assertEquals(await main([], env, fetcher), 0);
  assertEquals(writes(calls), []);
});

test("main updates a drifted hook in place", async () => {
  const hook = {
    ...desiredNotification(schema(), undefined, "Media Normalize", SCRIPT),
    id: 7,
    onUpgrade: false,
  };
  const { fetcher, calls } = fakeArr({
    mediaManagement: {
      id: 1,
      importExtraFiles: true,
      extraFileExtensions: "srt",
    },
    notifications: [hook],
  });
  assertEquals(await main([], env, fetcher), 0);
  assertEquals(writes(calls), ["PUT /notification/7"]);
});

test("main --dry-run sends no write", async () => {
  const { fetcher, calls } = fakeArr({
    mediaManagement: {
      id: 1,
      importExtraFiles: false,
      extraFileExtensions: "",
    },
    notifications: [],
  });
  assertEquals(await main(["--dry-run"], env, fetcher), 0);
  assertEquals(writes(calls), []);
});

test("the Sonarr and Radarr chart copies are identical", () => {
  const read = (chart: string) =>
    readFileSync(
      new URL(`../charts/${chart}/files/arr-media-hooks.ts`, import.meta.url),
      "utf8",
    );
  assertEquals(read("radarr-config"), read("sonarr-config"));
});
