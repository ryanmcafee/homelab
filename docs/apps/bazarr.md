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

This Application only deploys Bazarr. Its providers, Sonarr/Radarr connections, language profile and
the post-processing hook are set by `charts/bazarr-config` (next change in this series).

## Verify

```bash
task verify:text                                   # level 0
task localdev:up && task verify:text LEVEL=2       # Kind: Healthy + Succeeded, e2e
task test:e2e -- --test-dir tests/e2e/bazarr
```
