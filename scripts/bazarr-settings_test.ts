#!/usr/bin/env -S bun test
/**
 * Unit tests for charts/bazarr-config/files/bazarr-settings.ts. The API side
 * is an in-process fetch stand-in; nothing talks to a cluster.
 *
 *   bun test scripts/bazarr-settings_test.ts
 */

import { test } from "bun:test";
import {
  apiKeyFromConfig,
  type Desired,
  desiredSettings,
  enabledLanguagesUpdate,
  main,
  profilesUpdate,
  settingsChanges,
} from "../charts/bazarr-config/files/bazarr-settings.ts";
import { assertEquals } from "./lib/assert.ts";

const desired = (overrides: Partial<Desired> = {}): Desired => ({
  language: "en",
  profileName: "English",
  postprocessingCmd:
    "/opt/media-tools/bun /media-normalize/media-normalize.ts --queue {{episode}}",
  sonarr: { host: "sonarr.media.svc.cluster.local", port: 8989, apiKey: "s" },
  radarr: { host: "radarr.media.svc.cluster.local", port: 7878, apiKey: "r" },
  opensubtitles: { username: "user", password: "pass" },
  ...overrides,
});

test("apiKeyFromConfig reads auth.apikey, not the arr keys", () => {
  const yaml = [
    "general:",
    "  ip: 0.0.0.0",
    "sonarr:",
    "  apikey: sonarrkey",
    "auth:",
    "  type: null",
    "  apikey: 0123abcd",
    "radarr:",
    "  apikey: radarrkey",
  ].join("\n");
  assertEquals(apiKeyFromConfig(yaml), "0123abcd");
  assertEquals(apiKeyFromConfig("auth:\n  apikey: 'quoted'\n"), "quoted");
  assertEquals(apiKeyFromConfig("general: {}\n"), "");
});

test("desiredSettings wires both apps, the provider, defaults and the hook", () => {
  const fields = desiredSettings(desired(), 3, ["podnapisi"]);
  assertEquals(fields["general.use_sonarr"], true);
  assertEquals(fields["general.use_radarr"], true);
  assertEquals(fields["sonarr.ip"], "sonarr.media.svc.cluster.local");
  assertEquals(fields["sonarr.port"], 8989);
  assertEquals(fields["radarr.apikey"], "r");
  assertEquals(fields["general.enabled_providers"], [
    "podnapisi",
    "opensubtitlescom",
  ]);
  assertEquals(fields["opensubtitlescom.username"], "user");
  assertEquals(fields["general.serie_default_profile"], 3);
  assertEquals(fields["general.movie_default_enabled"], true);
  assertEquals(fields["general.use_postprocessing"], true);
  assertEquals(fields["general.ignore_pgs_subs"], true);
  assertEquals(fields["general.ignore_vobsub_subs"], true);
});

test("desiredSettings leaves the provider alone without credentials", () => {
  const fields = desiredSettings(
    desired({ opensubtitles: { username: "", password: "" } }),
    1,
    [],
  );
  assertEquals("general.enabled_providers" in fields, false);
  assertEquals("opensubtitlescom.username" in fields, false);
});

test("desiredSettings skips an app without an API key", () => {
  const fields = desiredSettings(
    desired({ radarr: { host: "radarr", port: 7878, apiKey: "" } }),
    1,
    [],
  );
  assertEquals("general.use_radarr" in fields, false);
  assertEquals("radarr.apikey" in fields, false);
  assertEquals(fields["general.movie_default_enabled"], undefined);
});

test("settingsChanges reports only differing keys, comparing loosely typed values", () => {
  const current = {
    general: {
      use_sonarr: true,
      enabled_providers: ["opensubtitlescom"],
      serie_default_profile: "3",
    },
    sonarr: { port: 8989, ip: "old" },
  };
  assertEquals(
    settingsChanges(current, {
      "general.use_sonarr": true,
      "general.enabled_providers": ["opensubtitlescom"],
      "general.serie_default_profile": 3,
      "sonarr.port": 8989,
      "sonarr.ip": "new",
    }),
    { "sonarr.ip": "new" },
  );
});

test("profilesUpdate adds the profile once and keeps the others", () => {
  const existing = [{ profileId: 2, name: "Spanish", items: [] }];
  const update = profilesUpdate(existing, "English", "en");
  assertEquals(update.id, 3);
  const added = update.profiles ?? [];
  assertEquals(added.length, 2);
  assertEquals(added[1].name, "English");
  assertEquals(added[1].items, [
    {
      id: 1,
      language: "en",
      audio_exclude: "False",
      audio_only_include: "False",
      hi: "False",
      forced: "False",
    },
  ]);
  assertEquals(
    profilesUpdate(
      [...existing, { profileId: 5, name: "English" }],
      "English",
      "en",
    ),
    { id: 5, profiles: null },
  );
});

test("enabledLanguagesUpdate keeps enabled languages and adds the missing one", () => {
  const languages = [
    { code2: "en", enabled: false },
    { code2: "es", enabled: true },
    { code2: "fr", enabled: false },
  ];
  assertEquals(enabledLanguagesUpdate(languages, "en"), ["es", "en"]);
  assertEquals(
    enabledLanguagesUpdate([{ code2: "en", enabled: true }], "en"),
    null,
  );
});

interface Call {
  method: string;
  path: string;
  body: string;
}

function fakeBazarr(state: {
  settings: Record<string, unknown>;
  profiles: Record<string, unknown>[];
  languages: Record<string, unknown>[];
  series: Record<string, unknown>[];
  movies: Record<string, unknown>[];
}) {
  const calls: Call[] = [];
  const fetcher: typeof fetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body =
        typeof init?.body === "string" ? init.body : String(init?.body ?? "");
      calls.push({ method, path: url.pathname, body });
      const json = (value: unknown) =>
        new Response(JSON.stringify(value), { status: 200 });
      if (method === "GET" && url.pathname === "/api/system/settings")
        return json(state.settings);
      if (method === "GET" && url.pathname === "/api/system/languages/profiles")
        return json(state.profiles);
      if (method === "GET" && url.pathname === "/api/system/languages")
        return json(state.languages);
      if (method === "GET" && url.pathname === "/api/series")
        return json({ data: state.series, total: state.series.length });
      if (method === "GET" && url.pathname === "/api/movies")
        return json({ data: state.movies, total: state.movies.length });
      if (method === "POST") return new Response(null, { status: 204 });
      return new Response("not found", { status: 404 });
    },
    { preconnect: fetch.preconnect },
  );
  return { fetcher, calls };
}

const env = {
  BAZARR_URL: "http://bazarr:6767",
  BAZARR_API_KEY: "k",
  SONARR_API_KEY: "s",
  RADARR_API_KEY: "r",
  OPENSUBTITLES_USERNAME: "user",
  OPENSUBTITLES_PASSWORD: "pass",
};

test("main configures a fresh Bazarr and assigns the profile to unprofiled items", async () => {
  const { fetcher, calls } = fakeBazarr({
    settings: { general: { use_sonarr: false, enabled_providers: [] } },
    profiles: [],
    languages: [{ code2: "en", enabled: false }],
    series: [
      { sonarrSeriesId: 1, profileId: null },
      { sonarrSeriesId: 2, profileId: 9 },
    ],
    movies: [{ radarrId: 7, profileId: null }],
  });
  assertEquals(await main([], env, fetcher), 0);
  const posts = calls.filter((c) => c.method === "POST");
  assertEquals(
    posts.map((c) => c.path),
    ["/api/system/settings", "/api/series", "/api/movies"],
  );
  const form = new URLSearchParams(posts[0].body);
  assertEquals(form.get("settings-general-use_sonarr"), "true");
  assertEquals(form.getAll("languages-enabled"), ["en"]);
  assertEquals(
    JSON.parse(form.get("languages-profiles") ?? "[]")[0].name,
    "English",
  );
  assertEquals(form.get("settings-general-serie_default_profile"), "1");
  assertEquals(new URLSearchParams(posts[1].body).getAll("seriesid"), ["1"]);
  assertEquals(new URLSearchParams(posts[2].body).getAll("radarrid"), ["7"]);
  assertEquals(new URLSearchParams(posts[2].body).getAll("profileid"), ["1"]);
});

test("main writes nothing to a compliant Bazarr", async () => {
  const { fetcher, calls } = fakeBazarr({
    settings: {
      general: {
        use_sonarr: true,
        use_radarr: true,
        enabled_providers: ["opensubtitlescom"],
        serie_default_enabled: true,
        serie_default_profile: 1,
        movie_default_enabled: true,
        movie_default_profile: 1,
        use_embedded_subs: true,
        ignore_pgs_subs: true,
        ignore_vobsub_subs: true,
        use_postprocessing: true,
        postprocessing_cmd:
          "/opt/media-tools/bun /media-normalize/media-normalize.ts --queue {{episode}}",
      },
      sonarr: {
        ip: "sonarr.media.svc.cluster.local",
        port: 8989,
        base_url: "/",
        ssl: false,
        apikey: "s",
      },
      radarr: {
        ip: "radarr.media.svc.cluster.local",
        port: 7878,
        base_url: "/",
        ssl: false,
        apikey: "r",
      },
      opensubtitlescom: { username: "user", password: "pass", use_hash: true },
    },
    profiles: [{ profileId: 1, name: "English" }],
    languages: [{ code2: "en", enabled: true }],
    series: [{ sonarrSeriesId: 1, profileId: 1 }],
    movies: [],
  });
  assertEquals(await main([], env, fetcher), 0);
  assertEquals(
    calls.filter((c) => c.method === "POST"),
    [],
  );
});

test("main --dry-run sends no write", async () => {
  const { fetcher, calls } = fakeBazarr({
    settings: { general: {} },
    profiles: [],
    languages: [],
    series: [{ sonarrSeriesId: 1, profileId: null }],
    movies: [],
  });
  assertEquals(await main(["--dry-run"], env, fetcher), 0);
  assertEquals(
    calls.filter((c) => c.method === "POST"),
    [],
  );
});
