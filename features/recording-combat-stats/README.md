# Combat stats from recordings

The recording pipeline collects weapon kill counts while processing shared BF1942 recordings. It stores one summary per file for future stats work. The summaries are internal.

## What the site counts

The upload inspector reads the structured score events used by the replay kill feed. BF42++, its server recorder and Unreal's gameplay recorder write these events as NDJSON. The inspector counts enemy kill events with distinct valid killer and victim IDs. It skips teamkills, suicides, historical state and score traffic during pregame or teardown. A recording that starts in play may start counting before a status arrives. A server file that contains several rounds contributes kills from each playing period.

Weapon buckets use the recorder's template names, matched case-insensitively within a file. Numeric template IDs can vary with a mod or build. For a missing name the inspector counts it in the unknown weapon bucket. Per-player rows use the killer's recorded name at the event, from the roster or join events, with departures clearing their slots. Kills from unnamed slots still count in the overall table. The summary groups by the recorded name. Account identity is needed for career totals.

The internal summary has weapon totals and per-player weapon totals. A file with structured score events and zero eligible kills has empty arrays. A tally that exceeds 256 weapon buckets or 4,096 player and weapon entries is withheld in full. Battlefield Vietnam recordings are outside this first pass.

New BF1942 uploads write the summary during the existing validation pass. The background job reads older files sequentially in bounded batches, checks them against the row's original content hash, and writes each summary once. The migration adds one nullable column to `Recordings`. A SQL null is pending and a JSON null is a completed inspection without a tally.

## Unreal sync and medals

Career totals and medals need authoritative match results. Give the match and its events stable IDs and attach authenticated player identities and game, mod and weapon identifiers. Keep offline, bot and multiplayer results distinguishable, and make uploads idempotent so clients sharing the same round cannot add extra kills. Count opponent pairs from the attributed kill events to support most killed and most killed by.

Some retail recordings already carry round-end per-player fired and hit totals. The replay viewer displays those separately from its estimates for incomplete coverage. The site can reuse the exported server tallies when both values cover the same weapon and round. [Replay accuracy sources](../replay-accuracy/README.md#where-the-numbers-come-from).

Accuracy needs the number of shots fired and a matching hit count from the same source and time span. Capture the weapon and shot identity when a shot is committed, then record whether it produced an eligible hit. Define how the metric handles pellets, splash and penetrating rounds before awarding anything based on it. Keep unavailable metrics empty where a recording only carries kills or partial fire telemetry. Evaluate versioned medal rules once per authoritative result, with the source match available for verification.

## Verification

The API tests cover uploads from the three recorder types, player ID reuse, missing names, unknown weapons, round transitions, empty and unsupported files, historical backfill, and the public recording response contract. The Bocage fixture in `tests/api/Recordings/Fixtures/rounds/bocage-a.ndjson.gz` yields 155 eligible kills, including 17 Thompson kills and 15 without a weapon name. The same inspector read two cached Unreal format 6 recordings. It counted 204 kills in one and 362 in the other, matching the eligible score rows in each file.
