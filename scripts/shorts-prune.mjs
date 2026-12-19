// Apply retention to the games this sign-in may manage.
//   node scripts/shorts-prune.mjs [--game=bf1942|bfv] [--dry-run] [--to=https://bfstats.io]
import { requireShortsAuth } from './shorts-auth.mjs';

const args = process.argv.slice(2);
const TO = args.find(a => a.startsWith('--to='))?.slice('--to='.length) ?? 'https://bfstats.io';
const game = args.find(a => a.startsWith('--game='))?.slice('--game='.length);
if (game !== undefined && !['bf1942', 'bfv'].includes(game)) {
  console.error('Use --game=bf1942 or --game=bfv.');
  process.exit(2);
}
const auth = await requireShortsAuth('shorts-prune');

async function prune(dryRun) {
  const query = new URLSearchParams({ dryRun: String(dryRun) });
  if (game) query.set('game', game);
  const res = await fetch(`${TO}/stats/shorts/prune?${query}`, { method: 'POST', headers: auth });
  const body = await res.text();
  if (!res.ok) throw new Error(`prune ${res.status}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

// During rollout the old API ignores game=bf1942 and applies the age rule to both games.
// Preview first to confirm the budget policy is deployed before requesting any deletion.
const preview = await prune(true);
if (!preview.dryRun || !['all', 'bf1942', 'bfv'].includes(preview.scope) || (game && preview.scope !== game)) {
  console.error('The API has not enabled BF1942 budget retention yet.');
  process.exit(1);
}
const out = args.includes('--dry-run') ? preview : await prune(false);
if (out.bf1942) {
  const { beforeBytes, afterBytes, targetBytes } = out.bf1942;
  const gib = bytes => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  console.log(`BF1942 storage: ${gib(beforeBytes)} before, ${gib(afterBytes)} ${out.dryRun ? 'projected' : 'remaining'}, target ${gib(targetBytes)}`);
  if (afterBytes > targetBytes) console.warn(`BF1942 storage is still ${afterBytes - targetBytes} bytes over target.`);
}
const verb = out.dryRun ? 'would take down' : 'took down';
console.log(`${verb} ${out.pruned.length} Shorts${out.dryRun ? '' : `, swept ${out.partsSwept} stale upload parts`}`);
for (const s of out.pruned) console.log(`  ${s.slug} ${s.kind} ${Number(s.ageDays).toFixed(1)} days, ${s.views} views`);
