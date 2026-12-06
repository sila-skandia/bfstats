# Pushing assets to bfv.bfstats.io

This access does one thing: copy files into the folders bfv.bfstats.io serves.
Nothing else on the cluster is visible or changeable with it.

Needs: Tailscale, kubectl and rsync.

## Set up (once)

1. Accept the Tailscale invite and sign in with the address it was sent to.
2. Add the cluster to kubectl. This is needed even if kubectl is already set up:
   it adds a context for the cluster and switches to it.
   ```bash
   tailscale configure kubeconfig bfstats-k8s
   ```
   ```bash
   kubectl config set-context --current --namespace=bfv
   ```
   On a Mac where `tailscale` isn't on the PATH, use
   `/Applications/Tailscale.app/Contents/MacOS/Tailscale` in its place.
   `kubectl config use-context <other>` switches back to your other clusters.
3. Check it works. This should list `glbs maps media models replays textures uploads`:
   ```bash
   kubectl exec bfv-files-0 -- ls /data
   ```
4. Get the push script:
   ```bash
   curl -fsSLO https://raw.githubusercontent.com/sila-skandia/bfstats/main/features/bfv-asset-access/bfv-push.sh && chmod +x bfv-push.sh
   ```

## Push

Dry run first (`-n` lists what would change), then the real thing:

```bash
./bfv-push.sh ./models/ models -n
```
```bash
./bfv-push.sh ./models/ models
```

- Folders: `models`, `maps`, `textures`, `glbs`, `media`, `replays`.
- `--delete` also removes files that are gone locally.
- `BFV_CONTEXT=<context> ./bfv-push.sh ...` pushes without switching contexts.
- Windows without WSL: `kubectl cp ./file bfv-files-0:/data/models/file`.

New files are live straight away. Cloudflare may serve an old copy of a changed
file until its cache expires.
