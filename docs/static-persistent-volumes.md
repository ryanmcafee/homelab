# Static persistent volumes

Application config volumes on TrueNAS iSCSI use static, deterministically named PV+PVC pairs
instead of dynamically provisioned claims. After a cluster rebuild, ArgoCD recreates the same
PV and PVC, which re-bind to the existing zvol, so no data is lost and TrueNAS names stay
readable.

## Naming

| Layer | Pattern | Example |
|-------|---------|---------|
| PVC | `<pvc-name>` | `sonarr-config` |
| PV | `<pvc-name>-pv` | `sonarr-config-pv` |
| `volumeHandle` | `<pvc-name>` | `sonarr-config` |
| TrueNAS zvol and extent | `csi-<pvc-name>-homelab` | `csi-sonarr-config-homelab` |
| iSCSI IQN | `iqn.2005-10.org.freenas.ctl:csi-<pvc-name>-homelab` | |

## Chart layout

Each app has a `charts/<app>-config` child chart. `templates/persistent-volume.yaml` renders
one PV and one PVC per entry in `volumes` (mosquitto, for example, has config and data), with
`persistentVolumeReclaimPolicy: Retain`. The entries live in `values-homelab.yaml`; `values.yaml`
keeps `volumes: []`. The iSCSI portal is never committed: the parent Application passes
`ISCSI_TARGET_PORTAL` from `configuration/` as `iscsi.portal` through `helm.valuesObject`.

The `<app>-config` Application syncs one wave before the app that mounts the claim, for
example `sonarr-config` at wave 12 and `sonarr` at wave 13 (`charts/applications/templates/`).

## Adding a volume

1. Create the zvol, extent and target on TrueNAS with the `truenas_storage` Ansible role
   (`truenas_iscsi_volumes`, `tasks/create_iscsi_volume.yml`), named `csi-<pvc-name>-homelab`.
2. Add a `volumes` entry to `charts/<app>-config/values-homelab.yaml`: `pvcName`, `pvName`,
   `volumeHandle`, `storageClassName` (`democratic-csi-iscsi-hdd` or `democratic-csi-iscsi`),
   `size`, and `csi` with the matching driver and IQN. Copy an existing entry.
3. Point the app at the claim by `pvcName`; do not let the app chart create its own PVC.
4. Run `task verify:text` and `task test:snapshot -- --update`.
