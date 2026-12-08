# NZBGet janitor

The CronJob `media/nzbget-janitor` (chart `charts/nzbget-config`) runs every 15 minutes so a full
downloads volume heals itself. Script: `files/nzbget-janitor.ts` (stock `oven/bun` image, tests
in `scripts/nzbget-janitor_test.ts`). It logs only and raises no alerts.

## Why

NZBGet pauses the whole queue when free space on `DestDir` or `InterDir` drops below `DiskSpace`
(`Low disk space on /downloads/intermediate. Pausing download`) and never resumes on its own.
In December 2026 it stayed paused for a day: 103 GB on the downloads volume were held by
`InterDir/<name>.#<NZBID>` directories whose NZBID had left the queue (history status
`WARNING/SPACE`, `DELETED/MANUAL`, or gone).

## What it does

1. Reads `InterDir` (JSON-RPC `config`) and the queued NZBIDs (`listgroups`, which includes items
   in post-processing). Deletes each `InterDir` directory named `<name>.#<NZBID>` whose NZBID is
   not queued and whose mtime is older than `graceHours`. Queued NZBIDs, younger directories and
   entries without an `.#<NZBID>` suffix are never touched. If the queue cannot be read nothing is
   deleted.
2. If `status.DownloadPaused` is true, resumes the queue (`resumedownload`) only when all hold:
   - the newest pause-related entry in the last 1000 `log` entries is NZBGet's low-disk warning
     (a later `Scheduler: pausing download`, `Pausing download before post-processing`,
     console pause or `Autoresume` wins);
   - the janitor has not already resumed that warning (`/downloads/.nzbget-janitor.json` records
     its log id and time), so pausing by hand after an automatic resume is respected;
   - `InterDir`'s filesystem has at least `resumeFreeGB` free, well above `DiskSpace`.

NZBGet does not log pauses made through the web UI or the API, so a manual pause is recognised
only through the state file. One case stays ambiguous: a low-disk pause, then a manual resume,
then a manual pause with no new warning in between. The janitor resumes that once; pause again
and it is left alone. A deleted orphan cannot be post-processed again from history.

## Credentials

`ControlUsername`/`ControlPassword` come from `/config/nzbget.conf` on NZBGet's config claim
(`nzbget-config`), mounted read-only. No Secret or 1Password item holds them; because the claim
is ReadWriteOnce, the pod is scheduled onto the node running NZBGet (podAffinity).

## Configuration

`janitor` in `charts/nzbget-config/values.yaml`: `enabled`, `schedule`, `dryRun`, `graceHours`,
`resumeFreeGB`, `resources`. The parent Application (`charts/applications/templates/nzbget.yaml`)
enables it where the NFS downloads export exists (`MEDIA_PROVIDER=nfs`) and passes NZBGet's
downloads volume, config claim, UID/GID and `images.bun` from `configuration/versions.yaml`.

## Operate

```bash
kubectl -n media logs job/<name>    # one line per deletion, the resume decision, then a summary
kubectl -n media create job --from=cronjob/nzbget-janitor nzbget-janitor-now
NZBGET_URL=http://localhost:6789 NZBGET_USERNAME=... NZBGET_PASSWORD=... \
  DOWNLOADS_PATH=/mnt/downloads bun charts/nzbget-config/files/nzbget-janitor.ts --dry-run
```

| Log | Meaning |
|-----|---------|
| `deleted /downloads/intermediate/X.#N (NZBID not queued, idle Nh)` | Orphan removed |
| `not resuming: paused, but not by a low-disk warning in the log` | Manual or scheduled pause, or the warning left the log buffer: resume by hand if wanted |
| `not resuming: paused for low disk space; X GB free, below Y GB` | Still full after cleanup: free space on the downloads volume (completed downloads Sonarr/Radarr did not import) |
| `not resuming: paused again after the janitor resumed ...` | Paused by hand after an automatic resume; left alone |
| `InterDir ... is not inside the mounted downloads path` | `InterDir` moved off the downloads volume: fix the config or the mount |
| Pod `Pending` | NZBGet is not running, so there is no node to share its config claim |
