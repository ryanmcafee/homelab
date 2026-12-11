#!/usr/bin/env -S bun test
/**
 * Scenario: an LG webOS TV lost sound on a movie that media-normalize had
 * remuxed with ffmpeg (a 2160p HEVC Main 10 release with E-AC-3 5.1 default
 * audio and text subtitles), streamed through the gateway with a new Range
 * request every few minutes. This suite rebuilds a file of that shape, runs
 * the real processFile on it and checks the result the way a direct-play
 * client consumes it: Matroska structure (mkvmerge -J), audio continuity, and
 * playback over HTTP that drops the connection and resumes with Range.
 *
 * The decoder in the TV cannot run here, so the suite asserts the structure
 * that separates the ffmpeg mux from the mkvmerge one, checks the audio is
 * interleaved with the video in file order, and proves the checker rejects
 * the old ffmpeg remux of the same input.
 *
 *   bun test scripts/media-normalize_scenario_test.ts
 *   MEDIA_SCENARIO_FILE=/path/movie.mkv bun test scripts/media-normalize_scenario_test.ts
 */

import { mkdtempSync, openSync, readSync, rmSync, statSync } from "node:fs";
import { closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "bun:test";
import {
  buildRemuxArgs,
  planAudio,
  planSubtitleTracks,
  processFile,
  type RunContext,
  readRunConfig,
  systemTools,
} from "../charts/sonarr-config/files/media-normalize.ts";
import { assert, assertEquals } from "./lib/assert.ts";

const TIMEOUT_MS = 300_000;
const AC3_FRAME_SECONDS = 0.032;
const MAX_LAG_SECONDS = 2;

const encoders = (() => {
  if (!Bun.which("ffmpeg")) return "";
  const result = Bun.spawnSync(["ffmpeg", "-hide_banner", "-encoders"], {
    stdout: "pipe",
    stderr: "ignore",
  });
  return result.success ? result.stdout.toString() : "";
})();
const ready =
  encoders.includes(" ac3 ") &&
  encoders.includes(" libx265 ") &&
  Bun.which("ffprobe") !== null &&
  Bun.which("mkvmerge") !== null;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "media-scenario-"));
  dirs.push(dir);
  return dir;
};

async function exec(command: string[]): Promise<string> {
  const child = Bun.spawn(command, { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const code = await child.exited;
  if (code !== 0 && !(command[0] === "mkvmerge" && code === 1)) {
    throw new Error(`${command[0]} exited ${code}: ${stderr || stdout}`);
  }
  return stdout + stderr;
}

/** Same track layout as the reported release: HEVC Main 10, E-AC-3 5.1 default, two text subtitles. */
async function releaseLikeFile(dir: string, seconds = 60): Promise<string> {
  const srt = join(dir, "subs.srt");
  await Bun.write(
    srt,
    "1\n00:00:01,000 --> 00:00:03,000\nWhoopsie daisies.\n\n2\n00:00:20,000 --> 00:00:22,000\nSurreal but nice.\n",
  );
  const raw = join(dir, "raw.mkv");
  await exec([
    "ffmpeg",
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=size=640x360:rate=24000/1001:duration=${seconds}`,
    "-f",
    "lavfi",
    "-i",
    `sine=frequency=440:duration=${seconds}:sample_rate=48000`,
    "-i",
    srt,
    "-filter_complex",
    "[1:a]pan=5.1|c0=c0|c1=c0|c2=c0|c3=c0|c4=c0|c5=c0[a]",
    "-map",
    "0:v",
    "-map",
    "[a]",
    "-map",
    "2:s",
    "-map",
    "2:s",
    "-c:v",
    "libx265",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p10le",
    "-x265-params",
    "log-level=none:keyint=48",
    "-c:a",
    "eac3",
    "-b:a",
    "1024k",
    "-c:s",
    "srt",
    raw,
  ]);
  const release = join(dir, "Notting.Hill.1999.2160p.DDP.Atmos.5.1.x265.mkv");
  await exec([
    "mkvmerge",
    "-q",
    "-o",
    release,
    "--language",
    "1:eng",
    "--track-name",
    "1:E-AC-3 Atmos 5.1",
    "--language",
    "2:eng",
    "--track-name",
    "2:English [SRT]",
    "--language",
    "3:chi",
    "--track-name",
    "3:Simplified",
    "--default-track-flag",
    "0:1",
    "--default-track-flag",
    "1:1",
    "--default-track-flag",
    "2:0",
    "--default-track-flag",
    "3:0",
    raw,
  ]);
  rmSync(raw);
  rmSync(srt);
  return release;
}

interface MkvIdentity {
  writingApplication: string;
  tracks: {
    type: string;
    codec: string;
    isDefault: boolean;
    defaultDurationNs: number | null;
  }[];
}

/** Reads an EBML variable-length integer at `offset`; `id` keeps the length marker, as element IDs do. */
function readVint(fd: number, offset: number, id: boolean) {
  const bytes = Buffer.alloc(8);
  readSync(fd, bytes, 0, 8, offset);
  const length = Math.clz32(bytes[0]) - 23;
  if (length < 1 || length > 8)
    throw new Error(`no EBML integer at byte ${offset}`);
  let value = id ? bytes[0] : bytes[0] & (0xff >> length);
  for (let i = 1; i < length; i++) value = value * 256 + bytes[i];
  return { value, length, unknownSize: !id && value === 2 ** (7 * length) - 1 };
}

/** Counts the Segment's top-level elements whose first child is a CRC-32 (0xBF), reading only element headers. */
function crc32Elements(path: string): number {
  const ebmlId = 4;
  const fd = openSync(path, "r");
  try {
    const size = statSync(path).size;
    const header = readVint(fd, ebmlId, false);
    const segment = ebmlId + header.length + header.value;
    const segmentSize = readVint(fd, segment + ebmlId, false);
    let offset = segment + ebmlId + segmentSize.length;
    let withCrc = 0;
    const first = Buffer.alloc(1);
    while (offset < size) {
      const id = readVint(fd, offset, true);
      const elementSize = readVint(fd, offset + id.length, false);
      const body = offset + id.length + elementSize.length;
      readSync(fd, first, 0, 1, body);
      if (first[0] === 0xbf) withCrc++;
      if (elementSize.unknownSize) break;
      offset = body + elementSize.value;
    }
    return withCrc;
  } finally {
    closeSync(fd);
  }
}

async function identify(path: string): Promise<MkvIdentity> {
  const json = JSON.parse(await exec(["mkvmerge", "-J", path]));
  return {
    writingApplication: json.container?.properties?.writing_application ?? "",
    tracks: (json.tracks ?? []).map((t: Record<string, unknown>) => {
      const p = (t.properties ?? {}) as Record<string, unknown>;
      return {
        type: String(t.type),
        codec: String(t.codec),
        isDefault: p.default_track === true,
        defaultDurationNs:
          typeof p.default_duration === "number" ? p.default_duration : null,
      };
    }),
  };
}

/** Problems a direct-play client would meet in the file; empty means it conforms. */
async function directPlayProblems(path: string): Promise<string[]> {
  const problems: string[] = [];
  const id = await identify(path);
  if (!id.writingApplication.startsWith("mkvmerge")) {
    problems.push(`written by "${id.writingApplication}", not mkvmerge`);
  }
  const withCrc = crc32Elements(path);
  if (withCrc > 0) {
    problems.push(`${withCrc} top-level elements carry a CRC-32`);
  }
  const audio = id.tracks.filter((t) => t.type === "audio");
  audio.forEach((t, i) => {
    if (t.defaultDurationNs === null) {
      problems.push(`audio ${i} (${t.codec}) has no default duration`);
    }
  });
  if (audio[0]?.codec !== "AC-3" || !audio[0]?.isDefault) {
    problems.push("first audio track is not a default AC-3");
  }
  if (audio.slice(1).some((t) => t.isDefault)) {
    problems.push("an original audio track is still default");
  }
  const packets = (
    await exec([
      "ffprobe",
      "-v",
      "error",
      "-select_streams",
      "a:0",
      "-show_entries",
      "packet=pts_time",
      "-of",
      "csv=p=0",
      path,
    ])
  )
    .trim()
    .split("\n")
    .map(Number);
  const gaps = packets
    .slice(1)
    .map((pts, i) => pts - packets[i])
    .filter((delta) => Math.abs(delta - AC3_FRAME_SECONDS) > 0.002);
  if (gaps.length > 0) {
    problems.push(`default audio has ${gaps.length} timestamp gaps`);
  }
  const decode = await exec([
    "ffmpeg",
    "-hide_banner",
    "-v",
    "error",
    "-i",
    path,
    "-map",
    "0:a:0",
    "-f",
    "null",
    "-",
  ]);
  if (decode.trim())
    problems.push(`default audio decode errors: ${decode.trim()}`);
  const { lag } = await systemTools("ffmpeg", "ffprobe").packets(path);
  if (lag > MAX_LAG_SECONDS) {
    problems.push(`audio trails video by ${lag} s in file order`);
  }
  return problems;
}

/** Decodes the default audio over HTTP while every response ends after `cutBytes`, forcing Range resumes. */
async function rangeReplay(path: string, cutBytes: number) {
  const size = statSync(path).size;
  let requests = 0;
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      requests++;
      const match = /bytes=(\d+)-/.exec(request.headers.get("range") ?? "");
      const start = match ? Number(match[1]) : 0;
      const chunk = Buffer.alloc(Math.min(size, start + cutBytes) - start);
      const fd = openSync(path, "r");
      try {
        readSync(fd, chunk, 0, chunk.length, start);
      } finally {
        closeSync(fd);
      }
      return new Response(chunk, {
        status: 206,
        headers: {
          "accept-ranges": "bytes",
          "content-range": `bytes ${start}-${start + chunk.length - 1}/${size}`,
        },
      });
    },
  });
  try {
    const log = await exec([
      "ffmpeg",
      "-hide_banner",
      "-nostats",
      "-reconnect",
      "1",
      "-reconnect_on_network_error",
      "1",
      "-reconnect_delay_max",
      "0",
      "-i",
      `http://127.0.0.1:${server.port}/movie.mkv`,
      "-map",
      "0:a:0",
      "-af",
      "silencedetect=n=-60dB:d=0.1",
      "-f",
      "null",
      "-",
    ]);
    const decoded = [...log.matchAll(/time=(\d+):(\d+):([\d.]+)/g)].at(-1);
    return {
      requests,
      silences: [...log.matchAll(/silence_start/g)].length,
      decodedSeconds: decoded
        ? Number(decoded[1]) * 3600 +
          Number(decoded[2]) * 60 +
          Number(decoded[3])
        : 0,
    };
  } finally {
    server.stop(true);
  }
}

function context(): RunContext {
  const config = readRunConfig([], {});
  if (config === "help") throw new Error("help");
  return {
    config: { ...config, minAgeMinutes: 0, subtitleLanguages: [] },
    tools: systemTools("ffmpeg", "ffprobe"),
    log: () => {},
    isBusy: async () => null,
    afterChange: async () => {},
    flushRescans: async () => {},
    state: null,
  };
}

test("scenario prerequisites are present in CI", () => {
  if (process.env.CI === "true")
    assert(ready, "install ffmpeg (ac3, libx265) and mkvtoolnix");
});

test.skipIf(!ready)(
  "scenario: the normalized release keeps audio through direct play with Range reconnects",
  async () => {
    const dir = scratch();
    const media = await releaseLikeFile(dir);
    const result = await processFile(media, context());
    assertEquals(result.status, "remuxed", result.reason);
    assertEquals(await directPlayProblems(media), []);
    const duration = Number(
      (
        await exec([
          "ffprobe",
          "-v",
          "error",
          "-show_entries",
          "format=duration",
          "-of",
          "csv=p=0",
          media,
        ])
      ).trim(),
    );
    const replay = await rangeReplay(
      media,
      Math.ceil(statSync(media).size / 12),
    );
    assert(replay.requests >= 10, `only ${replay.requests} requests`);
    assert(
      Math.abs(replay.decodedSeconds - duration) < 0.5,
      `decoded ${replay.decodedSeconds}s of ${duration}s`,
    );
    assertEquals(replay.silences, 0);
  },
  TIMEOUT_MS,
);

test.skipIf(!ready)(
  "scenario: the old ffmpeg remux fails the direct-play checks until a run rewrites it with mkvmerge",
  async () => {
    const dir = scratch();
    const media = await releaseLikeFile(dir, 20);
    const tools = systemTools("ffmpeg", "ffprobe");
    const probe = await tools.probe(media);
    const plan = {
      audio: planAudio(probe),
      subtitles: planSubtitleTracks(probe, new Set(), "matroska", []),
    };
    const old = join(dir, "ffmpeg-remux.mkv");
    await tools.ffmpeg(buildRemuxArgs(media, old, probe, plan, "matroska"));
    const problems = await directPlayProblems(old);
    assert(
      problems.some((p) => p.includes("not mkvmerge")),
      problems.join("; "),
    );
    assert(
      problems.some((p) => p.includes("(E-AC-3) has no default duration")),
      problems.join("; "),
    );
    assert(
      problems.some((p) => p.includes("top-level elements carry a CRC-32")),
      problems.join("; "),
    );
    const fixed = await processFile(old, context());
    assertEquals(fixed.status, "remuxed", fixed.reason);
    assertEquals(fixed.reason, "ffmpeg-muxed");
    assertEquals(await directPlayProblems(old), []);
  },
  TIMEOUT_MS,
);

const realFile = process.env.MEDIA_SCENARIO_FILE ?? "";

test.skipIf(!ready || realFile === "")(
  "scenario: MEDIA_SCENARIO_FILE passes the direct-play checks",
  async () => {
    assertEquals(await directPlayProblems(realFile), []);
    const replay = await rangeReplay(realFile, 64 * 1024 * 1024);
    assertEquals(replay.silences, 0);
  },
  24 * 3600 * 1000,
);
