// Which spawn group a bot chooses: `dice::bf::ai::BotSpawner::findSuitableSpawnGroup(int team)` 0x0864b3e0, read 2026-12-08
// (ledger AI-200, SPAWN-27). Its caller, the six-argument overload 0x0864ac80 (which also chooses the kit), returns at once
// for a bot whose `AIPlayer::getSpawnGroup()` is already set (0x0864acaf) and otherwise reaches this roulette at 0x0864b30b;
// the branch that picks the group nearest a position instead (0x0864b256, its pointer `-0x1a4(%ebp)` is stored 0 at
// 0x0864addd and never written) is dead. Death clears the group (`BotManager::actionExecutePlan` 0x0849aa07, `SAI::
// handleDeadBot` 0x08631419), so each life draws again.
//
//  * The eligible groups are the side's, in the environment's list order (`IAIEnvironment` vt+0xbc), each passing
//    `BFEnvironment::isEligibleSpawnpoint` (vt+0xc4, 0x085e51d0). Each is put at the strategic area that holds its position
//    by gravity (`AIStrategicObjectManager::getClosestObject` 0x08646400 asks every area for `gravity(position, team)`,
//    vt+0x58, and keeps the greatest, the first of a tie, from a start of -1: `StrategicLayer.gravityArea`); a group with no
//    area is left out.
//  * Its weight is the area's attack temperature for the side (`AIStrategicArea` +0x9c[team], 0xa0 / 0xa4: the one the SAI
//    orders by), and its `empty` the empty vehicles the side knows in the area (`getKnownEmptyVehicles` 0x08641d90) less the
//    count the spawner already has earmarked for the group (vt+0x74 of the object vt+0x30 returned); an area whose vt+0x8
//    (`getType`) is not 0 counts none.
//  * `floor = 0.1 x the largest weight` (0x86b1ca0 = 0.1). A group's share is `max(0, w + 5 e floor) + floor`
//    (0x86c5288 = 5.0). The total is NOT the sum of the shares: it is `max(0, sum w + 5 (sum e) floor) + n floor`, so a
//    negative `empty` can leave the pick past the last share, and the walk ends on the last group.
//  * One draw: the pick is `total x R / 2^24` (0x86c4c10), R = ((seed >> 7) | 1) + 1 of the server's own LCG (0x87b3a90,
//    seed x M mod 2^31 - 1), so in (0, total]. The groups are walked in order, each share taken off the pick, and the first
//    that leaves it at or under 0 is chosen (the last if none does). The viewer takes R / 2^24 from its seeded stream as
//    `1 - random()`.
//
// Before this a bot i of the page's order (the teams alternate) took its side's flag `i mod n`, so a side that held 2 or
// 4 flags used half of them (Gazala's Axis all on one airfield) and a respawn drew a flag uniformly.

/**
 * Whether the viewer weighs a group by its area's live attack temperature (the retail rule above) or draws it uniformly.
 * Off. What decides it is the first lives: retail's are near even (Gazala's Axis 8 / 8 over areas of radius 40 and 200,
 * where the viewer's temperatures, the radius and a count of one per soldier, weigh 1 : 5), so the temperatures the
 * binary holds when a bot first spawns are not the viewer's, and they are not known (every object's `security x
 * basicTemp` in the area's box, the empty vehicles and the strategy's modifiers at that moment). Retail's later lives
 * cannot settle it either way from the survey: which flag a bot stands up on depends on which flags the side holds
 * and where its dead were, run by run (Omaha's Germans on the Garrison : the Fortified Positions came out 13 : 17, 5 : 17
 * and 4 : 14 with a uniform draw and 83 : 19 with the temperatures, in the same three rounds' worth of seeds). The
 * uniform draw is the model that fits what is measured; turn this on to try the retail weights (ledger AI-200, open).
 */
export const SPAWN_BY_TEMPERATURE = false;

export const SPAWN_EMPTY_WEIGHT = 5.0;
export const SPAWN_FLOOR = 0.1;

/**
 * The index in `choices` (`{ weight, empty }`, in the engine's list order) a draw `unit` (0 < unit <= 1) selects, or -1
 * for no choice.
 */
export function pickSpawnGroup(choices, unit) {
  const n = choices.length;
  if (!n) return -1;
  let sum = 0, empties = 0, largest = 0;
  for (const c of choices) {
    sum += c.weight;
    empties += c.empty ?? 0;
    if (c.weight > largest) largest = c.weight;
  }
  const floor = largest * SPAWN_FLOOR;
  const total = Math.max(0, sum + empties * SPAWN_EMPTY_WEIGHT * floor) + n * floor;
  let pick = total * unit;
  for (let i = 0; i < n; i++) {
    const c = choices[i];
    pick -= Math.max(0, c.weight + (c.empty ?? 0) * SPAWN_EMPTY_WEIGHT * floor) + floor;
    if (pick <= 0) return i;
  }
  return n - 1;
}

/**
 * The flag of `candidates` (the side's flags that offer the bot a point, in the world's order) a bot chooses, or null
 * with none. `weightOf(flag)` is the temperature of the area nearest the flag (`referee.groupWeight`); `random` the bots'
 * stream, drawn once.
 */
export function chooseSpawnFlag(candidates, weightOf, random = Math.random) {
  if (!candidates.length) return null;
  const choices = candidates.map(flag => ({ weight: weightOf ? weightOf(flag) : 1, empty: 0 }));
  const i = pickSpawnGroup(choices, 1 - random());
  return i < 0 ? null : candidates[i];
}
