// `viewer/recordings-api.js` and the REPLAY feed's links under node (see
// `test_recordings_api.py`): which `?replay=` is a shared recording and on
// which API, the times in a comment, and the addresses the feed hands out.
// The feed's pages, the upload and the replay's comments need a page and an
// API and are checked in one (features/replay-feed, "Verification").

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { installModuleHooks, viewerDir } from '../sim/env.mjs';

const viewer = viewerDir();
installModuleHooks(viewer);
globalThis.location = new URL('https://play.bfstats.io/play/index.html?tab=replay');
const imp = name => import(pathToFileURL(path.join(viewer, name)).href);
const [api, feed, { parseRecording }, { recorderName }] = await Promise.all([
  imp('recordings-api.js'), imp('play/recordings-feed.js'), imp('replay-recording.js'), imp('replay-chapters.js'),
]);

const page = new URL('https://play.bfstats.io/map.html');
const local = new URL('http://localhost:5273/map.html');
const results = {};

results.shared = {
  sameOrigin: api.sharedRecordingOf('/stats/recordings/abcdefghjk.ndjson', page.origin),
  absoluteSame: api.sharedRecordingOf('https://play.bfstats.io/stats/recordings/abcdefghjk.ndjson', page.origin),
  localApi: api.sharedRecordingOf('http://localhost:9222/stats/recordings/abcdefghjk.ndjson', local.origin),
  withQuery: api.sharedRecordingOf('/stats/recordings/abcdefghjk.ndjson?x=1', page.origin),
  file: api.sharedRecordingOf('replays/replay_20260927-203459.ndjson', page.origin),
  held: api.sharedRecordingOf('local:replay_20260927-203459', page.origin),
  shortSlug: api.sharedRecordingOf('/stats/recordings/abc.ndjson', page.origin),
  serverLog: api.sharedRecordingOf('/stats/recordings/abcdefghjk.xml', page.origin),
};

results.modes = {
  same: api.apiMode('', page),
  sameExplicit: api.apiMode('https://play.bfstats.io', page),
  local: api.apiMode('http://localhost:9222', local),
  remote: api.apiMode('https://bfstats.io', local),
};

results.runs = api.commentRuns('0:21 get rekt, then 12:40 and 1:02:03 or 12:3 and 20:61', 900);
results.runsPastEnd = api.commentRuns('at 59:00 then 0:30', 600);
results.query = api.readableQuery([['mod', 'bf1942'], ['map', 'midway'], ['replay', 'http://localhost:9222/stats/recordings/abcdefghjk.ndjson'], ['serverlog', null], ['t', 21], ['name', 'a b&c']]);
results.clock = [0, 59.9, 883.029, 3723, -5].map(api.clock);
results.count = [[0, 'view'], [1, 'view'], [2, 'view'], [1234, 'view'], [12500, 'view'], [1e6, 'view'], [3, 'comment']].map(([n, w]) => api.count(n, w));
const now = Date.parse('2026-09-28T12:00:00Z');
results.ago = ['2026-09-28T11:59:58Z', '2026-09-28T11:59:00Z', '2026-09-28T10:00:00Z', '2026-09-25T12:00:00Z', '2026-07-01T00:00:00Z', 'nonsense']
  .map(t => api.ago(t, now));
results.size = [0, 512 * 1024 ** 2, 1.5 * 1024 ** 3, 20 * 1024 ** 3].map(api.size);
// A player's page on bfstats.io, by the name the site has them under: raw,
// escaped for the path (the clan tag's bullets, a slash).
results.playerHref = ['skandia', '=\u2022NDR\u2022=Lapu', 'a/b?c#d'].map(api.playerHref);
results.signIn = {
  play: api.signInHref('https://play.bfstats.io/play/?tab=replay&rec=abcdefghjk', page),
  local: api.signInHref('http://localhost:5273/play/', local),
};

const recording = {
  mod: 'bf1942', level: 'midway', recordingUrl: '/stats/recordings/abcdefghjk.ndjson',
  serverLogUrl: '/stats/recordings/abcdefghjk.xml',
};
results.watch = {
  plain: feed.watchHref(recording, { root: '../' }),
  at: feed.watchHref({ ...recording, serverLogUrl: null }, { root: '../', at: 21.7 }),
  localApi: feed.watchHref(recording, { root: '../', fileUrl: p => `http://localhost:9222${p}` }),
};

// A recording's short link: replay.bfstats.io/<slug>, which the API answers;
// none for a recording on this PC's own API.
results.short = {
  play: api.shortHref('abcdefghjk', { base: '' }, page),
  at: api.shortHref('abcdefghjk', { base: '', at: 95.8 }, page),
  liveFromHere: api.shortHref('abcdefghjk', { base: 'https://bfstats.io' }, local),
  localApi: api.shortHref('abcdefghjk', { base: 'http://localhost:9222' }, local),
  sameOnThisPc: api.shortHref('abcdefghjk', { base: '' }, local),
  // A Short's share link, whose page Discord unfurls into the video.
  share: api.shortShareHref('shortslug1', { base: '' }, page),
  shareLocalApi: api.shortShareHref('shortslug1', { base: 'http://localhost:9222' }, local),
};

// Whom a shared recording goes up under: the recording player as the file
// names him, the same cases api/Recordings/RecordingInspector's tests read.
const lines = (...records) => records.map(r => JSON.stringify(r)).join('\n');
const recorded = text => recorderName(parseRecording(text));
const fixture = name => fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'fixtures', name), 'utf8');
results.recorder = {
  v2Lab: recorded(fixture('replay_20260915-210619.ndjson')),
  v3Lab: recorded(fixture('replay_20260915-213110.ndjson')),
  roster: recorded(lines(
    { k: 'h', v: 5 },
    { k: 'roster', t: 0, p: [[0, 2, 0, 'Rut', 0], [8, 2, 0, 'skandia', 1], [3, 1, 1, 'Bot', 0]] },
    { k: 'end', t: 60 })),
  ownShots: recorded(lines(
    { k: 'h', v: 5 },
    { k: 'e', t: 1, e: 'createPlayer', pid: 23, name: 'Leaver', team: 1, ai: 0 },
    { k: 'e', t: 2, e: 'createPlayer', pid: 4, name: 'Darko', team: 2, ai: 0 },
    { k: 'e', t: 9, e: 'destroyPlayer', pid: 23 },
    { k: 'e', t: 16.5, e: 'createPlayer', pid: 23, name: 'skandia', team: 1, ai: 0 },
    { k: 'f', t: 18.1, id: 6424, pid: 4, w: 'MG42' },
    { k: 'f', t: 19.2, id: 6425, pid: 23, w: 'Thompson', local: 1 },
    { k: 'end', t: 60 })),
  v3Trigger: recorded(lines(
    { k: 'h', v: 3 },
    { k: 'e', t: 1, e: 'createPlayer', pid: 0, name: 'skandia', team: 1, ai: 0 },
    { k: 'e', t: 1.1, e: 'createPlayer', pid: 1, name: 'Darko', team: 2, ai: 0 },
    { k: 'e', t: 21.2, e: 'fire', pid: 0, kind: 2, weapon: 'USMarineSoldier' },
    { k: 'end', t: 60 })),
  chat: recorded(lines(
    { k: 'h', v: 5 },
    { k: 'e', t: 0, e: 'createPlayer', pid: 13, name: 'Kerem', ai: 0, ago: 3 },
    { k: 'chat', t: 1.7, pid: 13, team: 2, text: 'Kerem: teams' },
    { k: 'f', t: 5, id: 80, pid: 18, w: 'K98', local: 1 },
    { k: 'chat', t: 347.2, pid: 18, team: 2, text: 'skandia: gf' },
    { k: 'end', t: 400 })),
  severalHumans: recorded(lines(
    { k: 'h', v: 2 },
    { k: 'e', t: 1, e: 'createPlayer', pid: 1, name: 'Darko', ai: 0 },
    { k: 'e', t: 5.7, e: 'createPlayer', pid: 0, name: 'skandia', ai: 0 },
    { k: 'end', t: 60 })),
  nobody: recorded(lines({ k: 'h', v: 5 }, { k: 'o', t: 0, id: 1 }, { k: 'end', t: 60 })),
};

// The feed narrowed to a server and an uploader: the API's queries, and the
// page's own address.
const asked = [];
globalThis.fetch = async url => {
  asked.push(String(url));
  return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
};
const client = api.createRecordingsApi({ base: 'https://bfstats.io', mode: 'remote' });
await client.list({ sort: 'views', page: 2, pageSize: 24, server: 'MoonGamers.com | Est. 2004', uploader: '' });
await client.list();
await client.filters({ server: '', uploader: 'a b&c' });
await client.filters();
await client.list({ source: 'server' });
await client.filters({ source: 'client' });
results.filtered = {
  asked: [...asked],
  href: feed.feedHref({ server: 'MoonGamers.com | Est. 2004', uploader: 'Rut' }),
  hrefAll: feed.feedHref({ server: '', uploader: '' }),
  of: feed.feedFilterOf(new URLSearchParams('tab=replay&server=+Moon%20Gamers+&uploader=')),
  ofNone: feed.feedFilterOf(new URLSearchParams('tab=replay&rec=abcdefghjk')),
  // features/recording-source: server or player recordings.
  hrefSource: feed.feedHref({ server: '', uploader: '', source: 'server' }),
  ofSource: ['server', 'Player', 'client', 'nonsense', ''].map(v => feed.feedFilterOf(new URLSearchParams(`tab=replay&source=${v}`)).source),
  unreal: [
    { slug: 'cdyr73p5ku' }, { slug: '7arrwz3xjp' }, { slug: '7arrwz3xjp', engine: null },
    { slug: 'other', engine: 'unreal' }, { slug: 'other', title: 'Unreal Engine 5' },
  ].map(r => feed.isUnrealRecording({ source: 'client', ...r })),
  hasServer: [
    feed.cardHasServer({ source: 'server' }),
    feed.cardHasServer({ source: 'client' }),
    feed.cardHasServer({ source: 'client', round: [{ source: 'client' }, { source: 'server' }] }),
    feed.cardHasServer({ source: null, round: null }),
    feed.cardHasServer(null),
  ],
};

// A round several players shared (features/replay-feed, "Rounds"): watched
// merged, one `replay` per recording, the one asked about first; its comments
// moved onto the merged clock, and one written there put on the recording
// whose stretch holds its moment, in that recording's clock.
const lead = { slug: 'bbbbbbbbbb', mod: 'bf1942', level: 'bocage', recordingUrl: '/stats/recordings/bbbbbbbbbb.ndjson', serverLogUrl: null };
const round = [
  { slug: 'aaaaaaaaaa', recordingUrl: '/stats/recordings/aaaaaaaaaa.ndjson', serverLogUrl: '/stats/recordings/aaaaaaaaaa.xml' },
  { ...lead },
  { slug: 'cccccccccc', recordingUrl: '/stats/recordings/cccccccccc.ndjson', serverLogUrl: null },
];
// The merged header's sources for [lead, a, c], as replay-merge.js writes them:
// the lead began 60 s into a's recording, whose clock ran 40 ppm slow.
const sources = [
  { offset: 60, drift: 0, duration: 476 },
  { offset: 0, drift: -4e-5, duration: 506 },
  { offset: 400, drift: 0, duration: 300 },
];
const clockA = api.sourceClock(sources[1]);
results.round = {
  urls: api.replayUrlsOf(new URLSearchParams('mod=bf1942&replay=/stats/recordings/bbbbbbbbbb.ndjson&replay=/stats/recordings/aaaaaaaaaa.ndjson&t=5')),
  one: api.replayUrlsOf(new URLSearchParams('replay=/stats/recordings/bbbbbbbbbb.ndjson')),
  watch: feed.watchRoundHref(lead, round, { root: '../' }),
  watchLocal: feed.watchRoundHref(round[0], round, { root: '../', fileUrl: p => `http://localhost:9222${p}` }),
  roundOf: [feed.roundOf({ round }), feed.roundOf({ round: [lead] }), feed.roundOf({})].map(r => (r ? r.length : null)),
  toRound: Number(clockA.toRound(500).toFixed(3)),
  back: Number(clockA.fromRound(clockA.toRound(123.4)).toFixed(6)),
  // The lead's own `0:21` is 1:21 of the round.
  runs: api.roundRuns('0:21 get rekt, 12:40 past its end', sources[0], 476),
  targets: [
    'no time at all',
    '1:21 in the lead',
    '0:30 before the lead began',
    '9:50 and 10:10 after the lead ended',
    '11:40 in the third only',
    '59:00 in none',
  ].map(text => api.commentTarget(text, sources)),
};

// A round as one card, and the replay's switch between its recordings merged
// and each alone, at the moment on screen (features/replay-feed, "Rounds").
// The API's offsets: a at 0, the lead 60 s in, c 400 s in; d's place unmeasured
// (an admin's link with nothing to measure it by).
const onRound = [
  { slug: 'aaaaaaaaaa', roundOffsetSeconds: 0, durationSeconds: 506 },
  { slug: 'bbbbbbbbbb', roundOffsetSeconds: 60, durationSeconds: 476 },
  { slug: 'cccccccccc', roundOffsetSeconds: 400, durationSeconds: 300 },
  { slug: 'dddddddddd', roundOffsetSeconds: null, durationSeconds: 90 },
];
const mergedPage = { slugs: ['bbbbbbbbbb', 'aaaaaaaaaa', 'cccccccccc'], sources };
const alone = slug => ({ slugs: [slug], sources: null });
const moment = (playing, to, t) => {
  const at = api.roundMoment(onRound, playing, to, t);
  return at === null ? null : Number(at.toFixed(3));
};
results.switch = {
  fromMerged: ['merged', 'aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc', 'dddddddddd'].map(to => moment(mergedPage, to, 100)),
  fromLead: ['merged', 'aaaaaaaaaa', 'bbbbbbbbbb', 'cccccccccc', 'dddddddddd'].map(to => moment(alone('bbbbbbbbbb'), to, 40)),
  pastEnds: ['bbbbbbbbbb', 'cccccccccc'].map(to => moment(alone('aaaaaaaaaa'), to, 600)),
  fromUnplaced: ['merged', 'aaaaaaaaaa', 'dddddddddd'].map(to => moment(alone('dddddddddd'), to, 50)),
  count: [[4, 6], [3, 3], [1, 2], [0, 0]].map(([cards, recordings]) => api.feedCount(cards, recordings)),
  card: [
    feed.roundCardOf({ round, roundCard: { recordings: 3 } })?.members.length ?? null,
    feed.roundCardOf({ round }),
    feed.roundCardOf({ round: [lead], roundCard: { recordings: 1 } }),
  ],
};

// What a viewer may change on a card, as the API says of each recording
// (`canManage`: its uploader, or an admin), and the title a share offers.
const slugsOf = list => list.map(r => r.slug);
const members = [
  { slug: 'aaaaaaaaaa', canManage: true },
  { slug: 'bbbbbbbbbb', canManage: false },
  { slug: 'cccccccccc', canManage: true },
];
results.managed = {
  own: slugsOf(feed.managedOf({ slug: 'aaaaaaaaaa', canManage: true })),
  others: slugsOf(feed.managedOf({ slug: 'aaaaaaaaaa', canManage: false })),
  unsaid: slugsOf(feed.managedOf({ slug: 'aaaaaaaaaa' })),
  // A round's card is its lead's (b here, not the viewer's), the others its members.
  round: slugsOf(feed.managedOf({ slug: 'bbbbbbbbbb', canManage: false, round: members, roundCard: { recordings: 3 } })),
  roundNone: slugsOf(feed.managedOf({ slug: 'bbbbbbbbbb', canManage: false, round: [members[1], { slug: 'dddddddddd' }], roundCard: { recordings: 2 } })),
  nothing: slugsOf(feed.managedOf(null)),
};
results.defaultTitle = [
  feed.defaultTitle('Battle of Midway', 'MoonGamers.com | Est. 2004'),
  feed.defaultTitle('Bocage', ''),
  feed.defaultTitle('', 'bfstats-lab'),
  feed.defaultTitle('', ''),
];

// The Shorts (features/replay-shorts): a card's badge, its line of views and
// age, the kill said with its names decoded, and Watch the round at the kill.
const shorts = await imp('play/replay-shorts.js');
const aShort = {
  slug: 'shortslug1', recordingSlug: 'abcdefghjk', killTime: 412.8, kind: 'tank-to-tank', title: 'Tiger at the ford',
  killer: '\u00c8\u00e2\u00e0\u00ed', victim: '=NDR=Lapu', weapon: 'Tiger cannon', distance: 192.4, views: 1234,
  createdAt: '2026-09-25T12:00:00Z',
};
results.shorts = {
  kinds: ['air-to-air', 'tank-to-air', 'ground-to-air', 'tank-to-tank', 'long-shot', 'own-goal', 'spawn-death', 'other', undefined].map(shorts.shortKindLabel),
  distance: [192.4, 0, null, 'x', 1500].map(shorts.shortDistance),
  meta: [shorts.shortMeta(aShort, now), shorts.shortMeta({ views: 1, createdAt: '2026-09-28T11:00:00Z' }, now), shorts.shortMeta({}, now)],
  line: shorts.shortLine(aShort),
  lineNoWeapon: shorts.shortLine({ killer: 'a', victim: 'b', killerVehicle: 'Spitfire', distance: 0 }),
  takeDown: [
    [{ creatorName: 'skandia' }, { names: ['skandia'], isAdmin: false }],
    [{ creatorName: 'skandia' }, { names: ['Rut'], isAdmin: false }],
    [{ creatorName: null }, { names: ['skandia'], isAdmin: false }],
    [{ creatorName: null }, { names: [], isAdmin: true }],
    [{ creatorName: 'skandia' }, null],
    [null, { names: [], isAdmin: true }],
  ].map(([s, v]) => shorts.mayTakeDown(s, v)),
  at: [412.8, 3, 0, null].map(shorts.shortWatchAt),
  watch: shorts.shortWatchHref(aShort, recording, { root: '../' }),
  watchEarly: shorts.shortWatchHref({ ...aShort, killTime: 2 }, { ...recording, serverLogUrl: null }, { root: '../' }),
  watchLocal: shorts.shortWatchHref(aShort, recording, { root: '../', fileUrl: p => `http://localhost:9222${p}` }),
  address: shorts.shortAddress('https://play.bfstats.io/play/index.html?tab=replay', 'shortslug1'),
  addressAgain: shorts.shortAddress('https://play.bfstats.io/play/index.html?tab=replay&short=other', 'shortslug1'),
  addressClosed: shorts.shortAddress('https://play.bfstats.io/play/index.html?tab=replay&short=shortslug1', null),
  filters: shorts.SHORT_FILTERS.map(f => [f.id, f.kinds?.join(',') ?? null, f.plate]),
  filterOf: ['vehicle', 'nonsense', null].map(id => shorts.shortFilter(id).id),
  // An action roll (features/replay-shorts, "Rolls in the strip"): 16:9, 4K or HD.
  roll: (() => {
    const roll = { kind: 'roll', landscape: true, videoUrl: '/r/4k.mp4', hdVideoUrl: '/r/hd.mp4', killTime: 312.4, lengthSeconds: 72.6 };
    const old = { ...roll, hdVideoUrl: null };
    return {
      landscape: [roll, { kind: 'tank-to-tank', landscape: false }, { landscape: true }, null].map(shorts.isLandscape),
      label: shorts.shortKindLabel('roll'),
      recap: [shorts.isLandscape({ kind: 'recap' }), shorts.shortKindLabel('recap')],
      length: [72.6, 90, 0, null].map(shorts.shortLength),
      quality: [
        shorts.rollQuality(roll, { screenWidth: 1440, pixelRatio: 2 }),
        shorts.rollQuality(roll, { screenWidth: 1440, pixelRatio: 1 }),
        shorts.rollQuality(roll, { screenWidth: 390, pixelRatio: 3 }),
        shorts.rollQuality(roll, { screenWidth: 3840, pixelRatio: 1, saveData: true }),
        shorts.rollQuality(old, { screenWidth: 390, pixelRatio: 1 }),
        shorts.rollQuality(aShort, { screenWidth: 390, pixelRatio: 1 }),
      ],
      source: [shorts.shortSource(roll, 'hd'), shorts.shortSource(roll, '4k'), shorts.shortSource(old, 'hd'), shorts.shortSource(aShort, null)],
      watchAt: [shorts.shortWatchTime(roll), shorts.shortWatchTime(aShort)],
    };
  })(),
  filterAddress: [
    shorts.shortsFilterAddress('https://play.bfstats.io/play/index.html?tab=replay', { filter: 'air' }),
    shorts.shortsFilterAddress('https://play.bfstats.io/play/index.html?tab=replay&shorts=air', { filter: 'streak', player: 'Jo & Ann' }),
    shorts.shortsFilterAddress('https://play.bfstats.io/play/index.html?tab=replay&shorts=air&shortsBy=x', { filter: 'all', player: null }),
  ],
  filterAsked: [
    'https://play.bfstats.io/play/?tab=replay&shorts=air',
    'https://play.bfstats.io/play/?tab=replay&shorts=nonsense&shortsBy=Jo%20%26%20Ann',
    'https://play.bfstats.io/play/?tab=replay',
  ].map(h => shorts.shortsFilterOf(h)),
  asked: await (async () => {
    const before = asked.length;
    await client.shorts({ kind: 'air-to-air' });
    await client.shorts();
    await client.shorts({ player: 'Rut & co', kind: 'tank-to-tank' });
    await client.shortPlayers();
    return asked.splice(before);
  })(),
};

// Reactions and comments on a Short (play/short-social.js): the Comments
// button's word, whom a comment goes up as, and what the client asks for.
const social = await imp('play/short-social.js');
results.shortSocial = {
  labels: [0, 1, 12, null, '3', 2.7].map(social.commentsLabel),
  names: [
    social.postingName(['skandia', 'Rut'], { preferred: 'rut' }),
    social.postingName(['skandia', 'Rut'], { preferred: 'gone', playing: 'RUT' }),
    social.postingName(['skandia', 'Rut'], {}),
    social.postingName([], { preferred: 'skandia' }),
    social.postingName(null),
  ],
  asked: await (async () => {
    const before = asked.length;
    await client.shortReactions('shortslug1');
    await client.shortComments('shortslug1');
    await client.shortComments('shortslug1', { page: 3, pageSize: 10 });
    return asked.splice(before);
  })(),
  // A signed-out visitor's write is refused in the page, before any request.
  refused: await Promise.all([
    client.reactShort('shortslug1', 'fire').then(() => 'sent', e => e.status),
    client.commentShort('shortslug1', 'gg', 'skandia').then(() => 'sent', e => e.status),
    client.removeShortComment('shortslug1', 4).then(() => 'sent', e => e.status),
  ]),
};

// Sharing a studio clip as a Short (replay-share.js): 9:16, MP4, a shared round.
const share = await imp('replay-share.js');
results.share = [
  share.shareable({ mime: 'video/mp4;codecs=avc1', frame: '916', replayUrl: '/stats/recordings/abcdefghjk.ndjson' }),
  share.shareable({ mime: 'video/mp4', frame: '169', replayUrl: '/stats/recordings/abcdefghjk.ndjson' }),
  share.shareable({ mime: 'video/webm', frame: '916', replayUrl: '/stats/recordings/abcdefghjk.ndjson' }),
  share.shareable({ mime: 'video/mp4', frame: '916', replayUrl: 'replays/bocage.ndjson' }),
  // What Firefox writes into a bare video/mp4 is still a Short; the API converts it (2026-11-19).
  share.shareable({ mime: 'video/mp4;codecs=vp9,opus', frame: '916', replayUrl: '/stats/recordings/abcdefghjk.ndjson' }),
  share.shareable({ mime: 'video/mp4; codecs="avc1.64002a, mp4a.40.2"', frame: '916', replayUrl: '/stats/recordings/abcdefghjk.ndjson' }),
  share.shareable({ mime: 'video/mp4;codecs=avc1,opus', frame: '916', replayUrl: '/stats/recordings/abcdefghjk.ndjson' }),
].map(r => r.ok);

// Likes and reactions on a comment (comment-reactions.js): what a click does to
// its counts before the API answers, and what a title says of who gave them.
const reactions = await imp('comment-reactions.js');
{
  const start = [{ kind: 'like', count: 2, mine: false }, { kind: 'rip', count: 1, mine: true }];
  const liked = reactions.toggleReaction(start, 'like');
  const unliked = reactions.toggleReaction(liked.reactions, 'like');
  const fire = reactions.toggleReaction(start, 'fire');
  const ripGone = reactions.toggleReaction(start, 'rip');
  results.reactions = {
    kinds: reactions.REACTIONS.map(r => r.kind),
    liked, unliked, fire, ripGone,
    fromNone: reactions.toggleReaction(undefined, 'wow'),
    startUntouched: start,
    who: [
      { kind: 'like', count: 3, mine: true }, { kind: 'like', count: 2, mine: true }, { kind: 'like', count: 1, mine: true },
      { kind: 'haha', count: 1, mine: false }, { kind: 'haha', count: 4, mine: false }, { kind: 'rip', count: 0 },
    ].map(reactions.reactionWho),
    glyphs: reactions.REACTIONS.every(r => reactions.reactionGlyph(r.kind).includes('<path') || reactions.reactionGlyph(r.kind).includes('<circle')),
  };
}

// Group by the card's date, and pin clips to exact source perspectives.
{
  const cards = [
    { slug: 'round-lead', createdAt: '2026-12-13T23:30:00Z',
      roundCard: { createdAt: '2026-12-14T00:20:00Z' },
      round: [{ slug: 'round-lead' }, { slug: 'round-member' }] },
    { slug: 'new', createdAt: '2026-12-13T23:30:00-01:00' },
    { slug: 'old', createdAt: '2026-12-13T23:59:59Z' },
    { slug: 'missing-date' },
  ];
  const clips = [
    { slug: 'member-clip', recordingSlug: 'round-member' },
    { slug: 'lead-clip', recordingSlug: 'round-lead' },
    { slug: 'member-clip', recordingSlug: 'round-member' },
    { slug: 'old-clip', recordingSlug: 'old' },
    { slug: 'standalone', recordingSlug: 'other-round' },
  ];
  await client.list({ page: 2, includeShorts: true });
  results.weeklyFeed = {
    requested: new URL(asked.at(-1)).searchParams.get('includeShorts'),
    weeks: [...feed.recordingWeeks(cards)].map(([start, items]) =>
      [start === null ? null : new Date(start).toISOString().slice(0, 10), items.map(item => item.slug)]),
    related: [...feed.shortsByRecording(cards, clips)].map(([owner, items]) =>
      [owner, items.map(item => item.slug)]),
  };
}

// Repeated uploads are one tile, including uploads from later pages. A mixed
// uploader round remains its own merged card and the original listing is
// unchanged when grouping is switched off or an uploader is selected.
{
  const mk = (slug, uploaderName, extra = {}) => ({ slug, uploaderName, createdAt: '2026-12-21T00:00:00Z', ...extra });
  const first = [mk('m1', 'Miki_03'), mk('other', 'Other'), mk('m2', 'Miki_03'),
    mk('mixed', 'Miki_03', { roundCard: { uploaders: ['Miki_03', 'Other'] },
      round: [{ uploaderName: 'Miki_03' }, { uploaderName: 'Other' }] }),
    mk('anonymous1', ''), mk('m3', 'Miki_03')];
  const all = [...first, mk('m4', 'Miki_03'), mk('anonymous2', ''), mk('m5', 'Miki_03'), mk('other2', 'Other')];
  const describe = items => {
    const { items: visible, folded } = feed.uploaderStacks(items);
    return { visible: visible.map(item => item.slug), folded: [...folded].map(([slug, members]) => [slug, members.map(item => item.slug)]) };
  };
  results.uploaderFeed = {
    first: describe(first), all: describe(all),
    flat: feed.uploaderStacks(all, false).items.map(item => item.slug),
    defaults: ['', 'session=abc', 'bfstats_replay_layout=unknown', 'bfstats_replay_layout=grouped',
      'other=yes; bfstats_replay_layout=individual; another=yes'].map(cookie => feed.replayLayout(cookie)),
    cookie: feed.replayLayoutCookie('individual'),
  };
}

// Sharing a recording (replay-social.js's Share dialog goes through
// `upload`): the stages it says, the request it sends with the signed-in
// token, the gzipped parts, and Not now aborting it. The Share dialog gives
// no signal of its own; the Short's does. Both must leave the upload working
// (2026-11-08 shipped an `upload` reading a `signal` it never took, and every
// share died after "Compressing" with "signal is not defined").
{
  const sent = [];
  class FakeXhr {
    constructor() { this.upload = {}; this.headers = {}; this.status = 201; this.responseText = '{"slug":"abcdefghjk"}'; }
    open(method, url) { this.method = method; this.url = url; }
    setRequestHeader(k, v) { this.headers[k] = v; }
    send(form) {
      sent.push({ method: this.method, url: this.url, auth: this.headers.Authorization, parts: [...form.keys()], names: [...form.entries()].map(([, v]) => v.name ?? null) });
      this.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 2 });
      this.upload.onprogress?.({ lengthComputable: true, loaded: 2, total: 2 });
      if (!FakeXhr.hold) queueMicrotask(() => this.onload());
    }
    abort() { sent.push('aborted'); queueMicrotask(() => this.onabort()); }
  }
  globalThis.XMLHttpRequest = FakeXhr;
  const store = new Map();
  globalThis.localStorage = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) };
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  localStorage.setItem('bf42-mesh-auth:https://bfstats.io', JSON.stringify({ token: 'tok.en', expiresAt }));
  const signedIn = api.createRecordingsApi({ base: 'https://bfstats.io', mode: 'remote' });
  const recording = new File(['{"k":"h","v":5}\n'], 'replay_20260927-203459.ndjson');
  const meta = { title: 'A round', level: 'midway' };
  const stages = [];
  const progress = [];
  const plain = await signedIn.upload({ recording, meta, onStage: s => stages.push(s), onProgress: p => progress.push(p) });
  const withLog = await signedIn.upload({ recording, serverLog: new File(['<log/>'], 'round.xml'), thumbnail: new Blob(['jpg']), meta });
  const cancelled = new AbortController();
  cancelled.abort();
  const dead = await signedIn.upload({ recording, meta, signal: cancelled.signal }).then(() => null, e => ({ message: e.message, aborted: e.aborted === true }));
  const live = new AbortController();
  FakeXhr.hold = true;
  const midway = signedIn.upload({ recording, meta, signal: live.signal }).then(() => null, e => ({ message: e.message, aborted: e.aborted === true }));
  // `upload` compresses before it opens the request: abort once the request is on the wire.
  while (sent.length < 3) await new Promise(r => setTimeout(r, 1));
  live.abort();
  FakeXhr.hold = false;
  results.upload = { plain, withLog: withLog.slug, stages, progress, sent, dead, midway: await midway };
}

process.stdout.write(JSON.stringify(results));
