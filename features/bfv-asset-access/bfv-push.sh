#!/usr/bin/env bash
# Push a local folder into bfv.bfstats.io's asset volume.
#
# Runs rsync through `kubectl exec` into the pod bfv-files-0, the one door the
# bfv-asset-pushers role opens. Needs rsync and kubectl, and the kubeconfig that
# `tailscale configure kubeconfig <proxy>` wrote (see README.md beside this).
#
#   ./bfv-push.sh ./models/   models            copy ./models/* into models/
#   ./bfv-push.sh ./maps/     maps --delete     mirror: also remove what is gone here
#   ./bfv-push.sh ./textures/ textures -n       dry run: list what would change
#
# The folder is one the site serves: models, maps, textures, glbs, media or
# replays. Anything after it is passed to rsync. BFV_CONTEXT picks a kubeconfig
# context other than the current one.
set -euo pipefail

kube=(kubectl)
[ -n "${BFV_CONTEXT:-}" ] && kube+=(--context "$BFV_CONTEXT")

# rsync starts this script again as its remote shell, as `<script> <host> rsync
# --server ...`. The host is a placeholder: the pod is always bfv-files-0.
if [ "${BFV_PUSH_AS_RSH:-}" = 1 ]; then
  shift
  exec "${kube[@]}" -n bfv exec -i bfv-files-0 -c files -- "$@"
fi

if [ $# -lt 2 ]; then
  sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'
  exit 2
fi

src=$1 dest=$2
shift 2
case "$dest" in
  models | maps | textures | glbs | media | replays) ;;
  *)
    echo "bfv-push: '$dest' is not a folder the site serves (models, maps, textures, glbs, media, replays)" >&2
    exit 2
    ;;
esac
[ -d "$src" ] || { echo "bfv-push: $src is not a folder" >&2; exit 2; }

# -rt with no -l: symlinks are skipped, so only real files land. --chmod makes
# every file readable by the site's nginx, whatever the local modes were.
# The remote shell is this script by absolute path, quoted for rsync's own
# splitting so a folder with a space in its name works.
self="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
export BFV_PUSH_AS_RSH=1
exec rsync -rt --chmod=a+rX,u+w --itemize-changes --stats \
  --rsh="'$self'" "$@" "$src" "bfv:/data/$dest/"
