#!/usr/bin/env -S bun test
/**
 * Unit tests for charts/{sonarr,radarr}-config/files/media-normalize.ts. ffmpeg
 * and ffprobe sit behind the Tools interface; the last tests run the real
 * binaries on a generated clip when an ffmpeg with the ac3 encoder is on PATH.
 *
 *   bun test scripts/media-normalize_test.ts
 */

import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "bun:test";
import {
  Arr,
  type AudioPlan,
  backfillPaths,
  buildContext,
  Http,
  type Logger,
  type LogLevel,
  languageKey,
  needsRemux,
  planSubtitleTracks,
  type RemuxPlan,
  sidecarLanguage,
  subtitleLanguages,
  buildRemuxArgs,
  containerFor,
  type FileResult,
  hookTarget,
  loaderIn,
  main,
  normalizeLanguage,
  parseLdd,
  parseProbe,
  planAudio,
  planSubtitles,
  type Probe,
  processFile,
  runPool,
  type RunContext,
  readRunConfig,
  type Stream,
  sidecarPath,
  summarize,
  systemTools,
  type Tools,
  tempPathFor,
  verifyRemux,
  walkMedia,
} from "../charts/sonarr-config/files/media-normalize.ts";
import { assert, assertEquals } from "./lib/assert.ts";

const stream = (overrides: Partial<Stream>): Stream => ({
  index: 0,
  type: "audio",
  codec: "aac",
  profile: "",
  channels: 2,
  language: "eng",
  title: "",
  tags: {},
  isDefault: false,
  forced: false,
  hearingImpaired: false,
  comment: false,
  visualImpaired: false,
  attachedPic: false,
  closedCaptions: false,
  width: 0,
  height: 0,
  frames: null,
  ...overrides,
});

const video = (overrides: Partial<Stream> = {}): Stream =>
  stream({
    type: "video",
    codec: "h264",
    channels: 0,
    width: 1920,
    height: 1080,
    ...overrides,
  });

const probeOf = (streams: Stream[], overrides: Partial<Probe> = {}): Probe => ({
  formatName: "matroska,webm",
  durationSeconds: 3600,
  sizeBytes: 4_000_000_000,
  streams: streams.map((s, index) => ({ ...s, index })),
  ...overrides,
});

const full = (
  probe: Probe,
  audio: AudioPlan,
  external: Set<string> = new Set(),
): RemuxPlan => ({ audio, subtitles: planSubtitleTracks(probe, external) });

const addAc3 = (plan: AudioPlan) => {
  if (plan.action !== "add-ac3") throw new Error(`expected add-ac3: ${plan}`);
  return plan;
};

test("parseProbe reads streams, dispositions, tags and closed captions", () => {
  const probe = parseProbe({
    format: { format_name: "matroska,webm", duration: "42.5", size: "1000" },
    streams: [
      {
        index: 0,
        codec_type: "video",
        codec_name: "h264",
        width: 1920,
        height: 1080,
        closed_captions: 1,
        nb_frames: "1020",
        disposition: { default: 1, attached_pic: 0 },
      },
      {
        index: 1,
        codec_type: "audio",
        codec_name: "dts",
        profile: "DTS-HD MA",
        channels: 6,
        tags: { language: "eng", title: "DTS-HD MA 5.1", BPS: "1" },
        disposition: { default: 1, comment: 0 },
      },
      {
        index: 2,
        codec_type: "subtitle",
        codec_name: "subrip",
        tags: { LANGUAGE: "spa" },
        disposition: { forced: 1, hearing_impaired: 1 },
      },
    ],
  });
  assertEquals(probe.durationSeconds, 42.5);
  assertEquals(probe.sizeBytes, 1000);
  assertEquals(probe.streams.length, 3);
  assertEquals(probe.streams[0].closedCaptions, true);
  assertEquals(probe.streams[0].frames, 1020);
  assertEquals(probe.streams[1].profile, "DTS-HD MA");
  assertEquals(probe.streams[1].isDefault, true);
  assertEquals(probe.streams[1].tags.BPS, "1");
  assertEquals(probe.streams[2].language, "spa");
  assertEquals(probe.streams[2].forced, true);
  assertEquals(probe.streams[2].hearingImpaired, true);
});

test("parseProbe rejects output without streams", () => {
  let message = "";
  try {
    parseProbe({ format: {} });
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  assert(message.includes("streams"), message);
});

test("planAudio leaves files whose default audio is ac3", () => {
  const plan = planAudio(
    probeOf([
      video(),
      stream({ codec: "ac3", channels: 6, isDefault: true }),
      stream({ codec: "dts", channels: 6 }),
    ]),
  );
  assertEquals(plan.action, "none");
});

test("planAudio falls back to the first track when none is default", () => {
  assertEquals(
    planAudio(probeOf([video(), stream({ codec: "ac3", channels: 2 })])).action,
    "none",
  );
  const plan = addAc3(
    planAudio(
      probeOf([
        video(),
        stream({ codec: "eac3", channels: 6 }),
        stream({ codec: "ac3", channels: 6 }),
      ]),
    ),
  );
  assertEquals(plan.sourceAudioIndex, 0);
});

test("planAudio encodes 5.1 at 640k from a surround default", () => {
  const plan = addAc3(
    planAudio(
      probeOf([
        video(),
        stream({ codec: "dts", channels: 8, isDefault: true, language: "eng" }),
      ]),
    ),
  );
  assertEquals(plan.channels, 6);
  assertEquals(plan.bitrate, "640k");
  assertEquals(plan.sourceCodec, "dts");
  assertEquals(plan.language, "eng");
  assertEquals(plan.title, "Dolby Digital 5.1");
});

test("planAudio encodes stereo from a stereo or mono source", () => {
  const plan = addAc3(
    planAudio(probeOf([video(), stream({ codec: "aac", channels: 1 })])),
  );
  assertEquals(plan.channels, 2);
  assertEquals(plan.bitrate, "256k");
  assertEquals(plan.title, "Dolby Digital 2.0");
});

test("planAudio picks the best same-language non-commentary track", () => {
  const plan = addAc3(
    planAudio(
      probeOf([
        video(),
        stream({ codec: "aac", channels: 2, isDefault: true, language: "eng" }),
        stream({
          codec: "truehd",
          channels: 8,
          language: "eng",
          comment: true,
        }),
        stream({ codec: "dts", channels: 6, language: "fre" }),
        stream({ codec: "eac3", channels: 6, language: "eng" }),
        stream({
          codec: "truehd",
          channels: 6,
          language: "eng",
          title: "Director's Commentary",
        }),
        stream({ codec: "flac", channels: 6, language: "eng" }),
      ]),
    ),
  );
  assertEquals(plan.sourceCodec, "flac");
  assertEquals(plan.sourceAudioIndex, 5);
  assertEquals(plan.channels, 6);
});

test("planAudio prefers the lossless track of equal channels", () => {
  const plan = addAc3(
    planAudio(
      probeOf([
        video(),
        stream({ codec: "dts", profile: "DTS", channels: 6, isDefault: true }),
        stream({ codec: "dts", profile: "DTS-HD MA", channels: 6 }),
      ]),
    ),
  );
  assertEquals(plan.sourceAudioIndex, 1);
});

test("planAudio copies an existing ac3 track instead of re-encoding it", () => {
  const plan = addAc3(
    planAudio(
      probeOf([
        video(),
        stream({ codec: "aac", channels: 2, isDefault: true }),
        stream({ codec: "ac3", channels: 6 }),
      ]),
    ),
  );
  assertEquals(plan.encode, false);
  assertEquals(plan.sourceAudioIndex, 1);
  assertEquals(plan.channels, 6);
  assertEquals(plan.title, "Dolby Digital 5.1");
  const probe = probeOf([
    video(),
    stream({ codec: "aac", channels: 2, isDefault: true }),
    stream({ codec: "ac3", channels: 6 }),
  ]);
  const args = buildRemuxArgs(
    "/in.mkv",
    "/out.mkv",
    probe,
    full(probe, plan),
    "matroska",
  );
  assertEquals(args.includes("-c:a:0"), false);
  assert(args.join(" ").includes("-map 0:a:1 -map 0:a"), args.join(" "));
});

test("planSubtitles keeps only the listed languages when given", () => {
  const probe = probeOf([
    video({ closedCaptions: true }),
    stream({ type: "subtitle", codec: "subrip", language: "eng" }),
    stream({ type: "subtitle", codec: "subrip", language: "fre" }),
    stream({ type: "subtitle", codec: "subrip", language: "" }),
  ]);
  assertEquals(
    planSubtitles(probe, subtitleLanguages("eng,und")).map(
      (job) => job.language,
    ),
    ["eng", "und", "eng"],
  );
  assertEquals(planSubtitles(probe).length, 4);
});

test("planAudio reports files without audio", () => {
  assertEquals(planAudio(probeOf([video()])).action, "none");
});

test("planSubtitles keeps text streams and closed captions only", () => {
  const jobs = planSubtitles(
    probeOf([
      video({ closedCaptions: true }),
      stream({ type: "audio" }),
      stream({ type: "subtitle", codec: "subrip", language: "eng" }),
      stream({ type: "subtitle", codec: "hdmv_pgs_subtitle" }),
      stream({ type: "subtitle", codec: "ass", language: "jpn", forced: true }),
      stream({ type: "subtitle", codec: "dvd_subtitle" }),
      stream({
        type: "subtitle",
        codec: "mov_text",
        language: "",
        title: "English SDH",
      }),
      stream({ type: "subtitle", codec: "webvtt", language: "ger" }),
    ]),
  );
  assertEquals(
    jobs.map((job) =>
      job.kind === "stream"
        ? `${job.subtitleIndex}:${job.language}:${job.forced}:${job.sdh}`
        : `cc:${job.language}:${job.sdh}`,
    ),
    [
      "0:eng:false:false",
      "2:jpn:true:false",
      "4:und:false:true",
      "5:ger:false:false",
      "cc:eng:true",
    ],
  );
});

test("normalizeLanguage keeps ISO codes and maps the rest to und", () => {
  assertEquals(normalizeLanguage("ENG"), "eng");
  assertEquals(normalizeLanguage("en-US"), "en");
  assertEquals(normalizeLanguage(""), "und");
  assertEquals(normalizeLanguage("english"), "und");
});

test("sidecarPath uses Plex naming and numbers duplicates before the language", () => {
  const job = { language: "eng", forced: false, sdh: false };
  assertEquals(
    sidecarPath("/tv/Show/Season 1/Show.S01E01.mkv", job, 1),
    "/tv/Show/Season 1/Show.S01E01.eng.srt",
  );
  assertEquals(
    sidecarPath(
      "/tv/Show/Season 1/Show.S01E01.mkv",
      { language: "eng", forced: true, sdh: true },
      1,
    ),
    "/tv/Show/Season 1/Show.S01E01.eng.forced.sdh.srt",
  );
  assertEquals(
    sidecarPath("/movies/A (2000)/A (2000).mp4", job, 3),
    "/movies/A (2000)/A (2000).3.eng.srt",
  );
});

test("containerFor keeps the container and rejects what cannot hold ac3", () => {
  assertEquals(containerFor("/a/b.mkv"), "matroska");
  assertEquals(containerFor("/a/b.MP4"), "mp4");
  assertEquals(containerFor("/a/b.m4v"), "mp4");
  assertEquals(containerFor("/a/b.mov"), "mov");
  assertEquals(containerFor("/a/b.avi"), "avi");
  assertEquals(containerFor("/a/b.ts"), "mpegts");
  assertEquals(containerFor("/a/b.webm"), null);
  assertEquals(containerFor("/a/b.wmv"), null);
});

test("tempPathFor is hidden, in the same directory and keeps the extension", () => {
  assertEquals(
    tempPathFor("/tv/Show/ep.mkv"),
    "/tv/Show/.ep.mkv.remux.tmp.mkv",
  );
  assertEquals(
    tempPathFor("/movies/M/m.mp4"),
    "/movies/M/.m.mp4.remux.tmp.mp4",
  );
});

test("buildRemuxArgs puts the new ac3 first and keeps every original track", () => {
  const probe = probeOf([
    video(),
    stream({
      codec: "eac3",
      channels: 6,
      isDefault: true,
      tags: {
        language: "eng",
        title: "DDP 5.1",
        BPS: "640000",
        "BPS-eng": "1",
      },
    }),
    stream({ codec: "aac", channels: 2 }),
    stream({ type: "subtitle", codec: "subrip" }),
  ]);
  const plan = addAc3(planAudio(probe));
  const args = buildRemuxArgs(
    "/in.mkv",
    "/out.mkv",
    probe,
    full(probe, plan),
    "matroska",
  );
  const joined = args.join(" ");
  assert(
    joined.includes(
      "-map 0:v? -map 0:a:0 -map 0:a? -map 0:s:0 -map 0:t? -map_metadata 0 -map_chapters 0 -c copy",
    ),
    joined,
  );
  assert(
    joined.includes("-c:a:0 ac3 -b:a:0 640k -ac:a:0 6 -ar:a:0 48000"),
    joined,
  );
  assert(joined.includes("-disposition:a:0 default"), joined);
  assert(joined.includes("-disposition:a:1 -default"), joined);
  assert(joined.includes("-disposition:a:2 -default"), joined);
  assert(joined.includes("-metadata:s:a:0 BPS="), joined);
  assert(joined.includes("-metadata:s:a:0 BPS-eng="), joined);
  assert(joined.includes("-metadata:s:a:0 language=eng"), joined);
  assert(joined.includes("-metadata:s:a:0 title=Dolby Digital 5.1"), joined);
  assert(joined.includes("-default_mode passthrough"), joined);
  assert(!joined.includes("max_interleave_delta"), joined);
  assertEquals(args.slice(-3), ["-f", "matroska", "/out.mkv"]);
});

test("buildRemuxArgs maps no attachments outside matroska and regenerates avi timestamps", () => {
  const probe = probeOf([video(), stream({ codec: "mp3", channels: 2 })]);
  const plan = addAc3(planAudio(probe));
  const mp4 = buildRemuxArgs(
    "/in.mp4",
    "/out.mp4",
    probe,
    full(probe, plan),
    "mp4",
  ).join(" ");
  assert(!mp4.includes("0:t?"), mp4);
  assert(!mp4.includes("default_mode"), mp4);
  const avi = buildRemuxArgs(
    "/in.avi",
    "/out.avi",
    probe,
    full(probe, plan),
    "avi",
  );
  assertEquals(avi.indexOf("-fflags") < avi.indexOf("-i"), true);
});

const remuxed = (before: Probe, plan: AudioPlan): Probe => {
  const audio = addAc3(plan);
  const streams = before.streams.filter((s) => s.type !== "audio");
  const originalAudio = before.streams
    .filter((s) => s.type === "audio")
    .map((s) => ({ ...s, isDefault: false }));
  const newTrack = stream({
    codec: "ac3",
    channels: audio.channels,
    isDefault: true,
  });
  const videos = streams.filter((s) => s.type === "video");
  const rest = streams
    .filter((s) => s.type !== "video")
    .map((s) =>
      s.type === "subtitle" ? { ...s, isDefault: false, forced: false } : s,
    );
  return {
    ...before,
    sizeBytes: before.sizeBytes + 100_000,
    streams: [...videos, newTrack, ...originalAudio, ...rest].map(
      (s, index) => ({ ...s, index }),
    ),
  };
};

test("verifyRemux accepts a faithful remux", () => {
  const before = probeOf([
    video(),
    stream({ codec: "dts", channels: 6, isDefault: true }),
    stream({ type: "subtitle", codec: "subrip" }),
  ]);
  const plan = planAudio(before);
  assertEquals(
    verifyRemux(before, remuxed(before, plan), full(before, addAc3(plan))),
    [],
  );
});

test("verifyRemux rejects duration, stream and size drift", () => {
  const before = probeOf([
    video(),
    stream({ codec: "dts", channels: 6, isDefault: true }),
    stream({ type: "subtitle", codec: "subrip" }),
  ]);
  const plan = addAc3(planAudio(before));
  const good = remuxed(before, plan);
  const problems = verifyRemux(
    before,
    {
      ...good,
      durationSeconds: 3599,
      sizeBytes: 1000,
      streams: good.streams
        .filter((s) => s.type !== "subtitle")
        .map((s) =>
          s.type === "video" ? { ...s, codec: "hevc", height: 720 } : s,
        ),
    },
    full(before, plan),
  );
  assertEquals(problems.length, 5, problems.join("; "));
});

test("verifyRemux rejects a missing or non-default ac3 track", () => {
  const before = probeOf([
    video(),
    stream({ codec: "aac", channels: 2, isDefault: true }),
  ]);
  const plan = addAc3(planAudio(before));
  const good = remuxed(before, plan);
  const bad = {
    ...good,
    streams: good.streams.map((s) =>
      s.type === "audio" ? { ...s, isDefault: s.codec === "aac" } : s,
    ),
  };
  const problems = verifyRemux(before, bad, full(before, plan));
  assert(
    problems.some((p) => p.includes("default")),
    problems.join("; "),
  );
});

test("verifyRemux accepts an avi remux, where the first audio track is the default", () => {
  const before = probeOf([video(), stream({ codec: "mp3", channels: 2 })], {
    formatName: "avi",
  });
  const plan = addAc3(planAudio(before));
  const good = remuxed(before, plan);
  const unflagged = {
    ...good,
    streams: good.streams.map((s) => ({ ...s, isDefault: false })),
  };
  assertEquals(verifyRemux(before, unflagged, full(before, plan)), []);
  const reordered = {
    ...unflagged,
    streams: [unflagged.streams[0], ...unflagged.streams.slice(1).reverse()],
  };
  assert(verifyRemux(before, reordered, full(before, plan)).length > 0);
});

test("languageKey and sidecarLanguage match ISO 639-1 and 639-2 names", () => {
  assertEquals(languageKey("eng"), "en");
  assertEquals(languageKey("fre"), "fr");
  assertEquals(languageKey("fra"), "fr");
  assertEquals(languageKey("en"), "en");
  assertEquals(languageKey("xyz"), "xyz");
  const media = "/tv/Show/Show - S01E01.mkv";
  assertEquals(sidecarLanguage(media, "Show - S01E01.en.srt"), "en");
  assertEquals(sidecarLanguage(media, "Show - S01E01.en.hi.srt"), "en");
  assertEquals(sidecarLanguage(media, "Show - S01E01.2.eng.sdh.srt"), "en");
  assertEquals(sidecarLanguage(media, "Show - S01E01.forced.ger.srt"), "de");
  assertEquals(sidecarLanguage(media, "Show - S01E01.srt"), "und");
  assertEquals(sidecarLanguage(media, "Show - S01E02.en.srt"), null);
  assertEquals(sidecarLanguage(media, "Show - S01E01.en.ass"), null);
});

const imageSubs = () =>
  probeOf([
    video(),
    stream({ codec: "ac3", isDefault: true }),
    stream({
      type: "subtitle",
      codec: "hdmv_pgs_subtitle",
      language: "eng",
      isDefault: true,
    }),
    stream({
      type: "subtitle",
      codec: "dvd_subtitle",
      language: "fre",
      forced: true,
    }),
    stream({
      type: "subtitle",
      codec: "subrip",
      language: "eng",
      forced: true,
    }),
  ]);

test("planSubtitleTracks strips image tracks with a sidecar and keeps the rest pending", () => {
  const plan = planSubtitleTracks(imageSubs(), new Set(["en"]));
  assertEquals(plan, {
    keep: [1, 2],
    strip: [0],
    pending: ["fr"],
    kept: 0,
    clearFlags: true,
    imageTracks: 2,
    stickyDefault: false,
  });
  assertEquals(
    planSubtitleTracks(imageSubs(), new Set(["en", "fr"])).strip,
    [0, 1],
  );
});

test("subtitleLanguages defaults to eng,und and accepts all", () => {
  assertEquals(subtitleLanguages(undefined), ["en", "und"]);
  assertEquals(subtitleLanguages("eng, FRE,fr"), ["en", "fr"]);
  assertEquals(subtitleLanguages("all"), []);
});

test("planSubtitleTracks strips only wanted-language image tracks a wanted sidecar covers", () => {
  const probe = probeOf([
    video(),
    stream({ type: "subtitle", codec: "hdmv_pgs_subtitle", language: "eng" }),
    stream({ type: "subtitle", codec: "hdmv_pgs_subtitle", language: "spa" }),
    stream({ type: "subtitle", codec: "hdmv_pgs_subtitle", language: "" }),
  ]);
  const wanted = ["en", "und"];
  const french = planSubtitleTracks(probe, new Set(["fr"]), "matroska", wanted);
  assertEquals(french.strip, []);
  assertEquals(french.pending, ["en", "und"]);
  assertEquals(french.kept, 1);
  const english = planSubtitleTracks(
    probe,
    new Set(["en", "es"]),
    "matroska",
    wanted,
  );
  assertEquals(english.strip, [0, 2]);
  assertEquals(english.keep, [1]);
  assertEquals(english.pending, []);
});

test("planSubtitleTracks leaves the default flag alone where mp4 forces one", () => {
  const probe = probeOf([
    video(),
    stream({ type: "subtitle", codec: "mov_text", isDefault: true }),
  ]);
  assertEquals(planSubtitleTracks(probe, new Set(), "mp4").clearFlags, false);
  assertEquals(
    planSubtitleTracks(probe, new Set(), "matroska").clearFlags,
    true,
  );
});

test("planSubtitleTracks replaces an untagged image track with any sidecar", () => {
  const probe = probeOf([
    video(),
    stream({ type: "subtitle", codec: "hdmv_pgs_subtitle", language: "" }),
  ]);
  assertEquals(planSubtitleTracks(probe, new Set()).pending, ["und"]);
  assertEquals(planSubtitleTracks(probe, new Set(["en"])).strip, [0]);
});

test("needsRemux is false once only pending image tracks without flags remain", () => {
  const probe = probeOf([
    video(),
    stream({ codec: "ac3", isDefault: true }),
    stream({ type: "subtitle", codec: "hdmv_pgs_subtitle", language: "eng" }),
  ]);
  assertEquals(needsRemux(full(probe, planAudio(probe))), false);
  assertEquals(
    needsRemux(full(probe, planAudio(probe), new Set(["en"]))),
    true,
  );
});

test("buildRemuxArgs drops stripped tracks, keeps audio and clears subtitle flags", () => {
  const probe = imageSubs();
  const args = buildRemuxArgs(
    "/in.mkv",
    "/out.mkv",
    probe,
    full(probe, planAudio(probe), new Set(["en"])),
    "matroska",
  ).join(" ");
  assert(
    args.includes("-map 0:v? -map 0:a? -map 0:s:1 -map 0:s:2 -map 0:t?"),
    args,
  );
  assert(!args.includes("0:s:0"), args);
  assert(!args.includes("ac3"), args);
  assert(!args.includes("-disposition:a"), args);
  assert(args.includes("-disposition:s:0 -default-forced"), args);
  assert(args.includes("-disposition:s:1 -default-forced"), args);
});

test("verifyRemux checks the kept subtitles, their flags and an unchanged audio set", () => {
  const before = imageSubs();
  const plan = full(before, planAudio(before), new Set(["en"]));
  const subtitles = before.streams.filter((s) => s.type === "subtitle");
  const after = {
    ...before,
    streams: [
      ...before.streams.filter((s) => s.type !== "subtitle"),
      { ...subtitles[1], forced: false },
      { ...subtitles[2], forced: false },
    ],
  };
  assertEquals(verifyRemux(before, after, plan), []);
  const stillForced = {
    ...after,
    streams: [
      ...before.streams.filter((s) => s.type !== "subtitle"),
      subtitles[1],
      subtitles[2],
    ],
  };
  assert(
    verifyRemux(before, stillForced, plan).some((p) => p.includes("forced")),
    "flags",
  );
  const lostAudio = {
    ...after,
    streams: after.streams.filter((s) => s.type !== "audio"),
  };
  assert(
    verifyRemux(before, lostAudio, plan).some((p) => p.includes("audio")),
    "audio",
  );
});

test("verifyRemux allows the size a stripped track had", () => {
  const before = probeOf(
    [
      video(),
      stream({ codec: "ac3", isDefault: true }),
      stream({
        type: "subtitle",
        codec: "hdmv_pgs_subtitle",
        language: "eng",
        tags: { "NUMBER_OF_BYTES-eng": "100000000" },
      }),
    ],
    { sizeBytes: 1_000_000_000 },
  );
  const plan = full(before, planAudio(before), new Set(["en"]));
  const after = {
    ...before,
    sizeBytes: 895_000_000,
    streams: before.streams.filter((s) => s.type !== "subtitle"),
  };
  assertEquals(verifyRemux(before, after, plan), []);
  assert(
    verifyRemux(before, { ...after, sizeBytes: 800_000_000 }, plan).length > 0,
    "too small",
  );
});

test("hookTarget reads Sonarr, Radarr and NZBGet environments", () => {
  assertEquals(hookTarget({ sonarr_eventtype: "Test" }), { kind: "test" });
  assertEquals(
    hookTarget({
      sonarr_eventtype: "Download",
      sonarr_episodefile_path: "/tv/a.mkv",
      sonarr_series_id: "7",
    }),
    { kind: "arr", app: "sonarr", path: "/tv/a.mkv", id: 7 },
  );
  assertEquals(
    hookTarget({
      radarr_eventtype: "Download",
      radarr_moviefile_path: "/movies/m.mkv",
      radarr_movie_id: "3",
    }),
    { kind: "arr", app: "radarr", path: "/movies/m.mkv", id: 3 },
  );
  assertEquals(hookTarget({ radarr_eventtype: "Grab" }), {
    kind: "ignored",
    event: "Grab",
  });
  assertEquals(
    hookTarget({
      NZBPP_DIRECTORY: "/downloads/x",
      NZBPP_TOTALSTATUS: "SUCCESS",
    }),
    { kind: "nzbget", directory: "/downloads/x" },
  );
  assertEquals(
    hookTarget({
      NZBPP_DIRECTORY: "/downloads/x",
      NZBPP_TOTALSTATUS: "FAILURE",
    }),
    { kind: "ignored", event: "nzbget FAILURE" },
  );
  assertEquals(hookTarget({}), null);
});

test("hookTarget limits NZBGet to the configured categories", () => {
  const download = {
    NZBPP_DIRECTORY: "/downloads/completed/tv/x",
    NZBPP_TOTALSTATUS: "SUCCESS",
    MEDIA_NORMALIZE_CATEGORIES: "movies, tv",
  };
  assertEquals(hookTarget({ ...download, NZBPP_CATEGORY: "tv" }), {
    kind: "nzbget",
    directory: "/downloads/completed/tv/x",
  });
  assertEquals(hookTarget({ ...download, NZBPP_CATEGORY: "books" }), {
    kind: "ignored",
    event: "nzbget category books",
  });
  assertEquals(
    hookTarget({
      ...download,
      NZBPP_CATEGORY: "books",
      NZBPO_CATEGORIES: "books",
    }),
    { kind: "nzbget", directory: "/downloads/completed/tv/x" },
  );
});

test("parseLdd lists linked libraries and the loader, skipping the vdso", () => {
  const output = [
    "\tlinux-vdso.so.1 (0x00007ffd)",
    "\tlibm.so.6 => /usr/lib/x86_64-linux-gnu/libm.so.6 (0x00007f01)",
    "\tlibx264.so.165 => /usr/local/lib/libx264.so.165 (0x00007f02)",
    "\t/lib64/ld-linux-x86-64.so.2 (0x00007f03)",
  ].join("\n");
  assertEquals(parseLdd(output), {
    libraries: [
      { name: "libm.so.6", path: "/usr/lib/x86_64-linux-gnu/libm.so.6" },
      { name: "libx264.so.165", path: "/usr/local/lib/libx264.so.165" },
    ],
    loader: "/lib64/ld-linux-x86-64.so.2",
  });
  assertEquals(
    parseLdd("\t/lib/ld-linux-aarch64.so.1 (0x0000ffff)").loader,
    "/lib/ld-linux-aarch64.so.1",
  );
});

test("loaderIn finds the x86-64 or aarch64 loader in a bundle", () => {
  assertEquals(
    loaderIn(["libm.so.6", "ld-linux-x86-64.so.2"]),
    "ld-linux-x86-64.so.2",
  );
  assertEquals(loaderIn(["ld-linux-aarch64.so.1"]), "ld-linux-aarch64.so.1");
  assertEquals(loaderIn(["libc.so.6"]), null);
});

test("readRunConfig reads flags over environment with safe defaults", () => {
  const config = readRunConfig(["--dry-run", "--concurrency", "3", "/tv"], {
    MIN_AGE_MINUTES: "15",
  });
  if (config === "help") throw new Error("help");
  assertEquals(config.dryRun, true);
  assertEquals(config.concurrency, 3);
  assertEquals(config.minAgeMinutes, 15);
  assertEquals(config.paths, ["/tv"]);
  assertEquals(config.ffmpeg, "ffmpeg");
  assertEquals(readRunConfig(["--help"], {}), "help");
  const queued = readRunConfig(["--queue", "/tv/a.mkv"], { ARR_APP: "sonarr" });
  if (queued === "help") throw new Error("help");
  assertEquals(queued.queue, true);
  assertEquals(queued.paths, ["/tv/a.mkv"]);
});

test("readRunConfig reads the Plex token from a file when not set directly", () => {
  const dir = scratch();
  const file = join(dir, "plex-token");
  writeFileSync(file, "secret\n");
  const fromFile = readRunConfig([], { PLEX_TOKEN_FILE: file });
  const missing = readRunConfig([], { PLEX_TOKEN_FILE: join(dir, "none") });
  const direct = readRunConfig([], {
    PLEX_TOKEN: "env",
    PLEX_TOKEN_FILE: file,
  });
  if (fromFile === "help" || missing === "help" || direct === "help") {
    throw new Error("help");
  }
  assertEquals(fromFile.plexToken, "secret");
  assertEquals(missing.plexToken, "");
  assertEquals(direct.plexToken, "env");
});

test("summarize counts by status, codec and skip reason", () => {
  const results: FileResult[] = [
    {
      path: "a",
      status: "remuxed",
      sourceCodec: "dts",
      sidecars: ["a.eng.srt"],
      addedBytes: 10,
    },
    {
      path: "b",
      status: "planned",
      sourceCodec: "dts",
      sidecars: [],
      addedBytes: 5,
    },
    { path: "c", status: "skipped", reason: "recently-modified", sidecars: [] },
    { path: "d", status: "failed", reason: "boom", sidecars: [] },
    {
      path: "e",
      status: "unchanged",
      sidecars: [],
      imageSubtitles: { tracks: 1, stripped: 0, pending: 1, kept: 0 },
    },
    {
      path: "f",
      status: "remuxed",
      sidecars: [],
      imageSubtitles: { tracks: 2, stripped: 2, pending: 0, kept: 0 },
    },
    {
      path: "g",
      status: "unchanged",
      sidecars: [],
      imageSubtitles: { tracks: 1, stripped: 0, pending: 0, kept: 1 },
    },
  ];
  const summary = summarize(results);
  assertEquals(summary.files, 7);
  assertEquals(summary.byStatus, {
    remuxed: 2,
    planned: 1,
    skipped: 1,
    failed: 1,
    unchanged: 2,
  });
  assertEquals(summary.remuxBySourceCodec, { dts: 2 });
  assertEquals(summary.skipReasons, { "recently-modified": 1 });
  assertEquals(summary.sidecars, 1);
  assertEquals(summary.addedBytes, 15);
  assertEquals(summary.imageSubtitleFiles, 3);
  assertEquals(summary.imageSubtitleFilesReplaced, 1);
  assertEquals(summary.imageSubtitleFilesPending, 1);
  assertEquals(summary.imageSubtitleFilesOtherLanguages, 1);
});

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "media-normalize-"));
  dirs.push(dir);
  return dir;
};

const silent = () => {};

const context = (tools: Tools, overrides: Partial<RunContext> = {}) => {
  const config = readRunConfig([], {});
  if (config === "help") throw new Error("help");
  const ctx: RunContext = {
    config: { ...config, minAgeMinutes: 0 },
    tools,
    log: silent,
    isBusy: async () => null,
    afterChange: async () => {},
    state: null,
    ...overrides,
  };
  return ctx;
};

const fakeTools = (
  probes: Map<string, Probe>,
  onFfmpeg: (args: string[]) => void,
): Tools => ({
  probe: async (path) => {
    const probe = probes.get(path);
    if (!probe) throw new Error(`no probe for ${path}`);
    return probe;
  },
  ffmpeg: async (args) => onFfmpeg(args),
});

test("processFile remuxes, verifies and renames over the original", async () => {
  const dir = scratch();
  const media = join(dir, "Show.S01E01.mkv");
  writeFileSync(media, "original");
  const before = probeOf([
    video(),
    stream({ codec: "eac3", channels: 6, isDefault: true }),
  ]);
  const probes = new Map([[media, before]]);
  const tmp = tempPathFor(media);
  const tools = fakeTools(probes, (args) => {
    const out = args[args.length - 1];
    writeFileSync(out, "remuxed");
    probes.set(out, remuxed(before, planAudio(before)));
  });
  const changed: string[] = [];
  const result = await processFile(
    media,
    context(tools, {
      afterChange: async (path) => {
        changed.push(path);
      },
    }),
  );
  assertEquals(result.status, "remuxed", result.reason);
  assertEquals(readFileSync(media, "utf8"), "remuxed");
  assertEquals(readdirSync(dir), ["Show.S01E01.mkv"]);
  assertEquals(changed, [media]);
  assertEquals(tmp.startsWith(join(dir, ".")), true);
});

test("processFile extracts subtitles in the same ffmpeg pass as the remux", async () => {
  const dir = scratch();
  const media = join(dir, "ep.mkv");
  writeFileSync(media, "original");
  const before = probeOf([
    video(),
    stream({ codec: "eac3", channels: 6, isDefault: true }),
    stream({ type: "subtitle", codec: "subrip", language: "eng" }),
  ]);
  const probes = new Map([[media, before]]);
  const lock = tempPathFor(media);
  const calls: string[][] = [];
  const tools = fakeTools(probes, (args) => {
    calls.push(args);
    writeFileSync(lock, "remuxed");
    probes.set(lock, remuxed(before, planAudio(before)));
    const sub = args.lastIndexOf("0:s:0");
    writeFileSync(args[sub + 5], "1\n00:00:01,000 --> 00:00:02,000\nHi\n");
  });
  const result = await processFile(media, context(tools));
  assertEquals(result.status, "remuxed", result.reason);
  assertEquals(calls.length, 1);
  assertEquals(calls[0].includes(lock), true);
  assertEquals(result.sidecars, [join(dir, "ep.eng.srt")]);
  assertEquals(readdirSync(dir).sort(), ["ep.eng.srt", "ep.mkv"]);
});

test("processFile logs each file before work starts and caps caption decoder threads", async () => {
  const dir = scratch();
  const media = join(dir, "ep.mkv");
  writeFileSync(media, "original");
  const before = probeOf([
    video({ closedCaptions: true }),
    stream({ codec: "ac3", channels: 6, isDefault: true }),
  ]);
  const calls: string[][] = [];
  const tools = fakeTools(new Map([[media, before]]), (args) => {
    calls.push(args);
    writeFileSync(args[args.length - 1], "");
  });
  const messages: string[] = [];
  await processFile(
    media,
    context(tools, {
      log: (_level, msg) => {
        messages.push(msg);
      },
    }),
  );
  assertEquals(messages[0], "processing");
  const source = calls.flat().find((arg) => arg.startsWith("movie="));
  assert(source?.includes(":dec_threads=2[out0+subcc]"), source);
});

test("processFile keeps the original when verification fails", async () => {
  const dir = scratch();
  const media = join(dir, "movie.mkv");
  writeFileSync(media, "original");
  const before = probeOf([
    video(),
    stream({ codec: "dts", channels: 6, isDefault: true }),
  ]);
  const probes = new Map([[media, before]]);
  const tools = fakeTools(probes, (args) => {
    const out = args[args.length - 1];
    writeFileSync(out, "short");
    probes.set(out, { ...before, durationSeconds: 100 });
  });
  const result = await processFile(media, context(tools));
  assertEquals(result.status, "failed");
  assertEquals(readFileSync(media, "utf8"), "original");
  assertEquals(readdirSync(dir), ["movie.mkv"]);
});

test("processFile keeps the original when ffmpeg fails", async () => {
  const dir = scratch();
  const media = join(dir, "movie.mkv");
  writeFileSync(media, "original");
  const before = probeOf([
    video(),
    stream({ codec: "dts", channels: 6, isDefault: true }),
  ]);
  const tools = fakeTools(new Map([[media, before]]), () => {
    throw new Error("ffmpeg exited 1");
  });
  const result = await processFile(media, context(tools));
  assertEquals(result.status, "failed");
  assertEquals(result.reason?.includes("ffmpeg exited 1"), true);
  assertEquals(readdirSync(dir), ["movie.mkv"]);
});

test("processFile skips EXCLUDE matches regardless of case", async () => {
  const dir = scratch();
  const tools = fakeTools(new Map(), () => {
    throw new Error("must not run");
  });
  const config = readRunConfig([], { EXCLUDE: "sample" });
  if (config === "help") throw new Error("help");
  const ctx = context(tools, { config: { ...config, minAgeMinutes: 0 } });
  for (const name of [
    "Sample.mkv",
    "movie.sample-cinefile.mkv",
    "x_SAMPLE.avi",
  ]) {
    const media = join(dir, name);
    writeFileSync(media, "original");
    assertEquals((await processFile(media, ctx)).reason, "excluded", name);
  }
});

test("processFile skips recent, busy, locked and unsupported files", async () => {
  const dir = scratch();
  const media = join(dir, "movie.mkv");
  writeFileSync(media, "original");
  const before = probeOf([video(), stream({ codec: "dts", isDefault: true })]);
  const tools = fakeTools(new Map([[media, before]]), () => {
    throw new Error("must not run");
  });
  const recent = context(tools);
  recent.config = { ...recent.config, minAgeMinutes: 30 };
  assertEquals((await processFile(media, recent)).reason, "recently-modified");

  const busy = context(tools, { isBusy: async () => "plex-session" });
  assertEquals((await processFile(media, busy)).reason, "plex-session");

  writeFileSync(tempPathFor(media), "");
  assertEquals((await processFile(media, context(tools))).reason, "locked");

  const webm = join(dir, "clip.webm");
  writeFileSync(webm, "x");
  assertEquals(
    (await processFile(webm, context(tools))).reason,
    "unsupported-container",
  );
});

test("processFile clears a stale lock and proceeds", async () => {
  const dir = scratch();
  const media = join(dir, "movie.mkv");
  writeFileSync(media, "original");
  const before = probeOf([video(), stream({ codec: "ac3", isDefault: true })]);
  const tools = fakeTools(new Map([[media, before]]), () => {});
  const lock = tempPathFor(media);
  writeFileSync(lock, "partial");
  const old = new Date(Date.now() - 24 * 3600 * 1000);
  utimesSync(lock, old, old);
  const result = await processFile(media, context(tools));
  assertEquals(result.status, "unchanged");
  assertEquals(readdirSync(dir), ["movie.mkv"]);
});

test("processFile dry run plans without writing", async () => {
  const dir = scratch();
  const media = join(dir, "movie.mkv");
  writeFileSync(media, "original");
  const before = probeOf([
    video(),
    stream({ codec: "truehd", channels: 8, isDefault: true }),
    stream({ type: "subtitle", codec: "subrip" }),
  ]);
  const tools = fakeTools(new Map([[media, before]]), () => {
    throw new Error("must not run");
  });
  const ctx = context(tools);
  ctx.config = { ...ctx.config, dryRun: true };
  const result = await processFile(media, ctx);
  assertEquals(result.status, "planned");
  assertEquals(result.sourceCodec, "truehd");
  assertEquals(result.sidecars, [join(dir, "movie.eng.srt")]);
  assertEquals(result.addedBytes, 288_000_000);
  assertEquals(readdirSync(dir), ["movie.mkv"]);
});

test("processFile writes sidecars without overwriting a different one", async () => {
  const dir = scratch();
  const media = join(dir, "ep.mkv");
  writeFileSync(media, "original");
  writeFileSync(join(dir, "ep.eng.srt"), "someone else's");
  const before = probeOf([
    video(),
    stream({ codec: "ac3", isDefault: true }),
    stream({ type: "subtitle", codec: "subrip", language: "eng" }),
    stream({ type: "subtitle", codec: "subrip", language: "eng" }),
  ]);
  const tools = fakeTools(new Map([[media, before]]), (args) => {
    for (let i = 0; i < args.length; i++) {
      if (args[i] === "-map" && args[i + 1].startsWith("0:s:")) {
        const out = args[i + 6];
        writeFileSync(out, `track ${args[i + 1]}`);
      }
    }
  });
  const first = await processFile(media, context(tools));
  assertEquals(first.status, "unchanged", first.reason);
  assertEquals(first.sidecars, [
    join(dir, "ep.2.eng.srt"),
    join(dir, "ep.3.eng.srt"),
  ]);
  assertEquals(readFileSync(join(dir, "ep.eng.srt"), "utf8"), "someone else's");
  assertEquals(readFileSync(join(dir, "ep.2.eng.srt"), "utf8"), "track 0:s:0");
  assertEquals(readFileSync(join(dir, "ep.3.eng.srt"), "utf8"), "track 0:s:1");

  const second = await processFile(media, context(tools));
  assertEquals(second.sidecars, []);
  assertEquals(readdirSync(dir).sort(), [
    "ep.2.eng.srt",
    "ep.3.eng.srt",
    "ep.eng.srt",
    "ep.mkv",
  ]);
});

test("processFile treats an identical sidecar under another name as present", async () => {
  const dir = scratch();
  const media = join(dir, "Show - S01E01.mkv");
  writeFileSync(media, "original");
  writeFileSync(join(dir, "Show - S01E01.en.srt"), "track 0:s:0");
  const before = probeOf([
    video(),
    stream({ codec: "ac3", isDefault: true }),
    stream({ type: "subtitle", codec: "subrip", language: "eng" }),
  ]);
  const tools = fakeTools(new Map([[media, before]]), (args) => {
    const i = args.indexOf("0:s:0");
    writeFileSync(args[i + 5], "track 0:s:0");
  });
  const result = await processFile(media, context(tools));
  assertEquals(result.sidecars, []);
  assertEquals(readdirSync(dir).sort(), [
    "Show - S01E01.en.srt",
    "Show - S01E01.mkv",
  ]);
});

test("processFile extracts text first, then strips the image track it replaces", async () => {
  const dir = scratch();
  const media = join(dir, "movie.mkv");
  writeFileSync(media, "original");
  const before = probeOf([
    video(),
    stream({ codec: "ac3", isDefault: true }),
    stream({
      type: "subtitle",
      codec: "hdmv_pgs_subtitle",
      language: "eng",
      isDefault: true,
    }),
    stream({ type: "subtitle", codec: "subrip", language: "eng" }),
    stream({ type: "subtitle", codec: "hdmv_pgs_subtitle", language: "spa" }),
  ]);
  const probes = new Map([[media, before]]);
  const lock = tempPathFor(media);
  const calls: string[][] = [];
  const tools = fakeTools(probes, (args) => {
    calls.push(args);
    const sub = args.indexOf("0:s:1");
    if (!args.includes(lock)) {
      writeFileSync(args[sub + 5], "1\n00:00:01,000 --> 00:00:02,000\nHi\n");
      return;
    }
    const subtitles = before.streams.filter((s) => s.type === "subtitle");
    writeFileSync(lock, "remuxed");
    probes.set(lock, {
      ...before,
      streams: [
        ...before.streams.filter((s) => s.type !== "subtitle"),
        { ...subtitles[1] },
        { ...subtitles[2] },
      ],
    });
  });
  const result = await processFile(media, context(tools));
  assertEquals(result.status, "remuxed", result.reason);
  assertEquals(calls.length, 2);
  assertEquals(calls[0].includes(lock), false);
  assertEquals(calls[1].includes("0:s:0"), false);
  assertEquals(result.imageSubtitles, {
    tracks: 2,
    stripped: 1,
    pending: 0,
    kept: 1,
  });
  assertEquals(readdirSync(dir).sort(), ["movie.eng.srt", "movie.mkv"]);
});

test("processFile leaves a pending file alone once its flags are clear", async () => {
  const dir = scratch();
  const media = join(dir, "movie.mkv");
  writeFileSync(media, "original");
  const before = probeOf([
    video(),
    stream({ codec: "ac3", isDefault: true }),
    stream({ type: "subtitle", codec: "hdmv_pgs_subtitle", language: "eng" }),
  ]);
  const recorded: string[] = [];
  const tools = fakeTools(new Map([[media, before]]), () => {
    throw new Error("must not run");
  });
  const result = await processFile(
    media,
    context(tools, {
      state: {
        seen: () => false,
        record: async (path) => {
          recorded.push(path);
        },
      },
    }),
  );
  assertEquals(result.status, "unchanged", result.reason);
  assertEquals(result.imageSubtitles, {
    tracks: 1,
    stripped: 0,
    pending: 1,
    kept: 0,
  });
  assertEquals(recorded, []);
});

test("processFile skips a file the state store already recorded", async () => {
  const dir = scratch();
  const media = join(dir, "ep.mkv");
  writeFileSync(media, "original");
  const tools = fakeTools(new Map(), () => {});
  const stat = statSync(media);
  const ctx = context(tools, {
    state: {
      seen: () => true,
      record: async () => {},
    },
  });
  assertEquals(stat.size > 0, true);
  assertEquals((await processFile(media, ctx)).reason, "already-processed");
});

test("walkMedia lists video files and skips hidden entries", async () => {
  const dir = scratch();
  mkdirSync(join(dir, "Show", "Season 1"), { recursive: true });
  mkdirSync(join(dir, ".hidden"));
  writeFileSync(join(dir, "Show", "Season 1", "a.mkv"), "");
  writeFileSync(join(dir, "Show", "Season 1", "a.eng.srt"), "");
  writeFileSync(join(dir, "Show", "Season 1", ".a.mkv.orig"), "");
  writeFileSync(join(dir, ".hidden", "b.mkv"), "");
  writeFileSync(join(dir, "c.webm"), "");
  const found: string[] = [];
  for await (const path of walkMedia(dir)) found.push(path);
  assertEquals(found.sort(), [
    join(dir, "Show", "Season 1", "a.mkv"),
    join(dir, "c.webm"),
  ]);
});

test("main --help prints usage", async () => {
  assertEquals(await main(["--help"], {}), 0);
});

test("the Sonarr, Radarr and NZBGet chart copies are identical", () => {
  const read = (chart: string) =>
    readFileSync(
      new URL(`../charts/${chart}/files/media-normalize.ts`, import.meta.url),
      "utf8",
    );
  assertEquals(read("radarr-config"), read("sonarr-config"));
  assertEquals(read("nzbget-config"), read("sonarr-config"));
});

const hasAc3Encoder = (() => {
  if (!Bun.which("ffmpeg")) return false;
  const result = Bun.spawnSync(["ffmpeg", "-hide_banner", "-encoders"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  return result.success && result.stdout.toString().includes(" ac3 ");
})();

test("CI has an ffmpeg with the ac3 encoder, so the real-file tests run", () => {
  if (process.env.CI === "true") assert(hasAc3Encoder, "install ffmpeg");
});

const makeClip = (path: string, container: string) => {
  const srt = `${path}.src.srt`;
  writeFileSync(
    srt,
    "1\n00:00:00,500 --> 00:00:01,500\nHello\n\n2\n00:00:02,000 --> 00:00:03,000\nWorld\n",
  );
  const subtitleCodec = container === "mp4" ? "mov_text" : "srt";
  const result = Bun.spawnSync(
    [
      "ffmpeg",
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=320x240:rate=24:duration=4",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=4:sample_rate=48000",
      "-i",
      srt,
      "-filter_complex",
      "[1:a]pan=5.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0[a6]",
      "-map",
      "0:v",
      "-map",
      "[a6]",
      "-map",
      "1:a",
      "-map",
      "2:s",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-c:a:0",
      "eac3",
      "-c:a:1",
      "aac",
      "-c:s",
      subtitleCodec,
      "-metadata:s:a:0",
      "language=eng",
      "-metadata:s:s:0",
      "language=eng",
      "-disposition:a:0",
      "default",
      "-disposition:a:1",
      "comment",
      path,
    ],
    { stderr: "pipe" },
  );
  rmSync(srt);
  if (!result.success) throw new Error(result.stderr.toString());
};

for (const [container, extension] of [
  ["matroska", "mkv"],
  ["mp4", "mp4"],
]) {
  test.skipIf(!hasAc3Encoder)(
    `real ffmpeg: ${container} gets a default ac3 5.1 and an srt sidecar`,
    async () => {
      const dir = scratch();
      const media = join(dir, `Clip.${extension}`);
      makeClip(media, container);
      const before = await systemTools("ffmpeg", "ffprobe").probe(media);
      const result = await processFile(
        media,
        context(systemTools("ffmpeg", "ffprobe")),
      );
      assertEquals(result.status, "remuxed", result.reason);
      const after = await systemTools("ffmpeg", "ffprobe").probe(media);
      const audio = after.streams.filter((s) => s.type === "audio");
      assertEquals(
        audio.map((s) => `${s.codec}:${s.channels}:${s.isDefault}`),
        ["ac3:6:true", "eac3:6:false", "aac:1:false"],
      );
      assertEquals(audio[2].comment, true);
      assertEquals(
        after.streams.filter((s) => s.type === "subtitle").length,
        before.streams.filter((s) => s.type === "subtitle").length,
      );
      assertEquals(result.sidecars, [join(dir, "Clip.eng.srt")]);
      assert(
        readFileSync(join(dir, "Clip.eng.srt"), "utf8").includes("World"),
        "sidecar text",
      );
      const again = await processFile(
        media,
        context(systemTools("ffmpeg", "ffprobe")),
      );
      assertEquals(again.status, "unchanged");
      assertEquals(again.sidecars, []);
      assertEquals(readdirSync(dir).sort(), [
        "Clip.eng.srt",
        `Clip.${extension}`,
      ]);
    },
  );
}

test.skipIf(!hasAc3Encoder)(
  "real ffmpeg: corrupt and truncated files fail without touching the original",
  async () => {
    const dir = scratch();
    const good = join(dir, "Good.mkv");
    makeClip(good, "matroska");
    const bytes = readFileSync(good);
    const zeroed = join(dir, "Zeroed.mkv");
    writeFileSync(
      zeroed,
      Buffer.concat([Buffer.alloc(64), bytes.subarray(64)]),
    );
    const truncated = join(dir, "Truncated.mkv");
    writeFileSync(truncated, bytes.subarray(0, Math.floor(bytes.length / 2)));
    const originals = new Map(
      [zeroed, truncated].map((path) => [path, readFileSync(path)]),
    );
    const ctx = context(systemTools("ffmpeg", "ffprobe"));
    async function* paths() {
      yield* [zeroed, truncated, good];
    }
    const results = await runPool(paths(), 2, (path) => processFile(path, ctx));
    const status = new Map(results.map((r) => [r.path, r]));
    assertEquals(status.get(zeroed)?.status, "failed");
    assert(status.get(zeroed)?.reason?.includes("ffprobe"), "zeroed reason");
    assertEquals(status.get(truncated)?.status, "failed");
    assertEquals(status.get(good)?.status, "remuxed", status.get(good)?.reason);
    for (const [path, content] of originals) {
      assert(readFileSync(path).equals(content), `${path} changed`);
    }
    assert(
      readdirSync(dir).every((name) => !name.startsWith(".")),
      readdirSync(dir).join(", "),
    );
  },
);

test("runPool records a file whose work throws as failed and keeps going", async () => {
  async function* paths() {
    yield* ["/a.mkv", "/b.mkv"];
  }
  const results = await runPool(paths(), 1, async (path) => {
    if (path === "/a.mkv") throw new Error("plex unreachable");
    return { path, status: "unchanged", sidecars: [] };
  });
  assertEquals(results, [
    {
      path: "/a.mkv",
      status: "failed",
      sidecars: [],
      reason: "plex unreachable",
    },
    { path: "/b.mkv", status: "unchanged", sidecars: [] },
  ]);
});

interface ArrCall {
  method: string;
  path: string;
  body: unknown;
}

/** A Sonarr that lists series and records every request; rescans go to events. */
const fakeSonarr = (
  series: { id: number; path: string }[],
  events: string[],
  calls: ArrCall[],
  options: { failCommand?: boolean } = {},
) =>
  new Arr(
    "sonarr",
    "http://sonarr",
    "key",
    new Http((async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ method, path: url.pathname, body });
      if (url.pathname === "/api/v3/series") {
        return new Response(JSON.stringify(series));
      }
      if (url.pathname === "/api/v3/command" && method === "POST") {
        events.push(`rescan:${body.seriesId}`);
        if (options.failCommand) return new Response("busy", { status: 503 });
        return new Response("{}");
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch),
  );

/** Remuxes every file it is given; each remux goes to events. */
const remuxingTools = (events: string[]): Tools => {
  const before = probeOf([
    video(),
    stream({ codec: "eac3", channels: 6, isDefault: true }),
  ]);
  const outputs = new Map<string, Probe>();
  return {
    probe: async (path) => outputs.get(path) ?? before,
    ffmpeg: async (args) => {
      const out = args[args.length - 1];
      events.push(`remux:${out}`);
      writeFileSync(out, "remuxed");
      outputs.set(out, remuxed(before, planAudio(before)));
    },
  };
};

const arrContext = (
  arr: Arr,
  log: Logger,
  tools: Tools,
  options: { arrId?: number; deferRescans?: boolean },
) => {
  const config = readRunConfig([], {});
  if (config === "help") throw new Error("help");
  const ctx = buildContext({ ...config, minAgeMinutes: 0 }, log, new Http(), {
    arr,
    busyChecks: false,
    ...options,
  });
  ctx.tools = tools;
  return ctx;
};

test("backfill sends one rescan per series, after the walk leaves its folder", async () => {
  const root = scratch();
  const seriesA = join(root, "A");
  const seriesB = join(root, "B");
  mkdirSync(join(seriesA, "Season 1"), { recursive: true });
  mkdirSync(seriesB);
  const files = [
    join(seriesA, "Season 1", "A.S01E01.mkv"),
    join(seriesA, "Season 1", "A.S01E02.mkv"),
    join(seriesA, "Season 1", "A.S01E03.mkv"),
    join(seriesB, "B.S01E01.mkv"),
  ];
  for (const file of files) writeFileSync(file, "original");
  const events: string[] = [];
  const calls: ArrCall[] = [];
  const arr = fakeSonarr(
    [
      { id: 1, path: seriesA },
      { id: 2, path: seriesB },
    ],
    events,
    calls,
  );
  const ctx = arrContext(arr, silent, remuxingTools(events), {
    deferRescans: true,
  });
  const results = await backfillPaths(walkMedia(root), 1, ctx);
  assertEquals(
    results.map((r) => r.status),
    ["remuxed", "remuxed", "remuxed", "remuxed"],
  );
  assertEquals(events, [
    ...files.slice(0, 3).map((f) => `remux:${tempPathFor(f)}`),
    "rescan:1",
    `remux:${tempPathFor(files[3])}`,
    "rescan:2",
  ]);
  assertEquals(
    calls.filter((c) => c.path === "/api/v3/command").map((c) => c.body),
    [
      { name: "RescanSeries", seriesId: 1 },
      { name: "RescanSeries", seriesId: 2 },
    ],
  );
  assertEquals(calls.filter((c) => c.path === "/api/v3/series").length, 1);
});

test("backfill logs a failed rescan as a warning and keeps going", async () => {
  const root = scratch();
  const series = join(root, "A");
  mkdirSync(series);
  writeFileSync(join(series, "A.S01E01.mkv"), "original");
  const events: string[] = [];
  const logged: { level: LogLevel; msg: string }[] = [];
  const log: Logger = (level, msg) => {
    logged.push({ level, msg });
  };
  const arr = fakeSonarr([{ id: 7, path: series }], events, [], {
    failCommand: true,
  });
  const results = await backfillPaths(
    walkMedia(root),
    1,
    arrContext(arr, log, remuxingTools(events), { deferRescans: true }),
  );
  assertEquals(
    results.map((r) => r.status),
    ["remuxed"],
  );
  assertEquals(
    events.filter((e) => e.startsWith("rescan:")),
    ["rescan:7"],
  );
  assert(
    logged.some((l) => l.level === "warn" && l.msg === "sonarr rescan failed"),
    JSON.stringify(logged),
  );
  assert(!logged.some((l) => l.level === "error"), JSON.stringify(logged));
});

test("backfill sends no rescan for a file the arr does not manage", async () => {
  const root = scratch();
  writeFileSync(join(root, "Loose.S01E01.mkv"), "original");
  const events: string[] = [];
  const calls: ArrCall[] = [];
  const logged: string[] = [];
  const log: Logger = (_level, msg) => {
    logged.push(msg);
  };
  const arr = fakeSonarr([{ id: 1, path: join(root, "Other") }], events, calls);
  const results = await backfillPaths(
    walkMedia(root),
    1,
    arrContext(arr, log, remuxingTools(events), { deferRescans: true }),
  );
  assertEquals(
    results.map((r) => r.status),
    ["remuxed"],
  );
  assertEquals(
    calls.filter((c) => c.method === "POST"),
    [],
  );
  assert(
    logged.includes("not managed by sonarr, no rescan"),
    JSON.stringify(logged),
  );
});

test("without deferRescans each changed file is rescanned at once with the known id", async () => {
  const root = scratch();
  const first = join(root, "A.S01E01.mkv");
  const second = join(root, "A.S01E02.mkv");
  for (const file of [first, second]) writeFileSync(file, "original");
  const events: string[] = [];
  const calls: ArrCall[] = [];
  const ctx = arrContext(
    fakeSonarr([], events, calls),
    silent,
    remuxingTools(events),
    { arrId: 42 },
  );
  await processFile(first, ctx);
  assertEquals(events, [`remux:${tempPathFor(first)}`, "rescan:42"]);
  await processFile(second, ctx);
  assertEquals(events, [
    `remux:${tempPathFor(first)}`,
    "rescan:42",
    `remux:${tempPathFor(second)}`,
    "rescan:42",
  ]);
  assertEquals(
    calls.filter((c) => c.path === "/api/v3/series"),
    [],
  );
});
