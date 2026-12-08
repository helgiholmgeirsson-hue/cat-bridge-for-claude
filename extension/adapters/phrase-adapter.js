/*
 * CAT Bridge – Phrase adapter  v0.5.0
 *
 * Runs in the MAIN world of the Phrase web editor (https://editor.memsource.com/twe/*).
 * In the extension it is a content script with "world": "MAIN" and all_frames: true,
 * because the editor is an iframe inside cloud.memsource.com.
 *
 * What is verified and what is not: docs/phrase-editor-notes.md.
 *
 * Safety rules built in:
 *   - the cursor never goes into the SOURCE; goTo() stops if it ends up there
 *   - locked segments are never written, and nothing is written unless Phrase reports
 *     that the job is editable (an unreadable read-only flag counts as read-only)
 *   - tags are never added, removed or reordered; only text is typed or deleted around
 *     them (text may move into or out of a tag pair, as a translator would do it)
 *   - every write is checked: the text is verified in the editor before saving, the
 *     original text is put back if verification fails, and all segments are compared
 *     before and after so that side effects (repetitions, pre-translation) are reported
 *   - there is no function that completes a job or changes the job status
 *
 * Text format: source and target are exchanged in Phrase's own tag notation, as returned
 * by the editor's text model: paired tags {1>…<1}, standalone tags {1}.
 */
(function () {
  'use strict';
  const VERSION = '0.5.0';

  class PhraseAdapterError extends Error {
    constructor(code, message, details) {
      super(message); this.name = 'PhraseAdapterError'; this.code = code;
      if (details) this.details = details;
    }
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const raw = (o) => (o && o.__v_raw) || o;
  const safe = (fn, fb) => { try { return fn(); } catch (e) { return fb; } };
  const get = (o, path) => path.split('.').reduce((a, k) => (a == null ? a : a[k]), o);

  // ---------- internals ----------
  function pinia() {
    const p = get(document, 'body.__vue_app__.config.globalProperties.$pinia');
    if (!p) throw new PhraseAdapterError('NO_PINIA', 'Phrase editor state not found.');
    return p;
  }
  function storeState(name) {
    const st = pinia().state.value[name];
    if (!st) throw new PhraseAdapterError('NO_STORE', 'Phrase store missing: ' + name);
    return st;
  }
  function segs() { return storeState('translationTable').segments.map(raw); }
  function seg(display) {
    const s = segs().find((x) => x.model && x.model.displayPosition === display);
    if (!s) throw new PhraseAdapterError('NO_SEGMENT', 'Segment not found: ' + display);
    return s;
  }
  function table() {
    const s = segs().find((x) => x && x._translationTable);
    if (!s) throw new PhraseAdapterError('NO_TABLE', 'Translation table not available.');
    return s._translationTable;
  }
  function twe() {
    if (!window.TWE || !window.TWE.webApi) throw new PhraseAdapterError('NO_TWE', 'Phrase editor API not found.');
    return window.TWE;
  }
  function ids() {
    const projectUid = storeState('services').projectUid;
    const jobUid = get(twe().jobParts.getOpenedJobParts(), '0.uid');
    if (!projectUid || !jobUid) throw new PhraseAdapterError('NO_IDS', 'Project or job id not found.');
    return { projectUid, jobUid };
  }
  const textModel = (s) => s.getTargetTextModel();
  const targetText = (s) => textModel(s).getText(); // tag notation
  const isLocked = (s) => !!(s.locked || (s.model && s.model.locked));

  // ---------- tags ----------
  function graphemes(tm, text) {
    const r = safe(() => tm.splitGraphemes(text), null); // Phrase's own grapheme splitter
    return r && Array.isArray(r.graphemes) ? r.graphemes : Array.from(text);
  }
  // One token per model position: a tag is one position, text one position per grapheme.
  function modelTokens(tm) {
    const out = [];
    for (const n of tm.getTextModelNodes()) {
      const node = raw(n);
      if (node.isTag && node.isTag()) out.push({ tag: true, s: node.getText() });
      else for (const g of graphemes(tm, node.getText())) out.push({ tag: false, s: g });
    }
    return out;
  }
  const tagStrings = (tokens) => tokens.filter((t) => t.tag).map((t) => t.s);
  const TAG_LIKE = /\{[^{}<>\s]{1,12}[>}]|<[^{}<>\s]{1,12}\}/g;
  const plain = (text) => String(text || '').replace(TAG_LIKE, '');
  function sourceTags(s) {
    const fromModel = safe(() => tagStrings(modelTokens(s.getSourceTextModel())), null);
    return fromModel || (String(s.model.sourceText || '').match(TAG_LIKE) || []);
  }
  // Split a text in tag notation into tokens, recognising only tags known for this segment.
  function textTokens(tm, text, knownTags) {
    const tags = [...new Set(knownTags)].sort((a, b) => b.length - a.length);
    const out = []; let i = 0, buf = '';
    const flush = () => { if (buf) { for (const g of graphemes(tm, buf)) out.push({ tag: false, s: g }); buf = ''; } };
    while (i < text.length) {
      const t = tags.find((x) => text.startsWith(x, i));
      if (t) { flush(); out.push({ tag: true, s: t }); i += t.length; } else { buf += text[i]; i++; }
    }
    flush();
    return out;
  }
  function runs(tokens) {
    const out = [[]];
    for (const t of tokens) { if (t.tag) out.push([]); else out[out.length - 1].push(t.s); }
    return out;
  }
  const strayTags = (tokens) => runs(tokens).reduce((n, r) => n + (r.join('').match(TAG_LIKE) || []).length, 0);
  // Edits that turn `cur` into `des` without touching tags. Returned last-first, so that
  // applying them in order keeps the positions of the remaining edits valid.
  function planEdits(cur, des) {
    const a = tagStrings(cur), b = tagStrings(des);
    if (a.length !== b.length || a.some((t, i) => t !== b[i])) {
      throw new PhraseAdapterError('TAGS_CHANGED', 'Tags may not be added, removed or moved.', { current: a, desired: b });
    }
    if (strayTags(des) > strayTags(cur)) {
      throw new PhraseAdapterError('UNKNOWN_TAG', 'The new text contains tag-like text that is not a tag of this segment.');
    }
    const cr = runs(cur), dr = runs(des);
    let pos = 0;
    const starts = cr.map((r) => { const st = pos; pos += r.length + 1; return st; });
    const edits = [];
    for (let i = cr.length - 1; i >= 0; i--) {
      const x = cr[i], y = dr[i];
      if (x.join('') === y.join('')) continue;
      let p = 0; while (p < x.length && p < y.length && x[p] === y[p]) p++;
      let q = 0; while (q < x.length - p && q < y.length - p && x[x.length - 1 - q] === y[y.length - 1 - q]) q++;
      edits.push({ from: starts[i] + p, to: starts[i] + x.length - q, insert: y.slice(p, y.length - q).join('') });
    }
    return edits;
  }
  function applyPlan(s, edits) {
    const tm = textModel(s), ed = s._textEditor;
    for (const e of edits) {
      tm.setSelection(e.from, e.to);
      if (e.insert) ed.handleInputText(e.insert, true); // true = no automatic quote conversion
      else if (e.to > e.from) ed.removeSelectedText();
    }
  }
  async function restoreText(s, text) {
    const tm = textModel(s), ed = s._textEditor;
    try {
      if (text === '') {
        const n = tm.getTextLength();
        if (n > 0) { tm.setSelection(0, n); ed.removeSelectedText(); }
      } else {
        const cur = modelTokens(tm);
        applyPlan(s, planEdits(cur, textTokens(tm, text, tagStrings(cur).concat(sourceTags(s)))));
      }
      await sleep(150);
      return tm.getText() === text;
    } catch (e) { return false; }
  }

  // ---------- read ----------
  function openedPart() { return safe(() => raw(get(twe().jobParts.getOpenedJobParts(), '0')), null) || null; }
  // true or false only when Phrase says so; null when neither the editor state nor the job part
  // reports it. Callers must treat null as "not editable".
  function readOnlyFlag() {
    const flags = [safe(() => storeState('readOnlyMode').isReadOnlyMode, undefined), safe(() => openedPart().readOnly, undefined)]
      .filter((v) => typeof v === 'boolean');
    return flags.length ? flags.some(Boolean) : null;
  }
  function getJob() {
    const tt = storeState('translationTable');
    const cfg = raw(storeState('services').tweConfig) || {};
    const all = segs();
    const steps = cfg.projectWorkflowStepsCount;
    return {
      adapterVersion: VERSION,
      phraseBuild: cfg.buildVersion || null,
      totalSegments: tt.totalSegments || all.length,
      confirmedSegments: all.filter((s) => safe(() => s.is_confirmed(), false)).length,
      readOnly: readOnlyFlag(),
      jobStatus: safe(() => storeState('jobStatus').jobStatusState, null) || safe(() => openedPart().status, null),
      workflowSteps: Number.isInteger(steps) ? steps : null,
      workflowLevel: safe(() => all[0].workflow_step, null),
      unsavedSegments: safe(() => table().getUnsavedSegments().length, null),
      settings: {
        autoPropagateRepetitions: get(cfg, '_repetitionSettings.autoPropagateRepetitions'),
        confirmRepetitions: get(cfg, '_repetitionSettings.confirmRepetitions'),
        autoPropagateToLockedRepetitions: get(cfg, '_repetitionSettings.autoPropagateToLockedRepetitions'),
        lockSubsequentRepetitions: get(cfg, '_repetitionSettings.lockSubsequentRepetitions'),
        linguistMayCompleteJobWithQaWarnings: cfg._linguistMayCompleteJobWithQaWarnings,
        strictWorkflowFinish: cfg._strictWorkflowFinish,
        editingOfSourceAllowed: cfg.isEditingOfSourceOfSegmentsByLinguistEnabled,
        editingOfLockedSegmentsAllowed: cfg.isEditingOfLockedSegmentsByLinguistEnabled,
        linguistsMayEditTagContent: cfg.linguistsMayEditTagContent,
        tmEnabled: cfg.isTMEnabled, tbEnabled: cfg.isTBEnabled,
        catScoreThreshold: get(cfg, 'settings.cat.scoreThreshold'),
        preTranslateAfterJump: get(cfg, 'settings.cat.preTranslateAfterJump.isChecked'),
        afterConfirmJump: get(cfg, 'settings.cat.afterConfirmJump'),
      },
    };
  }

  // What the editor lets a caller do right now, in one answer.
  function capabilities() {
    const job = getJob();
    const known = (v) => (typeof v === 'boolean' ? v : null);
    return {
      readOnly: job.readOnly, writable: job.readOnly === false, jobStatus: job.jobStatus,
      workflowSteps: job.workflowSteps, workflowLevel: job.workflowLevel, unsaved: job.unsavedSegments,
      build: job.phraseBuild, adapterVersion: VERSION,
      repetitions: {
        propagate: known(job.settings.autoPropagateRepetitions), confirm: known(job.settings.confirmRepetitions),
        toLocked: known(job.settings.autoPropagateToLockedRepetitions),
      },
    };
  }
  function requireWritable() {
    const ro = readOnlyFlag();
    if (ro !== false) {
      throw new PhraseAdapterError('READ_ONLY', ro ? 'Phrase opened this job read-only.' : 'Phrase did not report whether this job can be edited.');
    }
  }

  function notesOf(m) {
    return (m.contextGroup || [])
      .filter((c) => /note/i.test(String(c.contextType || '')))
      .map((c) => String(c.value || '').replace(/\s*\(annotates: [^)]*\)\s*$/, ''));
  }
  function getSegments() {
    const open = unresolvedBySegment();
    return segs().map((s) => {
      const m = s.model || {};
      return {
        id: m.id, display: m.displayPosition,
        source: m.sourceText, target: safe(() => targetText(s), m.targetText),
        hasTags: !!safe(() => textModel(s).containsTags(), false),
        confirmed: safe(() => s.is_confirmed(), false),
        locked: isLocked(s), repetition: !!m.repetition, firstRepetition: !!m.firstRepetition,
        score: m.score, origin: m.latestOrigin || m.pretranslateOrigin || null,
        notes: notesOf(m), unresolvedComments: open.get(m.id) || 0,
      };
    });
  }

  // TM + TB for one segment through the editor's own API. No navigation, no writes.
  async function getResources(display, opts = {}) {
    const { projectUid, jobUid } = ids();
    const all = segs();
    const i = all.findIndex((s) => s.model.displayPosition === display);
    if (i < 0) throw new PhraseAdapterError('NO_SEGMENT', 'Segment not found: ' + display);
    const s = all[i];
    const threshold = opts.scoreThreshold != null ? opts.scoreThreshold : (getJob().settings.catScoreThreshold || 0.6);
    const body = {
      segment: s.model.sourceText,
      workflowLevel: s.workflow_step || 1,
      scoreThreshold: threshold,
      previousSegment: all[i - 1] ? all[i - 1].model.sourceText : null,
      nextSegment: all[i + 1] ? all[i + 1].model.sourceText : null,
      contextKey: safe(() => s.getContextKey(), null),
      tagMetadata: [],
    };
    const api = twe().webApi;
    const tmAction = await api.getTranslationMemoryResults(projectUid, jobUid, body);
    const tmRes = tmAction && tmAction.lastCallPromise ? await tmAction.lastCallPromise : tmAction;
    const tbAction = await api.searchInTextByJob(projectUid, jobUid, { text: s.model.sourceText });
    const tbRes = tbAction && tbAction.lastCallPromise ? await tbAction.lastCallPromise : tbAction;
    const tm = ((tmRes && tmRes.searchResults) || []).map((r) => ({
      score: r.score, grossScore: r.grossScore, subSegment: !!r.subSegment,
      source: get(r, 'source.text'), target: get(r, 'translations.0.text'),
      memory: get(r, 'transMemory.name') || null,
      createdAt: get(r, 'source.createdAt') || null, modifiedAt: get(r, 'source.modifiedAt') || null,
    }));
    const tb = ((tbRes && tbRes.searchResults) || []).map((r) => ({
      source: get(r, 'sourceTerm.text'), termBase: get(r, 'termBase.name') || null,
      targets: (r.translationTerms || []).map((t) => ({ text: t.text, lang: t.lang, preferred: !!t.preferred, forbidden: !!t.forbidden, note: t.note || null })),
    }));
    return { display, tm, tb };
  }

  // Basic Discovery over the whole job, a few requests at a time.
  async function discover(opts = {}) {
    const list = segs().map((s) => s.model.displayPosition);
    const o = Object.assign({}, opts, { scoreThreshold: opts.scoreThreshold != null ? opts.scoreThreshold : (getJob().settings.catScoreThreshold || 0.6) });
    const out = new Array(list.length);
    let next = 0, done = 0;
    async function worker() {
      while (next < list.length) {
        const k = next++;
        try { out[k] = await getResources(list[k], o); } catch (e) { out[k] = { display: list[k], error: e.code || String(e) }; }
        done++; if (o.onProgress) o.onProgress({ done, total: list.length });
      }
    }
    await Promise.all(Array.from({ length: o.concurrency || 3 }, worker));
    return out;
  }

  function threadsFlat() {
    const conv = storeState('comment').conversations;
    const list = conv instanceof Map ? [...conv.values()] : Object.values(conv || {});
    const out = []; list.forEach((c) => (c.threads || []).forEach((t) => out.push(t)));
    return out;
  }
  function unresolvedBySegment() {
    const m = new Map();
    safe(() => threadsFlat(), []).forEach((t) => {
      const sid = get(t, 'references.segmentId'); const st = String(get(t, 'status.state') || '').toLowerCase();
      if (sid && !t.deleted && st !== 'resolved') m.set(sid, (m.get(sid) || 0) + 1);
    });
    return m;
  }
  function getComments() {
    const byId = new Map(segs().map((s) => [s.model.id, s.model.displayPosition]));
    return threadsFlat().filter((t) => !t.deleted).map((t) => ({
      threadId: t.id, display: byId.get(get(t, 'references.segmentId')) || null,
      type: t.type, state: get(t, 'status.state'), created: t.dateCreated,
      text: get(t, 'comment.text'), replies: (t.replies || []).map((r) => ({ text: r.text, created: r.dateCreated })),
    }));
  }

  // Server view of the comments (the store above can lag behind writes made through the API).
  function conversationOut(c, byId) {
    if (!c) return null;
    return {
      threadId: c.id, type: c.type,
      display: byId ? byId.get(get(c, 'references.segmentId')) || null : null,
      state: get(c, 'status.name') || get(c, 'status.state') || null,
      deleted: !!c.deleted,
      comments: (c.comments || []).map((x) => ({ id: x.id, text: x.text, created: x.dateCreated })),
    };
  }
  async function fetchComments() {
    const byId = new Map(segs().map((s) => [s.model.id, s.model.displayPosition]));
    const list = await twe().webApi.getConversationsForJobParts([ids().jobUid]);
    return (list || []).map((c) => conversationOut(c, byId)).filter((c) => c && !c.deleted);
  }

  // ---------- comments: writes ----------
  // These reach other people (project managers, reviewers). The caller decides when the user
  // has approved; CAT Bridge never sends a reply or a new comment on its own.
  function plainTarget(s) {
    return safe(() => textModel(s).getTextModelNodes().map(raw).filter((n) => !(n.isTag && n.isTag())).map((n) => n.getText()).join(''), '');
  }
  async function addComment(display, text) {
    if (!text || typeof text !== 'string') throw new PhraseAdapterError('BAD_INPUT', 'Comment text is required.');
    installNetWatch();
    const s = seg(display);
    const { jobUid } = ids();
    const res = await twe().webApi.createConversations({ items: [{
      comment: { text }, jobPart: { uid: jobUid },
      references: { commentedText: plainTarget(s), transGroupId: Number(String(s.model.id).split(':').pop()), segmentId: s.model.id },
    }] });
    const id = get(res, 'conversations.0.id');
    if (!id) throw new PhraseAdapterError('COMMENT_FAILED', 'Phrase did not confirm the new comment.');
    return waitForThread(id, () => true, 'COMMENT_UNCONFIRMED');
  }
  async function replyToComment(threadId, text) {
    if (!text || typeof text !== 'string') throw new PhraseAdapterError('BAD_INPUT', 'Reply text is required.');
    installNetWatch();
    const res = await twe().webApi.addCommentV3(ids().jobUid, threadId, { text });
    if (!res || !res.id) throw new PhraseAdapterError('REPLY_FAILED', 'Phrase did not confirm the reply.');
    return { threadId, commentId: res.id };
  }
  async function setCommentResolved(threadId, resolved) {
    installNetWatch();
    const want = resolved ? 'resolved' : 'unresolved';
    const res = await twe().webApi.updateConversations({ items: [{ correlation: null, jobPart: { uid: ids().jobUid }, conversation: { id: threadId }, status: want }] });
    const c = (get(res, 'conversations') || []).find((x) => x.id === threadId);
    if (!c || get(c, 'status.name') !== want) throw new PhraseAdapterError('COMMENT_STATE_FAILED', 'Phrase did not accept the comment state.', { state: c ? get(c, 'status.name') : null });
    // The update answers 202 and is applied a moment later; confirm it from the server.
    return waitForThread(threadId, (t) => t.state === want, 'COMMENT_STATE_UNCONFIRMED');
  }
  async function waitForThread(threadId, ok, code, timeoutMs = 15000) {
    const t0 = Date.now(); let last = null;
    while (Date.now() - t0 < timeoutMs) {
      last = (await fetchComments()).find((t) => t.threadId === threadId) || null;
      if (last && ok(last)) return last;
      await sleep(1000);
    }
    throw new PhraseAdapterError(code, 'The change was accepted by Phrase but is not visible yet.', { last });
  }

  // ---------- navigation (target only) ----------
  async function goTo(display, opts = {}) {
    const tt = table();
    tt.goToDisplayPosition(display); // isCursorInSource defaults to false
    const t0 = Date.now();
    // Generous timeout: in a hidden tab Chrome throttles timers to about 1 s each.
    while (Date.now() - t0 < (opts.timeoutMs || 20000)) {
      await sleep(100);
      const a = safe(() => tt.getActiveSegment(), null);
      if (a && a.model.displayPosition === display) break;
    }
    const a = safe(() => tt.getActiveSegment(), null);
    if (!a || a.model.displayPosition !== display) throw new PhraseAdapterError('NAV_FAILED', 'Could not open segment ' + display);
    const inSource = safe(() => tt.isSourceActive(), false) || safe(() => seg(display)._textEditor.getTextArea().isSource(), false);
    if (inSource) throw new PhraseAdapterError('IN_SOURCE', 'Cursor is in the source; refusing to continue.');
    return true;
  }

  // ---------- write guard ----------
  // Shared on window so that a re-injected adapter keeps reading the same log.
  const net = window.__cbNetLog || (window.__cbNetLog = []);
  const pathOf = (u) => String(u || '').replace(/^https?:\/\/[^/]+/, '').split('?')[0];
  function log(entry) { net.push(entry); if (net.length > 5000) net.splice(0, net.length - 5000); }
  function installNetWatch() {
    if (window.__cbNetWatch) return;
    const f = window.fetch;
    window.fetch = async function (input, init) {
      const m = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
      const u = typeof input === 'string' ? input : (input && (input.url || input.href)) || '';
      let res;
      try { res = await f.apply(this, arguments); return res; } finally {
        if (m !== 'GET') log({ t: Date.now(), via: 'fetch', m, path: pathOf(u), status: res ? res.status : 0 });
      }
    };
    const X = XMLHttpRequest.prototype, open = X.open, send = X.send;
    X.open = function (m, u) { this.__cb = { m: String(m || 'GET').toUpperCase(), u }; return open.apply(this, arguments); };
    X.send = function () {
      const c = this.__cb;
      if (c && c.m !== 'GET') this.addEventListener('loadend', () => log({ t: Date.now(), via: 'xhr', m: c.m, path: pathOf(c.u), status: this.status }));
      return send.apply(this, arguments);
    };
    window.__cbNetWatch = true;
  }
  // POST calls that do not change job content (lookups the editor makes when a segment is
  // opened, polling, spell check, QA runs, analytics).
  // translateWithMachineTranslation reads an MT suggestion but may count against the MT quota.
  const READ_ONLY_CALLS = /transMemories\/searchSegment|termBases\/searchInTextByJob|translateNonTranslatables|translateWithMachineTranslation|conversations\/find|jobs\/updates|mentions\/users|notifications\/count|\/log\.json|\/events?\b|spellCheck|suggestions|qualityAssurances\/run|runQa/;
  function writesSince(k) { return net.slice(k).filter((x) => !READ_ONLY_CALLS.test(x.path)); }
  function netMark() { return net.length; }

  async function hash(s) {
    const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s || ''));
    return [...new Uint8Array(b)].slice(0, 8).map((x) => x.toString(16).padStart(2, '0')).join('');
  }
  async function snapshot() {
    const out = [];
    for (const s of segs()) {
      out.push({ display: s.model.displayPosition, level: s.level, locked: isLocked(s), target: await hash(safe(() => targetText(s), s.model.targetText)) });
    }
    return out;
  }
  function diffSnapshots(a, b) {
    const A = new Map(a.map((x) => [x.display, x]));
    return b.filter((x) => { const y = A.get(x.display); return !y || y.level !== x.level || y.target !== x.target || y.locked !== x.locked; })
      .map((x) => { const y = A.get(x.display) || {}; return { display: x.display, levelChanged: y.level !== x.level, textChanged: y.target !== x.target, lockChanged: y.locked !== x.locked }; });
  }

  // ---------- write ----------
  // Replace the target of one segment with `desired` (tag notation). Only the text between
  // tags that differs is retyped. `expected` is the target the user or AI reviewed; if
  // Phrase holds something else, nothing is written.
  async function applyEdit({ display, expected, desired, save = true }) {
    if (typeof desired !== 'string') throw new PhraseAdapterError('BAD_INPUT', 'desired must be a string in tag notation.');
    installNetWatch();
    requireWritable();
    const s = seg(display);
    if (isLocked(s)) throw new PhraseAdapterError('LOCKED', 'Segment is locked.');
    const before = await snapshot();
    const wasEmpty = safe(() => targetText(s), '') === '';
    await goTo(display);
    const tm = textModel(s);
    const current = tm.getText();
    const prefilled = wasEmpty && current !== ''; // Phrase pre-translated on jump
    if (expected != null && current !== expected && !(prefilled && expected === '')) {
      if (prefilled) await restoreText(s, '');
      throw new PhraseAdapterError('CONFLICT', 'Target changed in Phrase since it was reviewed.', { current });
    }
    if (current === desired) return { display, changed: false, saved: false, prefilled, affected: [], unexpected: [] };
    const curTok = modelTokens(tm);
    let edits;
    try {
      edits = planEdits(curTok, textTokens(tm, desired, tagStrings(curTok).concat(sourceTags(s))));
    } catch (e) {
      if (prefilled) await restoreText(s, '');
      throw e;
    }
    applyPlan(s, edits);
    await sleep(150);
    const after = tm.getText();
    if (after !== desired) {
      const back = prefilled ? '' : current;
      const restored = await restoreText(s, back);
      throw new PhraseAdapterError(restored ? 'VERIFY_FAILED' : 'VERIFY_FAILED_NOT_RESTORED',
        restored ? 'Phrase did not end up with the approved text; the original text was put back.'
                 : 'Phrase did not end up with the approved text and the original could not be put back. Do not leave the segment; reload the editor.',
        { desired, got: after });
    }
    const k = net.length;
    if (save) { await table().saveCurrentSegment(); await sleep(1200); }
    const saved = net.slice(k).some((x) => /updateSegments/.test(x.path) && x.status >= 200 && x.status < 300);
    const affected = diffSnapshots(before, await snapshot());
    const sameSource = new Set(segs().filter((x) => x.model.sourceText === s.model.sourceText).map((x) => x.model.displayPosition));
    const unexpected = affected.filter((x) => !sameSource.has(x.display));
    return { display, changed: true, edits, saved, prefilled, affected, unexpected };
  }

  // ---------- plain-text callers ----------
  // For callers that show targets without tags (the CAT Bridge panel). The tag notation that
  // applyEdit needs is built here from Phrase's own text model. A change must stay within one
  // run of text: a tag inside the changed text, or an insertion exactly at a tag, is refused,
  // because the plain text cannot say on which side of the tag the new text belongs.
  const plainOf = (tokens) => tokens.filter((t) => !t.tag).map((t) => t.s).join('');
  const sameText = (a, b) => String(a || '').replace(/[\s\u00a0\u202f]+/g, ' ').trim() === String(b || '').replace(/[\s\u00a0\u202f]+/g, ' ').trim();
  function desiredFromPlain(tm, tokens, target) {
    const have = tokens.filter((t) => !t.tag).map((t) => t.s);
    const want = graphemes(tm, target);
    let l = 0; while (l < have.length && l < want.length && have[l] === want[l]) l++;
    let r = 0; while (r < have.length - l && r < want.length - l && have[have.length - 1 - r] === want[want.length - 1 - r]) r++;
    const end = have.length - r;
    const insert = want.slice(l, want.length - r);
    let g = 0; const tagAt = [];
    for (const t of tokens) { if (t.tag) tagAt.push(g); else g++; }
    if (tagAt.some((at) => (at > l && at < end) || (l === end && at === l))) {
      throw new PhraseAdapterError('CROSSES_TAG', 'This change crosses an inline tag. Review it in Phrase.');
    }
    const out = []; g = 0; let placed = false;
    for (const t of tokens) {
      if (t.tag) { out.push(t.s); continue; }
      if (g === l && !placed) { out.push(...insert); placed = true; }
      if (g < l || g >= end) out.push(t.s);
      g++;
    }
    if (!placed) out.push(...insert);
    return out.join('');
  }
  async function applyPlainEdit({ display, source, expected, target }) {
    if (typeof expected !== 'string' || typeof target !== 'string') throw new PhraseAdapterError('BAD_INPUT', 'expected and target must be strings.');
    requireWritable();
    const s = seg(display);
    if (source != null && !sameText(plain(s.model.sourceText), source)) {
      throw new PhraseAdapterError('WRONG_SEGMENT', 'The segment source in Phrase differs from the reviewed source.');
    }
    const tm = textModel(s);
    const tokens = modelTokens(tm);
    const current = plainOf(tokens);
    if (current !== expected) throw new PhraseAdapterError('CONFLICT', 'Target changed in Phrase since it was reviewed.', { current });
    if (current === target) return { display, changed: false, saved: false, prefilled: false, affected: [], unexpected: [], target: current };
    const result = await applyEdit({ display, expected: tm.getText(), desired: desiredFromPlain(tm, tokens, target) });
    if (result.changed && !result.saved) {
      throw new PhraseAdapterError('SAVE_UNVERIFIED', 'Phrase did not confirm saving the segment. Inspect it before continuing.', { display });
    }
    return Object.assign({}, result, { target: plainOf(modelTokens(textModel(seg(display)))) });
  }
  async function setPlainConfirmed({ display, source, expected, confirmed }) {
    const s = seg(display);
    if (source != null && !sameText(plain(s.model.sourceText), source)) {
      throw new PhraseAdapterError('WRONG_SEGMENT', 'The segment source in Phrase differs from the reviewed source.');
    }
    if (expected != null && plainOf(modelTokens(textModel(s))) !== expected) {
      throw new PhraseAdapterError('CONFLICT', 'Target changed in Phrase since it was reviewed.');
    }
    const result = await setConfirmed(display, confirmed === true);
    const others = (result.changed || []).filter((x) => x.display !== display);
    return {
      display, confirmed: safe(() => seg(display).is_confirmed(), null),
      propagated: others.filter((x) => x.textChanged).map((x) => x.display),
      alsoConfirmed: others.filter((x) => x.levelChanged).map((x) => x.display),
      changed: result.changed || [],
    };
  }

  // Toggle confirmation through the row icon, as a user would. Returns which segments
  // changed (repetitions may follow when confirmRepetitions is on).
  async function setConfirmed(display, confirmed) {
    installNetWatch();
    requireWritable();
    const s = seg(display);
    if (isLocked(s)) throw new PhraseAdapterError('LOCKED', 'Segment is locked.');
    if (safe(() => s.is_confirmed(), false) === confirmed) return { display, changed: [] };
    const before = await snapshot();
    await goTo(display);
    const row = document.querySelector('#segment-position-' + s.model.position + ' .twe_confirm_icon button');
    if (!row) throw new PhraseAdapterError('NO_ROW', 'Confirmation icon not rendered.');
    row.click();
    const t0 = Date.now();
    while (Date.now() - t0 < 20000 && safe(() => s.is_confirmed(), null) !== confirmed) await sleep(100);
    await sleep(800);
    const after = await snapshot();
    if (safe(() => s.is_confirmed(), null) !== confirmed) throw new PhraseAdapterError('CONFIRM_FAILED', 'Phrase did not change the confirmation.');
    return { display, changed: diffSnapshots(before, after) };
  }

  // ---------- QA ----------
  function sideButton(label) {
    return [...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label && b.getBoundingClientRect().left > window.innerWidth - 90);
  }
  async function runQA(opts = {}) {
    if (!document.querySelector('.qa-panel-body')) {
      const b = sideButton('QA'); if (!b) throw new PhraseAdapterError('NO_QA', 'QA panel button not found.');
      b.click(); await sleep(700);
    }
    const run = [...document.querySelectorAll('.qa-panel-body button, .tab-pane button')].find((b) => b.textContent.trim() === 'Run all checks');
    if (!run) throw new PhraseAdapterError('NO_QA_RUN', 'Run all checks not found.');
    run.click(); await sleep(500);
    const qa = () => storeState('qa'); const t0 = Date.now();
    while ((qa().isQARunInProgress || qa().isQARunBatchInProgress) && Date.now() - t0 < (opts.timeoutMs || 60000)) await sleep(250);
    await sleep(600);
    return readQA();
  }
  function readQA() {
    const byId = new Map(segs().map((s) => [s.model.id, s.model.displayPosition]));
    return [...document.querySelectorAll('.qa-panel-table .qa-row')].map((r) => {
      const icon = r.querySelector('[data-qa-ignore-state]');
      return {
        segmentId: r.getAttribute('data-id'), row: r.getAttribute('seq-no'),
        display: byId.get(r.getAttribute('data-id')) || null,
        type: ((r.querySelector('.type-column') || {}).textContent || '').trim(),
        info: ((r.querySelector('.info-column') || {}).textContent || '').trim(),
        ignored: icon ? icon.getAttribute('data-qa-ignore-state') === 'is-ignored' : null,
      };
    });
  }
  async function setIgnored(row, ignored) {
    const el = document.querySelector('.qa-panel-table .qa-row[seq-no="' + row + '"] [data-qa-ignore-state]');
    if (!el) throw new PhraseAdapterError('NO_QA_ROW', 'QA row not found: ' + row);
    if ((el.getAttribute('data-qa-ignore-state') === 'is-ignored') === ignored) return false;
    el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await sleep(1200);
    const now = document.querySelector('.qa-panel-table .qa-row[seq-no="' + row + '"] [data-qa-ignore-state]');
    if (!now || (now.getAttribute('data-qa-ignore-state') === 'is-ignored') !== ignored) throw new PhraseAdapterError('IGNORE_FAILED', 'Ignore state did not change.');
    return true;
  }

  // The segment the user has open and its unresolved comment threads.
  function getSelection() {
    const active = safe(() => table().getActiveSegment(), null);
    const display = active && active.model ? active.model.displayPosition : null;
    const threads = safe(() => getComments(), []).filter((t) => t.display === display && String(t.state || '').toLowerCase() !== 'resolved');
    return { active: display, unsaved: safe(() => table().getUnsavedSegments().length, null), threads };
  }

  function health() {
    const c = {};
    c.editorPage = location.hostname === 'editor.memsource.com' && location.pathname.startsWith('/twe/');
    c.visible = document.visibilityState === 'visible'; // hidden tab = throttled timers, slow writes
    c.state = safe(() => !!pinia(), false);
    c.segments = safe(() => segs().length, 0);
    c.navigation = safe(() => typeof table().goToDisplayPosition === 'function', false);
    c.textModel = safe(() => typeof textModel(segs()[0]).getTextModelNodes === 'function', false);
    c.api = safe(() => typeof twe().webApi.getTranslationMemoryResults === 'function', false);
    c.ok = c.editorPage && c.state && c.segments > 0 && c.navigation && c.textModel && c.api;
    return c;
  }

  window.CatBridgePhrase = Object.freeze({
    VERSION, PhraseAdapterError, health, getJob, capabilities, getSegments, getResources, discover, getSelection,
    getComments, fetchComments, goTo, snapshot, diffSnapshots, installNetWatch, netMark, writesSince,
    applyEdit, applyPlainEdit, setConfirmed, setPlainConfirmed, runQA, readQA, setIgnored, addComment, replyToComment, setCommentResolved,
    _internal: Object.freeze({ modelTokens, textTokens, planEdits, tagStrings, sourceTags, desiredFromPlain, graphemes }),
  });
})();
