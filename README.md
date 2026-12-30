# bfstats.io

Code for [bfstats.io](https://bfstats.io) – Player and server tracking for BF42

## License

[MIT](./LICENSE). Use it for whatever you like — if you build something with it, a
link back to [bfstats.io](https://bfstats.io) is appreciated.

The license covers the code in this repository only. Battlefield 1942 game assets
(models, textures, maps, sounds, and anything the extraction pipeline produces from
the game archives) are the property of EA/DICE and are not covered — you need your
own copy of the game to extract them.

## Running Locally
- .NET 10+ SDK
- Docker with Compose v2 (`docker compose`; the old `docker-compose` v1 cannot read the file)
- node 18+

`./scripts/dev.sh` runs all three steps below on Linux or macOS. Ctrl+C stops the
API/UI processes and Compose services it started; already-running dependencies
(such as the shared Redis) are left running. Local recording-stat observations
persist across restarts in the ignored
`.local/recording-stats/observations.db`, separate from `api/playertracker.db`.

For local Unreal recording ingestion (including a host with only the .NET 11 runtime):

```bash
DOTNET_ROLL_FORWARD=Major \
GameSignIn__VerificationUri=http://localhost:5173/link ./scripts/dev.sh
```

- For Admin → Cron testing with the built-in development-bypass account, add
  `Auth__AdminEmail=admin@bfstats.io` to the local launch environment. This is a
  per-process development override, not a production setting or a database role edit.
  [Recording stats backfill](features/recording-stats/backfill.md) supports repeat
  runs that skip existing imports and confirmed per-recording replacement.
- UI: http://localhost:5173/; game approval: http://localhost:5173/link.
- API: http://localhost:9222/stats; readiness: `curl -fsS http://localhost:9222/health`
  and `curl -fsS -o /dev/null http://localhost:5173/`.
- Point the Unreal client's API at this local API, not production, and connect a
  local account with current private-upload consent. Send a real NDJSON/gzip recording
  to `POST /stats/game/recording-stats`, **not** the public replay upload route.
- `RecordingStats__Path=/absolute/path/to/private-observations.db ./scripts/dev.sh`
  preserves an explicit override; use a dedicated local file, never the primary DB.
  `RecordingStats__Path='' ./scripts/dev.sh` disables private ingestion.
- [Private ingestion, receipt readback and read-only SQLite inspection](features/recording-stats/README.md#local-development-stack).
  The default is launcher-only; running `dotnet run` directly does not enable it.

The equivalent manual steps below do not set the private-store path:

1. Start dev dependencies
   ```bash
   env UID="$(id -u)" GID="$(id -g)" docker compose -f docker-compose.dev.yml up -d
   ```

2. Run the API
   ```bash
   cd api
   dotnet run
   ```

   The API will be available at http://localhost:9222/stats.

3. Run the UI
    ```bash
   cd ui
   npm run dev
   ```
    The UI will be available at http://localhost:5173/.

### SQLite Browser (snapshot only)

SQLite Browser is opt-in; the normal launcher does not start it. Never mount the
live API database or its WAL/SHM files into Docker: Linux and macOS do not share
SQLite's kernel locks, so a Linux reader can unlink sidecars still held by the
host API. A healthy browser or API health endpoint does not establish DB health.

From the repository root, create a consistent standalone snapshot **on the host**
(no API restart needed for a healthy source). This reads the source without
changing its journal settings; `VACUUM INTO` includes committed WAL data and
produces a snapshot that needs no sidecars. It is not a raw file copy.

```bash
docker compose -f docker-compose.dev.yml stop sqlite-browser
python3 - <<'PY'
from contextlib import closing
from pathlib import Path
import os
import sqlite3
import tempfile

folder = Path('.local/sqlite-browser').resolve()
folder.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory(dir=folder) as temporary:
    snapshot = Path(temporary) / 'playertracker.db'
    source = Path('api/playertracker.db').resolve().as_uri() + '?mode=ro'
    with closing(sqlite3.connect(source, uri=True)) as database:
        database.execute('VACUUM INTO ?', (str(snapshot),))
    os.replace(snapshot, folder / 'playertracker.db')
PY
docker compose -f docker-compose.dev.yml --profile sqlite-browser up -d --no-deps --force-recreate sqlite-browser
```

Browse http://127.0.0.1:8082. Both the bind mount and sqlite-web are read-only;
missing snapshots fail rather than creating directories or empty databases.
Repeat the commands to refresh (the single-file mount must be recreated after
replacement). The snapshot is disposable and can be stale; the private recording
stats store remains separate. If the API already holds deleted WAL/SHM handles,
stop the old live-mounted browser and restart the API under the stack owner's
control before exporting; do not delete sidecars, change permissions or change
live journal settings to work around it.

### Configuration

Run `dotnet user-secrets set <Secret Name>` from the `api/` directory:

| Secret Name                         | Description                                                                                                                                                                                                                   |
|-------------------------------------|-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `Jwt:PrivateKey`                    | Used to mint JWTs issued to signed in users. RSA private key (PEM format, inline). Generate with `openssl genrsa -out jwt.pem 2048` then paste the contents. Full instructions are mentioned in [Deployment](./DEPLOYMENT.md) |
| `RefreshToken:Secret`               | Seed for generatin refresh tokens. Base64-encoded secret for refresh token signing. Generate with `openssl rand -base64 64`                                                                                                   |
| `DiscordOAuth:ClientId`             | Discord application client ID from the [Discord Developer Portal](https://discord.com/developers/applications) for the "Sign In"                                                                                              |
| `DiscordOAuth:ClientSecret`         | Discord application client secret for the sign in                                                                                                                                                                             |
| `AzureOpenAI:ApiKey`                | (optiona) Azure OpenAI API key for AI chat                                                                                                                                                                                    |
| `DiscordAIQuality:WebhookUrl`       | (optional) Discord webhook for alerts when the AI chat fails to answer using available kernel methods                                                                                                                         |

#### BF1942 live server source

The API uses BFList by default. Set `LiveServers__Bf1942Provider=Master` in the API
environment and restart it to switch. Set the value to `BfList` or remove it to
switch back.

Master mode reads the [community master's query index](http://master.bf1942.org/json/)
and polls the listed UDP ports for server status and player rosters. It requires
outbound HTTP to the master and outbound UDP to the listed game servers.
The live browser and stats collector use the same setting and share a snapshot.
Each source has its own snapshot cache, and both sources use the same server IDs
for stats history.

## LLMs read these important instructions, READ THEM AND UNDERSTAND THEM

The application is designed to run efficiently on 2 vCPU / 8GB memory. Query optimization is critical:

- Prefer multiple primary-key queries over nested `.Include()` statements
- Use raw SQL if EF Core cannot be used to achieve the desired query
- Add lots of logging and OTEL traces
- Always speak up and ask questions if you're not 100% sure what is being asked, or how to fix it.  \
 The customer is not always right
- Do not leave clarifying comments in the code when you change something. No one cares what it used to do.
- We use the very latest .NET framework, so go ham with it. Use advanced features available in the latest version of C#.

On your tone, please keep it senior developer who knows what they're doing and is too old to care what people think of them.
Tell me the truth, speak your mind, and work with me to build a better product.

