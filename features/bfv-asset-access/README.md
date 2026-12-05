# bfv asset access: one outside person pushes bfv.bfstats.io's assets over Tailscale

Status: designed and checked against the live cluster 2026-12-06. Manifests
written and validated with a server-side dry run; **nothing applied** and no
Tailscale setting changed yet.

bfv.bfstats.io runs on the bfstats node in namespace `bfv` (see
[bfv-through-bfstats](../bfv-through-bfstats/README.md)). Its owner is someone we
do not know, so the one thing they get is: put files into the folders the site
serves. Not the namespace's deployments, logs, config or secrets, not any other
namespace, not the node, and not the rest of our tailnet.

## How it fits together

```
their laptop (tailnet member, Tailscale login L)
  │  kubectl / bfv-push.sh, over the tailnet, HTTPS to bfstats-k8s.<tailnet>.ts.net
  ▼
tailscale-operator pod (namespace tailscale), API server proxy in auth mode
  │  looks up who L is; the tailnet grant gives L the Kubernetes group
  │  `bfv-asset-pushers`; forwards with Impersonate-User: L,
  │  Impersonate-Group: bfv-asset-pushers
  ▼
API server: RBAC Role bfv-asset-pusher (deploy/app/bfv/50-asset-pushers.yaml)
  │  get pod bfv-files-0, exec into bfv-files-0. Nothing else.
  ▼
bfv-files-0: rsync, /data = /mnt/bfv-data/site (bfv's own disk, /dev/sdc)
  ▼
bfv-site's nginx serves /data/{models,maps,textures,glbs,media,replays}
```

Two locks, both needed: the **tailnet policy** decides who reaches the proxy and
which Kubernetes group they are given; **RBAC** decides what that group may do.
Nothing in the cluster names the person: take them out of the policy group and
they are a user with no permissions at all.

## Decisions

- **Tailscale operator, API server proxy in auth mode, in-process.** One pod,
  no ProxyGroup: the node has no memory for a second set of proxy pods. The
  proxy impersonates the caller's Tailscale login, so RBAC applies per person.
  (noauth mode would hand every caller the operator's own rights.)
- **The door is `exec` into `bfv-files-0`, which already exists for this.** That
  pod mounts bfv's volume and nothing else, has no network either way (bfv's
  default-deny), no service account token, runs as uid 1000 with a read-only
  root filesystem and no capabilities, under the namespace's restricted pod
  security. A shell there can only change bfv's own files. bfstats' BFV
  recordings (`/mnt/bfv-data/bfstats`) sit beside `site/` on the same disk and
  are not mounted in any bfv pod.
- **A new, narrower Role, not the existing `bfv-owner`.** `bfv-owner` can also
  delete pods and read configmaps, logs and events, and it authenticates with a
  long-lived token. `bfv-asset-pusher` can read one pod and exec into it.
- **The person joins the tailnet as a Member, and the policy is locked so that is
  all they reach.** Device sharing (their own tailnet, our one device shared in)
  would be tighter still, but Tailscale does not document whether the API
  proxy's identity grants apply to a shared-in user, and the operator's device is
  tagged; untested, so not the plan.
- **The operator lives in the repo as a k3s `HelmChart`** (k3s's helm-controller
  installs it, as it does Traefik), pinned to chart 1.106.4. Its OAuth client
  secret is a Secret made by hand, never in git. No pipeline applies
  `deploy/app/tailscale/`.

## Footprint on the node

The operator: requests 10m / 48Mi, limits 300m / 160Mi, `GOMEMLIMIT=128MiB` so
Go collects before the cgroup kills it. Live sums before it (2026-12-06):
limits 7562Mi, requests 3236Mi, of 7741Mi. After: limits 7722Mi, requests
3284Mi. The limits were already past CLAUDE.md's 1.5Gi headroom before this;
the requests, which is what the scheduler places by, leave ~4.4Gi. Measure the
operator's peak after a day and set the limit from it. The chart install also
runs a short-lived helm Job in `kube-system`.

Namespace `tailscale` enforces baseline pod security (the operator needs
nothing more; it also refuses the privileged proxy pods the operator would make
if anyone ever exposed a Service through it) and a LimitRange bounds any
container there that comes without resources.

## Steps

### 1. Tailscale admin console (owner)

1. **DNS**: MagicDNS on, and **HTTPS Certificates** on. The proxy serves a
   `*.ts.net` certificate.
2. **Access controls**: merge this into the policy file. Replace
   `their-login@example.com` with the address they sign in to Tailscale with.

   ```jsonc
   {
     "tagOwners": {
       "tag:k8s-operator": [],
       "tag:k8s": ["tag:k8s-operator"]
     },
     "groups": {
       "group:bfv-pushers": ["their-login@example.com"]
     },
     "grants": [
       // bfv's site owner: the cluster's API proxy on 443 and nothing else, and
       // inside it only the Kubernetes group bfv-asset-pushers.
       {
         "src": ["group:bfv-pushers"],
         "dst": ["tag:k8s-operator"],
         "ip": ["tcp:443"],
         "app": {
           "tailscale.com/cap/kubernetes": [
             { "impersonate": { "groups": ["bfv-asset-pushers"] } }
           ]
         }
       }
     ],
     "tests": [
       {
         "src": "their-login@example.com",
         "accept": ["tag:k8s-operator:443"],
         // put one of your own machines' tailnet IPs here
         "deny": ["tag:k8s-operator:22", "100.x.y.z:22", "100.x.y.z:443"]
       }
     ]
   }
   ```

   **Before inviting anyone, remove the default allow-all rule.** A new
   tailnet's policy carries `{"action": "accept", "src": ["*"], "dst": ["*:*"]}`
   (or the grants form, `"src": ["*"], "dst": ["*"], "ip": ["*"]`). With that in
   place a new member reaches every machine you own. Narrow its `src` to
   yourself (your login, or `autogroup:admin`) and check nothing else names `*`
   or `autogroup:member` as a source. The `tests` block makes the console refuse
   to save a policy that would let them reach anything but the proxy.
3. **Trust credentials → OAuth client**: write scope for **Devices → Core**,
   **Keys → Auth Keys** and **General → Services**, each with tag
   `tag:k8s-operator`. Keep the client id and secret for step 2.

### 2. Apply (on the owner's go-ahead)

```bash
kubectl --context hetzner apply -f deploy/app/bfv/50-asset-pushers.yaml
kubectl --context hetzner apply -f deploy/app/tailscale/operator.yaml
```

The operator pod waits in ContainerCreating until step 3's Secret exists.

### 3. The OAuth secret (owner, on the Mac)

Needs the `tailscale` namespace from step 2. Reads both values without echoing
them or putting them on a command line:

```bash
printf 'client id: '; read -rs TS_ID; echo; printf 'client secret: '; read -rs TS_SECRET; echo
kubectl --context hetzner -n tailscale create secret generic operator-oauth --from-file=client_id=<(printf %s "$TS_ID") --from-file=client_secret=<(printf %s "$TS_SECRET"); unset TS_ID TS_SECRET
```

### 4. Check

The Role is harmless on its own: nobody is in its group until the policy says
so. Then check, impersonating exactly what the proxy will send:

```bash
k() { kubectl --context hetzner --as=probe@example.com --as-group=bfv-asset-pushers "$@"; }
k -n bfv auth can-i --list                       # only get pods/bfv-files-0, pods/exec
k -n bfv exec bfv-files-0 -- ls /data            # works
k -n bfv get secrets                             # Forbidden
k -n bfv exec deploy/bfv-site -c nginx -- true   # Forbidden
k -n bf42-stats get pods                         # Forbidden
kubectl --context hetzner -n tailscale get pods  # operator Running
kubectl --context hetzner -n tailscale logs deploy/operator | grep -i -e proxy -e error
```

And in the Tailscale console the device `bfstats-k8s` appears, tagged
`tag:k8s-operator`.

### 5. Invite them (owner)

Users → Invite users, role **Member** (never Admin). Their address must match the
one in `group:bfv-pushers`. If device approval is on, approve their machine.

### 6. What they do

1. Install Tailscale, accept the invite, sign in.
2. Set up kubectl for the cluster and default it to `bfv`:
   ```bash
   tailscale configure kubeconfig bfstats-k8s
   ```
   ```bash
   kubectl config set-context --current --namespace=bfv
   ```
   `kubectl exec bfv-files-0 -- ls /data` should list the site's folders.
3. Push with [`bfv-push.sh`](bfv-push.sh) (rsync over `kubectl exec`):
   ```bash
   ./bfv-push.sh ./models/ models
   ```
   `-n` after the folder name is a dry run; `--delete` mirrors. It takes only the
   folders the site serves (`models maps textures glbs media replays`), skips
   symlinks, and makes every file readable by the site's nginx. Without rsync
   (plain Windows), `kubectl cp ./file bfv-files-0:/data/models/file` works
   through the same door.

The site serves new files straight from the volume; nothing restarts.
Cloudflare may hold an old copy of a changed file until its cache expires.

## Revoking

- **Right away:** take their address out of `group:bfv-pushers` in the policy.
  The proxy stops giving them the group, so they keep a tailnet login with no
  Kubernetes permissions and no reachable machines.
- **For good:** also remove them from Users.
- The cluster side needs no change for either.

## What it does not stop

- A shell in `bfv-files-0` can delete or replace anything under `/data`,
  `uploads/` (bfv's own replay uploads) included. RBAC cannot narrow exec to
  folders; the script's folder list is a convenience, not a boundary.
- They can fill bfv's disk (19.6G, 3.8G used). That disk also holds bfstats'
  BFV recordings folder; the API's free-space floor for BFV uploads (2 GiB / 10%)
  refuses new BFV recordings when it is low and nothing else is affected.
- The tailnet's admin console now decides who gets which Kubernetes group. Guard
  that account like the kubeconfig.

## Checked (2026-12-06)

- Cluster: k3s v1.34.3, one node; no Tailscale operator or CRDs yet; k3s
  helm-controller present (Traefik); only the default `system:*` bindings for
  `system:authenticated`, so an impersonated user starts with nothing.
- `bfv-files-0` runs as uid 1000 with rsync 3.3.0 and tar; `/data` holds
  glbs, maps (1.0G), media, models (1.7G), replays (69M), textures (1.0G),
  uploads (7.6M).
- `bfv-push.sh` from macOS's openrsync to the pod, `-n`: lists the new file,
  skips a symlink, writes nothing (checked on the pod after); runs from a path
  with a space; refuses `uploads`.
- `50-asset-pushers.yaml` and `operator.yaml` accepted by
  `kubectl apply --dry-run=server` (the LimitRange checked in another namespace,
  since `tailscale` does not exist yet). Nothing persisted.
- Docs used: Tailscale's API server proxy, its RBAC/grants page, the operator
  install page and the chart source (values, deployment, oauth secret and
  impersonation RBAC templates) at chart 1.106.4.

## Open

- [ ] Steps 1, 3 and 5: Tailscale console and the OAuth Secret (owner).
- [ ] Steps 2 and 4: applied and checked.
- [ ] First real push through the tailnet by them, then the operator's measured
      memory peak written into its limit.
