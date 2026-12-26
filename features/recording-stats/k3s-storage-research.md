# Recording-stats: second-disk storage in K3s

## Recommendation

For **one separate SQLite database**, the least disruptive option is a **new static `local` PV** targeting a pre-created directory on the second mounted filesystem, a dedicated non-default `kubernetes.io/no-provisioner` StorageClass with `WaitForFirstConsumer`, and a new PVC explicitly naming that class/PV. Set the PV's reclaim policy to `Retain` and its required node affinity to the disk-owning node. This needs no change to the existing local-path ConfigMap, default class, PVCs or PVs. Reserve the PV using `claimRef` if another claim could consume it. These are standard Kubernetes features, not an additional storage driver. [4][5][6]

If **dynamic provisioning** is preferred, use a dedicated non-default `rancher.io/local-path` class and `parameters.nodePath` for the second-disk base directory, **after checking the deployed provisioner version and preserving routing for the existing class**. For v0.0.27+ the clean separation is per-class `storageClassConfigs`: keep the existing class's original node/path mapping and give the recording-stats class only the second-disk mapping. Do not merely append a second path to the shared global mapping and assume the old class will continue choosing the first disk. [1][2][8][9]

Scope: official documentation/source research only. No cluster was contacted; deployed versions, node names, mount paths and existing resource definitions are unverified. All paths/class names below are illustrative, not deployment-ready manifests.

## How local-path selects a disk

- **`nodePathMap` is the allowed base-path configuration per node**, with `DEFAULT_PATH_FOR_NON_LISTED_NODES` as fallback. A listed node with `paths: []` refuses provisioning. With multiple allowed paths and no explicit selection, the documented choice is **random**, not first-in-list, free-space-aware, or “the second PVC gets the second disk.” [1][2]
- **`StorageClass.parameters.nodePath` selects one of those allowed paths** on the node selected for provisioning. It is not an arbitrary path override and does not select the node. Current source returns an error when that path is absent from the selected node's applicable map; it does not silently pick another allowed path. The provisioner creates a per-PV subdirectory beneath the selected base. [1][2]
- Therefore adding disk two to a shared map plus creating a path-pinned new class is deterministic **for the new class**, but makes **future claims using an unpinned existing class eligible for either disk**. Existing bound PVs retain their recorded backing paths; changing provisioning configuration does not migrate them. Source obtains existing paths from `pv.spec.local.path` or `pv.spec.hostPath.path`. [2]
- **`storageClassConfigs` isolates mappings by exact StorageClass name.** The README says it is mutually exclusive with the global `nodePathMap`/`sharedFileSystemPath` configuration; use top-level `nodePathMap: []` when selecting this mode. Include the old class as well as the new class: source does not fall back to the global mapping when a class is absent from a nonempty `storageClassConfigs`. Preserve old class entries for cleanup as well as future provisioning. [1][2]
- **Version caveat:** tagged source has `nodePath` selection in v0.0.24 but not v0.0.23; `storageClassConfigs` is present in v0.0.27 but absent in v0.0.26, and v0.0.27's release notes identify the multiple-storage-class feature. Do not apply current README configuration blindly to an older K3s installation. [8][9]

Illustrative dynamic class settings (only this class would be new):

```yaml
metadata:
  name: recording-stats-local
  annotations:
    storageclass.kubernetes.io/is-default-class: "false"
provisioner: rancher.io/local-path
parameters:
  nodePath: /mnt/recording-disk/k3s-storage
volumeBindingMode: WaitForFirstConsumer
reclaimPolicy: Retain
```

The PVC must explicitly request `storageClassName: recording-stats-local`. The selected base must also exist in the applicable configuration. A class-specific single allowed path is deterministic even without `nodePath`; keeping the parameter makes the intention explicit. [1][2][5]

## Scheduling, retention and operational constraints

- **`WaitForFirstConsumer`:** postpones provisioning/binding until a consuming Pod exists, allowing scheduling to consider all its volume and node constraints. Use `nodeSelector`/node affinity if only one node has disk two; do not set Pod `nodeName`, which bypasses the scheduler and can leave a delayed-binding claim Pending. If the same Pod mounts the old database PVC, both disks must be available on that PVC's node. [5]
- **Local means node-local, not failover storage.** Local PVs require node affinity. K3s expressly warns that local-path storage permanently binds the workload to the hosting node. Node/disk loss does not cause the data to appear on another node. [3][6]
- **`Retain` is explicit:** dynamic PVs inherit their class's reclaim policy; the default is `Delete`. Local-path's default teardown removes the volume directory. `Retain` leaves released storage for manual recovery/reclamation, but is not a backup and does not protect against disk failure. A static PV needs `persistentVolumeReclaimPolicy: Retain` on the PV itself. [1][2][4][5]
- **Missing-mount risk:** local-path's helper uses `hostPath: DirectoryOrCreate`, and setup creates directories. If the second filesystem is absent but its mountpoint is an ordinary directory on the host root filesystem, provisioning can write there instead. This is an operational inference from the source and Kubernetes path semantics, not a documented disk-identity guarantee. Establish fail-closed host mount/startup dependencies, verify the expected backing filesystem/device rather than directory existence alone, and monitor the mount at runtime. Static `local` directory PVs also do not prove disk identity merely because a path exists. [1][2][6]
- **Capacity is not quota:** upstream explicitly says local-path does not enforce volume capacity limits. A PVC storage request is not a reserved partition or a hard cap; monitor real filesystem free space and SQLite/WAL growth, or separately implement filesystem quotas. [1][2]
- **SQLite:** `ReadWriteOnce` means one **node**, not one Pod or one writer; multiple Pods on that node may access the claim. Keep an intentional single active database-owning workload and prevent rollout overlap if the app assumes exclusive ownership. Do not treat RWO as a writer lock. WAL requires processes on the same host and supports only one writer at a time; persist the containing directory, including WAL/SHM companions, not just the `.db` file. Kubernetes documents `ReadWriteOncePod` as CSI-only, so do not rely on it for local-path's `local`/`hostPath` backend. [4][7]

## K3s-specific cautions

K3s bundles local-path and exposes `--default-local-storage-path`, but changing that global default is not a targeted second-PVC solution. The currently fetched K3s source template uses `kube-system/local-path-config`, provisioner `rancher.io/local-path`, `WaitForFirstConsumer`, and `Delete`; upstream's standalone installation defaults differ. Inspect the actual installed resources/version before planning a change. K3s also warns that packaged component manifest files are rewritten at startup: do not base a durable customization on hand-editing its generated `local-storage.yaml`. [3][10][11]

## Verified primary sources

1. Rancher local-path README, tagged v0.0.39 (configuration, storage classes, limitations): https://raw.githubusercontent.com/rancher/local-path-provisioner/v0.0.39/README.md
2. Rancher implementation, tagged v0.0.39 (`getPathOnNode`, `pickConfig`, `Provision`, `Delete`, helper hostPath): https://raw.githubusercontent.com/rancher/local-path-provisioner/v0.0.39/provisioner.go
3. K3s official storage docs: https://docs.k3s.io/storage
4. Kubernetes PersistentVolumes (retention, explicit binding/reservation, access modes): https://kubernetes.io/docs/concepts/storage/persistent-volumes/
5. Kubernetes StorageClasses (local/no-provisioner example, binding mode, reclaim policy): https://kubernetes.io/docs/concepts/storage/storage-classes/
6. Kubernetes volume-type reference (`local`, `hostPath`): https://kubernetes.io/docs/reference/storage/volume-types/
7. SQLite WAL documentation: https://www.sqlite.org/wal.html
8. Version checks for `nodePath`: https://raw.githubusercontent.com/rancher/local-path-provisioner/v0.0.23/provisioner.go and https://raw.githubusercontent.com/rancher/local-path-provisioner/v0.0.24/provisioner.go
9. Version checks for `storageClassConfigs`: https://raw.githubusercontent.com/rancher/local-path-provisioner/v0.0.26/provisioner.go and https://raw.githubusercontent.com/rancher/local-path-provisioner/v0.0.27/provisioner.go ; release confirmation: https://api.github.com/repos/rancher/local-path-provisioner/releases/tags/v0.0.27
10. Current K3s packaged local-storage template (moving branch, not evidence of this cluster's version): https://raw.githubusercontent.com/k3s-io/k3s/master/manifests/local-storage.yaml
11. K3s packaged-component management: https://docs.k3s.io/installation/packaged-components ; full official source: https://raw.githubusercontent.com/k3s-io/docs/main/docs/installation/packaged-components.md
