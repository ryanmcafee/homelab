# Radarr movie size cap

The CronJob `media/radarr-size-policy` (chart `charts/radarr-config`) runs hourly at minute 11 and
caps every movie by resolution and runtime (about 40 GB for a two-hour 2160p movie, 15 GB at
1080p), and every movie tagged `christmas` at 10 GB (Radarr's GB, 1024^3 bytes). Script:
`files/arr-size-policy.ts` (run by `oven/bun` next to `arr-import-sweep.ts`, whose API client it
reuses; tests in `scripts/radarr-size-policy_test.ts`). The Sonarr cap is `arr-size-policy.md`.

Unlabelled remuxes and full UHD Blu-ray releases (often 40-100 GB, named `UHD.BluRay` without
`Remux`) slip past the `Remux` format of `radarr-release-policy` and filled the NZBGet download
volume; the global cap rejects them by size whatever their name. Quality definitions are global
and custom formats are scored per profile, so the tag-scoped cap needs its own quality profile.

## What it does

1. Caps the maximum (and preferred) size of every quality definition at `maxMbPerMinute` for its
   resolution: 340 MB/min at 2160p, 128 MB/min at 1080p and below. Radarr multiplies it by the
   movie runtime, so searches and RSS reject larger releases.
2. Ensures a custom format `Oversize` (Size > 10 GB). Radarr adds it to every profile at score 0.
3. Ensures the profile `Christmas (max 10 GB)`, cloned from `4K > 1080p (English)` (qualities,
   cutoff, format scores) when missing, and scores `Oversize` `-10000` in it only.
4. Moves every tagged movie onto that profile (`PUT /movie/editor`).
5. Removes queued downloads above the global cap of their quality and runtime (a queued release of
   unknown quality takes the 2160p cap, an unknown runtime counts as 120 minutes), or above 10 GB
   for tagged movies, from the download client and blocklists them; Radarr searches again.
6. Logs a `WARN` per tagged movie file larger than 10 GB and the number of movie files above the
   global cap; it never deletes files.

A failure in steps 2-4 does not stop step 5. `radarr-release-policy` scores `Remux` in every
profile, the clone included; the two do not conflict. A compliant app gets no write.

## Configuration

`sizePolicy` in `charts/radarr-config/values.yaml`: `enabled`, `schedule`, `dryRun`,
`maxMbPerMinute` (resolution -> MB per minute; a quality takes the cap of the largest listed
resolution at or below its own, else the smallest listed), `tag`, `maxMovieGB`,
`profile.{name,base}`, `format.{name,score}`. Changing `profile.name` creates a new profile and
leaves the old one in place. Raising `maxMbPerMinute` raises the definitions on the next run;
lowering it below a quality's minimum fails that quality only.

## Operate

```bash
kubectl -n media logs job/<name>                         # one line per change, then a summary
kubectl -n media create job --from=cronjob/radarr-size-policy radarr-size-policy-now
ARR_URL=http://localhost:7878 ARR_API_KEY=... bun charts/radarr-config/files/arr-size-policy.ts --dry-run
```

| Log | Meaning |
|-----|---------|
| `removed and blocklisted queued ... above the global cap` | An oversized grab; Radarr searches again |
| `N movie files above the global cap, kept` | Existing large files; replace by hand to free space |
| `file ... above 10 GB; replace it by hand` | A tagged movie file over its cap; delete it in Radarr and search |
| `quality X minimum ... exceeds the cap` | Lower that quality's minimum size or raise `maxMbPerMinute` |
| `base profile ... not found` | Set `profile.base` to an existing profile or create `profile.name` by hand |
| `no tag christmas` | Nothing tagged yet; the global cap still applies |
| `done: 0 changes, 0 failed` | Compliant |
