// The public feed groups same-round uploads into one card. Its Shorts list
// includes every public perspective on the page, including those off the lead.
export async function pendingRecordings(readPage, readRecording, also = [], skip = new Set()) {
  const recordings = new Map();
  const covered = new Set();
  for (let page = 1; ; page++) {
    const result = await readPage(page);
    for (const r of result.items) {
      recordings.set(r.slug, r);
      for (const member of r.round ?? []) {
        if (!recordings.has(member.slug)) recordings.set(member.slug, null);
      }
    }
    for (const short of result.shorts ?? []) covered.add(short.recordingSlug);
    if (page >= result.totalPages) break;
  }

  // The browser can be asked to finish a recording even if Unreal already
  // supplied some of its Shorts.
  const retry = new Set(also);
  for (const slug of retry) {
    if (!recordings.has(slug)) recordings.set(slug, null);
  }
  const pending = [...recordings].filter(([slug]) => !skip.has(slug) && (!covered.has(slug) || retry.has(slug)));
  return (await Promise.all(pending.map(([slug, recording]) => recording ?? readRecording(slug)))).filter(Boolean);
}
