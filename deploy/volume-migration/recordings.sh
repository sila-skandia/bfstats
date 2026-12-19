#!/bin/sh
# Run on the node. See recordings.md for the order and the API stop/start.
set -eu
src=/var/lib/bfstats/recordings
disk=/mnt/bfstats-data
dst=$disk/recordings
work=$disk/.recordings-v2-staging
stage=$work/files
fail() { echo "$*" >&2; exit 1; }

mountpoint -q "$disk" && [ "$(stat -c %d "$disk")" != "$(stat -c %d /)" ] ||
    fail "The data disk is not mounted"
[ -d "$src" ] && [ ! -L "$src" ] && [ -d "$src/shorts" ] &&
    [ -n "$(find "$src" -name '*.ndjson.gz' -type f -print -quit)" ] ||
    fail "Expected the populated OS-disk recordings directory"
[ ! -e "$dst" ] && [ ! -L "$dst" ] || fail "Destination already exists. Check which volume is live"
if [ -L "$work" ] || [ -L "$stage" ] || mountpoint -q "$work" || mountpoint -q "$stage"; then
    fail "Unexpected staging path"
fi

check_space() {
    # stat reports space available to the unprivileged API, in filesystem blocks.
    read -r block total available <<EOF
$(stat -f -c '%S %b %a' "$disk")
EOF
    reserve=$((block * total * 15 / 100))
    [ "$reserve" -ge 8589934592 ] || reserve=8589934592
    [ $((block * available - $1)) -gt "$reserve" ] || fail "Would breach the API free-space floor"
}

case "${1:-}" in
    seed)
        [ ! -e "$work" ] || fail "Inspect the previous staging directory before retrying"
        size=$(du -sk "$src")
        kib=${size%%[[:space:]]*}
        check_space "$((kib * 1024))"
        mkdir -m 0700 "$work"
        # Throttle the bulk copy while the same disk serves SQLite. Include .incoming.
        rsync -a --fsync --bwlimit=32768 "$src/" "$stage/"
        # Checksum the copy while the API is still up, repairing any differences.
        rsync -ac --fsync --delete-delay "$src/" "$stage/"
        touch "$work/verified"
        echo "Verified initial copy. Stop the API before finish"
        ;;
    finish)
        [ -f "$work/verified" ] && [ -d "$stage/shorts" ] || fail "Missing verified initial copy"
        # Mirror changes only into this disposable staging tree. Compare nanosecond
        # timestamps so same-size replacements within a second are picked up.
        rsync -a --fsync --modify-window=-1 --delete-delay "$src/" "$stage/"
        changes=$(rsync -ani --modify-window=-1 --delete "$src/" "$stage/")
        [ -z "$changes" ] || fail "Staging still differs from the source"
        check_space 0
        chown 1000:1000 "$stage"
        chmod 0750 "$stage"
        mv -T "$stage" "$dst"
        rm "$work/verified"
        rmdir "$work"
        echo "Ready to mount $dst"
        ;;
    *) fail "Usage: sh recordings.sh seed|finish" ;;
esac
