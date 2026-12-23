# Combat stats from recordings

Open a shared BF1942 recording and look for **Weapon kills** below the recording details. The table starts with everyone in the file. Choose a recorded player to see that player's weapon kills. A kill with a missing weapon name appears under **Unknown weapon**. The table covers the selected file, even when the Watch button plays several recordings together. It includes bot kills recorded in the file.

## What the site counts

The upload inspector reads the structured score events used by the replay kill feed. BF42++, its server recorder and Unreal's gameplay recorder write these events as NDJSON. The inspector counts enemy kill events with distinct valid killer and victim IDs. It skips teamkills, suicides, historical state and score traffic during pregame or teardown. A recording that starts in play may start counting before a status arrives. A server file that contains several rounds contributes kills from each playing period.

Weapon buckets use the recorder's template names, matched case-insensitively within a file. Numeric template IDs can vary with a mod or build. For a missing name the inspector counts the kill in **Unknown weapon**. Per-player rows use the killer's recorded name at the event, from the roster or join events, with departures clearing their slots. Kills from unnamed slots still count in the overall table. The player selector groups by the recorded name and makes no account identity claim.

The recording detail endpoint, `GET /stats/recordings/{slug}`, returns `combatStats` with `weapons` and `players`. A file with structured score events and zero eligible kills has empty arrays. The value is null while an older file awaits inspection, or when a file has no usable structured score events. A tally that exceeds 256 weapon buckets or 4,096 player and weapon entries is withheld in full. Battlefield Vietnam recordings are outside this first pass. Unlisted recordings keep their link-only scope.

New BF1942 uploads write the summary during the existing validation pass. The background job reads older files sequentially in bounded batches, checks them against the row's original content hash, and writes each summary once. The detail request and feed read from SQLite. The migration adds one nullable column to `Recordings`. A SQL null is pending and a JSON null is a completed inspection without a tally.

## Unreal sync and medals

Replay tallies are useful immediately for browsing a file. Career totals and medals need authoritative match results. Give the match and its events stable IDs and attach authenticated player identities and game, mod and weapon identifiers. Keep offline, bot and multiplayer results distinguishable, and make uploads idempotent so clients sharing the same round cannot add extra kills. Count opponent pairs from the attributed kill events to support most killed and most killed by.

Some retail recordings already carry round-end per-player fired and hit totals. The replay viewer displays those separately from its estimates for incomplete coverage. The site can reuse the exported server tallies when both values cover the same weapon and round. [Replay accuracy sources](../replay-accuracy/README.md#where-the-numbers-come-from).

Accuracy needs the number of shots fired and a matching hit count from the same source and time span. Capture the weapon and shot identity when a shot is committed, then record whether it produced an eligible hit. Define how the metric handles pellets, splash and penetrating rounds before awarding anything based on it. Keep unavailable metrics empty where a recording only carries kills or partial fire telemetry. Evaluate versioned medal rules once per authoritative result, with the source match available for verification.

## Verification

The API tests cover uploads from the three recorder types, player ID reuse, missing names, unknown weapons, round transitions, empty and unsupported files, and historical backfill. The Bocage fixture in `tests/api/Recordings/Fixtures/rounds/bocage-a.ndjson.gz` yields 155 eligible kills, including 17 Thompson kills and 15 without a weapon name. The same inspector read two cached Unreal format 6 recordings. It counted 204 kills in one and 362 in the other, matching the eligible score rows in each file.
