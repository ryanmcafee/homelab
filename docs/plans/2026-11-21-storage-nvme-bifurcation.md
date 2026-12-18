# Storage rework: one PLP mirror for cp-storage and vm-storage, native NVMe for TrueNAS

Move both host pools that take sync writes (`cp-storage`, `vm-storage`) onto one mirrored pair of
enterprise drives with power-loss protection (PLP), partitioned so each pool keeps its own name,
Terraform unit and Proxmox storage. Move the TrueNAS `ssd` drives off the tri-mode HBAs onto
bifurcated CPU lanes, where they run as native NVMe.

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
flush from capacitor-protected cache in tens of microseconds, so neither pool needs a separate
log device.

### Trade-off: etcd shares devices with worker I/O again

ADR-016 gave `cp-storage` its own device because a worker write burst on the shared QLC mirror
stalled etcd fdatasync for seconds. Two pools on partitions of the same PM9A3s keep separate
transaction groups but share each drive's queue, so that isolation is gone. What makes it
acceptable now:

- The stall came from QLC: the pSLC cache filled, writes fell to a few hundred MB/s, and one txg
  took minutes to sync. The PM9A3 is TLC with DRAM and PLP, rated up to about 2.7 GB/s sustained
  writes with no cache cliff, and acknowledges flushes without a NAND round trip.
- `zfs_dirty_data_max` is already capped at 1 GiB (`docs/runbooks/control-plane-storage.md`),
  which bounds how much a burst can queue ahead of an etcd write.
- If etcd fdatasync p99 rises above about 10 ms under worker bursts, cap worker disk bandwidth
  in Proxmox (per-disk `mbps_wr`), or move `cp-storage` to its own pair later: the AOC-SLG4-4E4T
  has two free ports.

## Current state (verified 2026-11-21)

| Item | Value |
|------|-------|
| Board / CPU / RAM | Supermicro H12SSL-NT (BIOS 3.1), EPYC 7413, 4x 64 GB DDR4-3200 RDIMM (DIMMC1, D1, G1, H1; A1, B1, E1, F1 empty) |
| SLOT3 x16 | Intel Arc Pro B50 (passed to worker-1) |
| SLOT5 x16 | 9400-8i: 2x P310 1 TB, TrueNAS pool `ssd` (whole HBA in `hardware.hcl` `hba_devices`) |
| SLOT7 x16 | 9400-8i: 2x P310 1 TB, Proxmox pool `vm-storage` (`/dev/sdc`, `/dev/sdd`, 1 TB mirror) |
| SLOT1, SLOT6 (x16), SLOT2, SLOT4 (x8) | free |
| M.2-M1 / M.2-M2 | 990 PRO 1 TB (`cp-storage`, single device; three 50 GB control-plane disks), 960 EVO (Proxmox boot) |
| JNVMe0 / JNVMe1 (SlimSAS x8) | SATA mode: the 11x 20 TB `storage` disks |

Bifurcation support (manual MNL-2314, UEFI BIOS chapter): every x16 slot offers `Auto, x16,
x8x8, x4x4x8, x4x4x4x4`; SLOT2 and SLOT4 offer `Auto, x4x4`.

JNVMe0/1 stay in SATA mode. Each is a CPU PCIe 4.0 x8 port (2x NVMe x4), but switching them means
moving the 220 TB raidz3 pool to other controllers for lanes SLOT1 and SLOT6 already provide.

## Hardware (purchased, received)

| Qty | Part | Slot / purpose |
|-----|------|----------------|
| 2 | Samsung PM9A3 1.92 TB, U.2 2.5" 7 mm, PCIe 4.0 x4 (TLC, DRAM, PLP, about 1 DWPD), used | The shared mirror: `cp-storage` on partition 1, `vm-storage` on partition 2 |
| 1 | Supermicro AOC-SLG4-4E4T: PCIe 4.0 x16 retimer, 2x SlimSAS 8i, 4x NVMe x4 | SLOT1 (2 ports free) |
| 2 | Micro SATA Cables SLM-2399-60: SlimSAS 8i (SFF-8654) to 2x U.2 (SFF-8639), 60 cm | AOC-SLG4-4E4T to the PM9A3s (one is spare) |
| 1 | ASUS Hyper M.2 x16 Gen4 (passive, 4x M.2 up to 22110) | SLOT6, TrueNAS `ssd` |

- If the two PM9A3s came from different sellers, the mirror already spans two batches; record
  each serial with its seller.
- No Optane, no AOC-SLG4-2M2, no M.2 Micron 7450 PRO, and one Hyper M.2 instead of two.

### Partitioning

Identical GPT layout on both PM9A3s (1.92 TB = about 1788 GiB):

| Partition | Size | Pool | Why this size |
|-----------|------|------|---------------|
| p1 | 256 GiB | `cp-storage` (mirror) | Three 50 GB control-plane disks with room to grow |
| p2 | rest, about 1530 GiB | `vm-storage` (mirror) | Must be at least the P310 size (1 TB, about 931 GiB) so it can be `zpool attach`ed to the existing mirror |

```bash
sgdisk --zap-all /dev/disk/by-id/<pm9a3-X>
sgdisk -n1:0:+256G -t1:BF01 -c1:cp-storage -n2:0:0 -t2:BF01 -c2:vm-storage /dev/disk/by-id/<pm9a3-X>
```

p1 is smaller than the 990 PRO, so `cp-storage` cannot migrate by `zpool attach`; it is copied with
`zfs send` during Window 1, while the control planes are stopped anyway. p2 is larger than the
P310s, so `vm-storage` migrates online by `zpool attach`/`detach`.

### Acceptance checks on receipt (before the first window)

Run on any machine with a U.2 connection, or on the host after Window 1 step 4:

1. `smartctl -a /dev/nvmeXn1` per drive: `Percentage Used`, `Media and Data Integrity Errors`
   = 0, `Critical Warning` = 0, power-on hours; record each serial.
2. `nvme id-ctrl /dev/nvmeX | grep -i ^fr` (firmware) and
   `nvme id-ns /dev/nvmeXn1 -H | grep 'LBA Format'` (512e or 4Kn; ZFS uses `ashift=12` either way).
3. Confirm the SlimSAS cable brings SFF-8639 power (a SATA or Molex lead). The AOC-SLG4-4E4T
   carries only PCIe signals; a U.2 drive without a power lead will not enumerate.
4. Plan where the two 2.5" drives mount: 7 mm PM9A3s need some airflow across them.

## Target layout

| Slot | Bifurcation | Owner | Contents |
|------|-------------|-------|----------|
| SLOT1 | x4x4x4x4 | Proxmox | AOC-SLG4-4E4T: 2x PM9A3 (p1 `cp-storage`, p2 `vm-storage`), 2 ports free |
| SLOT6 | x4x4x4x4 | TrueNAS, one passthrough per drive | Hyper M.2: 2x P310 (`ssd`); bays 3-4 optional, see Window 2 step 9 |
| SLOT5, SLOT7 | - | - | HBAs removed, kept as spares |
| SLOT2, SLOT4 | - | - | free |
| M.2-M1 / M.2-M2 | - | Proxmox | 990 PRO (old `cp-storage`, kept exported for rollback, then freed), 960 EVO (boot) |
| JNVMe0 / JNVMe1 | unchanged | TrueNAS | SATA, 11x 20 TB |

Resulting pools: `cp-storage` = mirror of PM9A3 p1; `vm-storage` = mirror of PM9A3 p2; `ssd` =
P310 mirror on native NVMe; `storage` unchanged. No log vdevs.

## Sequence

Window 1 installs the PM9A3s with the HBAs still in and copies `cp-storage` while the control
planes are stopped. `vm-storage` then migrates online. Window 2 removes the HBAs and moves the
`ssd` P310s to native NVMe. The split also measures the PLP change and the native-NVMe change
separately.

## Phase 0: baseline and safety (no downtime)

1. Record a baseline on `cp-storage`, `vm-storage` and `ssd`:
   - etcd `fio` check: `fio --name=etcd --rw=write --ioengine=sync --fdatasync=1 --bs=2300
     --size=100m --directory=<path>`; record fdatasync p99.
   - 4K random read at QD1 and QD32 (`--ioengine=libaio --direct=1 --runtime=60`) on a file
     larger than the ARC.
   - Prometheus `etcd_disk_wal_fsync_duration_seconds` p99 over the last 7 days.
2. Record the serial number and pool of every P310, and the `zpool status` vdev names of
   `vm-storage` and `cp-storage`. Record `zfs get all cp-storage` (local properties).
3. `talosctl etcd snapshot`, confirm the latest CloudNativePG barman backup, snapshot the TrueNAS
   `ssd` pool.

## Window 1: install the PM9A3s, move cp-storage (host downtime, about 1 hour)

1. Stop the workers, then the control planes, then TrueNAS (VM 150); power off the host.
2. Install the AOC-SLG4-4E4T in SLOT1, one SlimSAS cable with power, and the two PM9A3s. Leave
   both HBAs and every P310 where they are.
3. BIOS: `CPU SLOT1 PCI-E 4.0 X16 Bifurcation = x4x4x4x4`; leave everything else unchanged.
   Boot the host with every VM set not to start on boot.
4. Host checks: `nvme list` shows the two PM9A3s plus the 990 PRO and 960 EVO; `lspci -vv` shows
   each PM9A3 at `LnkSta: Speed 16GT/s, Width x4`; `dmesg | grep -i aer` is clean; run the
   acceptance checks above if not done yet.
5. Partition both PM9A3s as in [Partitioning](#partitioning).
6. Copy `cp-storage` to a new mirror on p1, keeping the old pool intact:

   ```bash
   zpool create -o ashift=12 cp-new mirror \
     /dev/disk/by-id/<pm9a3-A>-part1 /dev/disk/by-id/<pm9a3-B>-part1
   zfs set compression=lz4 atime=off cp-new
   zfs snapshot -r cp-storage@move
   zfs send -R cp-storage@move | zfs recv -F cp-new
   zpool export cp-storage                 # the 990 PRO pool stays whole for rollback
   zpool export cp-new
   zpool import cp-new cp-storage          # same name, so Proxmox storage needs no change
   zfs destroy -r cp-storage@move
   ```

   `zfs send -R` carries the zvols with their properties; check them against the Phase 0 record.
   About 30 GB, so the copy takes a minute or two.
7. Start TrueNAS, then the control planes (all three disks now on the PM9A3 mirror), then the
   workers. Check etcd and `task apiserver:probe`.

## Online migration of `vm-storage` (no downtime)

> **`zpool attach` names the existing member first**, exactly as `zpool status` shows it; the
> new device is the second argument.

```bash
zpool attach vm-storage <p310-vdev-1> /dev/disk/by-id/<pm9a3-A>-part2
zpool wait -t resilver vm-storage
zpool attach vm-storage <p310-vdev-1> /dev/disk/by-id/<pm9a3-B>-part2
zpool wait -t resilver vm-storage
zpool detach vm-storage <p310-vdev-1>
zpool detach vm-storage <p310-vdev-2>
```

- Watch etcd during the resilvers: they are the first heavy writes on the shared drives
  (`task apiserver:probe`, no `slow fdatasync`).
- Keep `autoexpand` off for now: `vm-storage` stays 1 TB, so the detached P310s can still be
  attached back. After a week without errors, `zpool set autoexpand=on vm-storage` and
  `zpool online -e vm-storage <each p2>`; `zpool list` then shows about 1.5 TiB.
- Re-run the Phase 0 measurements on both pools: this is the "PLP" result.
- Leave the detached P310s on the SLOT7 HBA until Window 2.

## Repository PR (merged after the online migration, before Window 2)

- `proxmox-zfs-pool-cp` unit: `zfs_pool_type = "mirror"`, `zfs_devices` = the two PM9A3
  `-part1` `by-id` paths; rewrite the header that justifies a single device and record the
  shared-device trade-off.
- `proxmox-zfs-pool` unit: `zfs_devices` from `/dev/sdc`, `/dev/sdd` to the two PM9A3 `-part2`
  `by-id` paths.
- Both units: the create step is guarded by `zpool list`, so the changed trigger reruns it as a
  no-op. The module cannot partition a drive; note in both headers that the partitions come from
  this runbook, and a rebuild from scratch must recreate them first.
- `docs/project_notes/decisions.md`: new entry superseding ADR-016 (both pools on one PLP mirror,
  separated by partition; the isolation trade-off and its fallback).
- `docs/runbooks/control-plane-storage.md`: the partitioning, the `zfs send` move, the
  `vm-storage` attach/detach migration, and their rollback.
- `docs/hardware.md`: the carriers, PM9A3 serials and partition layout, the target layout, HBAs
  as spares.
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
3. BIOS: `CPU SLOT6 PCI-E 4.0 X16 Bifurcation = x4x4x4x4`. Boot the host with TrueNAS set not
   to start on boot.
4. Read the PCI address, `device_id`, `subsystem_id` and IOMMU group of each `ssd` P310
   (`nvme list -v`, `lspci -nnk`, `/sys/bus/pci/devices/<addr>/iommu_group`). Check
   `nvme get-feature -f 0x0d -H` reports HMB enabled, and each P310 is in its own IOMMU group.
5. Bind both P310s to `vfio-pci` by PCI address, not by vendor:device ID: a `driver_override` set
   from an initramfs hook or a udev rule, then `update-initramfs -u`, and reboot. `lspci -k`
   shows `Kernel driver in use: vfio-pci` for both.
6. `hardware.hcl` (gitignored): replace the HBA entry in `hba_devices` with one entry per P310
   (`nvme-ssd-1`, `nvme-ssd-2`); `task tf:plan:component` then `task tf:apply:component` for
   `truenas`.
7. Start TrueNAS; `ssd` imports by partuuid; `zpool set autotrim=on ssd`; re-check the
   `boot-pool` DEGRADED state.
8. Start the control planes, then the workers; check etcd, ArgoCD, CloudNativePG, democratic-csi.
9. Optional, separate decision: put the two former `vm-storage` P310s in bays 3-4, pass them
   through the same way, and add them to `ssd` as a second mirror vdev (`zpool add ssd mirror ...`
   in TrueNAS), which doubles `ssd` to about 2 TB. A mirror vdev can be removed later with
   `zpool remove`. Run `zpool labelclear` on them first.

## Phase 3: verify

- etcd `fio` fdatasync p99 well under 1 ms on `cp-storage` and `vm-storage` (expected roughly
  0.1-0.5 ms, from 2-20 ms), compared with Phase 0.
- Same check on `cp-storage` while a worker writes a multi-GB burst to `vm-storage` (for example
  an image pull): p99 stays under about 10 ms. This tests the shared-device trade-off.
- `zpool status`: `cp-storage` and `vm-storage` each show `mirror-0` of two PM9A3 partitions,
  0 errors.
- No etcd `slow fdatasync`; `etcd_disk_wal_fsync_duration_seconds` p99 down against the Phase 0
  week; `task apiserver:probe` clean.
- Drill: `zpool offline cp-storage <pm9a3-A>-part1`, etcd keeps running, `zpool online`,
  resilver.
- `ssd`: 4K random read QD1/QD32 against Phase 0 (HMB effect); sync writes stay consumer-QLC speed.
- `smartctl -a` on both PM9A3s again after a week: no new media errors.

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

- `cp-storage`: the old pool on the 990 PRO stays exported and untouched. With the control planes
  stopped: `zpool export cp-storage`, `zpool import cp-storage cp-new` (moves the PM9A3 copy
  aside), `zpool import <990-PRO-pool-guid> cp-storage` (by GUID, from `zpool import`). Writes made
  on the PM9A3 copy since the move are lost; restore etcd from the Phase 0 snapshot if needed.
  Destroy the old pool and free the 990 PRO only after a week without errors.
- `vm-storage`: until the P310s are detached, `zpool detach vm-storage <pm9a3-X>-part2` returns
  to the previous layout. After the detach, and until the pool is expanded, attach the P310s back
  with `zpool attach` and detach the partitions.
- Window 2: reinstall the SLOT5 HBA and move the `ssd` P310s back; restore the HBA entry in
  `hardware.hcl`; re-apply `truenas`. Pools import by label from either path.
- Phase 4 special vdev has no simple rollback on raidz.

## Changes from the first draft

| First draft (2026-11-21) | This plan | Reason |
|--------------------------|-----------|--------|
| `cp-storage` on its own drives: the 990 PRO plus an M.2 Micron 7450 PRO on an AOC-SLG4-2M2, with an Optane log mirror | `cp-storage` and `vm-storage` on partitions of one PM9A3 mirror, no log | Fixes the missing PLP at the source for both pools with two drives; used U.2 cost less than half of new enterprise M.2 in late 2026 |
| `vm-storage` and `ssd`: P310s plus mirrored Optane P4801X SLOGs | `vm-storage` on the PM9A3s; `ssd` P310s on native NVMe, no SLOG | Optane is discontinued and its log partitions were shared by two pools |
| `cp-storage` isolated on its own device (ADR-016) | Shared drives, separate pools | PLP and TLC remove the QLC stall that motivated the isolation; fallback is a second pair on the free AOC ports |
| Two Hyper M.2 cards (SLOT1, SLOT6) | One AOC-SLG4-4E4T (SLOT1) and one Hyper M.2 (SLOT6) | U.2 drives need a SlimSAS carrier |
| One maintenance window | Two windows with an online `vm-storage` migration between them | `cp-storage` moves while the control planes are down anyway; each change is measured on its own |
| Phase 4 special vdev on Optane | L2ARC for metadata first | Removable and no pool-loss risk |
