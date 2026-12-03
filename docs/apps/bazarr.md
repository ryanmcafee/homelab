# bazarr

Pattern: upstream Helm chart (helm), parent chart `charts/applications`. Scaffolded with:

```bash
homelab scaffold app bazarr --pattern helm --namespace media --chart-repo oci://oci.trueforge.org/truecharts --chart-version 24.1.0 --port 6767
```

## Generated

| Path | Purpose |
|------|---------|
| `.github/renovate.json5` | TrueCharts Renovate group |
| `charts/applications/templates/bazarr.yaml` | ArgoCD Application(s): bazarr |
| `charts/applications/values.yaml` | placeholder values block |
| `configuration/schema/applications.schema.yaml` | `BAZARR_HOSTNAME` hostname key |
| `configuration/templates/helm-apps.tmpl` | values for every environment (version, sizing, hostname, smoke URL) |
| `configuration/versions.yaml` | chart version with its Renovate marker |
| `tests/e2e/bazarr/chainsaw-test.yaml` | chainsaw e2e test |

## What it does

Bazarr fetches missing `.srt` subtitles for the movies and episodes Sonarr and Radarr manage, so
playback always uses an external, client-rendered `.srt`: image subtitles (PGS, VobSub) make Plex
transcode (docs/runbooks/media-normalize.md). It mounts `/tv` and `/movies` from the same NFS
exports at the same paths as Sonarr, Radarr and Plex, so it needs no path mappings, and runs as the
media user (`MEDIA_APP_UID`/`MEDIA_APP_GID`); the exports map its writes to the library owner.
Its config lives on a 1Gi iSCSI volume (`/config/config/config.yaml`). The UI is at
`BAZARR_HOSTNAME` on the internal gateway.

## Configuration (charts/bazarr-config)

Bazarr reads every setting from its own `config.yaml` and has no environment overrides, so the
CronJob `media/bazarr-settings` (hourly at :37, `files/bazarr-settings.ts`, tests in
`scripts/bazarr-settings_test.ts`) applies them through Bazarr's API, reading Bazarr's API key from
its config volume on Bazarr's node. A compliant Bazarr gets no write. It keeps:

- Sonarr and Radarr connected through their in-cluster Services with the `sonarr-api-key` and
  `radarr-api-key` Secrets the config charts render from 1Password.
- The opensubtitles.com provider enabled (other providers are kept) with the account from the
  `opensubtitles` Secret.
- Embedded PGS and VobSub tracks ignored (`ignore_pgs_subs`, `ignore_vobsub_subs`), so a file whose
  only English subtitles are images is still missing one and gets an `.srt`.
- English enabled, a language profile `English` (created once, other profiles kept) as the default
  for new series and movies, and assigned to every series and movie that has no profile.
- Post-processing on: after each download Bazarr runs
  `/opt/media-tools/bun /media-normalize/media-normalize.ts --queue {{episode}}`, which queues the
  media file for a detached drain in Bazarr's pod. That run strips the file's PGS/VobSub track now
  that an `.en.srt` exists and refreshes Plex (docs/runbooks/media-normalize.md). The Bazarr pod
  gets the script (sonarr-config's `sonarr-media-normalize` ConfigMap), Bun and an ffmpeg bundle
  from the same init containers as NZBGet, Sonarr and Radarr; output goes to
  `/config/log/media-normalize.log`.

## OpenSubtitles account (manual, once)

Bazarr's `opensubtitlescom` provider talks to the opensubtitles.com REST API, which OpenSubtitles'
help center presents as the replacement for the older XML-RPC system
(https://opensubtitles.tawk.help/article/about-the-api). Bazarr sends its own API key
(`bazarr/app/get_providers.py`), so only an account is needed, no API key:

1. Create an account at https://www.opensubtitles.com.
2. Create the 1Password item `opensubtitles` in the `homelab` vault (`OPENSUBTITLES_1P_PATH`)
   with the fields `username` and `password`.
3. The operator renders the `opensubtitles` Secret and the next `bazarr-settings` run enables the
   provider. Until then the job logs `no opensubtitles.com account` and fails.

Download limits set the pace. OpenSubtitles' help center gives 5 downloads a day anonymously and
10 to 20 a day for a free account, up to 1000 for VIP
(https://opensubtitles.tawk.help/article/getting-started); Bazarr pauses the provider when the
limit is hit and retries on its next search. The ~300 files that now have only image subtitles,
plus every episode and movie without an English subtitle, take weeks on a free account and about a
day with VIP. Each fetched `.srt` finishes its file through the post-processing hook.

```bash
kubectl -n media create job --from=cronjob/bazarr-settings bazarr-settings-now
kubectl -n media logs job/bazarr-settings-now
kubectl -n media exec deploy/bazarr -c bazarr -- tail -f /config/log/media-normalize.log
```

## Verify

```bash
task verify:text                                   # level 0
task localdev:up && task verify:text LEVEL=2       # Kind: Healthy + Succeeded, e2e
task test:e2e -- --test-dir tests/e2e/bazarr
```
