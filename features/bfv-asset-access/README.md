# bfv asset access: one outside person pushes bfv.bfstats.io's assets over Tailscale

Status (2026-12-06): tailnet policy saved, the Role and the operator applied
and checked, the operator on the tailnet as `bfstats-k8s` with its API proxy
listening. Nobody invited yet. The old Tailscale annotations it found on five
Services were removed the same day; see "Found on install".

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
   `*.ts.net` certificate. A new tailnet starts with HTTPS off. While it is
   off, the client reaches the machine but the TLS handshake fails, and the
   operator logs `TLS handshake error ... your Tailscale account does not
   support getting TLS certs` for every attempt. Turning it on fixes this
   with no restart: the setting reaches the operator in its next netmap,
   and the first handshake after that takes a few seconds while the
   certificate is issued.
2. **Access controls**: the whole policy file below replaces the default one.
   The addresses are placeholders: put the invited person's Tailscale login in
   place of `pusher-y3omh@example.com` and the admin's in place of
   `admin-f6g6m@example.com`. It keeps the default `ssh` block as it was.

   ```jsonc
   {
   	"tagOwners": {
   		"tag:k8s-operator": [],
   		"tag:k8s":          ["tag:k8s-operator"],
   	},

   	"groups": {
   		"group:bfv-pushers": ["pusher-y3omh@example.com"],
   	},

   	"grants": [
   		// You (and any admin): your machines, the cluster's tags and each other.
   		// Not bfv's owner's machines, so their client never lists yours.
   		// A LAN behind a subnet router goes in dst too, e.g. "192.168.1.0/24".
   		{
   			"src": ["autogroup:owner", "autogroup:admin"],
   			"dst": ["autogroup:owner", "autogroup:admin", "tag:k8s-operator", "tag:k8s"],
   			"ip":  ["*"],
   		},
   		// Your exit nodes, as before.
   		{
   			"src": ["autogroup:owner", "autogroup:admin"],
   			"dst": ["autogroup:internet"],
   			"ip":  ["*"],
   		},

   		// bfv's site owner: the cluster's API proxy on 443 and nothing else,
   		// and inside it only the Kubernetes group bfv-asset-pushers.
   		{
   			"src": ["group:bfv-pushers"],
   			"dst": ["tag:k8s-operator"],
   			"ip":  ["tcp:443"],
   			"app": {
   				"tailscale.com/cap/kubernetes": [
   					{"impersonate": {"groups": ["bfv-asset-pushers"]}},
   				],
   			},
   		},
   	],

   	"ssh": [
   		{
   			"action": "check",
   			"src":    ["autogroup:member"],
   			"dst":    ["autogroup:self"],
   			"users":  ["autogroup:nonroot", "root"],
   		},
   	],

   	// The console refuses to save a policy that fails these.
   	"tests": [
   		{
   			"src":    "pusher-y3omh@example.com",
   			"accept": ["tag:k8s-operator:443"],
   			"deny":   ["tag:k8s-operator:22", "admin-f6g6m@example.com:22", "admin-f6g6m@example.com:443"],
   		},
   		{
   			"src":    "admin-f6g6m@example.com",
   			"accept": ["admin-f6g6m@example.com:22", "tag:k8s-operator:443"],
   		},
   	],
   }
   ```

   Why each part:
   - **The default allow-all grant has to go before anyone is invited.** A new
     tailnet's policy carries `{"src": ["*"], "dst": ["*"], "ip": ["*"]}`; with it
     a new member reaches every machine you own.
   - **Your grant names its destinations instead of `*`.** Tailscale lists a
     machine in a member's client when it may connect to them. With `"dst":
     ["*"]` your machines could reach theirs, so their `tailscale status` would
     list your machines' names and your login, though they could not connect to
     any of them. `autogroup:owner` and `autogroup:admin` are separate groups
     (Owner role, Admin role), so both are named.
   - **The old `*` also covered subnet routes and exit nodes.** Exit nodes keep
     working through `autogroup:internet`; a subnet route you use has to be
     added to your grant's `dst` by its range.
   - **No tagged machines lose anything.** Before this the policy defined no
     tags, so no machine carried one.
   - **The `ssh` block is the default and stays.** It only lets a member reach
     their own machines.
   - **Tests** take a user, group, tag or Tailscale IP as a destination, never a
     CIDR, autogroup or `*`. If the console will not evaluate a test for a user
     who has not joined yet, save without the first test and add it back once
     they have.

   Plan limits (Personal): up to 6 users and 3 ACL groups. This uses one of each.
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
k() { kubectl --context hetzner --as=pusher-y3omh@example.com --as-group=bfv-asset-pushers "$@"; }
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

Members cannot open the admin console, and with the policy above their client
lists only `bfstats-k8s`. What they do see is the tailnet's name when they join,
which for a personal tailnet is the login it was made with. Use a tailnet whose
login you are happy for them to see (see "Moving the operator").

### 6. What they do

The short version to hand over is [PUSHING.md](PUSHING.md).

1. Install Tailscale, accept the invite, sign in.
2. Set up kubectl for the cluster and default it to `bfv`:
   ```bash
   tailscale configure kubeconfig bfstats-k8s
   ```
   ```bash
   kubectl config set-context --current --namespace=bfv
   ```
   `kubectl exec bfv-files-0 -- ls /data` should list the site's folders.

   This is needed even with kubectl already set up: it adds an entry for the
   proxy, `https://bfstats-k8s.<tailnet>.ts.net`, to the existing kubeconfig,
   with no credentials (the proxy knows them by their Tailscale login), and
   makes it the current context. `kubectl config get-contexts` lists it beside
   their other clusters and `kubectl config use-context` switches back. The
   script takes the context by name without switching:
   `BFV_CONTEXT=<that context> ./bfv-push.sh ./models/ models`. On a Mac where
   `tailscale` is not on the PATH, the app's own binary takes the same arguments:
   `/Applications/Tailscale.app/Contents/MacOS/Tailscale configure kubeconfig bfstats-k8s`.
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
- Applied 2026-12-06. Impersonating the proxy's headers
  (`--as=pusher-y3omh@example.com --as-group=bfv-asset-pushers`): `can-i --list` in
  `bfv` gives only `get pods/bfv-files-0` and `create, get pods/exec` on it;
  exec into `bfv-files-0` works and `bfv-push.sh -n` runs through it; listing
  pods or secrets, getting the site pod, exec into it, deleting `bfv-files-0`,
  its logs and any pod in `bf42-stats` are all Forbidden. The same login
  without the group cannot even get the pod.
- The chart installed in 9 s (helm Job in `kube-system`), with its CRDs, the
  `tailscale-auth-proxy` ClusterRole (impersonate users and groups) bound to the
  operator, no ingress class, and the deployment as written: image
  `tailscale/k8s-operator:v1.106.4`, 10m/48Mi requests, 300m/160Mi limits,
  `GOMEMLIMIT=128MiB`, `APISERVER_PROXY=true`, hostname `bfstats-k8s`, no
  privilege escalation, all capabilities dropped, RuntimeDefault seccomp. Its
  pod sits in ContainerCreating on `secret "operator-oauth" not found`.
- Docs used: Tailscale's API server proxy, its RBAC/grants page, the operator
  install page and the chart source (values, deployment, oauth secret and
  impersonation RBAC templates) at chart 1.106.4.

## Found on install: the old Tailscale annotations

The repo's first commit (`5006c08ca`) annotated five Services for a Tailscale
operator that has not run here since; the annotations sat dormant until this
operator started (2026-12-06 23:45 UTC) and acted on them:

| Service | Annotation | In the repo |
|---|---|---|
| `bf42-stats/bf42-stats-service` (the API) | `expose`, hostname `bf42-stats-service` | `deploy/app/deployment.yaml` |
| `bf42-stats/sqlite-browser-service` | `expose`, hostname `sqlite-browser-hetzner` | `deploy/app/deployment.yaml` |
| `bf42-stats/filebrowser-service` | `expose`, hostname `filebrowser-hetzner` | `deploy/app/filebrowser-deployment.yaml` |
| `seq/seq-service` | `expose`, hostname `seq-hetzner` | `deploy/app/seq-deployment.yaml` |
| `bf42-stats/seq-k3s` (egress) | `tailnet-ip: 100.87.24.27` | `deploy/app/seq-external-service.yaml` |

What the operator did: one proxy StatefulSet, Service and config Secret each
in `tailscale`, a pre-authorised `tag:k8s` auth key minted into each config,
`tailscale.com/finalizer` on all five Services, and `seq-k3s`'s `externalName`
rewritten to `ts-seq-k3s-2tqhn.tailscale.svc.cluster.local`. Every proxy pod
is refused by the namespace's baseline pod security (they need privileged
containers), so **nothing is exposed** and no proxy device joined the tailnet.
Nothing reads `seq-k3s`: the API and notifications log to `seq-service.seq`.
Even running, the proxies would carry `tag:k8s`, which the policy opens to the
owner and admins only.

**Removed 2026-12-06, on the owner's word.** The four `expose`/`hostname`
annotations came off the live Services and out of the repo, and `seq-k3s` was
deleted (its file `deploy/app/seq-external-service.yaml` too). The operator
logged "unexposed Service from tailnet" five times and deleted its five
StatefulSets, Services and key Secrets and the finalizers (two write conflicts
on the way, retried). Checked after: no `tailscale.com/*` annotation left on any
of them, the API, filebrowser and Seq Services keep their ports and ready
endpoints (`sqlite-browser` is scaled to 0, as before), bfstats.io and
bfv.bfstats.io answer 200, and `tailscale` holds only the operator. The five
`tag:k8s` auth keys were never used; any still listed under Keys in the
console can be revoked there.

## Operator, measured

- Running 2026-12-06 as `bfstats-k8s.<tailnet>.ts.net`,
  `API server proxy in auth mode is listening on :443`, registered tagged (its
  login is its own node name), 19-23Mi and 2-3m CPU after start, no restarts,
  no errors.
- It runs as root inside its container (tsnet keeps its files under
  `/root/.config`), with no capabilities, no privilege escalation and the
  RuntimeDefault seccomp profile; hence the namespace's `restricted` warning.
- **Which tailnet.** It first joined a tailnet whose name was a login the
  owner did not want members to see, and was moved the same day to one made for
  this (same policy). Nobody had been invited to the first.

## Moving the operator to another tailnet

The operator keeps its tailnet identity in the Secret `operator` (namespace
`tailscale`), which it creates itself; new OAuth credentials alone change
nothing, because it signs back in with the saved identity. To move it:

1. In the new tailnet: the policy's `tagOwners` and grants (step 1.2), MagicDNS
   and HTTPS certificates (off by default in a new tailnet; see step 1.1), and
   an OAuth client as in step 1.3.
2. Overwrite the credentials (prompts without echo):
   ```bash
   printf 'client id: '; read -rs TS_ID; echo; printf 'client secret: '; read -rs TS_SECRET; echo; kubectl --context hetzner -n tailscale create secret generic operator-oauth --from-file=client_id=<(printf %s "$TS_ID") --from-file=client_secret=<(printf %s "$TS_SECRET") --dry-run=client -o yaml | kubectl --context hetzner apply -f -; unset TS_ID TS_SECRET
   ```
3. Drop the old identity and restart; it signs in fresh and writes a new one:
   ```bash
   kubectl --context hetzner -n tailscale delete secret operator
   ```
   ```bash
   kubectl --context hetzner -n tailscale rollout restart deployment/operator
   ```
4. In the old tailnet: remove the `bfstats-k8s` machine, delete the old OAuth
   client and revoke any `tag:k8s` keys left.

The hostname stays `bfstats-k8s`, so `tailscale configure kubeconfig
bfstats-k8s` works the same for anyone in the new tailnet.

## Open

- [x] Step 1.2: tailnet policy saved (owner, 2026-12-06).
- [x] Step 2 and the Role half of step 4: applied and checked (2026-12-06).
- [x] Steps 1.1, 1.3 and 3: HTTPS certificates, the OAuth client and the
      `operator-oauth` Secret (owner); operator restarted, Running, on the tailnet.
- [x] The old annotations: removed, live and in the repo (2026-12-06).
- [x] Moved to a tailnet made for this (2026-12-06): new OAuth client and
      Secret, old identity dropped, operator signed in to the new tailnet.
- [ ] HTTPS certificates in the new tailnet (owner). The invited person's
      first try reached the proxy, but every handshake failed because the
      setting is off there (2026-12-06).
- [ ] The first tailnet: remove `bfstats-k8s`, delete the OAuth client,
      revoke leftover `tag:k8s` keys (owner).
- [x] Step 5: invited (2026-12-06).
- [ ] First real push through the tailnet by them, then the operator's measured
      memory peak written into its limit.
