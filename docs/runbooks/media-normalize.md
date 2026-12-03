# Media normalize (AC3 default audio and subtitle sidecars)

Plex for Xbox cannot pass DTS or TrueHD through the TV's ARC, so Plex transcodes those files, and a
subtitle request restarts the transcode session and stalls playback. A file whose default audio is
AC3 and whose subtitles are external `.srt` files direct-plays. Script:
`charts/{sonarr,radarr}-config/files/media-normalize.ts` (identical copies, Bun with no
dependencies beyond ffmpeg/ffprobe that have the ac3 encoder; tests in
`scripts/media-normalize_test.ts`).

## What it does to one file

1. **Audio.** When the default audio track (else the first) is not `ac3`, it encodes the best
   track of the same language that is not commentary (most channels, then lossless before lossy)
   to AC3: 5.1 at 640k from 6+ channels, else stereo at 256k, 48 kHz. An AC3 source track is copied, not re-encoded. The new track is the first,
   default audio track titled `Dolby Digital 5.1`/`2.0`; every original track follows with its
   dispositions minus `default`. Video, subtitles, attachments, chapters and metadata are copied;
   video is never re-encoded. Audio of files whose default track is
   already `ac3` is left alone.
2. **Container.** Kept as is, so the path Sonarr, Radarr and Plex know never changes: mkv
   (matroska), mp4/m4v (mp4), mov, avi, ts all hold AC3. webm, wmv, m2ts, mpg, flv, vob and iso are
   reported as `unsupported-container` and skipped. mp4/mov data streams (timecode) are dropped.
3. **Subtitles.** Text tracks (subrip, ass/ssa, mov_text, webvtt) and EIA-608 closed captions in
   the video stream become sidecars named for Plex: `<base>.<lang>[.forced][.sdh].srt`, `und` when
   the language is unknown, captions as `eng.sdh`. An identical existing sidecar is left alone; a
   different one is never overwritten: the next free `<base>.<n>.<lang>...srt` (n = 2, 3, ...) is
   used, and re-runs land on the same names. Text tracks also stay embedded. When a file is remuxed
   and has no image subtitles, its sidecars come from the same ffmpeg pass, so the file is read once.
4. **Image subtitles.** Playback must use an external `.srt`: PGS, VobSub and DVB subtitles make
   Plex transcode. A file is remuxed without an image track once a sidecar of that track's
   language exists (`eng`, `en` and Bazarr's `.en.hi.srt` all match; an untagged track matches any
   sidecar). Without one the track stays, the file is logged with `imageSubtitles.pending` and is
   not recorded in the state file, so a later run (after Bazarr fetches a subtitle) strips it. Text
   sidecars are extracted first, in their own pass, so a file whose own text track replaces its
   image track is finished in one run. Every kept embedded subtitle loses its default and forced
   flags so clients pick the sidecar; mp4/mov always mark one subtitle default, so only forced is
   cleared there. No OCR.

## Safety

- The remux writes `.<name>.remux.tmp.<ext>` in the same directory. Creating that file exclusively
  is the per-file lock; a temp file older than `LOCK_STALE_MINUTES` (360) is a dead run's and is
  removed.
- ffprobe verifies the result before anything is replaced: duration within 0.5 s, the same video
  streams (codec, size, frame count when known), audio count +1 with a default AC3 of the planned
  channels first and the original codecs after it (or the audio unchanged), the kept subtitle
  streams in order with no default or forced flag, identical attachments, and no shrink below 98%
  of the original size less the removed tracks (their `NUMBER_OF_BYTES` tag; 80% when unknown).
- The original must be unchanged (size, mtime) since the run started; then the temp file is
  synced, given the original's mode (and owner when running as root) and renamed over it. The NFS
  exports map every writer to uid 3000/gid 100, so ownership stays `3000:100`.
- Skipped: files modified within `MIN_AGE_MINUTES` (60), files Plex is playing
  (`/status/sessions`), files under a series/movie in the Sonarr/Radarr queue, paths containing an
  `EXCLUDE` entry and hidden files (backups such as `.name.mkv.orig` are never touched).
- A failed file is logged and counted; the walk continues and exits 1 at the end.
- After a change: Plex refreshes the file's folder and Sonarr/Radarr rescans the series/movie, so
  the new stream layout and the sidecars (as extra files) show up.

## Run

```bash
bun charts/sonarr-config/files/media-normalize.ts --dry-run /tv           # plan and totals only
bun charts/sonarr-config/files/media-normalize.ts --concurrency 2 /tv/Show  # do it
```

Each file logs one JSON line (`remuxed`, `unchanged`, `planned`, `skipped` with `reason`,
`failed` with `reason`); the last line is the summary: files by status, remuxes by source codec,
skip reasons, sidecars written (or missing, in a dry run) and the AC3 bytes added (estimated in a
dry run: bitrate x duration), and the files with image subtitles: total, replaced (all
stripped or strippable) and pending (waiting for a sidecar).

| Variable | Default | Meaning |
|----------|---------|---------|
| `DRY_RUN` / `--dry-run` | false | Probe and plan, write nothing |
| `CONCURRENCY` / `--concurrency` | 2 | Files at once |
| `MIN_AGE_MINUTES` / `--min-age-minutes` | 60 | Skip recently modified files |
| `STATE_FILE` | unset | JSONL of finished files (path, size, mtime): a re-run skips them |
| `EXCLUDE` | unset | Comma-separated path substrings to skip |
| `SUBTITLE_LANGUAGES` | all | Comma-separated sidecar languages as tagged (`eng,und`) |
| `FFMPEG`, `FFPROBE`, `FFMPEG_LIBRARY_PATH` | PATH | Binaries; with a library path both run through its `ld-linux-x86-64.so.2` |
| `PLEX_URL`, `PLEX_TOKEN` | unset | Session check and folder refresh |
| `ARR_APP`, `ARR_URL`, `ARR_API_KEY` | unset | Queue check and rescan (`CONFIG_XML` for the key) |

## Hooks

The same file runs as an NZBGet post-processing extension (`NZBPP_DIRECTORY` set: normalizes the
download before Sonarr/Radarr import it; always exits 93 so a failure never fails the download)
and as a Sonarr/Radarr Custom Script (`sonarr_eventtype`/`radarr_eventtype`: `Download` queues the
imported file in `QUEUE_DIR` and starts a detached `--drain` that processes the queue serially;
`Test` exits 0).

## Troubleshooting

| Log | Meaning |
|-----|---------|
| `verification failed: ...` | The remux did not match; the original is untouched and the temp file removed |
| `original changed during the remux` | Sonarr/Radarr replaced the file meanwhile; the next run retries |
| `locked` | Another run holds `.<name>.remux.tmp.<ext>`; stale after `LOCK_STALE_MINUTES` |
| `closed caption extraction failed` | Captions are skipped for that file; audio and text subtitles still run |
| `no free sidecar name` | 20 different sidecars already exist for one language |
