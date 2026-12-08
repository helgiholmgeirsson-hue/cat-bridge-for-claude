# Phrase web editor – findings

Phrase builds 26.24.17 and 26.24.19, December 2026. Structure only; no job content is recorded here.
Two rounds of testing: a read-mostly exploration of a 30-segment job, in which every
change was restored and verified after reload by comparing hashes of all targets and the
confirmation state of all segments, and a full write test on an invented job in a Phrase
trial account (test log at the end).

## Where the editor lives
- `cloud.memsource.com/web/job/<job>/translate` is a shell; the editor is a cross-origin iframe:
  `editor.memsource.com/twe/translation/job/<project>:<job>?memsourceServerUrl=…&dc=…&targetAccount=…`
- The iframe URL also works as a top-level page (same session).
- Extension: content script on `https://editor.memsource.com/twe/*`, `all_frames: true`, world `MAIN`.

## State and API (no DOM scraping needed for data)
- Vue 3 + Pinia on `document.body.__vue_app__`; root object exposed as `window.TWE`.
- `translationTable.segments` holds all segments. `model.{id, displayPosition, position, sourceText,
  targetText (as loaded), confirmationStep, locked, repetition, firstRepetition, score,
  latestOrigin, pretranslateOrigin, contextGroup, modifiedAt, modifiedBy}`.
- Confirmed: `segment.is_confirmed() === (segment.level === segment.workflow_step)`.
- Settings: `services.tweConfig` (repetition settings, linguistMayCompleteJobWithQaWarnings,
  strictWorkflowFinish, isEditingOfSourceOfSegmentsByLinguistEnabled, settings.cat.*).
- Comments: `comment.conversations` → threads (`status.state`, `references.segmentId`).
- Unsaved segments: `translationTable.getUnsavedSegments()`; cursor in source: `isSourceActive()`.

## Text format and tags
- `getTargetTextModel().getText()` returns Phrase's tag notation: paired `{1>…<1}`, standalone `{1}`.
  `model.sourceText` uses the same notation. This is the format CAT Bridge exchanges with the AI.
- `getTextPlain(undefined, '')` replaces each tag with a space – not usable for comparisons.
- The text model is a list of nodes (`getTextModelNodes()`); tag nodes answer `isTag()`.
  Positions count a tag as one position and text per grapheme (`getTextLength()`).
  `tm.splitGraphemes(text)` is Phrase's own grapheme splitter (combining marks, emoji modifiers).
- Edit strategy that never touches tags: split current and new text into runs between tags;
  the tag sequence must be identical (else `TAGS_CHANGED`); tag-like text that is not a tag of
  the segment is refused (`UNKNOWN_TAG`); each changed run is retyped from its common prefix to
  its common suffix, last run first. Text may move into or out of a tag pair this way.

## Context notes
- XLIFF `<note>` arrives as `model.contextGroup` entries with `contextType: "x-key-note"` and the
  value suffixed with ` (annotates: general)`.

## TM and termbase without navigation
- TM: `TWE.webApi.getTranslationMemoryResults(projectUid, jobUid, {segment, workflowLevel,
  scoreThreshold, previousSegment, nextSegment, contextKey, tagMetadata})` → action;
  `await action.lastCallPromise` → `{searchResults:[{score, grossScore, subSegment,
  source{text,createdAt,modifiedAt}, translations[{text}], transMemory{name}}]}`.
  (= `POST cloud.memsource.com/web/api2/v1/projects/{p}/jobs/{j}/transMemories/searchSegment`)
- Scores: 101 = in-context match, 100 = exact; a different number gives 99.
- TB: `TWE.webApi.searchInTextByJob(projectUid, jobUid, {text})` → `{searchResults:[{termBase,
  sourceTerm, concept, translationTerms[{text, lang, preferred, forbidden, note, caseSensitive}],
  subTerm, matches}]}`.
- projectUid: `services.projectUid`; jobUid: `TWE.jobParts.getOpenedJobParts()[0].uid`.
- Whole job: 20–30 segments TM+TB in 2–4 s with 3 parallel requests, zero writes.

## Navigation
- `translationTable.goToDisplayPosition(n)` → opens the segment with the cursor in the target.
- Pitfall (observed): a click into the SOURCE cell when source editing is enabled for linguists.
  After that, leaving segments saved them and a confirmed segment became unconfirmed.
  Never click the source.
- Opening a segment makes the editor fetch an MT suggestion (`translateWithMachineTranslation`),
  which may count against the account's MT quota.
- "Pre-translate after jump" did not fill a segment that had been emptied by an edit.
- Hidden tab: Chrome throttles timers to about 1 s each (more after 5 minutes), so navigation and
  saves become slow. Writes still complete; timeouts must be generous and the extension should
  ask the user to keep the editor visible while CAT Bridge works.

## Writing (verified on the trial job)
- Select on the target text model: `tm.setSelection(start, end)` (positions as above).
- Type through the editor: `segment._textEditor.handleInputText(text, true)`
  (second argument true = no automatic quote conversion); delete: `removeSelectedText()`.
- Save: `translationTable.saveCurrentSegment()` → `POST /twe/job/…/updateSegments.json` and
  `/twe/v2/job/…/updateCloudSegments.json`.
- `segment.model.targetText` is NOT updated after save; read the text model or reload.

## Repetitions
- With `autoPropagateRepetitions` on, a saved edit does NOT reach the repetitions; on CONFIRM
  the text and the confirmation are propagated to the unconfirmed repetitions.
- Unconfirm does not propagate.

## Confirmation
- Row icon `#segment-position-<pos> .twe_confirm_icon button` → `POST /twe/job/…/confirmSegment.json`.
- `afterConfirmJump = next-unconfirmed`: the editor moves on after confirming.
- Confirmation writes to the project TM (101 % in-context entry); unconfirming does not remove it.

## Locks
- `segment.locked` / `model.locked`. Saved with the segment (`updateSegments.json`).
- A project manager can toggle a lock with the editor command `lock/unlock`
  (`segment.commandHandler.execute('lock/unlock')`); CAT Bridge never does this.

## QA
- Side rail buttons (aria-label): CAT, Concordance search, QA, Translation changes,
  More languages, Comments, LQA, Resources.
- "Run all checks" → `POST …/qualityAssurances/run`; store `qa.isQARunInProgress`.
- Rows: `.qa-panel-table tr.qa-row[data-id=<segmentId>][seq-no]` with `.type-column`,
  `.info-column`, `svg[data-qa-ignore-state=is-ignored|is-not-ignored]`.
- Ignore / un-ignore: click that svg → `POST` / `DELETE …/qualityAssurances/ignoredWarnings`.
- Also present: `TWE.webApi.runQa(projectUid, [jobPartUid], {…})` and `updateQaIgnoredWarnings`
  (not yet used).

## Comments (verified on the trial job)
Request shapes were captured from the editor's own calls when a comment was created,
answered and resolved by hand, then repeated through the API.
- Read from the server: `TWE.webApi.getConversationsForJobParts([jobUid])`
  (= `POST /web/api2/v1/jobs/conversations/find`). The store (`comment.conversations`) lags
  behind writes made through the API; it catches up when the editor polls.
- Create: `TWE.webApi.createConversations({items:[{comment:{text}, jobPart:{uid}, references:
  {commentedText, transGroupId, segmentId}}]})` → `POST /web/api2/v1/conversations/plains` (201).
  `transGroupId` is the number after the colon in the segment id.
- Reply: `TWE.webApi.addCommentV3(jobUid, threadId, {text})` →
  `POST /web/api2/v3/jobs/{job}/conversations/plains/{thread}/comments` (201).
- Resolve / reopen: `TWE.webApi.updateConversations({items:[{correlation:null, jobPart:{uid},
  conversation:{id}, status:'resolved'|'unresolved'}]})` → `PUT /web/api2/v1/conversations/plains`.
  Answers 202 and is applied a moment later; a read straight after can still show the old
  state, so the adapter confirms the change by reading again.
- Who gets notified could not be seen in a one-user trial account.

## Network calls that do not change content
`transMemories/searchSegment`, `termBases/searchInTextByJob`, `translateNonTranslatables`,
`translateWithMachineTranslation`, `jobs/conversations/find`, `jobs/updates` (polling),
`spellCheck/check`, `qualityAssurances/run`, `mentions/users`, `notifications/count/unseen`,
`/web/internal/v1/events` and `/event` (analytics).
Everything else that is not GET is treated as a write by the guard.

## TMS API from a logged-in TMS page (test setup only)
- The TMS web app (cloud.memsource.com/tms/…) calls `/web/api2/…` with the session cookie plus
  headers `X-CSRF-Token: localStorage.csrfToken` and `X-User-Agent: memsource-web`.
- Used to create the trial test material: `POST /v1/transMemories`, `POST /v2/transMemories/{uid}/import`
  (TMX, octet-stream, `Content-Disposition: filename*=UTF-8''…`), `POST /v1/termBases`,
  `POST /v1/termBases/{uid}/terms` (second language with `conceptId`), `POST /v3/projects`,
  `PUT /v3/projects/{uid}/transMemories`, `PUT /v1/projects/{uid}/termBases`,
  `GET/PUT /v2/projects/{uid}/qaSettings` (PUT needs the full check list),
  `POST /v1/projects/{uid}/jobs` (header `Memsource: {"targetLangs":[…]}`).
- Trial defaults seen: MT pre-translation of empty segments on import; `state="final"` in XLIFF
  is not imported as confirmed; source editing and locked-segment editing allowed for linguists.

## Test log – trial job (7 Dec 2026, adapter 0.3.0–0.4.0)
| Test | Result |
|---|---|
| Read-only discovery, 20 segments | TM/TB for all segments in 1.9 s, no writes, no changes |
| Notes, tags, repetitions, MT origin read | Correct |
| Plain edit + save (unit 4) | Saved; only unit 4 changed |
| Tagged edit in two runs (unit 18) | Saved; tags intact; only unit 18 changed |
| Edit inside a tag pair (unit 11) | Saved; tags intact |
| Tag removed / new tag invented | Refused: `TAGS_CHANGED` / `UNKNOWN_TAG` |
| Target changed since review | Refused: `CONFLICT` |
| Edit of a repeated segment (unit 3) | Saved; repetition (7) unchanged until confirm |
| Confirm unit 4 | `confirmSegment.json`; editor jumped to next unconfirmed; TM entry 101 % |
| Confirm unit 3 | Unit 7 got the text and the confirmation |
| Unconfirm unit 3 | Unit 7 stayed confirmed; TM entry stayed |
| QA run | 28 warnings read (missing term, forbidden term, spelling, inconsistent target, trailing space, end punctuation, not confirmed) |
| Ignore / un-ignore one warning | `POST` / `DELETE ignoredWarnings`; state verified |
| Locked segment (unit 12) | Edit refused: `LOCKED` |
| Hidden tab | Writes complete, timers about 1 s each |
| Comment created, answered, resolved and reopened (by hand and through the API) | All four work; state confirmed from the server after a few seconds |
| Job status | No status-changing call among about 300 non-GET calls in the session; the adapter has no such function |

## Build 26.24.19 (8 Dec 2026, adapter 0.5.0)
- Some store fields are refs in this build. `__v_raw` of `translationTable` shows `segments`
  and `totalSegments` as ref objects; reading through the reactive store state
  (`pinia.state.value.translationTable.segments`) still returns the array, which is what the
  adapter does. Avoid `raw()` on whole stores.
- Editability: `readOnlyMode.isReadOnlyMode` and the opened job part's `readOnly`
  (`TWE.jobParts.getOpenedJobParts()[0]`) both report it; the part also has `status`
  (`NEW`, `ACCEPTED`, …). An admin's own job in status New is editable (`readOnly: false`).
- `services.tweConfig.projectWorkflowStepsCount` is `0` for a project without workflow steps;
  the editor then shows no workflow label and the file name ends in `-T`.
- Repetition settings: `tweConfig._repetitionSettings` = `{autoPropagateRepetitions,
  confirmRepetitions, lockSubsequentRepetitions, autoPropagateToLockedRepetitions}`.
- Selection: `translationTable.activeSegment`, `selectedSegmentsData`; the table's
  `getActiveSegment()` and `getUnsavedSegments()` are unchanged. `qa.selectedWarnings` exists
  only after the QA panel has been used; `comment.focusedInputId` and
  `temporaryHighlightedComment` hold the comment focus.
- DOM selectors used by the product's reader are unchanged (`#segment-position-N`,
  `.twe_position`, `.twe_confirm_icon button`, `.lock_icon`, `#job-status-button`,
  `#status-bar-segments`, `#filter-text-source/target` placeholders).
- Not yet run on this build: `applyPlainEdit` and `setPlainConfirmed` on a live job.

## Open items
1. Comments: check what other participants are notified of (needs a second user).
2. QA through `TWE.webApi.runQa` (JSON) instead of the panel; virtualised QA list with many rows.
3. Completion: repeat the job-status check with a linguist account.
4. Source-editing pitfall: reproduce on the trial job and confirm the guard reports it.
5. Large jobs: are all segments in `translationTable.segments`, or loaded in pages?
6. Linguist account (not admin): which settings and buttons differ.
7. Before the next end-to-end run: import the XLIFF as a fresh job and recreate the TM from the
   TMX, because the test confirmations above added entries to the trial TM.
