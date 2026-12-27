# Recording-stats on a separate K3s volume

## Installed storage and API consumer

The custom AddOn is installed at
`/var/lib/rancher/k3s/server/manifests/bfstats-recording-stats.yaml`.
`bf42-stats/bfstats-recording-stats` is **Bound** to
`pvc-d3998734-7825-4b92-8c90-9aed653cf446`, a retained local PV on node
`bfstats-arm64`. Its directory is
`/mnt/recording-stats/pvc-d3998734-7825-4b92-8c90-9aed653cf446_bf42-stats_bfstats-recording-stats`.

The owner's new 25 GB ext4 filesystem is `/dev/sdd1`, UUID
`aa9d3c56-e722-4d73-a90e-2b1927a8cef1`, mounted at `/mnt/recording-stats`.
The declared 10Gi claim is not an enforced local-path disk quota. A K3s systemd
drop-in at `/etc/systemd/system/k3s.service.d/50-recording-stats-volume.conf`
requires this mount and checks it before startup. Its existing by-id fstab mount
was preserved. `daemon-reload` was used; K3s was not restarted by this work.

A disposable consumer proved UID/GID 1000 write access, SQLite WAL operation and
integrity, then retained its test row across Pod deletion/recreation. Host device
checks proved the PV is on the new filesystem, not either old disk. The test Pod
and its temporary database were removed; the PVC remains bound. All **six existing
claims**, their bindings/resources, original class routing and helper scripts were
unchanged. Evidence/snapshot validation is under ignored
`artifacts/local-evidence/recording-stats-k3s/`.

**The API consumer is now enabled.** Deployment generation 408 completed its
`Recreate` rollout with the existing `bfstats-recording-stats` claim mounted at
`/mnt/recording-stats`, UID/GID 1000 directory ownership, and
`RecordingStats__Path=/mnt/recording-stats/observations.db`. The primary
`DB_PATH=/mnt/data/playertracker.db` and its `bf42-stats-pvc-v2` claim were
preserved. No volume or database was deleted.

A real browser received HTTP 200 with `no-store,no-cache` from the public
recording-stats player endpoint. A read-only query from the UID 1000
`sqlite-tools` container confirmed EF migration
`20261227043811_InitialRecordingStats` on the new mounted file. The manual
backfill was not started by this rollout. The same additions are now part of
`deploy/app/deployment.yaml`, so normal deployment updates retain the wiring.
Capacity ceilings below remain unchanged; a successful rollout does not prove a
complete library backfill or remove those limits.

## Verified cluster state

Read-only inspection found context `hetzner`, node `bfstats-arm64`, and
`rancher/local-path-provisioner:v0.0.34`. Its `kube-system/local-path-config`
currently has a global `nodePathMap` with `/mnt/bfstats-data` as the default.
The existing `local-path` class uses `WaitForFirstConsumer` and `Delete`.
The primary API mounts `bf42-stats-pvc-v2` on that node.

Initial preflight found `/dev/sdb` mounted at `/mnt/bfstats-data` and `/dev/sdc`
already used at `/mnt/bfv-data`. Those devices were not reused or formatted.
The installed-storage status above supersedes the earlier pre-attachment state.

Local-path is not restricted to one disk. A PVC chooses a StorageClass; the
provisioner can route that class to a different filesystem. A second PVC using
only today's `local-path` class would still use the main data volume.

## Recommended dynamic configuration

Use a new non-default `recording-stats-local` class and per-class path maps.
Version 0.0.34 supports this. Preserve the original class mapping: appending a
second path to the shared global map makes future unpinned original-class
claims choose randomly between disks. Existing bound PVs are not moved.

The owner will create/attach the new volume and confirmed its host mount path as
`/mnt/recording-stats`. The `10Gi` PVC request below is logical metadata, not the
capacity of a purchased disk or an enforced quota. Actual device identity, UUID
mount configuration and free space must be verified before activation.

Prepared files:

- `bfstats-recording-stats.yaml`: complete preserved ConfigMap plus the dedicated
  StorageClass/PVC. This is the custom server AddOn file after mount verification.
- `api-volume.patch.yaml`: additive strategic merge patch for the existing API,
  including UID/GID 1000 directory ownership. Do **not** place this partial patch
  in the AddOn directory. Merge its additions into the repository's regular API
  Deployment before the application rollout so later CI does not drop the mount.
- `k3s-recording-stats-volume.conf`: the installed systemd mount/startup guard;
  belongs in the K3s service drop-in directory, not the AddOn directory.
- `storage-check-pod.yaml`: one-off storage acceptance consumer, already exercised
  and removed. Do not copy it into the auto-deploy directory.

1. Attach the new volume to the same node that owns the primary SQLite PVC.
   Identify the new device by its volume identity; do not assume a device name.
2. Create/mount its filesystem, persist the verified UUID mount in the host's
   mount configuration, and ensure K3s cannot start before that mount is ready.
   Use a fail-closed systemd mount dependency, not only directory existence or
   `nofail`. Verify `findmnt -M /mnt/recording-stats` identifies the new
   filesystem and not `/`. Reserve headroom for journals and backups and monitor
   mount health after boot as well.
3. Back up the actual provisioner ConfigMap, StorageClass and bound PV metadata.
   Do not edit K3s's generated `local-storage.yaml`: it is managed by K3s.
4. Merge-patch **only** `data.config.json` in the existing ConfigMap with the
   following JSON, preserving the existing `setup`, `teardown` and helper-Pod
   template keys. The top-level empty map is intentional in per-class mode.

```json
{
  "nodePathMap": [],
  "storageClassConfigs": {
    "local-path": {
      "nodePathMap": [
        {
          "node": "DEFAULT_PATH_FOR_NON_LISTED_NODES",
          "paths": ["/mnt/bfstats-data"]
        }
      ]
    },
    "recording-stats-local": {
      "nodePathMap": [
        {
          "node": "bfstats-arm64",
          "paths": ["/mnt/recording-stats"]
        },
        {
          "node": "DEFAULT_PATH_FOR_NON_LISTED_NODES",
          "paths": []
        }
      ]
    }
  }
}
```

The update command, once the JSON is wrapped as a merge-patch payload under
`data.config.json`, is:

```sh
kubectl --context hetzner -n kube-system patch configmap local-path-config \
  --type merge --patch-file <reviewed-configmap-merge-patch.yaml>
```

Check provisioner logs for successful configuration reload before creating a
consumer. Do not delete/recreate any existing claim or change the existing class.

5. Create the new class and claim (example capacity):

```yaml
apiVersion: storage.k8s.io/v1
kind: StorageClass
metadata:
  name: recording-stats-local
  annotations:
    storageclass.kubernetes.io/is-default-class: "false"
    defaultVolumeType: local
provisioner: rancher.io/local-path
parameters:
  nodePath: /mnt/recording-stats
reclaimPolicy: Retain
volumeBindingMode: WaitForFirstConsumer
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: bfstats-recording-stats
  namespace: bf42-stats
spec:
  accessModes: [ReadWriteOnce]
  storageClassName: recording-stats-local
  resources:
    requests:
      storage: 10Gi
```

`Pending` before a consuming Pod is scheduled is expected. `nodePath` must match
an allowed base path; the per-PV directory is created beneath it. The empty
fallback refuses provisioning on other nodes. Confirm the final PV's
`spec.local.path` and node affinity after binding; the path must be beneath the
new filesystem, not `/mnt/bfstats-data` or the root disk. Test a disposable claim
and consumer before enabling production ingestion. Keep all commands explicitly
on context `hetzner`; the developer's current default context was `proxmox`.

## K3s auto-deploy directory

Yes: keep the reviewed custom resource bundle at
`/var/lib/rancher/k3s/server/manifests/bfstats-recording-stats.yaml` on the server.
K3s applies it on creation/change without a K3s restart. Its AddOn is named
`bfstats-recording-stats`; inspect it with explicit context `hetzner`.

The host already has `local-storage.yaml.skip`. Preserve it: the bundled
`local-storage.yaml` still contains `/var/lib/rancher/k3s/storage`, whereas the
live ConfigMap routes to `/mnt/bfstats-data`. Removing the skip marker could
reapply the stale bundled routing. Do not edit that generated file or disable
local-storage, which would uninstall the existing provisioner.

For durable per-class configuration, the custom bundle should own the reviewed
**complete** ConfigMap with all existing setup/teardown/helper-Pod data preserved,
plus the new class and PVC. Do not create competing custom manifests for the same
ConfigMap. Keep API env/mount changes in the existing repository Deployment rather
than adding a second copy of that Deployment to the server manifests directory.
Publish the storage bundle only after the new filesystem is attached and verified;
then enable its consumer. Removing a manifest file is not a Kubernetes resource
rollback and does not delete its resources. See the
[official AddOn documentation](https://docs.k3s.io/installation/packaged-components).

## Application wiring

Extend the existing `bf42-stats` Deployment; no second API service is required.
Its API container is currently named `nginx`. Add to that container:

```yaml
env:
  - name: RecordingStats__Path
    value: /mnt/recording-stats/observations.db
volumeMounts:
  - name: recording-stats
    mountPath: /mnt/recording-stats
```

And to the Pod volumes:

```yaml
- name: recording-stats
  persistentVolumeClaim:
    claimName: bfstats-recording-stats
```

These are **additive excerpts**, not replacement lists. Preserve existing env,
mounts and volumes. Mount the directory, not the individual `.db` file. Verify
UID/GID 1000 can create, lock and rename files in it. The provisioner setup's
permissions and any least-privilege ownership initialization must be reviewed;
`fsGroup` alone is not proof for a host-backed path. Keep one API replica and the
existing `Recreate` strategy. RWO permits multiple Pods on one node and is not
an exclusive SQLite-writer lock.

Storage must exist before enabling `RecordingStats__Path`, and the deployed
application image must contain the ingestion feature. Do not initialize an empty
production store by copying the developer's local test DB. If production evidence
already exists elsewhere, plan a consistent SQLite backup/cutover rather than
copying an actively written `.db` without its journal state.

**Current application ceiling:** the implementation still clamps the database to
512 MiB and observations to 1,000,000 rows. A larger PVC does not raise those limits,
and setting a larger `MaxDatabaseBytes` alone cannot override the clamp. Review and
test configurable production limits/retention before treating this as large-volume
production capacity. PVC capacity requests are not enforced disk quotas either.

After rollout, prove real authenticated upload, receipt readback, indexed rows,
idempotency and absence of a public replay entry; health/401 alone is not ingestion
acceptance. Add the side database to the backup and restore plan. Its account erasure
tombstones are part of durable state. `Retain` protects against automatic claim
cleanup, not disk failure. Do not delete the PVC as a rollback operation.

## Alternative with no provisioner change

For this single database, a static `local` PV is simpler: pre-create one directory
on the new filesystem; declare `Retain`, required node affinity for `bfstats-arm64`,
a dedicated `kubernetes.io/no-provisioner` class with `WaitForFirstConsumer`, and an
explicit `volumeName`/`claimRef` pair. It cannot select the wrong disk through random
provisioning and leaves `local-path-config` untouched. The same host mount, capacity,
backup and single-node limitations still apply.

## Sources

See [the cited upstream research](../../features/recording-stats/k3s-storage-research.md)
for version-tagged Rancher source, official K3s/Kubernetes storage documentation,
and SQLite's filesystem requirements. The installed storage state is recorded at
the top of this guide; the application excerpts describe the deployed consumer.
Historical backfill progress must be verified separately in Admin > Cron jobs.
