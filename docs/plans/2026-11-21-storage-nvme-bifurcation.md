# Storage rework: PLP U.2 mirrors on CPU lanes, native NVMe for TrueNAS

Replace the consumer drives under the two host pools that take sync writes (`vm-storage`,
`cp-storage`) with enterprise drives that have power-loss protection (PLP), mirror `cp-storage`,
and move the TrueNAS `ssd` drives off the tri-mode HBAs onto bifurcated CPU lanes.

Status: hardware purchased and received (2026-12-17). Revised from the first draft (2026-11-21),
which kept the QLC drives and put mirrored Optane SLOGs in front of them; see
[Changes from the first draft](#changes-from-the-first-draft).

## Why

| Finding | Effect |
|---------|--------|
| No drive in the host has power-loss protection (P310, 990 PRO, 960 EVO) | Every `fsync` waits for a NAND flush: 1-20 ms, spiking under load (the etcd `slow fdatasync` class of incident) |
| The four P310s sit behind two Broadcom 9400-8i (SAS3408) tri-mode HBAs | The host driver is `mpt3sas`, which presents them as SCSI (`TRAN=sas`, `/dev/sdX`): no native NVMe queues, no per-drive NVMe admin commands, and very likely no Host Memory Buffer, which the DRAM-less P310 depends on for random I/O |
| The P310 is QLC | Once its pSLC cache fills (about 196 GB on an empty 1 TB drive, less as it fills), sustained writes drop to about 330 MB/s |
| `cp-storage` is a single Samsung 990 PRO | One device failure takes down the disk of all three control planes at once |
| TrueNAS `boot-pool` (`/dev/vda3`, on `vm-storage`) reports DEGRADED, "too many slow I/Os" | Symptom of the same slow-sync QLC path |

The root cause of slow sync writes is the missing PLP, not the HBA. A PLP drive acknowledges a
flush from capacitor-protected cache in tens of microseconds, so the host pools need no separate
log device.

## Current state (verified 2026-11-21)

| Item | Value |
|------|-------|
| Board / CPU / RAM | Supermicro H12SSL-NT (BIOS 3.1), EPYC 7413, 4x 64 GB DDR4-3200 RDIMM (DIMMC1, D1, G1, H1; A1, B1, E1, F1 empty) |
| SLOT3 x16 | Intel Arc Pro B50 (passed to worker-1) |
| SLOT5 x16 | 9400-8i: 2x P310 1 TB, TrueNAS pool `ssd` (whole HBA in `hardware.hcl` `hba_devices`) |
| SLOT7 x16 | 9400-8i: 2x P310 1 TB, Proxmox pool `vm-storage` (`/dev/sdc`, `/dev/sdd`, 1 TB mirror) |
| SLOT1, SLOT6 (x16), SLOT2, SLOT4 (x8) | free |
| M.2-M1 / M.2-M2 | 990 PRO 1 TB (`cp-storage`, single device), 960 EVO (Proxmox boot) |
| JNVMe0 / JNVMe1 (SlimSAS x8) | SATA mode: the 11x 20 TB `storage` disks |

Bifurcation support (manual MNL-2314, UEFI BIOS chapter): every x16 slot offers `Auto, x16,
x8x8, x4x4x8, x4x4x4x4`; SLOT2 and SLOT4 offer `Auto, x4x4`.

JNVMe0/1 stay in SATA mode. Each is a CPU PCIe 4.0 x8 port (2x NVMe x4), but switching them means
moving the 220 TB raidz3 pool to other controllers for lanes SLOT1 and SLOT6 already provide.

## Hardware (purchased, received)

| Qty | Part | Slot / purpose |
|-----|------|----------------|
| 4 | Samsung PM9A3 1.92 TB, U.2 2.5" 7 mm, PCIe 4.0 x4 (TLC, DRAM, PLP, about 1 DWPD); 1 eBay Refurbished (Computer Overhauls), 3 used (plusdrives) | `vm-storage` mirror, `cp-storage` mirror |
| 1 | Supermicro AOC-SLG4-4E4T: PCIe 4.0 x16 retimer, 2x SlimSAS 8i, 4x NVMe x4 | SLOT1 |
| 2 | Micro SATA Cables SLM-2399-60: SlimSAS 8i (SFF-8654) to 2x U.2 (SFF-8639), 60 cm | AOC-SLG4-4E4T to the PM9A3s |
| 1 | ASUS Hyper M.2 x16 Gen4 (passive, 4x M.2 up to 22110) | SLOT6, TrueNAS `ssd` |

- 1.92 TB is the smallest size that `zpool attach` accepts against the existing 1 TB members
  (the 990 PRO and the P310s). Each pool stays 1 TB until the old members are detached and the
  pool is expanded, then grows to about 1.9 TB.
- Pair drives from different sellers in each mirror, so one bad batch cannot take out both
  sides: `cp-storage` = Computer Overhauls + plusdrives #1; `vm-storage` = plusdrives #2 + #3.
- No Optane, no AOC-SLG4-2M2, no M.2 Micron 7450 PRO, and one Hyper M.2 instead of two.

### Acceptance checks on receipt (before the first window)

Run on any machine with a U.2 connection, or on the host after Window 1 step 4:

1. `smartctl -a /dev/nvmeXn1` per drive: `Percentage Used`, `Media and Data Integrity Errors`
   = 0, `Critical Warning` = 0, power-on hours; record each serial with its seller and pool.
2. `nvme id-ctrl /dev/nvmeX | grep -i ^fr` (firmware) and
   `nvme id-ns /dev/nvmeXn1 -H | grep 'LBA Format'` (512e or 4Kn; ZFS uses `ashift=12` either way).
3. Confirm the SlimSAS cables bring SFF-8639 power (a SATA or Molex lead). The AOC-SLG4-4E4T
   carries only PCIe signals; a U.2 drive without a power lead will not enumerate.
4. Plan where the four 2.5" drives mount: 7 mm PM9A3s need some airflow across them.

## Target layout

| Slot | Bifurcation | Owner | Contents |
|------|-------------|-------|----------|
| SLOT1 | x4x4x4x4 | Proxmox | AOC-SLG4-4E4T: 2x PM9A3 (`cp-storage`), 2x PM9A3 (`vm-storage`) |
| SLOT6 | x4x4x4x4 | TrueNAS, one passthrough per drive | Hyper M.2: 2x P310 (`ssd`); bays 3-4 optional, see Window 2 step 9 |
| SLOT5, SLOT7 | - | - | HBAs removed, kept as spares |
| SLOT2, SLOT4 | - | - | free |
| M.2-M1 / M.2-M2 | - | Proxmox | 990 PRO (freed after `cp-storage` migrates), 960 EVO (boot) |
| JNVMe0 / JNVMe1 | unchanged | TrueNAS | SATA, 11x 20 TB |

Resulting pools: `cp-storage` = PM9A3 mirror; `vm-storage` = PM9A3 mirror; `ssd` = P310 mirror
on native NVMe; `storage` unchanged. No log vdevs.

## Sequence

The work is split into two short windows with an online migration between them. Window 1 adds the
PLP drives while the HBAs are still in, so both pools migrate online by `zpool attach`/`detach`.
Window 2 removes the HBAs. The split also measures the PLP change and the native-NVMe change
separately.

## Phase 0: baseline and safety (no downtime)

1. Record a baseline on `cp-storage`, `vm-storage` and `ssd`:
   - etcd `fio` check: `fio --name=etcd --rw=write --ioengine=sync --fdatasync=1 --bs=2300
     --size=100m --directory=<path>`; record fdatasync p99.
   - 4K random read at QD1 and QD32 (`--ioengine=libaio --direct=1 --runtime=60`) on a file
     larger than the ARC.
   - Prometheus `etcd_disk_wal_fsync_duration_seconds` p99 over the last 7 days.
2. Record the serial number and pool of every P310, and the `zpool status` vdev names of
   `vm-storage` and `cp-storage`.
3. `talosctl etcd snapshot`, confirm the latest CloudNativePG barman backup, snapshot the TrueNAS
   `ssd` pool.

## Window 1: install the PLP drives (short host downtime)

1. Stop the workers, then the control planes, then TrueNAS (VM 150); power off the host.
2. Install the AOC-SLG4-4E4T in SLOT1, both SlimSAS cables with power, and the four PM9A3s.
   Leave both HBAs and every P310 where they are.
3. BIOS: `CPU SLOT1 PCI-E 4.0 X16 Bifurcation = x4x4x4x4`; leave everything else unchanged.
4. Host checks: `nvme list` shows the four PM9A3s plus the 990 PRO and 960 EVO; `lspci -vv` shows
   each PM9A3 at `LnkSta: Speed 16GT/s, Width x4`; `dmesg | grep -i aer` is clean; run the
   acceptance checks above if not done yet.
5. Start TrueNAS, then the control planes, then the workers.

## Online migration (no downtime)

> **`zpool attach` names the existing member first**, exactly as `zpool status` shows it; the
> new device is the second argument. Use `/dev/disk/by-id/nvme-SAMSUNG_MZQL21T9HCJR-...` paths.

`cp-storage` (one 990 PRO today):

```bash
zpool attach cp-storage <990-PRO-vdev> /dev/disk/by-id/<pm9a3-A>   # Computer Overhauls
zpool wait -t resilver cp-storage
zpool attach cp-storage <990-PRO-vdev> /dev/disk/by-id/<pm9a3-B>   # plusdrives #1
zpool wait -t resilver cp-storage
zpool detach cp-storage <990-PRO-vdev>
```

`vm-storage` (P310 mirror on the SLOT7 HBA):

```bash
zpool attach vm-storage <p310-vdev-1> /dev/disk/by-id/<pm9a3-C>    # plusdrives #2
zpool wait -t resilver vm-storage
zpool attach vm-storage <p310-vdev-1> /dev/disk/by-id/<pm9a3-D>    # plusdrives #3
zpool wait -t resilver vm-storage
zpool detach vm-storage <p310-vdev-1>
zpool detach vm-storage <p310-vdev-2>
```

- Watch etcd between steps (`task apiserver:probe`, no `slow fdatasync`). `cp-storage` holds
  about 30 GB, so each resilver takes minutes.
- Keep `autoexpand` off for now: each pool stays 1 TB, so a detached 990 PRO or P310 can still
  be attached back. After a week without errors, `zpool set autoexpand=on <pool>` and
  `zpool online -e <pool> <each PM9A3>`; `zpool list` then shows about 1.9 TB per pool.
- Re-run the Phase 0 measurements: this is the "PLP" result.
- Leave the detached P310s on the SLOT7 HBA until Window 2; run `zpool labelclear` on them only
  when it is decided they will not be reused for `ssd`. Leave the 990 PRO unused in M.2-M1.

## Repository PR (merged after the online migration, before Window 2)

- `proxmox-zfs-pool` unit: `zfs_devices` from `/dev/sdc`, `/dev/sdd` to the two `vm-storage`
  PM9A3 `by-id` paths. The create step is guarded by `zpool list`, so the changed trigger reruns
  it as a no-op.
- `proxmox-zfs-pool-cp` unit: `zfs_pool_type = "mirror"`, `zfs_devices` = the two `cp-storage`
  PM9A3 `by-id` paths; rewrite the header that justifies a single device.
- `docs/project_notes/decisions.md`: new entry superseding the single-device trade-off of ADR-016
  (`cp-storage` mirrored on PLP drives, no SLOG).
- `docs/runbooks/control-plane-storage.md`: the attach/detach migration and its rollback.
- `docs/hardware.md`: the carriers, PM9A3 serials by pool, the target layout, HBAs as spares.
- `hardware.hcl.example`: an example per-drive NVMe entry under `hba_devices`.
- `CLAUDE.local.md.example` and the `Claude.md` environment table: Intel Arc Pro B50.
- `task tf:plan:component` for `proxmox-zfs-pool`, `proxmox-zfs-pool-cp`: no VM replacement,
  no storage replacement.

## Window 2: remove the HBAs, native NVMe for `ssd` (full host downtime)

> **Never import `ssd` on the Proxmox host.** Once the P310s are native NVMe, the host sees them
> before passthrough binds them; importing a pool on two systems corrupts it. Before this window,
> make sure `zfs-import-scan.service` is disabled on the host (only `zfs-import-cache` runs) and
> `ssd` is not in `/etc/zfs/zpool.cache`.

1. Stop the workers, then the control planes, then TrueNAS; power off the host.
2. Remove both 9400-8i HBAs. Install the Hyper M.2 in SLOT6 with the two `ssd` P310s in bays 1-2.
   Leave SLOT6 bifurcation for step 4, so the first boot cannot touch the drives.
3. Boot to the BIOS: `CPU SLOT6 PCI-E 4.0 X16 Bifurcation = x4x4x4x4`. Boot the host with
   TrueNAS set not to start on boot.
4. Read the PCI address, `device_id`, `subsystem_id` and IOMMU group of each `ssd` P310
   (`nvme list -v`, `lspci -nnk`, `/sys/bus/pci/devices/<addr>/iommu_group`). Check
   `nvme get-feature -f 0x0d -H` reports HMB enabled, and each P310 is in its own IOMMU group.
5. Bind both P310s to `vfio-pci` by PCI address, not by vendor:device ID (the P310s share one ID,
   so ID binding cannot tell the TrueNAS drives from any other P310 in the host): a
   `driver_override` set from an initramfs hook or a udev rule, then `update-initramfs -u`, and
   reboot. `lspci -k` shows `Kernel driver in use: vfio-pci` for both.
6. `hardware.hcl` (gitignored): replace the HBA entry in `hba_devices` with one entry per P310
   (`nvme-ssd-1`, `nvme-ssd-2`); `task tf:plan:component` then `task tf:apply:component` for
   `truenas`.
7. Start TrueNAS; `ssd` imports by partuuid; `zpool set autotrim=on ssd`; re-check the
   `boot-pool` DEGRADED state.
8. Start the control planes, then the workers; check etcd, ArgoCD, CloudNativePG, democratic-csi.
9. Optional, separate decision: put the two former `vm-storage` P310s in bays 3-4, pass them
   through the same way, and add them to `ssd` as a second mirror vdev (`zpool add ssd mirror ...`
   in TrueNAS), which doubles `ssd` to about 2 TB. A mirror vdev can be removed later with
   `zpool remove`.

## Phase 3: verify

- etcd `fio` fdatasync p99 well under 1 ms on `cp-storage` and `vm-storage` (expected roughly
  0.1-0.5 ms, from 2-20 ms), compared with Phase 0.
- `zpool status`: `cp-storage` and `vm-storage` each show `mirror-0` of two PM9A3s, 0 errors.
- No etcd `slow fdatasync`; `etcd_disk_wal_fsync_duration_seconds` p99 down against the
  Phase 0 week; `task apiserver:probe` clean.
- Drill: `zpool offline cp-storage <pm9a3-A>`, etcd keeps running, `zpool online`, resilver.
- `ssd`: 4K random read QD1/QD32 against Phase 0 (HMB effect); sync writes stay consumer-QLC speed.
- `smartctl -a` on all four PM9A3s again after a week: no new media errors.

## Phase 4 (optional, separate decision): TrueNAS `storage` metadata

The 220 TB raidz3 pool is limited by single-vdev random IOPS (listings, scrubs, the *arr apps).
In order of risk:

1. More RAM for the TrueNAS VM if `arc_summary` shows a hit rate under about 90%.
2. A persistent L2ARC with `secondarycache=metadata` on a spare SSD: removable, and losing it
   loses nothing.
3. A special vdev, only if those are not enough.

> A special vdev is pool-critical: losing it loses the pool, and on raidz it cannot be removed.
> Matching raidz3 needs a 3-way mirror.

## Rollback

- Online migration: until the old member is detached, `zpool detach <pool> <pm9a3>` returns to
  the previous layout. After the detach, and until the pool is expanded, attach the old drive
  back with `zpool attach` and detach the PM9A3s. Once expanded to 1.9 TB, the 1 TB drives no
  longer fit; restore from the Phase 0 snapshots instead.
- Window 2: reinstall the SLOT5 HBA and move the `ssd` P310s back; restore the HBA entry in
  `hardware.hcl`; re-apply `truenas`. Pools import by label from either path.
- Phase 4 special vdev has no simple rollback on raidz.

## Changes from the first draft

| First draft (2026-11-21) | This plan | Reason |
|--------------------------|-----------|--------|
| Keep P310s in `vm-storage`, add a mirrored Optane P4801X SLOG | Replace them with a PM9A3 mirror, no SLOG | Fixes the missing PLP at the source; Optane is discontinued and the log partitions were shared by two pools |
| `cp-storage`: attach an M.2 Micron 7450 PRO 1.92 TB on an AOC-SLG4-2M2 in SLOT2 | Mirror of two PM9A3s on SLOT1 | Used U.2 cost less than half of new enterprise M.2 in late 2026 |
| Two Hyper M.2 cards (SLOT1, SLOT6) | One AOC-SLG4-4E4T (SLOT1) and one Hyper M.2 (SLOT6) | U.2 drives need a SlimSAS carrier |
| One maintenance window | Two windows with an online migration between them | Both host pools migrate with the HBAs still in, and each change is measured on its own |
| Optane SLOG for TrueNAS `ssd` | Deferred | Phase 0 has to show `ssd` clients make sync writes that hurt |
| Phase 4 special vdev on Optane | L2ARC for metadata first | Removable and no pool-loss risk |
