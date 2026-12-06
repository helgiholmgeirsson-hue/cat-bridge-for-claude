/*
 * Read-only smoke test for the Phrase adapter.
 *
 * Use: open a job in the Phrase web editor with the development extension loaded (or
 * paste extension/adapters/phrase-adapter.js first), open DevTools, select the
 * editor.memsource.com frame in the console's context menu and paste this file.
 *
 * It reads the job, looks up TM and termbase for every segment and checks that nothing
 * was written and no segment changed. It never edits, confirms or saves.
 */
(async () => {
  const A = window.CatBridgePhrase;
  if (!A) throw new Error('CatBridgePhrase is not loaded in this frame.');
  A.installNetWatch();
  const mark = A.netMark();
  const before = await A.snapshot();
  const health = A.health();
  const job = A.getJob();
  const segments = A.getSegments();
  const t0 = Date.now();
  const resources = await A.discover({ concurrency: 3 });
  const discoverMs = Date.now() - t0;
  const after = await A.snapshot();
  const report = {
    adapter: A.VERSION,
    health,
    phraseBuild: job.phraseBuild,
    segments: segments.length,
    confirmed: job.confirmedSegments,
    withTags: segments.filter((s) => s.hasTags).length,
    withNotes: segments.filter((s) => s.notes.length).length,
    locked: segments.filter((s) => s.locked).length,
    comments: A.getComments().length,
    settings: job.settings,
    discoverMs,
    lookupErrors: resources.filter((r) => r.error).length,
    tmHits: resources.reduce((n, r) => n + (r.tm ? r.tm.length : 0), 0),
    tbHits: resources.reduce((n, r) => n + (r.tb ? r.tb.length : 0), 0),
    writes: A.writesSince(mark),
    changedSegments: A.diffSnapshots(before, after),
  };
  report.pass = report.health.ok && report.lookupErrors === 0 && report.writes.length === 0 && report.changedSegments.length === 0;
  console.log('[CAT Bridge] read-only smoke test', report.pass ? 'PASSED' : 'FAILED', report);
  return report;
})();
