# Radarr tagged movie size cap

The CronJob `media/radarr-size-policy` (chart `charts/radarr-config`) runs hourly at minute 11 and
keeps every movie tagged `christmas` at or below 10 GB (Radarr's GB, 1024^3 bytes); other movies are
unaffected. Script: `files/arr-size-policy.ts` (run by `oven/bun` next to `arr-import-sweep.ts`,
whose API client it reuses; tests in `scripts/radarr-size-policy_test.ts`). The Sonarr cap is
`arr-size-policy.md`.

Quality definitions are global and custom formats are scored per profile, so a tag-scoped cap needs
its own quality profile.

## What it does

1. Ensures a custom format `Oversize` (Size > 10 GB). Radarr adds it to every profile at score 0.
2. Ensures the profile `Christmas (max 10 GB)`, cloned from `4K > 1080p (English)` (qualities,
   cutoff, format scores) when missing, and scores `Oversize` `-10000` in it only.
3. Moves every tagged movie onto that profile (`PUT /movie/editor`).
4. Removes queued downloads of tagged movies larger than 10 GB from the download client and
   blocklists them; Radarr searches again under the new profile.
5. Logs a `WARN` per tagged movie file larger than 10 GB; it never deletes files.

`radarr-release-policy` scores `Remux` in every profile, the clone included; the two do not
conflict. A compliant app gets no write.

## Configuration

`sizePolicy` in `charts/radarr-config/values.yaml`: `enabled`, `schedule`, `dryRun`, `tag`,
`maxMovieGB`, `profile.{name,base}`, `format.{name,score}`. Changing `profile.name` creates a new
profile and leaves the old one in place.

## Operate

```bash
kubectl -n media logs job/<name>                         # one line per change, then a summary
kubectl -n media create job --from=cronjob/radarr-size-policy radarr-size-policy-now
ARR_URL=http://localhost:7878 ARR_API_KEY=... bun charts/radarr-config/files/arr-size-policy.ts --dry-run
```

| Log | Meaning |
|-----|---------|
| `file ... above 10 GB; replace it by hand` | An existing file over the cap; delete it in Radarr and search |
| `base profile ... not found` | Set `profile.base` to an existing profile or create `profile.name` by hand |
| `no tag christmas` | Nothing tagged yet; the format and profile are still ensured |
| `done: 0 changes, 0 failed` | Compliant |
