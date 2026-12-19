# Move BF1942 recordings to the data disk

The API keeps replays, server logs, covers, `shorts/` and `.incoming/` together
so it can publish uploads by rename. The API and the dogfights CronJob both
need the same files. The database stores slugs, so no URLs or rows change.
BFV uses a separate disk. Database backups do not include this directory.

The original `bfstats-recordings` PV has an immutable host path. Bind a second
retained PV and PVC before switching consumers. Jenkins cannot do this.
Coordinate the single-replica API interruption and obtain production approval
as described in [CLAUDE.md](../../CLAUDE.md). Run these commands from the
bfstats checkout, stopping on any error.

## Check and copy while online

Check that the API is the only writer, its deployment has one replica, no
other rollout or backup is underway and the dogfights job is idle. Confirm
that `/mnt/bfstats-data` is the attached ext4 volume and will mount at boot.
Check space for the current tree, further growth to the 25 GiB quota and
max(8 GiB, 15%) free on the data disk. The API checks the latter on every
upload. Allow extra room for SQLite and Neo4j.

```sh
stats_cluster() { kubectl --context hetzner -n bf42-stats "$@"; }
stats_node() { ssh -i ~/.ssh/hetzner root@77.42.38.148 "$@"; }
stats_cluster get deployment/bf42-stats cronjob/bfstats-dogfights pvc/bfstats-recordings
stats_cluster get pv bfstats-recordings -o jsonpath='{.spec.hostPath.path}{"\n"}'
stats_node 'findmnt -M /mnt/bfstats-data && df -h / /mnt/bfstats-data && du -sh /var/lib/bfstats/recordings && rsync --version'
stats_cluster apply -f deploy/app/recordings-storage.yaml
stats_cluster get pvc bfstats-recordings-v2
stats_cluster get pv bfstats-recordings-v2 -o jsonpath='{.spec.hostPath}{"\n"}'
stats_node sh -s -- seed < deploy/volume-migration/recordings.sh
```

Require `Bound` to `bfstats-recordings-v2` at `/mnt/bfstats-data/recordings`
with type `Directory`. On an existing installation the copy script creates
the final directory only at cutover. On a fresh deployment, first verify the
mount, then restore media there or create the directory as `1000:1000` mode
`0750` for a new empty database. An empty directory paired with an existing
database makes the startup check mark recordings missing.

The seed copies into a private staging folder and checksums it while the API
serves the original files. If the seed fails, inspect the staging folder,
move the failed attempt aside on the data disk and repeat the seed. Leave
the original claim mounted until it succeeds.

## Switch the two consumers

Record a public replay and Short for the playback check. Avoid the 08:41 UTC
CronJob window. Confirm both workloads currently use `bfstats-recordings`.
Patch only the named volume to preserve unrelated live settings. The last sync
mirrors uploads, replacements and removals into staging while writes are stopped.

```sh
stats_cluster scale deployment/bf42-stats --current-replicas=1 --replicas=0
stats_cluster wait --for=delete pod -l app=bf42-stats --timeout=120s
stats_node sh -s -- finish < deploy/volume-migration/recordings.sh
stats_cluster patch deployment/bf42-stats --type=strategic -p '{"spec":{"template":{"spec":{"volumes":[{"name":"recordings","persistentVolumeClaim":{"claimName":"bfstats-recordings-v2"}}]}}}}'
stats_cluster patch cronjob/bfstats-dogfights --type=strategic -p '{"spec":{"jobTemplate":{"spec":{"template":{"spec":{"volumes":[{"name":"recordings","persistentVolumeClaim":{"claimName":"bfstats-recordings-v2","readOnly":true}}]}}}}}}'
stats_cluster scale deployment/bf42-stats --current-replicas=0 --replicas=1
stats_cluster rollout status deployment/bf42-stats --timeout=300s
```

## Verify or roll back

Check that the new pod uses the data disk and uid 1000 can write the upload
folder. Check the CronJob still mounts the same claim read-only. Compare a
public replay, poster and MP4 byte range before and after using the same
slugs, ideally through a port-forward to avoid the CDN. Expect valid gzipped
NDJSON, JPEG and HTTP 206. Check the feed again after the first reconciliation
(30 seconds). Kubernetes readiness alone does not exercise the files.

```sh
stats_cluster exec deployment/bf42-stats -c nginx -- sh -ec 'df -h /mnt/recordings /mnt/data && test -w /mnt/recordings/.incoming'
stats_cluster get cronjob/bfstats-dogfights -o jsonpath='{.spec.jobTemplate.spec.template.spec.volumes[?(@.name=="recordings")].persistentVolumeClaim}{"\n"}'
stats_node 'rsync -acni /var/lib/bfstats/recordings/ /mnt/bfstats-data/recordings/ && df -h / /mnt/bfstats-data'
```

Investigate every difference, allowing for new uploads, pruning and cleanup of
unfinished uploads after restart. Keep the old claim and source until the checks
pass. Removing the old copies to reclaim OS space requires deletion approval.

If the switch fails before writes resume, restore the original claim in both
patches and scale the API back to one. If writes have resumed, stop the API
first and reconcile new, changed and removed files back to the old directory
before switching back. Verify free space and review a checksum dry run in that
direction first. Never restore a stale copy over newer media.
