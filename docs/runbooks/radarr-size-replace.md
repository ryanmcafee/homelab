# Radarr oversized file replacement

The CronJob `media/radarr-size-replace` (chart `charts/radarr-config`) replaces movie files above
the global size cap of [radarr-size-policy](radarr-size-policy.md) (`sizePolicy.maxMbPerMinute` x
runtime: about 40 GB for a two-hour 2160p movie) with a smaller release, and **permanently deletes
the original** (Radarr runs without a recycle bin). It is suspended: it runs only when started by
hand. Script: `files/arr-size-replace.ts` (run by `oven/bun` next to `arr-size-policy.ts` and
`arr-import-sweep.ts`, whose cap and API client it reuses; tests in
`scripts/radarr-size-replace_test.ts`).

Radarr never replaces these files itself: a remux ranks above Bluray and WEB, so a smaller release
is "not an upgrade".

## What it does

1. Selects movies whose file is of a quality in `sizeReplace.qualities` (default `Remux-2160p`)
   and above the cap, largest first. Movies already in the queue are skipped.
2. Runs an interactive search per movie (`GET /release?movieId=`) and takes Radarr's best-ranked
   release (lowest `releaseWeight`) no larger than the cap whose only rejections come from the
   existing file (`Existing file on disk ...`). Any other rejection (size, banned `Remux` or
   `Oversize` format, language, quality not wanted, blocklisted) disqualifies a release. No
   candidate: the file is kept and logged.
3. Grabs the candidate (`POST /release`), then deletes the old file (`DELETE /moviefile/{id}`), so
   the download imports as the movie's only file. A failed grab keeps the file; the delete runs
   only after a successful grab.
4. Stops starting replacements at `limit` (0: none), once the Radarr queue holds `maxQueueGB`
   (default 100; NZBGet's downloads volume is 250 GB), or `deadlineMarginSeconds` before
   `activeDeadlineSeconds`.

Re-runnable: a replaced movie is in the queue or below the cap on the next run.

## Run it

```bash
kubectl -n media create job --from=cronjob/radarr-size-replace radarr-size-replace-$(date +%Y%m%d%H%M)
kubectl -n media logs -f job/radarr-size-replace-<stamp>
```

Preview first without deleting anything, locally through a port-forward:

```bash
kubectl -n media port-forward svc/radarr 7878:7878 &
ARR_URL=http://localhost:7878 ARR_API_KEY=... bun charts/radarr-config/files/arr-size-replace.ts --dry-run
```

`MAX_QUEUE_GB=100000` on the preview lists every candidate regardless of the current queue.

## Widen the scope

Each run replaces only `sizeReplace.qualities`. To include more, list them in
`charts/radarr-config/values.yaml`, for example:

```yaml
sizeReplace:
  qualities:
    - Remux-2160p
    - Remux-1080p
```

Other names over the cap today: `Bluray-2160p`, `Bluray-1080p`, `BR-DISK`, `WEBDL-2160p`. Set
`limit` to replace a few at a time.

| Log | Meaning |
|-----|---------|
| `N ... movie files above the cap` | Movies selected this run, with their total size |
| `grabbed ...` then `deleted ... file` | Replacement started; the original is gone |
| `no release under X GB ... kept` | Nothing qualifies; try again later or replace by hand |
| `stopping: queue holds ...` | Queue full; start the Job again once downloads import |
| `grabbed, but deleting file ... failed` | Delete the file in Radarr before the download imports |
