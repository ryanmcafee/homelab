#!/usr/bin/env bun
/**
 * media-normalize.ts
 *
 * Makes every movie and episode direct-play on clients that cannot pass DTS
 * or TrueHD through (docs/runbooks/media-normalize.md). Runs from a ConfigMap
 * with no dependencies beyond Bun, an ffmpeg/ffprobe that has the ac3
 * encoder and mkvmerge; the chart copies are identical.
 *
 * Per file:
 * 1. Audio: when the default (else first) audio track is not ac3, encodes the
 *    best same-language, non-commentary track to AC3 (5.1 at 640k from 6+
 *    channels, else stereo at 256k; an AC3 source is copied) and remuxes it in as the first, default
 *    audio track. Every original track follows, no longer default; video,
 *    subtitles, attachments, chapters and metadata are copied. The container
 *    and file name never change (mkv, mp4/m4v/mov, avi, ts); others are skipped.
 *    Matroska is written by mkvmerge from two inputs: the original, and the
 *    added AC3 alone in a hidden file (`.<name>.ac3.tmp.mka` from ffmpeg's
 *    encode, or `.<name>.audio.tmp.mka` when an AC3 track is copied). mkvmerge
 *    keeps one input's packet order but interleaves separate inputs by
 *    timestamp; LG webOS goes silent when audio sits seconds behind its video
 *    in the file. Other containers are remuxed by ffmpeg. A Matroska file
 *    ffmpeg muxed (an earlier run, or the release) is rewritten even when
 *    nothing else changes (reason ffmpeg-muxed). One whose added AC3 trails
 *    the video by more than MAX_AUDIO_LAG_SECONDS gets that track extracted
 *    to its own file and muxed back in (reason audio-interleave); one whose
 *    added AC3 ends more than MAX_AUDIO_GAP_SECONDS before the original audio
 *    has it dropped and encoded anew (reason truncated-ac3).
 * 2. Safety: the remux goes to a hidden `.<name>.remux.tmp.<ext>` in the same
 *    directory (also the per-file lock), is verified with ffprobe (duration
 *    within 0.5 s, identical video, audio count +1 with a default ac3 first,
 *    the kept subtitles unflagged, same attachments, no shrink beyond the
 *    removed tracks, no audio packet more than MAX_AUDIO_LAG_SECONDS behind
 *    the video before it in the file, an added AC3 as long as the other
 *    audio) and renamed over the original
 *    with its mode, only if the original did not change meanwhile.
 * 3. Subtitles: text subtitles (subrip, ass/ssa, mov_text, webvtt) and EIA-608
 *    closed captions become `<base>.<lang>[.forced][.sdh].srt` sidecars. A
 *    sidecar with the same text under any `<base>.*.srt` name (Sonarr/Radarr/
 *    Bazarr extras) counts as present; a different one is never overwritten:
 *    the next free `<base>.<n>.<lang>...srt` is used.
 * 4. Playback uses the sidecars: an image subtitle track (PGS, VobSub, DVB) in a
 *    SUBTITLE_LANGUAGES language is removed once a sidecar of that language
 *    exists (ISO 639-1 and 639-2 match; an untagged track takes any of them),
 *    else kept and reported pending for a later run; image tracks in other
 *    languages stay. Every kept subtitle loses its default and forced flags
 *    (mp4/mov keep the one default they force).
 * 5. Skips files modified within MIN_AGE_MINUTES, files Plex is playing and
 *    files under a series/movie in the Sonarr/Radarr queue; refreshes the Plex
 *    folder and rescans the series/movie after a change.
 *
 * Modes:
 *   bun media-normalize.ts [--dry-run] PATH...   walk PATHs (backfill)
 *   NZBGet post-processing (NZBPP_DIRECTORY)    normalize the download in place
 *   Sonarr/Radarr Custom Script (*_eventtype)   queue the imported file and
 *                                               start a detached --drain
 *   bun media-normalize.ts --drain               process QUEUE_DIR serially
 *   bun media-normalize.ts --queue PATH...       queue files and start --drain (Bazarr post-processing)
 *   bun media-normalize.ts --bundle-ffmpeg DIR   copy ffmpeg, ffprobe, their libraries and
 *                                               loader into DIR/bin and DIR/lib (init container)
 *   bun media-normalize.ts --bundle-mkvmerge DIR the same for mkvmerge (glibc or musl loader)
 *
 * Environment (flags override):
 *   DRY_RUN                 true: plan and report only (--dry-run)
 *   CONCURRENCY             files processed at once (default 2; --concurrency)
 *   MIN_AGE_MINUTES         skip files modified more recently (default 60)
 *   LOCK_STALE_MINUTES      an older temp file is a dead run's (default 360)
 *   EXCLUDE                 comma-separated path substrings to skip (any case)
 *   SUBTITLE_LANGUAGES      sidecar languages (ISO 639-1 or -2); default eng,und; all for every language
 *   STATE_FILE              JSONL of processed files (path, size, mtime, version); resumes a walk
 *   FFMPEG, FFPROBE         binaries (default ffmpeg, ffprobe on PATH)
 *   FFMPEG_LIBRARY_PATH     run both through the ld-linux loader in this directory (a bundle's lib)
 *   MKVMERGE                binary (default mkvmerge on PATH)
 *   MKVMERGE_LIBRARY_PATH   run it through the ld-linux or ld-musl loader in this directory
 *   MEDIA_NORMALIZE_CATEGORIES  NZBGet categories to normalize (NZBPO_CATEGORIES wins); default all
 *   FFMPEG_TIMEOUT_MINUTES  per ffmpeg run (default 240)
 *   PLEX_URL, PLEX_TOKEN    Plex sessions and folder refresh (optional)
 *   PLEX_TOKEN_FILE         token file when PLEX_TOKEN is unset (an optional Secret volume)
 *   ARR_APP, ARR_URL        sonarr | radarr and its URL (optional; hooks default to localhost)
 *   ARR_API_KEY             else <ApiKey> from CONFIG_XML (default /config/config.xml)
 *   QUEUE_DIR               hook queue (default /config/media-normalize/queue)
 *   LOG_FILE                --drain output (default /config/logs/media-normalize.log)
 *   LOG_FORMAT              json | nzbget (default json; nzbget mode forces nzbget)
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, readdirSync, readFileSync } from "node:fs";
import {
  appendFile,
  chmod,
  chown,
  copyFile,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";

export type Container = "matroska" | "mp4" | "mov" | "avi" | "mpegts";

const CONTAINERS: Record<string, Container> = {
  ".mkv": "matroska",
  ".mp4": "mp4",
  ".m4v": "mp4",
  ".mov": "mov",
  ".avi": "avi",
  ".ts": "mpegts",
};

const UNSUPPORTED_VIDEO = [
  ".webm",
  ".wmv",
  ".m2ts",
  ".mpg",
  ".mpeg",
  ".flv",
  ".vob",
  ".iso",
];

const TEXT_SUBTITLE_CODECS = new Set([
  "subrip",
  "srt",
  "ass",
  "ssa",
  "mov_text",
  "webvtt",
  "text",
]);

const IMAGE_SUBTITLE_CODECS = new Set([
  "hdmv_pgs_subtitle",
  "pgssub",
  "dvd_subtitle",
  "dvdsub",
  "dvb_subtitle",
  "dvbsub",
  "xsub",
]);

const ISO_639_1: Record<string, string> = {
  eng: "en",
  fre: "fr",
  fra: "fr",
  ger: "de",
  deu: "de",
  spa: "es",
  ita: "it",
  por: "pt",
  dut: "nl",
  nld: "nl",
  swe: "sv",
  nor: "no",
  nob: "nb",
  nno: "nn",
  dan: "da",
  fin: "fi",
  pol: "pl",
  rus: "ru",
  jpn: "ja",
  chi: "zh",
  zho: "zh",
  kor: "ko",
  ara: "ar",
  heb: "he",
  tur: "tr",
  gre: "el",
  ell: "el",
  hun: "hu",
  cze: "cs",
  ces: "cs",
  rum: "ro",
  ron: "ro",
  tha: "th",
  vie: "vi",
  ind: "id",
  may: "ms",
  msa: "ms",
  hin: "hi",
  ukr: "uk",
  bul: "bg",
  hrv: "hr",
  srp: "sr",
  slv: "sl",
  slo: "sk",
  slk: "sk",
  ice: "is",
  isl: "is",
  est: "et",
  lav: "lv",
  lit: "lt",
  per: "fa",
  fas: "fa",
  cat: "ca",
  baq: "eu",
  eus: "eu",
  glg: "gl",
  fil: "tl",
  tgl: "tl",
};

const DEFAULT_SUBTITLE_LANGUAGES = "eng,und";
const FFMPEG_MUXED = "ffmpeg-muxed";
const AUDIO_INTERLEAVE = "audio-interleave";
const MAX_AUDIO_LAG_SECONDS = 2;
const TRUNCATED_AC3 = "truncated-ac3";
const MAX_AUDIO_GAP_SECONDS = 30;
const FLUSH_INTERVAL_MS = 2_000;
// Entries without this version predate the interleave check, so their files are probed again.
const STATE_VERSION = 4;

const SIDECAR_FLAGS = new Set(["sdh", "cc", "forced", "default"]);

const SURROUND_BITRATE = "640k";
const STEREO_BITRATE = "256k";
const DURATION_TOLERANCE_SECONDS = 0.5;
const MIN_SIZE_RATIO = 0.98;
const UNKNOWN_STRIP_SIZE_RATIO = 0.8;
const MAX_SIDECAR_ORDINAL = 20;

export interface Stream {
  index: number;
  type: string;
  codec: string;
  profile: string;
  channels: number;
  language: string;
  title: string;
  tags: Record<string, string>;
  isDefault: boolean;
  forced: boolean;
  hearingImpaired: boolean;
  comment: boolean;
  visualImpaired: boolean;
  attachedPic: boolean;
  closedCaptions: boolean;
  width: number;
  height: number;
  frames: number | null;
}

export interface Probe {
  formatName: string;
  durationSeconds: number | null;
  sizeBytes: number;
  streams: Stream[];
}

export type AudioPlan =
  | { action: "none"; reason: string }
  | {
      action: "add-ac3";
      sourceAudioIndex: number;
      sourceCodec: string;
      encode: boolean;
      channels: number;
      bitrate: string;
      language: string;
      title: string;
      replacesFirst?: true;
    };

export type SubtitleJob =
  | {
      kind: "stream";
      subtitleIndex: number;
      codec: string;
      language: string;
      forced: boolean;
      sdh: boolean;
    }
  | { kind: "cc"; language: string; forced: boolean; sdh: boolean };

export interface ImageSubtitleState {
  tracks: number;
  stripped: number;
  pending: number;
  kept: number;
}

export interface FileResult {
  path: string;
  status: "remuxed" | "unchanged" | "planned" | "skipped" | "failed";
  reason?: string;
  sourceCodec?: string;
  sidecars: string[];
  addedBytes?: number;
  imageSubtitles?: ImageSubtitleState;
}

export interface Tools {
  probe(path: string): Promise<Probe>;
  ffmpeg(args: string[], timeoutMs?: number): Promise<void>;
  mkvIdentify(path: string): Promise<MkvIdentity>;
  mkvmerge(args: string[], timeoutMs?: number): Promise<void>;
  packets(path: string): Promise<PacketSummary>;
}

export interface PacketSummary {
  lag: number;
  audioEnds: Record<number, number>;
}

export interface StateStore {
  seen(path: string, size: number, mtimeMs: number): boolean;
  record(path: string, size: number, mtimeMs: number): Promise<void>;
}

export type LogLevel = "info" | "warn" | "error";
export type Logger = (
  level: LogLevel,
  msg: string,
  fields?: Record<string, unknown>,
) => void;

export interface RunConfig {
  dryRun: boolean;
  concurrency: number;
  minAgeMinutes: number;
  lockStaleMinutes: number;
  exclude: string[];
  subtitleLanguages: string[];
  paths: string[];
  drain: boolean;
  queue: boolean;
  bundleDir: string;
  bundleMkvmergeDir: string;
  stateFile: string;
  ffmpeg: string;
  ffprobe: string;
  ffmpegLibraryPath: string;
  mkvmerge: string;
  mkvmergeLibraryPath: string;
  ffmpegTimeoutMinutes: number;
  plexUrl: string;
  plexToken: string;
  arrApp: string;
  arrUrl: string;
  arrApiKey: string;
  configXml: string;
  queueDir: string;
  logFile: string;
  logFormat: "json" | "nzbget";
}

export interface RunContext {
  config: RunConfig;
  tools: Tools;
  log: Logger;
  isBusy(path: string): Promise<string | null>;
  afterChange(path: string, result: FileResult): Promise<void>;
  flushRescans(): Promise<void>;
  state: StateStore | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string =>
  typeof value === "string"
    ? value
    : typeof value === "number"
      ? `${value}`
      : "";

const numberOr = <T>(value: unknown, fallback: T): number | T => {
  const parsed =
    typeof value === "number" ? value : Number.parseFloat(text(value));
  return Number.isFinite(parsed) ? parsed : fallback;
};

const flag = (record: Record<string, unknown>, key: string): boolean =>
  numberOr(record[key], 0) === 1;

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function parseTags(value: unknown): Record<string, string> {
  const tags: Record<string, string> = {};
  if (!isRecord(value)) return tags;
  for (const [key, raw] of Object.entries(value)) tags[key] = text(raw);
  return tags;
}

function tagValue(tags: Record<string, string>, name: string): string {
  const key = Object.keys(tags).find((k) => k.toLowerCase() === name);
  return key === undefined ? "" : tags[key];
}

function parseStream(raw: unknown): Stream {
  if (!isRecord(raw)) throw new Error("ffprobe stream is not an object");
  const tags = parseTags(raw.tags);
  const disposition = isRecord(raw.disposition) ? raw.disposition : {};
  const frames = numberOr(raw.nb_frames, null);
  return {
    index: numberOr(raw.index, 0),
    type: text(raw.codec_type),
    codec: text(raw.codec_name),
    profile: text(raw.profile),
    channels: numberOr(raw.channels, 0),
    language: tagValue(tags, "language"),
    title: tagValue(tags, "title"),
    tags,
    isDefault: flag(disposition, "default"),
    forced: flag(disposition, "forced"),
    hearingImpaired: flag(disposition, "hearing_impaired"),
    comment: flag(disposition, "comment"),
    visualImpaired: flag(disposition, "visual_impaired"),
    attachedPic: flag(disposition, "attached_pic"),
    closedCaptions: numberOr(raw.closed_captions, 0) === 1,
    width: numberOr(raw.width, 0),
    height: numberOr(raw.height, 0),
    frames,
  };
}

export function parseProbe(json: unknown): Probe {
  if (!isRecord(json) || !Array.isArray(json.streams)) {
    throw new Error("ffprobe output has no streams");
  }
  const format = isRecord(json.format) ? json.format : {};
  return {
    formatName: text(format.format_name),
    durationSeconds: numberOr(format.duration, null),
    sizeBytes: numberOr(format.size, 0),
    streams: json.streams.map(parseStream),
  };
}

const ofType = (probe: Probe, type: string) =>
  probe.streams.filter((s) => s.type === type);

const isCommentary = (s: Stream) =>
  s.comment || s.visualImpaired || /commentary/i.test(s.title);

function codecRank(s: Stream): number {
  if (s.codec === "truehd" || s.codec === "flac" || s.codec === "alac")
    return 6;
  if (s.codec.startsWith("pcm_")) return 6;
  if (s.codec === "dts") {
    if (/MA/.test(s.profile)) return 6;
    return /HRA|HD/.test(s.profile) ? 5 : 4;
  }
  if (s.codec === "eac3") return 4;
  if (s.codec === "ac3") return 3;
  if (["aac", "opus", "vorbis"].includes(s.codec)) return 2;
  return 1;
}

export function planAudio(probe: Probe): AudioPlan {
  const audio = ofType(probe, "audio");
  if (audio.length === 0) return { action: "none", reason: "no audio" };
  const primary = audio.find((s) => s.isDefault) ?? audio[0];
  if (primary.codec === "ac3") {
    return { action: "none", reason: "default audio is ac3" };
  }
  const language = normalizeLanguage(primary.language);
  const candidates = audio.filter(
    (s) =>
      !isCommentary(s) &&
      (language === "und" || normalizeLanguage(s.language) === language),
  );
  const pool = candidates.length > 0 ? candidates : [primary];
  const best = [...pool].sort(
    (a, b) =>
      b.channels - a.channels ||
      codecRank(b) - codecRank(a) ||
      audio.indexOf(a) - audio.indexOf(b),
  )[0];
  const surround = best.channels >= 6;
  const encode = best.codec !== "ac3";
  const channels = encode ? (surround ? 6 : 2) : best.channels;
  return {
    action: "add-ac3",
    sourceAudioIndex: audio.indexOf(best),
    sourceCodec: best.codec,
    encode,
    channels,
    bitrate: surround ? SURROUND_BITRATE : STEREO_BITRATE,
    language: normalizeLanguage(best.language),
    title: `Dolby Digital ${channelLabel(channels)}`,
  };
}

const channelLabel = (channels: number) =>
  channels === 6 ? "5.1" : channels === 2 ? "2.0" : `${channels}ch`;

export function languageKey(value: string): string {
  const code = normalizeLanguage(value);
  return ISO_639_1[code] ?? code;
}

export function sidecarLanguage(
  mediaPath: string,
  sidecarName: string,
): string | null {
  const prefix = `${basename(mediaPath, extname(mediaPath))}.`;
  if (
    !sidecarName.startsWith(prefix) ||
    !sidecarName.toLowerCase().endsWith(".srt")
  ) {
    return null;
  }
  const tokens = sidecarName.slice(prefix.length, -4).toLowerCase().split(".");
  const language = tokens.find(
    (token) => /^[a-z]{2,3}$/.test(token) && !SIDECAR_FLAGS.has(token),
  );
  return language ? languageKey(language) : "und";
}

export interface SubtitleTrackPlan {
  keep: number[];
  strip: number[];
  pending: string[];
  kept: number;
  clearFlags: boolean;
  imageTracks: number;
  stickyDefault: boolean;
}

export function planSubtitleTracks(
  probe: Probe,
  external: Set<string>,
  container: Container = "matroska",
  languages: string[] = [],
): SubtitleTrackPlan {
  const wanted = (language: string) =>
    languages.length === 0 || languages.includes(language);
  const covering = new Set([...external].filter(wanted));
  const plan: SubtitleTrackPlan = {
    keep: [],
    strip: [],
    pending: [],
    kept: 0,
    clearFlags: false,
    imageTracks: 0,
    stickyDefault: container === "mp4" || container === "mov",
  };
  ofType(probe, "subtitle").forEach((s, index) => {
    if (IMAGE_SUBTITLE_CODECS.has(s.codec)) {
      plan.imageTracks++;
      const language = languageKey(s.language);
      const replaced =
        language === "und" ? covering.size > 0 : covering.has(language);
      if (!wanted(language)) plan.kept++;
      else if (replaced) {
        plan.strip.push(index);
        return;
      } else plan.pending.push(language);
    }
    plan.keep.push(index);
    if (flagged(s, plan.stickyDefault)) plan.clearFlags = true;
  });
  return plan;
}

const flagged = (s: Stream, stickyDefault: boolean) =>
  s.forced || (s.isDefault && !stickyDefault);

export interface RemuxPlan {
  audio: AudioPlan;
  subtitles: SubtitleTrackPlan;
}

export const needsRemux = (plan: RemuxPlan) =>
  plan.audio.action === "add-ac3" ||
  plan.subtitles.strip.length > 0 ||
  plan.subtitles.clearFlags;

export function normalizeLanguage(value: string): string {
  const code = value.toLowerCase().split(/[-_]/)[0];
  return /^[a-z]{2,3}$/.test(code) ? code : "und";
}

const isSdh = (s: Stream) =>
  s.hearingImpaired || /\b(sdh|cc|hearing)\b/i.test(s.title);

export function planSubtitles(
  probe: Probe,
  languages: string[] = [],
): SubtitleJob[] {
  const jobs: SubtitleJob[] = ofType(probe, "subtitle").flatMap(
    (s, subtitleIndex): SubtitleJob[] =>
      TEXT_SUBTITLE_CODECS.has(s.codec)
        ? [
            {
              kind: "stream",
              subtitleIndex,
              codec: s.codec,
              language: normalizeLanguage(s.language),
              forced: s.forced || /\bforced\b/i.test(s.title),
              sdh: isSdh(s),
            },
          ]
        : [],
  );
  if (ofType(probe, "video").some((s) => s.closedCaptions)) {
    jobs.push({ kind: "cc", language: "eng", forced: false, sdh: true });
  }
  return languages.length === 0
    ? jobs
    : jobs.filter((job) => languages.includes(languageKey(job.language)));
}

export function sidecarPath(
  mediaPath: string,
  job: { language: string; forced: boolean; sdh: boolean },
  ordinal: number,
): string {
  const base = basename(mediaPath, extname(mediaPath));
  const parts = [base];
  if (ordinal > 1) parts.push(`${ordinal}`);
  parts.push(job.language);
  if (job.forced) parts.push("forced");
  if (job.sdh) parts.push("sdh");
  return join(dirname(mediaPath), `${parts.join(".")}.srt`);
}

export function containerFor(path: string): Container | null {
  return CONTAINERS[extname(path).toLowerCase()] ?? null;
}

export function isVideoFile(path: string): boolean {
  const ext = extname(path).toLowerCase();
  return ext in CONTAINERS || UNSUPPORTED_VIDEO.includes(ext);
}

export function tempPathFor(mediaPath: string): string {
  const name = basename(mediaPath);
  return join(dirname(mediaPath), `.${name}.remux.tmp${extname(name)}`);
}

const STAT_TAG =
  /^(BPS|DURATION|NUMBER_OF_FRAMES|NUMBER_OF_BYTES|_STATISTICS_.*)(-.*)?$/i;

export function buildRemuxArgs(
  input: string,
  output: string,
  probe: Probe,
  plan: RemuxPlan,
  container: Container,
): string[] {
  const audioPlan = plan.audio;
  if (audioPlan.action === "add-ac3" && audioPlan.replacesFirst) {
    throw new Error("only the Matroska remux replaces an added ac3");
  }
  const audio = ofType(probe, "audio");
  const args = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y"];
  if (container === "avi") args.push("-fflags", "+genpts");
  args.push("-i", input, "-map", "0:v?");
  if (audioPlan.action === "add-ac3") {
    args.push("-map", `0:a:${audioPlan.sourceAudioIndex}`);
  }
  args.push("-map", "0:a?");
  for (const index of plan.subtitles.keep) args.push("-map", `0:s:${index}`);
  if (container === "matroska") args.push("-map", "0:t?");
  args.push("-map_metadata", "0", "-map_chapters", "0", "-c", "copy");
  if (audioPlan.action === "add-ac3") {
    if (audioPlan.encode) {
      args.push(
        "-c:a:0",
        "ac3",
        "-b:a:0",
        audioPlan.bitrate,
        "-ac:a:0",
        `${audioPlan.channels}`,
        "-ar:a:0",
        "48000",
      );
      const source = audio[audioPlan.sourceAudioIndex];
      for (const key of Object.keys(source.tags)) {
        if (STAT_TAG.test(key)) args.push("-metadata:s:a:0", `${key}=`);
      }
    }
    args.push("-disposition:a:0", "default");
    args.push("-metadata:s:a:0", `language=${audioPlan.language}`);
    args.push("-metadata:s:a:0", `title=${audioPlan.title}`);
    for (let i = 1; i <= audio.length; i++) {
      args.push(`-disposition:a:${i}`, "-default");
    }
  }
  plan.subtitles.keep.forEach((_, output) => {
    args.push(`-disposition:s:${output}`, "-default-forced");
  });
  if (container === "matroska") {
    args.push("-default_mode", "passthrough");
  }
  args.push("-max_muxing_queue_size", "4096", "-f", container, output);
  return args;
}

export interface MkvTrack {
  id: number;
  type: string;
}

export function parseMkvTracks(json: unknown): MkvTrack[] {
  const tracks =
    isRecord(json) && Array.isArray(json.tracks) ? json.tracks : [];
  return tracks.filter(isRecord).map((t) => ({
    id: typeof t.id === "number" ? t.id : -1,
    type: text(t.type),
  }));
}

export interface MkvIdentity {
  writingApp: string;
  tracks: MkvTrack[];
}

export function parseMkvIdentity(json: unknown): MkvIdentity {
  const container =
    isRecord(json) && isRecord(json.container) ? json.container : {};
  const properties = isRecord(container.properties) ? container.properties : {};
  return {
    writingApp: text(properties.writing_application),
    tracks: parseMkvTracks(json),
  };
}

/** mkvmerge -J reports the segment's WritingApp, which a copied ENCODER tag cannot mask as ffprobe's encoder can. */
export const isFfmpegMatroska = (identity: MkvIdentity) =>
  identity.writingApp.startsWith("Lavf");

/**
 * Reads ffprobe `packet=codec_type,stream_index,pts_time` CSV in chunks: the
 * furthest an audio packet sits behind the video already read, in file order,
 * and the last timestamp of each audio stream.
 */
export function packetScanner() {
  let video = Number.NEGATIVE_INFINITY;
  let lag = 0;
  let partial = "";
  const audioEnds: Record<number, number> = {};
  const read = (line: string) => {
    const [type, index, pts] = line.split(",");
    const seconds = Number.parseFloat(pts ?? "");
    if (Number.isNaN(seconds)) return;
    if (type === "video") video = Math.max(video, seconds);
    else if (type === "audio") {
      lag = Math.max(lag, video - seconds);
      const stream = Number.parseInt(index ?? "", 10);
      audioEnds[stream] = Math.max(
        audioEnds[stream] ?? Number.NEGATIVE_INFINITY,
        seconds,
      );
    }
  };
  return {
    push(chunk: string) {
      const lines = (partial + chunk).split("\n");
      partial = lines.pop() ?? "";
      for (const line of lines) read(line);
    },
    finish(): PacketSummary {
      read(partial);
      partial = "";
      return {
        lag: Math.round(lag * 1000) / 1000,
        audioEnds: { ...audioEnds },
      };
    },
  };
}

export function summarizePackets(csv: string): PacketSummary {
  const scanner = packetScanner();
  scanner.push(csv);
  return scanner.finish();
}

const ADDED_AC3_TITLE = /^Dolby Digital (5\.1|2\.0|\d+ch)$/;

/** A default ac3 titled the way planAudio names it, ahead of the original audio. */
export function hasAddedAc3(probe: Probe): boolean {
  const [first, ...rest] = ofType(probe, "audio");
  return (
    first !== undefined &&
    rest.length > 0 &&
    first.codec === "ac3" &&
    first.isDefault &&
    ADDED_AC3_TITLE.test(first.title)
  );
}

/** How far the added ac3 ends before the longest other audio stream, or 0. */
export function addedAc3Shortfall(
  probe: Probe,
  packets: PacketSummary,
): number {
  if (!hasAddedAc3(probe)) return 0;
  const [added, ...originals] = ofType(probe, "audio");
  const end = (s: Stream) =>
    packets.audioEnds[s.index] ?? Number.NEGATIVE_INFINITY;
  const longest = Math.max(...originals.map(end));
  if (longest === Number.NEGATIVE_INFINITY) return 0;
  return Math.round((longest - Math.max(end(added), 0)) * 1000) / 1000;
}

export const truncatedAddedAc3 = (probe: Probe, packets: PacketSummary) =>
  addedAc3Shortfall(probe, packets) > MAX_AUDIO_GAP_SECONDS;

/** Plans a new ac3 from the audio behind an added ac3 that is cut short. */
export function planReplacement(probe: Probe): AudioPlan {
  const [broken] = ofType(probe, "audio");
  const plan = planAudio({
    ...probe,
    streams: probe.streams.filter((s) => s !== broken),
  });
  return plan.action === "add-ac3"
    ? {
        ...plan,
        sourceAudioIndex: plan.sourceAudioIndex + 1,
        replacesFirst: true,
      }
    : plan;
}

export function audioTempPathFor(mediaPath: string): string {
  return join(dirname(mediaPath), `.${basename(mediaPath)}.audio.tmp.mka`);
}

export function extractAudioArgs(
  input: string,
  output: string,
  trackId: number,
): string[] {
  return [
    "--output",
    output,
    "--audio-tracks",
    `${trackId}`,
    "--no-video",
    "--no-subtitles",
    "--no-buttons",
    "--no-chapters",
    "--no-attachments",
    "--no-global-tags",
    input,
  ];
}

export function ac3TempPathFor(mediaPath: string): string {
  return join(dirname(mediaPath), `.${basename(mediaPath)}.ac3.tmp.mka`);
}

export function ac3EncodeArgs(
  input: string,
  output: string,
  plan: Extract<AudioPlan, { action: "add-ac3" }>,
): string[] {
  return [
    ...FFMPEG_HEAD,
    "-i",
    input,
    "-map",
    `0:a:${plan.sourceAudioIndex}`,
    "-map_metadata",
    "-1",
    "-map_chapters",
    "-1",
    "-c:a",
    "ac3",
    "-b:a",
    plan.bitrate,
    "-ac",
    `${plan.channels}`,
    "-ar",
    "48000",
    "-f",
    "matroska",
    output,
  ];
}

/**
 * Input 0 is the original; input 1, when given, the `added` file holding the
 * new AC3 as its only track. Without an add-ac3 plan, `added` replaces the
 * original's first audio track.
 */
export function buildMkvmergeArgs(
  input: string,
  output: string,
  tracks: MkvTrack[],
  plan: RemuxPlan,
  added: string | null,
): string[] {
  const ofKind = (type: string) => tracks.filter((t) => t.type === type);
  const video = ofKind("video");
  const audio = ofKind("audio");
  const subtitles = ofKind("subtitles");
  const kept = plan.subtitles.keep.map((index) => {
    const track = subtitles[index];
    if (!track) throw new Error(`mkvmerge sees no subtitle track ${index}`);
    return track;
  });
  const adding = plan.audio.action === "add-ac3";
  const replacing =
    plan.audio.action === "add-ac3" && !!plan.audio.replacesFirst;
  if (plan.audio.action === "add-ac3") {
    const source = plan.audio.sourceAudioIndex;
    if (!audio[source])
      throw new Error(`mkvmerge sees no audio track ${source}`);
    if (added === null) throw new Error("no file holds the new AC3");
  }
  const originals =
    (adding && !replacing) || added === null ? audio : audio.slice(1);
  const args = ["--output", output];
  if (originals.length < audio.length) {
    args.push("--audio-tracks", originals.map((t) => t.id).join(","));
  }
  if (adding) {
    for (const track of originals)
      args.push("--default-track-flag", `${track.id}:0`);
  }
  if (kept.length === 0 && subtitles.length > 0) args.push("--no-subtitles");
  else if (kept.length < subtitles.length) {
    args.push("--subtitle-tracks", kept.map((t) => t.id).join(","));
  }
  for (const track of kept) {
    args.push(
      "--default-track-flag",
      `${track.id}:0`,
      "--forced-display-flag",
      `${track.id}:0`,
    );
  }
  args.push(input);
  const order = video.map((t) => `0:${t.id}`);
  if (added !== null) {
    args.push(
      "--no-chapters",
      "--no-attachments",
      "--no-global-tags",
      "--no-track-tags",
    );
    if (plan.audio.action === "add-ac3") {
      args.push(
        "--language",
        `0:${plan.audio.language}`,
        "--track-name",
        `0:${plan.audio.title}`,
        "--default-track-flag",
        "0:1",
      );
    }
    args.push(added);
    order.push("1:0");
  }
  order.push(...originals.map((t) => `0:${t.id}`));
  order.push(...kept.map((t) => `0:${t.id}`));
  args.push("--track-order", order.join(","));
  return args;
}

const close = (a: number | null, b: number | null) =>
  a === null || b === null || Math.abs(a - b) <= DURATION_TOLERANCE_SECONDS;

const streamBytes = (s: Stream): number | null => {
  const key = Object.keys(s.tags).find((k) =>
    /^NUMBER_OF_BYTES(-.*)?$/i.test(k),
  );
  const bytes =
    key === undefined ? Number.NaN : Number.parseInt(s.tags[key], 10);
  return Number.isFinite(bytes) ? bytes : null;
};

function minimumSize(before: Probe, plan: RemuxPlan): number {
  const subtitles = ofType(before, "subtitle");
  let removed = 0;
  for (const index of plan.subtitles.strip) {
    const bytes = streamBytes(subtitles[index]);
    if (bytes === null) return before.sizeBytes * UNKNOWN_STRIP_SIZE_RATIO;
    removed += bytes;
  }
  return (before.sizeBytes - removed) * MIN_SIZE_RATIO;
}

function verifyAudio(
  audioBefore: Stream[],
  audioAfter: Stream[],
  plan: AudioPlan,
  positionalDefault: boolean,
): string[] {
  const problems: string[] = [];
  if (plan.action === "none") {
    if (audioAfter.length !== audioBefore.length) {
      problems.push(
        `audio streams ${audioAfter.length} != ${audioBefore.length}`,
      );
      return problems;
    }
    audioBefore.forEach((b, i) => {
      const a = audioAfter[i];
      if (a.codec !== b.codec || a.isDefault !== b.isDefault) {
        problems.push(`audio ${i} changed: ${a.codec}/${a.isDefault}`);
      }
    });
    return problems;
  }
  if (audioAfter.length !== audioBefore.length + 1) {
    problems.push(
      `audio streams ${audioAfter.length} != ${audioBefore.length + 1}`,
    );
    return problems;
  }
  const [added, ...originals] = audioAfter;
  if (added.codec !== "ac3" || added.channels !== plan.channels) {
    problems.push(
      `first audio is ${added.codec} ${added.channels}ch, not ac3 ${plan.channels}ch`,
    );
  }
  if (!added.isDefault && !positionalDefault) {
    problems.push("new ac3 track is not default");
  }
  originals.forEach((a, i) => {
    if (a.codec !== audioBefore[i].codec) {
      problems.push(
        `audio ${i + 1} codec ${a.codec} != ${audioBefore[i].codec}`,
      );
    }
    if (a.isDefault) problems.push(`original audio ${i} is still default`);
  });
  return problems;
}

export function verifyRemux(
  before: Probe,
  after: Probe,
  plan: RemuxPlan,
): string[] {
  const problems: string[] = [];
  if (!close(before.durationSeconds, after.durationSeconds)) {
    problems.push(
      `duration ${after.durationSeconds}s differs from ${before.durationSeconds}s`,
    );
  }
  if (after.sizeBytes < minimumSize(before, plan)) {
    problems.push(`size ${after.sizeBytes} shrank from ${before.sizeBytes}`);
  }
  const videoBefore = ofType(before, "video");
  const videoAfter = ofType(after, "video");
  if (videoBefore.length !== videoAfter.length) {
    problems.push(
      `video streams ${videoAfter.length} != ${videoBefore.length}`,
    );
  } else {
    videoBefore.forEach((b, i) => {
      const a = videoAfter[i];
      if (a.codec !== b.codec) {
        problems.push(`video ${i} codec ${a.codec} != ${b.codec}`);
      }
      if (a.width !== b.width || a.height !== b.height) {
        problems.push(
          `video ${i} size ${a.width}x${a.height} != ${b.width}x${b.height}`,
        );
      }
      if (
        a.frames !== null &&
        b.frames !== null &&
        Math.abs(a.frames - b.frames) > Math.max(2, b.frames * 0.001)
      ) {
        problems.push(`video ${i} frames ${a.frames} != ${b.frames}`);
      }
    });
  }
  const audioBefore = ofType(before, "audio");
  const replaced = plan.audio.action === "add-ac3" && plan.audio.replacesFirst;
  problems.push(
    ...verifyAudio(
      replaced ? audioBefore.slice(1) : audioBefore,
      ofType(after, "audio"),
      plan.audio,
      after.formatName === "avi",
    ),
  );
  const subtitlesBefore = ofType(before, "subtitle");
  const expected = plan.subtitles.keep.map((i) => subtitlesBefore[i].codec);
  const subtitlesAfter = ofType(after, "subtitle");
  const now = subtitlesAfter.map((s) => s.codec);
  if (expected.join(",") !== now.join(",")) {
    problems.push(`subtitle streams [${now}] != [${expected}]`);
  }
  if (subtitlesAfter.some((s) => flagged(s, plan.subtitles.stickyDefault))) {
    problems.push("a subtitle stream is still default or forced");
  }
  const attachmentsBefore = ofType(before, "attachment").map((s) => s.codec);
  const attachmentsAfter = ofType(after, "attachment").map((s) => s.codec);
  if (attachmentsBefore.join(",") !== attachmentsAfter.join(",")) {
    problems.push(
      `attachment streams [${attachmentsAfter}] != [${attachmentsBefore}]`,
    );
  }
  return problems;
}

const ARR_APPS: readonly ("sonarr" | "radarr")[] = ["sonarr", "radarr"];

export type HookTarget =
  | { kind: "test" }
  | { kind: "ignored"; event: string }
  | { kind: "arr"; app: "sonarr" | "radarr"; path: string; id: number }
  | { kind: "nzbget"; directory: string };

export function hookTarget(
  env: Record<string, string | undefined>,
): HookTarget | null {
  if (env.NZBPP_DIRECTORY) {
    const status = env.NZBPP_TOTALSTATUS ?? "";
    const category = env.NZBPP_CATEGORY ?? "";
    const categories = (
      env.NZBPO_CATEGORIES ??
      env.MEDIA_NORMALIZE_CATEGORIES ??
      ""
    )
      .split(/[,;]/)
      .map((c) => c.trim())
      .filter(Boolean);
    if (categories.length > 0 && !categories.includes(category)) {
      return { kind: "ignored", event: `nzbget category ${category}` };
    }
    return status === "SUCCESS"
      ? { kind: "nzbget", directory: env.NZBPP_DIRECTORY }
      : { kind: "ignored", event: `nzbget ${status}` };
  }
  for (const app of ARR_APPS) {
    const event = env[`${app}_eventtype`];
    if (event === undefined) continue;
    if (event === "Test") return { kind: "test" };
    const path =
      app === "sonarr"
        ? env.sonarr_episodefile_path
        : env.radarr_moviefile_path;
    const id = Number.parseInt(
      (app === "sonarr" ? env.sonarr_series_id : env.radarr_movie_id) ?? "",
      10,
    );
    if (event !== "Download" || !path) return { kind: "ignored", event };
    return { kind: "arr", app, path, id: Number.isFinite(id) ? id : 0 };
  }
  return null;
}

const HELP = `Usage: bun media-normalize.ts [--dry-run] [--concurrency N] [--min-age-minutes N] PATH...
       bun media-normalize.ts --drain
       bun media-normalize.ts --queue PATH...
       bun media-normalize.ts --bundle-ffmpeg DIR
       bun media-normalize.ts --bundle-mkvmerge DIR

Adds a default AC3 track in front of non-AC3 default audio (originals kept)
and extracts text subtitles and closed captions to Plex-named .srt sidecars.
PATHs are files or directories walked recursively (hidden entries skipped).
--dry-run probes and reports planned actions with totals, writing nothing.
Also runs as an NZBGet extension and a Sonarr/Radarr Custom Script.
Environment: see the header of this file.`;

const positive = (
  value: string | undefined,
  fallback: number,
  name: string,
) => {
  if (value === undefined || value === "") return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer, got ${value}`);
  }
  return parsed;
};

export function subtitleLanguages(value: string | undefined): string[] {
  const listed = (value ?? DEFAULT_SUBTITLE_LANGUAGES)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  return listed.includes("all") ? [] : [...new Set(listed.map(languageKey))];
}

function readTokenFile(path: string | undefined): string {
  if (!path) return "";
  try {
    return readFileSync(path, "utf8").trim();
  } catch {
    return "";
  }
}

export function readRunConfig(
  argv: string[],
  env: Record<string, string | undefined>,
): RunConfig | "help" {
  const flags = new Map<string, string>();
  const paths: string[] = [];
  let dryRun = env.DRY_RUN === "true";
  let drain = false;
  let queue = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return "help";
    if (arg === "--dry-run") dryRun = true;
    else if (arg === "--drain") drain = true;
    else if (arg === "--queue") queue = true;
    else if (arg.startsWith("--")) {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      flags.set(arg.slice(2), value);
      i++;
    } else paths.push(arg);
  }
  const concurrency = positive(
    flags.get("concurrency") ?? env.CONCURRENCY,
    2,
    "CONCURRENCY",
  );
  return {
    dryRun,
    drain,
    queue,
    bundleDir: flags.get("bundle-ffmpeg") ?? "",
    bundleMkvmergeDir: flags.get("bundle-mkvmerge") ?? "",
    paths,
    concurrency: Math.max(1, concurrency),
    minAgeMinutes: positive(
      flags.get("min-age-minutes") ?? env.MIN_AGE_MINUTES,
      60,
      "MIN_AGE_MINUTES",
    ),
    lockStaleMinutes: positive(
      env.LOCK_STALE_MINUTES,
      360,
      "LOCK_STALE_MINUTES",
    ),
    exclude: (env.EXCLUDE ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    subtitleLanguages: subtitleLanguages(env.SUBTITLE_LANGUAGES),
    stateFile: env.STATE_FILE ?? "",
    ffmpeg: env.FFMPEG || "ffmpeg",
    ffprobe: env.FFPROBE || "ffprobe",
    ffmpegLibraryPath: env.FFMPEG_LIBRARY_PATH ?? "",
    mkvmerge: env.MKVMERGE || "mkvmerge",
    mkvmergeLibraryPath: env.MKVMERGE_LIBRARY_PATH ?? "",
    ffmpegTimeoutMinutes: positive(
      env.FFMPEG_TIMEOUT_MINUTES,
      240,
      "FFMPEG_TIMEOUT_MINUTES",
    ),
    plexUrl: (env.PLEX_URL ?? "").replace(/\/+$/, ""),
    plexToken: env.PLEX_TOKEN || readTokenFile(env.PLEX_TOKEN_FILE),
    arrApp: env.ARR_APP ?? "",
    arrUrl: (env.ARR_URL ?? "").replace(/\/+$/, ""),
    arrApiKey: env.ARR_API_KEY ?? "",
    configXml: env.CONFIG_XML || "/config/config.xml",
    queueDir: env.QUEUE_DIR || "/config/media-normalize/queue",
    logFile: env.LOG_FILE || "/config/logs/media-normalize.log",
    logFormat: env.LOG_FORMAT === "nzbget" ? "nzbget" : "json",
  };
}

export const loaderIn = (files: string[]): string | null =>
  files.find((name) => /^ld-(linux|musl).*\.so(\.\d+)*$/.test(name)) ?? null;

function toolCommand(binary: string, libraryPath: string): string[] {
  if (!libraryPath) return [binary];
  const loader = loaderIn(readdirSync(libraryPath));
  if (!loader)
    throw new Error(`no ld-linux or ld-musl loader in ${libraryPath}`);
  return [join(libraryPath, loader), "--library-path", libraryPath, binary];
}

export interface LddResult {
  libraries: { name: string; path: string }[];
  loader: string | null;
}

export function parseLdd(output: string): LddResult {
  const libraries: LddResult["libraries"] = [];
  let loader: string | null = null;
  for (const line of output.split("\n")) {
    const linked = line.match(/^\s*(\S+)\s+=>\s+(\/\S+)\s+\(/);
    if (linked) {
      libraries.push({ name: linked[1], path: linked[2] });
      continue;
    }
    const direct = line.match(/^\s*(\/\S*ld-(?:linux|musl)\S*)\s+\(/);
    if (direct) loader = direct[1];
  }
  return { libraries, loader };
}

async function bundleTools(
  dir: string,
  tools: string[],
  check: (bin: string, lib: string) => Promise<void>,
  log: Logger,
): Promise<number> {
  try {
    const bin = join(dir, "bin");
    const lib = join(dir, "lib");
    await mkdir(bin, { recursive: true });
    await mkdir(lib, { recursive: true });
    for (const tool of tools) {
      const path = Bun.which(tool);
      if (!path) throw new Error(`${tool} is not on PATH`);
      const ldd = await run(["ldd", path], 60_000);
      if (ldd.code !== 0) throw new Error(`ldd ${path}: ${tail(ldd.stderr)}`);
      const { libraries, loader } = parseLdd(ldd.stdout);
      if (!loader) throw new Error(`ldd ${path} named no loader`);
      for (const library of libraries) {
        await copyFile(library.path, join(lib, library.name));
      }
      await copyFile(loader, join(lib, basename(loader)));
      await copyFile(path, join(bin, tool));
      await chmod(join(bin, tool), 0o755);
    }
    await chmod(join(lib, loaderIn(readdirSync(lib)) ?? ""), 0o755);
    await check(bin, lib);
    log("info", `bundled ${tools.join(" and ")}`, { dir });
  } catch (error) {
    log(
      "error",
      `${tools[0]} bundle failed; normalizing is disabled in this pod`,
      { dir, error: errorMessage(error) },
    );
  }
  return 0;
}

const bundleFfmpeg = (dir: string, log: Logger) =>
  bundleTools(
    dir,
    ["ffmpeg", "ffprobe"],
    async (bin, lib) => {
      const check = await run(
        [...toolCommand(join(bin, "ffmpeg"), lib), "-hide_banner", "-encoders"],
        60_000,
      );
      if (check.code !== 0 || !check.stdout.includes(" ac3 ")) {
        throw new Error(
          `bundled ffmpeg has no ac3 encoder: ${tail(check.stderr)}`,
        );
      }
    },
    log,
  );

const bundleMkvmerge = (dir: string, log: Logger) =>
  bundleTools(
    dir,
    ["mkvmerge"],
    async (bin, lib) => {
      const check = await run(
        [...toolCommand(join(bin, "mkvmerge"), lib), "--version"],
        60_000,
      );
      if (check.code !== 0) {
        throw new Error(
          `bundled mkvmerge does not run: ${tail(check.stderr || check.stdout)}`,
        );
      }
    },
    log,
  );

async function run(
  command: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; code: number }> {
  const child = Bun.spawn(command, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stdout, stderr, code };
  } finally {
    clearTimeout(timer);
  }
}

/** Hands stdout to `onText` as it arrives instead of holding it. */
async function runStreaming(
  command: string[],
  timeoutMs: number,
  onText: (text: string) => void,
): Promise<{ stderr: string; code: number }> {
  const child = Bun.spawn(command, {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
  const readStdout = async () => {
    const decoder = new TextDecoder();
    for await (const bytes of child.stdout) {
      onText(decoder.decode(bytes, { stream: true }));
    }
    onText(decoder.decode());
  };
  try {
    const [, stderr, code] = await Promise.all([
      readStdout(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    return { stderr, code };
  } finally {
    clearTimeout(timer);
  }
}

const tail = (value: string) => value.trim().split("\n").slice(-5).join(" | ");

export function systemTools(
  ffmpeg: string,
  ffprobe: string,
  libraryPath = "",
  defaultTimeoutMs = 4 * 3600 * 1000,
  mkvmerge = "mkvmerge",
  mkvmergeLibraryPath = "",
): Tools {
  const runMkvmerge = async (args: string[], timeoutMs: number) => {
    const result = await run(
      [...toolCommand(mkvmerge, mkvmergeLibraryPath), ...args],
      timeoutMs,
    );
    if (result.code > 1) {
      throw new Error(
        `mkvmerge exited ${result.code}: ${tail(result.stdout || result.stderr)}`,
      );
    }
    return result.stdout;
  };
  return {
    async mkvIdentify(path) {
      return parseMkvIdentity(
        JSON.parse(await runMkvmerge(["-J", path], 600_000)),
      );
    },
    async mkvmerge(args, timeoutMs = defaultTimeoutMs) {
      await runMkvmerge(args, timeoutMs);
    },
    async probe(path) {
      const result = await run(
        [
          ...toolCommand(ffprobe, libraryPath),
          "-v",
          "error",
          "-print_format",
          "json",
          "-show_format",
          "-show_streams",
          path,
        ],
        600_000,
      );
      if (result.code !== 0) {
        throw new Error(
          `ffprobe exited ${result.code}: ${tail(result.stderr)}`,
        );
      }
      return parseProbe(JSON.parse(result.stdout));
    },
    async packets(path) {
      const scanner = packetScanner();
      const result = await runStreaming(
        [
          ...toolCommand(ffprobe, libraryPath),
          "-v",
          "error",
          "-show_entries",
          "packet=codec_type,stream_index,pts_time",
          "-of",
          "csv=p=0",
          path,
        ],
        defaultTimeoutMs,
        (chunk) => scanner.push(chunk),
      );
      if (result.code !== 0) {
        throw new Error(
          `ffprobe packets exited ${result.code}: ${tail(result.stderr)}`,
        );
      }
      return scanner.finish();
    },
    async ffmpeg(args, timeoutMs = defaultTimeoutMs) {
      const result = await run(
        [...toolCommand(ffmpeg, libraryPath), ...args],
        timeoutMs,
      );
      if (result.code !== 0) {
        throw new Error(`ffmpeg exited ${result.code}: ${tail(result.stderr)}`);
      }
    },
  };
}

const exists = async (path: string) => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

async function sameBytes(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([readFile(a), readFile(b)]);
  return x.equals(y);
}

async function acquireLock(
  lock: string,
  staleMinutes: number,
  log: Logger,
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lock, "wx", 0o600);
      await handle.close();
      return true;
    } catch (error) {
      const existing = await stat(lock).catch(() => null);
      if (!existing) throw error;
      if (Date.now() - existing.mtimeMs < staleMinutes * 60_000) return false;
      log("warn", "removing stale temp file", { path: lock });
      await unlink(lock).catch(() => {});
    }
  }
  return false;
}

const FFMPEG_HEAD = ["-hide_banner", "-nostdin", "-loglevel", "error", "-y"];

type StreamJob = Extract<SubtitleJob, { kind: "stream" }>;

interface PlannedSidecar {
  job: SubtitleJob;
  out: string;
}

export function subtitleOutputArgs(
  outputs: { job: StreamJob; out: string }[],
): string[] {
  return outputs.flatMap(({ job, out }) => [
    "-map",
    `0:s:${job.subtitleIndex}`,
    "-c:s",
    "srt",
    "-f",
    "srt",
    out,
  ]);
}

async function extractClosedCaptions(
  media: string,
  out: string,
  ctx: RunContext,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "media-normalize-"));
  try {
    const link = join(dir, `input${extname(media).toLowerCase()}`);
    await symlink(media, link);
    await ctx.tools.ffmpeg(
      [
        ...FFMPEG_HEAD,
        "-f",
        "lavfi",
        "-i",
        `movie=${link}:dec_threads=2[out0+subcc]`,
        "-map",
        "0:s",
        "-c:s",
        "srt",
        "-f",
        "srt",
        out,
      ],
      ctx.config.ffmpegTimeoutMinutes * 60_000,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function sidecarLanguages(media: string): Promise<Set<string>> {
  const names = await readdir(dirname(media));
  const languages = new Set<string>();
  for (const name of names) {
    const language = sidecarLanguage(media, name);
    if (language) languages.add(language);
  }
  return languages;
}

async function existingSidecars(media: string): Promise<string[]> {
  const prefix = `${basename(media, extname(media))}.`;
  const names = await readdir(dirname(media));
  return names
    .filter((name) => name.startsWith(prefix) && name.endsWith(".srt"))
    .map((name) => join(dirname(media), name));
}

async function placeSidecar(
  media: string,
  job: SubtitleJob,
  extracted: string,
  mode: number,
): Promise<string | null> {
  for (const existing of await existingSidecars(media)) {
    if (await sameBytes(existing, extracted)) return null;
  }
  for (let ordinal = 1; ordinal <= MAX_SIDECAR_ORDINAL; ordinal++) {
    const target = sidecarPath(media, job, ordinal);
    if (!(await exists(target))) {
      await chmod(extracted, mode);
      await rename(extracted, target);
      return target;
    }
    if (await sameBytes(target, extracted)) return null;
  }
  throw new Error(
    `no free sidecar name for ${job.language} after ${MAX_SIDECAR_ORDINAL}`,
  );
}

function plannedTemps(media: string, jobs: SubtitleJob[]): PlannedSidecar[] {
  const dir = dirname(media);
  const base = basename(media);
  return jobs.map((job, k) => ({
    job,
    out: join(dir, `.${base}.sub${k}.tmp.srt`),
  }));
}

async function placeSidecars(
  media: string,
  planned: PlannedSidecar[],
  mode: number,
  ctx: RunContext,
): Promise<string[]> {
  const written: string[] = [];
  for (const { job, out } of planned) {
    if (job.kind === "cc") {
      try {
        await extractClosedCaptions(media, out, ctx);
      } catch (error) {
        ctx.log("warn", "closed caption extraction failed", {
          path: media,
          error: errorMessage(error),
        });
        continue;
      }
    }
    const info = await stat(out).catch(() => null);
    if (!info || info.size === 0) {
      ctx.log("info", "subtitle track produced no text", {
        path: media,
        language: job.language,
        kind: job.kind,
      });
      continue;
    }
    const placed = await placeSidecar(media, job, out, mode);
    if (placed) written.push(placed);
  }
  return written;
}

async function plannedSidecars(media: string, jobs: SubtitleJob[]) {
  const missing: string[] = [];
  for (const job of jobs) {
    const target = sidecarPath(media, job, 1);
    if (!(await exists(target))) missing.push(target);
  }
  return missing;
}

const addedBytes = (
  plan: Extract<AudioPlan, { action: "add-ac3" }>,
  probe: Probe,
) =>
  Math.round(
    (Number.parseInt(plan.bitrate, 10) * 1000 * (probe.durationSeconds ?? 0)) /
      8,
  );

interface Original {
  size: number;
  mtimeMs: number;
  mode: number;
  uid: number;
  gid: number;
}

async function replaceOriginal(
  media: string,
  lock: string,
  probe: Probe,
  plan: RemuxPlan,
  original: Original,
  ctx: RunContext,
): Promise<void> {
  const after = await ctx.tools.probe(lock);
  const problems = verifyRemux(probe, after, plan);
  const packets = await ctx.tools.packets(lock);
  if (packets.lag > MAX_AUDIO_LAG_SECONDS) {
    problems.push(`audio trails video by ${packets.lag.toFixed(1)} s`);
  }
  const shortfall = addedAc3Shortfall(after, packets);
  if (shortfall > MAX_AUDIO_GAP_SECONDS) {
    problems.push(
      `added ac3 ends ${shortfall.toFixed(1)} s before the other audio`,
    );
  }
  if (problems.length > 0) {
    throw new Error(`verification failed: ${problems.join("; ")}`);
  }
  const current = await stat(media);
  if (current.size !== original.size || current.mtimeMs !== original.mtimeMs) {
    throw new Error("original changed during the remux");
  }
  const handle = await open(lock, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  await chmod(lock, original.mode & 0o7777);
  if (process.getuid?.() === 0) await chown(lock, original.uid, original.gid);
  await rename(lock, media);
}

/** fdatasync through a second descriptor; a file the writer has not created yet is skipped. */
export async function datasyncPath(path: string): Promise<void> {
  const handle = await open(path, "r").catch((error: unknown) => {
    if (isRecord(error) && error.code === "ENOENT") return null;
    throw error;
  });
  if (handle === null) return;
  try {
    await handle.datasync();
  } finally {
    await handle.close();
  }
}

/**
 * Flushes `path` every `intervalMs` while `work` writes it: NFS pages a remux
 * leaves dirty fill the job's memory cgroup faster than reclaim frees them.
 */
export async function flushWhile<T>(
  path: string,
  work: () => Promise<T>,
  log: Logger,
  intervalMs = FLUSH_INTERVAL_MS,
  sync: (path: string) => Promise<void> = datasyncPath,
): Promise<T> {
  let syncing = false;
  let warned = false;
  const timer = setInterval(() => {
    if (syncing) return;
    syncing = true;
    sync(path)
      .catch((error: unknown) => {
        if (warned) return;
        warned = true;
        log("warn", "flushing the remux output failed", {
          path,
          error: errorMessage(error),
        });
      })
      .finally(() => {
        syncing = false;
      });
  }, intervalMs);
  try {
    return await work();
  } finally {
    clearInterval(timer);
  }
}

async function remuxMatroska(
  media: string,
  lock: string,
  plan: RemuxPlan,
  tracks: MkvTrack[],
  extraOutputs: string[],
  ctx: RunContext,
  timeoutMs: number,
  relocate: boolean,
): Promise<void> {
  const audio = plan.audio;
  const audioTracks = tracks.filter((t) => t.type === "audio");
  const copied =
    audio.action === "add-ac3"
      ? audio.encode
        ? null
        : audioTracks[audio.sourceAudioIndex]
      : relocate
        ? audioTracks[0]
        : null;
  const encoded =
    audio.action === "add-ac3" && audio.encode ? ac3TempPathFor(media) : null;
  const extracted = copied ? audioTempPathFor(media) : null;
  try {
    if (encoded !== null && audio.action === "add-ac3") {
      await flushWhile(
        encoded,
        () =>
          ctx.tools.ffmpeg(
            [...ac3EncodeArgs(media, encoded, audio), ...extraOutputs],
            timeoutMs,
          ),
        ctx.log,
      );
    } else if (extraOutputs.length > 0) {
      await ctx.tools.ffmpeg(
        [...FFMPEG_HEAD, "-i", media, ...extraOutputs],
        timeoutMs,
      );
    }
    if (extracted !== null && copied) {
      await flushWhile(
        extracted,
        () =>
          ctx.tools.mkvmerge(
            extractAudioArgs(media, extracted, copied.id),
            timeoutMs,
          ),
        ctx.log,
      );
    }
    await flushWhile(
      lock,
      () =>
        ctx.tools.mkvmerge(
          buildMkvmergeArgs(media, lock, tracks, plan, encoded ?? extracted),
          timeoutMs,
        ),
      ctx.log,
    );
  } finally {
    await Promise.all(
      [encoded, extracted].flatMap((path) =>
        path === null ? [] : [rm(path, { force: true })],
      ),
    );
  }
}

const imageState = (plan: SubtitleTrackPlan): ImageSubtitleState | undefined =>
  plan.imageTracks > 0
    ? {
        tracks: plan.imageTracks,
        stripped: plan.strip.length,
        pending: plan.pending.length,
        kept: plan.kept,
      }
    : undefined;

export async function processFile(
  media: string,
  ctx: RunContext,
): Promise<FileResult> {
  const result = (
    status: FileResult["status"],
    extra: Partial<FileResult> = {},
  ): FileResult => ({ path: media, status, sidecars: [], ...extra });
  const skip = (reason: string) => result("skipped", { reason });
  const { config } = ctx;
  const timeoutMs = config.ffmpegTimeoutMinutes * 60_000;

  const mediaLower = media.toLowerCase();
  if (config.exclude.some((part) => mediaLower.includes(part.toLowerCase())))
    return skip("excluded");
  const container = containerFor(media);
  if (!container) return skip("unsupported-container");
  const original = await stat(media).catch(() => null);
  if (!original?.isFile()) return skip("not-a-file");
  if (
    config.minAgeMinutes > 0 &&
    Date.now() - original.mtimeMs < config.minAgeMinutes * 60_000
  ) {
    return skip("recently-modified");
  }
  if (ctx.state?.seen(media, original.size, original.mtimeMs)) {
    return skip("already-processed");
  }
  const busy = await ctx.isBusy(media);
  if (busy) return skip(busy);

  const lock = tempPathFor(media);
  let locked = false;
  let temps: PlannedSidecar[] = [];
  try {
    if (!config.dryRun) {
      locked = await acquireLock(lock, config.lockStaleMinutes, ctx.log);
      if (!locked) return skip("locked");
    }
    ctx.log("info", "processing", { path: media });
    const probe = await ctx.tools.probe(media);
    const jobs = planSubtitles(probe, config.subtitleLanguages);
    const identity =
      container === "matroska" ? await ctx.tools.mkvIdentify(media) : null;
    const packets =
      identity !== null && hasAddedAc3(probe)
        ? await ctx.tools.packets(media)
        : null;
    const replacement =
      packets !== null && truncatedAddedAc3(probe, packets)
        ? planReplacement(probe)
        : null;
    const audio =
      replacement?.action === "add-ac3" ? replacement : planAudio(probe);
    const ffmpegMuxed = identity !== null && isFfmpegMatroska(identity);
    const laggy = packets !== null && packets.lag > MAX_AUDIO_LAG_SECONDS;
    const rewrap = ffmpegMuxed || laggy;
    const rewrapReason = laggy ? AUDIO_INTERLEAVE : FFMPEG_MUXED;
    const rewrapOnly = (plan: RemuxPlan) => rewrap && !needsRemux(plan);
    const replacingFields =
      audio.action === "add-ac3" && audio.replacesFirst
        ? { reason: TRUNCATED_AC3 }
        : {};
    const hasImageSubtitles = ofType(probe, "subtitle").some((s) =>
      IMAGE_SUBTITLE_CODECS.has(s.codec),
    );
    const audioFields =
      audio.action === "add-ac3"
        ? {
            sourceCodec: audio.sourceCodec,
            addedBytes: addedBytes(audio, probe),
          }
        : {};

    if (config.dryRun) {
      const sidecars = await plannedSidecars(media, jobs);
      const external = await sidecarLanguages(media);
      for (const job of jobs) external.add(languageKey(job.language));
      const plan = {
        audio,
        subtitles: planSubtitleTracks(
          probe,
          external,
          container,
          config.subtitleLanguages,
        ),
      };
      const image = imageState(plan.subtitles);
      const fields = {
        ...(image ? { imageSubtitles: image } : {}),
        ...(rewrapOnly(plan) ? { reason: rewrapReason } : {}),
      };
      if (!needsRemux(plan) && !rewrap && sidecars.length === 0) {
        return result("unchanged", {
          ...fields,
          ...(audio.action === "none" ? { reason: audio.reason } : {}),
        });
      }
      return result("planned", {
        sidecars,
        ...audioFields,
        ...fields,
        ...replacingFields,
      });
    }

    temps = plannedTemps(media, jobs);
    const streamOutputs = temps.flatMap(({ job, out }) =>
      job.kind === "stream" ? [{ job, out }] : [],
    );
    const mode = original.mode & 0o7777;
    const extractFirst = hasImageSubtitles && temps.length > 0;
    let sidecars: string[] = [];
    if (extractFirst) {
      if (streamOutputs.length > 0) {
        await ctx.tools.ffmpeg(
          [...FFMPEG_HEAD, "-i", media, ...subtitleOutputArgs(streamOutputs)],
          timeoutMs,
        );
      }
      sidecars = await placeSidecars(media, temps, mode, ctx);
    }
    const plan: RemuxPlan = {
      audio,
      subtitles: planSubtitleTracks(
        probe,
        await sidecarLanguages(media),
        container,
        config.subtitleLanguages,
      ),
    };
    const remuxing = needsRemux(plan) || rewrap;
    const extraOutputs = extractFirst ? [] : subtitleOutputArgs(streamOutputs);
    if (remuxing && identity !== null) {
      await remuxMatroska(
        media,
        lock,
        plan,
        identity.tracks,
        extraOutputs,
        ctx,
        timeoutMs,
        laggy && audio.action === "none",
      );
    } else if (remuxing) {
      await flushWhile(
        lock,
        () =>
          ctx.tools.ffmpeg(
            [
              ...buildRemuxArgs(media, lock, probe, plan, container),
              ...extraOutputs,
            ],
            timeoutMs,
          ),
        ctx.log,
      );
    } else if (extraOutputs.length > 0) {
      await ctx.tools.ffmpeg(
        [...FFMPEG_HEAD, "-i", media, ...extraOutputs],
        timeoutMs,
      );
    }
    if (!extractFirst) sidecars = await placeSidecars(media, temps, mode, ctx);
    let status: FileResult["status"] = "unchanged";
    if (remuxing) {
      await replaceOriginal(media, lock, probe, plan, original, ctx);
      locked = false;
      status = "remuxed";
    }
    const image = imageState(plan.subtitles);
    const done = result(status, {
      sidecars,
      ...audioFields,
      ...(image ? { imageSubtitles: image } : {}),
      ...(audio.action === "none" ? { reason: audio.reason } : {}),
      ...(rewrapOnly(plan) ? { reason: rewrapReason } : {}),
      ...replacingFields,
    });
    if (!image?.pending) {
      const after = await stat(media);
      await ctx.state?.record(media, after.size, after.mtimeMs);
    }
    if (status === "remuxed" || sidecars.length > 0) {
      try {
        await ctx.afterChange(media, done);
      } catch (error) {
        ctx.log("warn", "refresh after change failed", {
          path: media,
          error: errorMessage(error),
        });
      }
    }
    return done;
  } catch (error) {
    return result("failed", { reason: errorMessage(error) });
  } finally {
    await Promise.all(temps.map(({ out }) => rm(out, { force: true })));
    if (locked) await rm(lock, { force: true });
  }
}

export async function* walkMedia(root: string): AsyncGenerator<string> {
  const info = await stat(root);
  if (info.isFile()) {
    if (isVideoFile(root)) yield root;
    return;
  }
  const entries = await readdir(root, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "@eaDir") continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) yield* walkMedia(path);
    else if (entry.isFile() && isVideoFile(path)) yield path;
  }
}

export interface Summary {
  files: number;
  byStatus: Record<string, number>;
  remuxBySourceCodec: Record<string, number>;
  skipReasons: Record<string, number>;
  sidecars: number;
  addedBytes: number;
  imageSubtitleFiles: number;
  imageSubtitleFilesReplaced: number;
  imageSubtitleFilesPending: number;
  imageSubtitleFilesOtherLanguages: number;
}

const bump = (counts: Record<string, number>, key: string) => {
  counts[key] = (counts[key] ?? 0) + 1;
};

export function summarize(results: FileResult[]): Summary {
  const summary: Summary = {
    files: results.length,
    byStatus: {},
    remuxBySourceCodec: {},
    skipReasons: {},
    sidecars: 0,
    addedBytes: 0,
    imageSubtitleFiles: 0,
    imageSubtitleFilesReplaced: 0,
    imageSubtitleFilesPending: 0,
    imageSubtitleFilesOtherLanguages: 0,
  };
  for (const r of results) {
    bump(summary.byStatus, r.status);
    if ((r.status === "remuxed" || r.status === "planned") && r.sourceCodec) {
      bump(summary.remuxBySourceCodec, r.sourceCodec);
    }
    if (r.status === "skipped" && r.reason) bump(summary.skipReasons, r.reason);
    summary.sidecars += r.sidecars.length;
    if (r.status === "remuxed" || r.status === "planned") {
      summary.addedBytes += r.addedBytes ?? 0;
    }
    if (r.imageSubtitles) {
      summary.imageSubtitleFiles++;
      const { pending, stripped } = r.imageSubtitles;
      if (pending > 0) summary.imageSubtitleFilesPending++;
      else if (stripped > 0) summary.imageSubtitleFilesReplaced++;
      else summary.imageSubtitleFilesOtherLanguages++;
    }
  }
  return summary;
}

export function makeLogger(format: "json" | "nzbget"): Logger {
  return (level, msg, fields = {}) => {
    if (format === "nzbget") {
      const prefix = { info: "INFO", warn: "WARNING", error: "ERROR" }[level];
      const detail = Object.entries(fields)
        .map(
          ([k, v]) => `${k}=${typeof v === "string" ? v : JSON.stringify(v)}`,
        )
        .join(" ");
      process.stdout.write(`[${prefix}] ${msg}${detail ? ` ${detail}` : ""}\n`);
      return;
    }
    const line = JSON.stringify({
      time: new Date().toISOString(),
      level,
      msg,
      ...fields,
    });
    (level === "error" ? process.stderr : process.stdout).write(`${line}\n`);
  };
}

export async function fileStateStore(path: string): Promise<StateStore> {
  const seen = new Map<string, string>();
  const key = (size: number, mtimeMs: number) =>
    `${size}:${Math.trunc(mtimeMs)}`;
  try {
    for (const line of (await readFile(path, "utf8")).split("\n")) {
      if (!line.trim()) continue;
      const entry: unknown = JSON.parse(line);
      if (
        isRecord(entry) &&
        typeof entry.path === "string" &&
        entry.version === STATE_VERSION
      ) {
        seen.set(
          entry.path,
          key(numberOr(entry.size, 0), numberOr(entry.mtimeMs, 0)),
        );
      }
    }
  } catch (error) {
    if (await exists(path)) throw error;
    await mkdir(dirname(path), { recursive: true });
  }
  return {
    seen: (p, size, mtimeMs) => seen.get(p) === key(size, mtimeMs),
    async record(p, size, mtimeMs) {
      seen.set(p, key(size, mtimeMs));
      await appendFile(
        path,
        `${JSON.stringify({ path: p, size, mtimeMs: Math.trunc(mtimeMs), version: STATE_VERSION })}\n`,
      );
    },
  };
}

export class Http {
  constructor(
    private readonly fetcher: typeof fetch = fetch,
    private readonly timeoutMs = 30_000,
  ) {}

  async json(url: string, init: RequestInit = {}): Promise<unknown> {
    const response = await this.fetcher(url, {
      ...init,
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: { Accept: "application/json", ...init.headers },
    });
    if (!response.ok) {
      throw new Error(
        `${init.method ?? "GET"} ${url.replace(/X-Plex-Token=[^&]+/, "X-Plex-Token=***")}: HTTP ${response.status}`,
      );
    }
    const body = await response.text();
    return body ? JSON.parse(body) : null;
  }
}

const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const field = (value: unknown, key: string): unknown =>
  isRecord(value) ? value[key] : undefined;

const under = (path: string, folder: string) =>
  folder !== "" &&
  (path === folder || path.startsWith(`${folder.replace(/\/+$/, "")}/`));

export class Plex {
  private sections: { key: string; locations: string[] }[] | null = null;
  private sessions: { at: number; files: Set<string> } | null = null;

  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly http: Http,
  ) {}

  private get(path: string, params: Record<string, string> = {}) {
    const query = new URLSearchParams({
      ...params,
      "X-Plex-Token": this.token,
    });
    return this.http.json(`${this.url}${path}?${query}`);
  }

  async playing(): Promise<Set<string>> {
    if (this.sessions && Date.now() - this.sessions.at < 30_000) {
      return this.sessions.files;
    }
    const body = await this.get("/status/sessions");
    const files = new Set<string>();
    for (const item of list(field(field(body, "MediaContainer"), "Metadata"))) {
      for (const media of list(field(item, "Media"))) {
        for (const part of list(field(media, "Part"))) {
          const file = field(part, "file");
          if (typeof file === "string") files.add(file);
        }
      }
    }
    this.sessions = { at: Date.now(), files };
    return files;
  }

  async refresh(path: string): Promise<void> {
    if (!this.sections) {
      const body = await this.get("/library/sections");
      this.sections = list(
        field(field(body, "MediaContainer"), "Directory"),
      ).map((dir) => ({
        key: text(field(dir, "key")),
        locations: list(field(dir, "Location")).map((l) =>
          text(field(l, "path")),
        ),
      }));
    }
    const section = this.sections.find((s) =>
      s.locations.some((location) => under(path, location)),
    );
    if (!section) throw new Error(`no Plex section contains ${path}`);
    await this.get(`/library/sections/${section.key}/refresh`, {
      path: dirname(path),
    });
  }
}

export class Arr {
  private items: { id: number; path: string }[] | null = null;
  private queue: { at: number; folders: string[] } | null = null;

  constructor(
    readonly app: "sonarr" | "radarr",
    private readonly url: string,
    private readonly apiKey: string,
    private readonly http: Http,
  ) {}

  private request(path: string, init: RequestInit = {}) {
    return this.http.json(`${this.url}/api/v3${path}`, {
      ...init,
      headers: { "X-Api-Key": this.apiKey, "Content-Type": "application/json" },
    });
  }

  private async library() {
    if (!this.items) {
      const body = await this.request(
        this.app === "sonarr" ? "/series" : "/movie",
      );
      this.items = list(body).map((item) => ({
        id: numberOr(field(item, "id"), 0),
        path: text(field(item, "path")),
      }));
    }
    return this.items;
  }

  async queuedFolders(): Promise<string[]> {
    if (this.queue && Date.now() - this.queue.at < 300_000)
      return this.queue.folders;
    const body = await this.request("/queue?pageSize=1000");
    const key = this.app === "sonarr" ? "seriesId" : "movieId";
    const ids = new Set(
      list(field(body, "records")).map((r) => numberOr(field(r, key), 0)),
    );
    const folders = (await this.library())
      .filter((item) => ids.has(item.id))
      .map((item) => item.path);
    this.queue = { at: Date.now(), folders };
    return folders;
  }

  async resolveId(path: string, knownId = 0): Promise<number> {
    return (
      knownId ||
      (await this.library()).find((item) => under(path, item.path))?.id ||
      0
    );
  }

  async rescanId(id: number): Promise<void> {
    const body =
      this.app === "sonarr"
        ? { name: "RescanSeries", seriesId: id }
        : { name: "RescanMovie", movieId: id };
    await this.request("/command", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }
}

/**
 * Coalesces Sonarr/Radarr rescans: one RescanSeries/RescanMovie per series or
 * movie instead of one per changed file. A rescan reads every file of the
 * series, so a rescan per file during a walk is quadratic. walkMedia visits one
 * series folder at a time, so the pending IDs are flushed when a change for a
 * new ID arrives, and once more when the run ends.
 */
export class RescanBatch {
  private readonly pending = new Set<number>();

  constructor(
    private readonly arr: Arr,
    private readonly log: Logger,
  ) {}

  async add(path: string, knownId = 0): Promise<void> {
    let id: number;
    try {
      id = await this.arr.resolveId(path, knownId);
    } catch (error) {
      this.log("warn", `${this.arr.app} rescan failed`, {
        path,
        error: errorMessage(error),
      });
      return;
    }
    if (!id) {
      this.log("info", `not managed by ${this.arr.app}, no rescan`, { path });
      return;
    }
    if (this.pending.has(id)) return;
    if (this.pending.size > 0) await this.flush();
    this.pending.add(id);
  }

  async flush(): Promise<void> {
    const ids = [...this.pending];
    this.pending.clear();
    for (const id of ids) {
      try {
        await this.arr.rescanId(id);
      } catch (error) {
        this.log("warn", `${this.arr.app} rescan failed`, {
          id,
          error: errorMessage(error),
        });
      }
    }
  }
}

function readApiKey(configXml: string): string {
  try {
    return (
      readFileSync(configXml, "utf8").match(/<ApiKey>([^<]+)<\/ApiKey>/)?.[1] ??
      ""
    );
  } catch {
    return "";
  }
}

function makeArr(
  config: RunConfig,
  http: Http,
  app = config.arrApp,
): Arr | null {
  if (app !== "sonarr" && app !== "radarr") return null;
  const url =
    config.arrUrl || `http://localhost:${app === "sonarr" ? 8989 : 7878}`;
  const key = config.arrApiKey || readApiKey(config.configXml);
  return key ? new Arr(app, url, key, http) : null;
}

export async function runPool(
  paths: AsyncIterable<string>,
  concurrency: number,
  work: (path: string) => Promise<FileResult>,
): Promise<FileResult[]> {
  const results: FileResult[] = [];
  const iterator = paths[Symbol.asyncIterator]();
  const worker = async () => {
    for (;;) {
      const next = await iterator.next();
      if (next.done) return;
      const path = next.value;
      results.push(
        await work(path).catch(
          (error): FileResult => ({
            path,
            status: "failed",
            sidecars: [],
            reason: errorMessage(error),
          }),
        ),
      );
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return results;
}

export function buildContext(
  config: RunConfig,
  log: Logger,
  http: Http,
  options: {
    arr: Arr | null;
    arrId?: number;
    busyChecks: boolean;
    rescans?: RescanBatch | null;
  },
): RunContext {
  const plex =
    config.plexUrl && config.plexToken
      ? new Plex(config.plexUrl, config.plexToken, http)
      : null;
  const { arr } = options;
  const rescans = options.rescans ?? (arr ? new RescanBatch(arr, log) : null);
  return {
    config,
    log,
    state: null,
    tools: systemTools(
      config.ffmpeg,
      config.ffprobe,
      config.ffmpegLibraryPath,
      config.ffmpegTimeoutMinutes * 60_000,
      config.mkvmerge,
      config.mkvmergeLibraryPath,
    ),
    async isBusy(path) {
      if (plex) {
        try {
          if ((await plex.playing()).has(path)) return "plex-session";
        } catch (error) {
          log("warn", "Plex sessions unavailable", {
            error: errorMessage(error),
          });
        }
      }
      if (arr && options.busyChecks) {
        try {
          if (
            (await arr.queuedFolders()).some((folder) => under(path, folder))
          ) {
            return `${arr.app}-queue`;
          }
        } catch (error) {
          log("warn", `${arr.app} queue unavailable`, {
            error: errorMessage(error),
          });
        }
      }
      return null;
    },
    async afterChange(path) {
      const step = async (name: string, action: () => Promise<unknown>) => {
        try {
          return await action();
        } catch (error) {
          log("warn", `${name} failed`, { path, error: errorMessage(error) });
          return null;
        }
      };
      if (plex) await step("Plex refresh", () => plex.refresh(path));
      if (rescans) await rescans.add(path, options.arrId ?? 0);
    },
    async flushRescans() {
      if (rescans) await rescans.flush();
    },
  };
}

function logResult(log: Logger, result: FileResult) {
  const { path, status, ...rest } = result;
  const level: LogLevel = status === "failed" ? "error" : "info";
  log(level, status, { path, ...rest });
}

async function backfill(
  config: RunConfig,
  log: Logger,
  http: Http,
): Promise<number> {
  const ctx = buildContext(config, log, http, {
    arr: makeArr(config, http),
    busyChecks: true,
  });
  if (config.stateFile) ctx.state = await fileStateStore(config.stateFile);
  const roots = config.paths;
  async function* everything() {
    for (const root of roots) yield* walkMedia(root);
  }
  let results: FileResult[];
  try {
    results = await runPool(everything(), config.concurrency, async (path) => {
      const result = await processFile(path, ctx);
      if (
        result.status !== "skipped" ||
        result.reason !== "already-processed"
      ) {
        logResult(log, result);
      }
      return result;
    });
  } finally {
    await ctx.flushRescans();
  }
  const summary = summarize(results);
  const failed = summary.byStatus.failed ?? 0;
  log(
    failed ? "error" : "info",
    config.dryRun ? "dry-run summary" : "summary",
    {
      ...summary,
    },
  );
  return failed > 0 ? 1 : 0;
}

const NZBGET_SUCCESS = 93;
const NZBGET_NONE = 95;

async function nzbget(
  directory: string,
  config: RunConfig,
  http: Http,
): Promise<number> {
  const log = makeLogger("nzbget");
  const ctx = buildContext({ ...config, minAgeMinutes: 0 }, log, http, {
    arr: null,
    busyChecks: false,
  });
  ctx.afterChange = async () => {};
  const files: string[] = [];
  for await (const path of walkMedia(directory)) {
    if (!/(^|[.\-_ ])sample([.\-_ ]|$)/i.test(basename(path))) files.push(path);
  }
  if (files.length === 0) {
    log("info", "no video files", { directory });
    return NZBGET_NONE;
  }
  const results = await runPool(
    (async function* () {
      yield* files;
    })(),
    1,
    (path) => processFile(path, ctx),
  );
  for (const result of results) {
    if (result.status === "failed") {
      log("warn", `normalize failed, import continues: ${result.reason}`, {
        path: result.path,
      });
    } else logResult(log, result);
  }
  return NZBGET_SUCCESS;
}

const queueEntryPath = (queueDir: string, path: string) =>
  join(
    queueDir,
    `${createHash("sha256").update(path).digest("hex").slice(0, 32)}.json`,
  );

interface QueueEntry {
  path: string;
  app: string;
  id: number;
}

async function enqueue(
  entries: QueueEntry[],
  config: RunConfig,
  log: Logger,
): Promise<number> {
  await mkdir(config.queueDir, { recursive: true });
  for (const entry of entries) {
    await writeFile(
      queueEntryPath(config.queueDir, entry.path),
      JSON.stringify(entry),
    );
  }
  await mkdir(dirname(config.logFile), { recursive: true });
  const out = openSync(config.logFile, "a");
  try {
    const child = spawn(process.execPath, [import.meta.path, "--drain"], {
      detached: true,
      stdio: ["ignore", out, out],
      env: childEnv(process.env),
    });
    child.unref();
  } finally {
    closeSync(out);
  }
  for (const { path, app } of entries) log("info", "queued", { path, app });
  return 0;
}

/** The environment for the detached drainer: the hook variables removed, so
 * it can never take itself for another Sonarr, Radarr or NZBGet hook call. */
export function childEnv(
  env: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const hookPrefixes = [...ARR_APPS.map((app) => `${app}_`), "NZBPP_"];
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !hookPrefixes.some((prefix) => key.startsWith(prefix)),
    ),
  );
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function drain(
  config: RunConfig,
  log: Logger,
  http: Http,
): Promise<number> {
  const lock = `${config.queueDir}.lock`;
  await mkdir(config.queueDir, { recursive: true });
  for (let attempt = 0; ; attempt++) {
    try {
      await writeFile(lock, `${process.pid}`, { flag: "wx" });
      break;
    } catch {
      const pid = Number.parseInt(
        await readFile(lock, "utf8").catch(() => ""),
        10,
      );
      if (attempt > 0 || (Number.isFinite(pid) && alive(pid))) return 0;
      await rm(lock, { force: true });
    }
  }
  let failed = 0;
  const arrs = new Map<
    string,
    { arr: Arr | null; rescans: RescanBatch | null }
  >();
  const arrFor = (app: string) => {
    let found = arrs.get(app);
    if (!found) {
      const arr = makeArr(config, http, app);
      found = { arr, rescans: arr ? new RescanBatch(arr, log) : null };
      arrs.set(app, found);
    }
    return found;
  };
  try {
    for (let progressed = true; progressed; ) {
      progressed = false;
      const entries = (await readdir(config.queueDir)).filter((n) =>
        n.endsWith(".json"),
      );
      for (const name of entries.sort()) {
        const entryPath = join(config.queueDir, name);
        const entry: unknown = JSON.parse(await readFile(entryPath, "utf8"));
        const path = text(field(entry, "path"));
        const app = text(field(entry, "app"));
        const { arr, rescans } = arrFor(app);
        const ctx = buildContext({ ...config, minAgeMinutes: 0 }, log, http, {
          arr,
          arrId: numberOr(field(entry, "id"), 0),
          busyChecks: false,
          rescans,
        });
        const result: FileResult = path
          ? await processFile(path, ctx)
          : {
              path: entryPath,
              status: "failed",
              reason: "bad queue entry",
              sidecars: [],
            };
        logResult(log, result);
        if (result.status === "failed") failed++;
        if (result.status === "skipped" && result.reason === "locked") continue;
        await rm(entryPath, { force: true });
        progressed = true;
      }
    }
  } finally {
    for (const { rescans } of arrs.values()) await rescans?.flush();
    await rm(lock, { force: true });
  }
  return failed > 0 ? 1 : 0;
}

export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const http = new Http(fetcher);
  let config: RunConfig | "help";
  try {
    config = readRunConfig(argv, env);
  } catch (error) {
    makeLogger("json")("error", errorMessage(error));
    return 1;
  }
  if (config === "help") {
    process.stdout.write(`${HELP}\n`);
    return 0;
  }
  const log = makeLogger(config.logFormat);
  try {
    // Before hookTarget: the drainer must never re-queue itself, even if it
    // inherited a hook environment.
    if (config.drain) return await drain(config, log, http);
    const target = hookTarget(env);
    if (target?.kind === "test") return 0;
    if (target?.kind === "ignored") {
      return env.NZBPP_DIRECTORY ? NZBGET_NONE : 0;
    }
    if (target?.kind === "nzbget")
      return await nzbget(target.directory, config, http);
    if (target?.kind === "arr") {
      const { path, app, id } = target;
      return await enqueue([{ path, app, id }], config, log);
    }
    if (config.queue) {
      if (config.paths.length === 0) throw new Error("--queue needs a PATH");
      const entries = config.paths.map((path) => ({
        path,
        app: config.arrApp,
        id: 0,
      }));
      return await enqueue(entries, config, log);
    }
    if (config.bundleDir) return await bundleFfmpeg(config.bundleDir, log);
    if (config.bundleMkvmergeDir) {
      return await bundleMkvmerge(config.bundleMkvmergeDir, log);
    }
    if (config.paths.length === 0)
      throw new Error("no PATH given (see --help)");
    return await backfill(config, log, http);
  } catch (error) {
    log("error", errorMessage(error));
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main(Bun.argv.slice(2), process.env));
}
