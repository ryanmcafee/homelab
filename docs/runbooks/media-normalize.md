# Media normalize (AC3 default audio and subtitle sidecars)

Plex for Xbox cannot pass DTS or TrueHD through the TV's ARC, so Plex transcodes those files, and a
subtitle request restarts the transcode session and stalls playback. A file whose default audio is
AC3 and whose subtitles are external `.srt` files direct-plays. Script:
`charts/{sonarr,radarr}-config/files/media-normalize.ts` (identical copies, Bun with no
dependencies beyond ffmpeg/ffprobe that have the ac3 encoder and mkvmerge; tests in
`scripts/media-normalize_test.ts`, the LG audio-loss scenario in
`scripts/media-normalize_scenario_test.ts`, `task test:media-scenario`).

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
   Matroska is written by mkvmerge: ffmpeg only encodes the AC3 into a hidden
   `.<name>.ac3.tmp.mka`, and mkvmerge muxes it in front of the original tracks. An LG webOS TV
   lost sound on ffmpeg-muxed Matroska (December 2026, see Scenario test); ffmpeg drops the
   original audio tracks' default duration and writes every audio frame as its own block. Other
   containers are still remuxed by ffmpeg. A Matroska file whose `mkvmerge -J` writing application
   is `Lavf` (an earlier run of this script, or a release muxed by ffmpeg) is rewritten by mkvmerge
   even when nothing else changes; it logs `remuxed` with reason `ffmpeg-muxed`.
   The added AC3 always reaches mkvmerge as its own input (a copied AC3 is first extracted to a
   hidden `.<name>.audio.tmp.mka`): mkvmerge keeps one input's packet order but interleaves
   separate inputs by timestamp. Files whose AC3 came from the old ffmpeg encode-and-copy pass
   kept it up to 254 s behind the video it plays with. LG webOS reads the file in order with a
   small buffer and goes silent once it runs out of AC3 (Notting Hill cut out at 32 s); Xbox and
   Plex Web buffer more and hide it. Every remux is rejected when an audio packet sits more than
   2 s behind the video before it in the file (ffprobe packet order). A file whose added AC3
   (default, titled `Dolby Digital ...`, ahead of other audio) trails further has that track
   extracted and muxed back in, reason `audio-interleave`; that scan reads the whole file once and
   streams ffprobe's packet list (buffered, a Blu-ray remux's millions of rows OOMKilled the 4Gi
   backfill). An added AC3 that ends more than 30 s before the other audio (an earlier run left two
   AC3 packets in one film) is dropped and encoded anew, reason `truncated-ac3`; a remux whose
   added AC3 ends that early is rejected.
3. **Subtitles.** Text tracks (subrip, ass/ssa, mov_text, webvtt) and EIA-608 closed captions in
   the video stream become sidecars named for Plex: `<base>.<lang>[.forced][.sdh].srt`, `und` when
   the language is unknown, captions as `eng.sdh`. An identical existing sidecar is left alone; a
   different one is never overwritten: the next free `<base>.<n>.<lang>...srt` (n = 2, 3, ...) is
   used, and re-runs land on the same names. Text tracks also stay embedded. When a file is remuxed
   and has no image subtitles, its sidecars come from the same ffmpeg pass, so the file is read once.
4. **Image subtitles.** Playback must use an external `.srt`: PGS, VobSub and DVB subtitles make
   Plex transcode. Only English and untagged tracks are handled (`SUBTITLE_LANGUAGES`, default
   `eng,und`): sidecars are extracted for them alone, and other-language text and image tracks stay
   embedded, unflagged and not pending. A file is remuxed without an English or untagged image track
   once a sidecar of that track's language exists (`eng`, `en` and Bazarr's `.en.hi.srt` all match; an untagged track matches any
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
- While ffmpeg or mkvmerge writes a remux, the script fdatasyncs the output every 2 s. Without it
  the dirty NFS pages of one large remux filled the backfill's 4Gi memory cgroup (RSS stayed near
  50 MB), the kernel OOM-killed writers mid-file and the Job died `OOMKilled`.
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

Each file logs `processing` when work starts and one result line (`remuxed`, `unchanged`,
`planned`, `skipped` with `reason`, `failed` with `reason`); the last line is the summary: files by status, remuxes by source codec,
skip reasons, sidecars written (or missing, in a dry run) and the AC3 bytes added (estimated in a
dry run: bitrate x duration), and the files with image subtitles: total, replaced (all
stripped or strippable) and pending (waiting for a sidecar).

| Variable | Default | Meaning |
|----------|---------|---------|
| `DRY_RUN` / `--dry-run` | false | Probe and plan, write nothing |
| `CONCURRENCY` / `--concurrency` | 2 | Files at once |
| `MIN_AGE_MINUTES` / `--min-age-minutes` | 60 | Skip recently modified files |
| `STATE_FILE` | unset | JSONL of finished files (path, size, mtime, version): a re-run skips them; entries from an older version are probed again |
| `EXCLUDE` | unset (`sample` in the backfill) | Comma-separated path substrings to skip, any case |
| `SUBTITLE_LANGUAGES` | `eng,und` | Sidecar and image-strip languages (ISO 639-1 or -2); `all` for every language |
| `FFMPEG`, `FFPROBE`, `FFMPEG_LIBRARY_PATH` | PATH | Binaries; with a library path both run through its `ld-linux-x86-64.so.2` |
| `MKVMERGE`, `MKVMERGE_LIBRARY_PATH` | PATH | mkvmerge for Matroska; with a library path it runs through its `ld-linux` or `ld-musl` loader |
| `PLEX_URL`, `PLEX_TOKEN` | unset | Session check and folder refresh |
| `ARR_APP`, `ARR_URL`, `ARR_API_KEY` | unset | Queue check and rescan (`CONFIG_XML` for the key) |

## Hooks

The same file runs as an NZBGet post-processing extension (`NZBPP_DIRECTORY` set: normalizes the
download before Sonarr/Radarr import it; always exits 93 so a failure never fails the download)
and as a Sonarr/Radarr Custom Script (`sonarr_eventtype`/`radarr_eventtype`: `Download` queues the
imported file in `QUEUE_DIR` and starts a detached `--drain` that processes the queue serially;
`Test` exits 0).

## Known library problems (dry run of 2026-12-03)

These need a new download; the script leaves them untouched and counts them as failed:

- ffprobe cannot read 33 files: 29 NOVA episodes in `/tv/NOVA` (mp4 without a moov atom:
  S01E07, S01E08, S02E01, S03E01, S03E04, S04E14, S05E01, S05E05, S05E07, S05E11, S06E02, S06E07, S06E09, S07E01, S07E02, S07E04, S07E07, S07E09, S07E11, S08E07, S08E08, S08E09, S09E01, S09E02, S09E09, S10E02, S10E04, S10E07, S10E08), and `/movies/13 Hours The Secret Soldiers of Benghazi (2016)/...mkv`,
  `/movies/Dora and the Lost City of Gold (2019)/Dora and the Lost City of Gold 2019.mp4`,
  `/movies/Money Monster (2016)/Money Monster (2016).avi` and `/movies/Whiplash (2014)/Whiplash (2014).avi`.
- `/movies/Ant Man (2015)/Ant-Man (2015).mkv` is truncated at 3462.8 s of 7026.6 s. ffprobe reads its
  header, so only the remux verification catches it (`verification failed: duration ...`); the
  backfill reports any other truncated file the same way.
- Only 484 of the 1003 movie folders are Radarr movies. The others get no Radarr rescan (logged as
  `not managed by radarr`), no upgrades and no Bazarr subtitles, which follow Radarr's list; Plex
  still sees them. Importing them into Radarr (Library Import) fixes that.

## Troubleshooting

| Log | Meaning |
|-----|---------|
| `verification failed: ...` | The remux did not match; the original is untouched and the temp file removed |
| `original changed during the remux` | Sonarr/Radarr replaced the file meanwhile; the next run retries |
| `locked` | Another run holds `.<name>.remux.tmp.<ext>`; stale after `LOCK_STALE_MINUTES` |
| `closed caption extraction failed` | Captions are skipped for that file; audio and text subtitles still run |
| `no free sidecar name` | 20 different sidecars already exist for one language |
| Pod `OOMKilled` | A `processing` line with no result names the file; its temp file skips it until `LOCK_STALE_MINUTES` |

## Backfill

`media/radarr-media-normalize` (`/movies`) and `media/sonarr-media-normalize` (`/tv`) are suspended
CronJobs (`mediaNormalize` in `charts/{radarr,sonarr}-config/values.yaml`); they never run on a
schedule. The pod runs as `3000:100` (the library owner) in `linuxserver/ffmpeg` with Bun copied in
by an init container, mounts the library NFS export at the path Radarr/Sonarr and Plex use, checks
the Radarr/Sonarr queue through `importSweep`'s API key Secret and refreshes Plex with the `plex`
Secret's `plex-token`. Progress is kept in `<library>/.media-normalize/state.jsonl`, so a Job that
is deleted or hits its deadline resumes where it stopped.

```bash
kubectl -n media create job --from=cronjob/radarr-media-normalize radarr-media-normalize-backfill
kubectl -n media create job --from=cronjob/sonarr-media-normalize sonarr-media-normalize-backfill
kubectl -n media logs -f job/radarr-media-normalize-backfill | jq -c 'select(.msg != "unchanged")'
kubectl -n media delete job radarr-media-normalize-backfill   # stop; the next Job resumes
```

For a dry run, set `mediaNormalize.dryRun: true` in git first (or run the script with `--dry-run`
in a one-off pod). `concurrency` (1) bounds parallel files; each remux reads and writes the whole
file over NFS. Page cache for those NFS writes counts against the pod's memory and cannot be freed
until TrueNAS has the data, so the backfill runs one file at a time under a 4Gi limit.

## NZBGet extension

`MediaNormalize` runs in NZBGet's post-processing, so Sonarr and Radarr import the normalized file
and its sidecars. The extension (`manifest.json` + the script) is the ConfigMap
`nzbget-media-normalize` from `charts/nzbget-config`, mounted at `ScriptDir/MediaNormalize`. NZBGet's
container runs Ubuntu 24.04 and the ffmpeg image Ubuntu 26.04, so two init containers fill the
`/opt/media-tools` emptyDir: `install-bun` copies the glibc Bun, and `install-ffmpeg` runs
`media-normalize.ts --bundle-ffmpeg`, which copies ffmpeg, ffprobe, every library `ldd` lists and
the image's own loader, then checks that the bundled ffmpeg has the ac3 encoder. Two more do the
same for mkvmerge from the Alpine `jlesage/mkvtoolnix` image: `install-bun-musl` copies the musl
Bun from `oven/bun` (alpine), and `install-mkvmerge` runs `--bundle-mkvmerge
/opt/media-tools/mkvtoolnix`, which copies mkvmerge, its libraries and `ld-musl` and runs
`mkvmerge --version` through them. A failed bundle logs an error and never blocks NZBGet's start. The release (`configuration/templates/helm-apps.tmpl`)
passes `-o Extensions=MediaNormalize -o ShellOverride=.ts=/opt/media-tools/bun`, so `nzbget.conf` on
the PVC is not edited; setting other extensions in the UI is overridden on restart. Only categories
in `MEDIA_NORMALIZE_CATEGORIES` (`movies,tv`) are processed, and the extension always reports
success, so a file it cannot normalize is imported as downloaded and picked up by the Sonarr/Radarr
hook or the backfill. Previews do not deploy `nzbget-config`: the mount is optional and
`install-ffmpeg` is dropped there.

```bash
kubectl -n media logs deploy/nzbget -c nzbget-init-install-ffmpeg     # "bundled ffmpeg and ffprobe"
kubectl -n media logs deploy/nzbget -c nzbget-init-install-mkvmerge   # "bundled mkvmerge"
kubectl -n media logs deploy/nzbget | rg 'Media Normalize'            # per-download results
```

## Sonarr/Radarr hook

Sonarr and Radarr run the same script as a Custom Script connection `Media Normalize` on import
and upgrade, which catches files that bypassed NZBGet (manual imports, other clients, upgrades).
Their releases mount `<app>-media-normalize` (the backfill's ConfigMap, mode 0755) at
`/media-normalize`, put Bun on `PATH` from the same `install-bun`/`install-ffmpeg`/`install-mkvmerge` init containers as
NZBGet, and mount the `plex` Secret's `plex-token` at `/plex` (all optional, so previews and localdev
start without them). The hook only queues the file in `/config/media-normalize/queue` and starts a
detached `--drain` that processes the queue one file at a time, so an import never waits for a
remux; output goes to `/config/logs/media-normalize.log`. Entries left by a restart are drained by
the next import, and the backfill covers anything else. The drain runs inside the app container, so
its ffmpeg and NFS write-back page cache count against the app's limits (2Gi for Radarr, 2560Mi for
Sonarr, 2000m CPU each, in `configuration/templates/helm-apps.tmpl`; see the backfill paragraph
above). Under smaller limits the app's API stalls, exportarr scrapes time out and the
container is OOM-killed.

The CronJobs `media/<app>-media-hooks` (hourly at :23, `files/arr-media-hooks.ts`, `mediaHooks` in
the config chart values) keep the app wired: Import Extra Files on with `srt`, so the sidecars
NZBGet writes are imported, and the connection created or corrected. Saving the connection makes
the app run the script once with eventtype `Test`, so a run before the app's pod mounts the script
fails; the next hourly run succeeds.

```bash
kubectl -n media exec deploy/sonarr -c sonarr -- tail -f /config/logs/media-normalize.log
kubectl -n media create job --from=cronjob/sonarr-media-hooks sonarr-media-hooks-now
```

## Bazarr

Bazarr (docs/apps/bazarr.md) fetches the missing `.srt` for files whose only subtitles are images and
runs `media-normalize.ts --queue` on each file it downloads a subtitle for, so a pending file loses
its image track as soon as its sidecar exists. A backfill run also finishes every pending file.
OpenSubtitles' daily download limit paces this: weeks for the whole library on a free account
(docs/apps/bazarr.md). The backfill itself downloads nothing, so it needs no rate limit.

## Scenario test (LG audio loss)

`scripts/media-normalize_scenario_test.ts` recreates the December 2026 report: an LG webOS TV
direct-playing a normalized 2160p HEVC release with E-AC-3 5.1 default audio through the gateway
lost sound, while untouched releases played for hours. The suite builds a file of that shape, runs
the real `processFile`, then checks it as a direct-play client meets it: mkvmerge as the writer, no
CRC-32 in the top-level elements (ffmpeg adds one to each), a default duration on every audio track, a default AC3 first, continuous AC3 timestamps, audio
interleaved with the video in file order, clean decode, and HTTP playback that drops every response and resumes with `Range` (the pattern in the
gateway logs) without silence. A second case remuxes the same file the old way (ffmpeg) and proves
the checks reject it. The TV's decoder cannot run here, so playing the file on the TV is the final
check. To check a real file:

```bash
MEDIA_SCENARIO_FILE="/movies/Notting Hill (1999)/<file>.mkv" task test:media-scenario
```
