# CAT Bridge

A browser extension that lets an AI work inside a CAT tool's web editor the way a
translator does: read the job, look things up in the translation memory and termbase,
propose or make edits, run QA, read comments, and stop where the translator takes over.
The first supported tool is the Phrase web editor.

Status: early development. This repository holds the Phrase adapter (the read and write
layer for the Phrase editor), findings about the editor, invented test material and a
development manifest. There is no AI and no user interface yet.

## Principles agreed so far
- Three automation levels. Level 1: one segment at a time, a full proposal the user can
  edit; accepting it confirms the segment. Level 2: the AI writes all edits unconfirmed and
  produces a report with the reason for each change, where every change can be restored or
  edited. Level 3: fully automatic, including QA fixes, ignoring QA warnings with a reason,
  and confirmation; it stops when the job is ready to complete.
- Completing the job is always the user's action. The adapter has no function for it.
- Comments are read and, depending on the level, answered or resolved; replies are never
  sent automatically.
- Research before asking the client. Names follow the source when the spelling is
  documented by the person's or brand's own usage.
- Settings are general, not per client, and as few as possible.
- The user accepts once, when creating an account, that CAT Bridge processes job content
  with third-party AI providers, and that they use it only as their clients' and agencies'
  rules allow.

## Safety rules in the adapter
- The cursor never goes into the source.
- Locked segments are never written or confirmed, and nothing is written unless Phrase
  reports that the job is editable. A read-only flag the adapter cannot read counts as
  read-only.
- Tags are never added, removed or reordered.
- Every write is verified in the editor before it is saved; if verification fails, the
  original text is put back. All segments are compared before and after each write, so side
  effects (repetitions, pre-translation) are reported.
- Every network call that is not a lookup is logged.
- Comments are read from the server; adding, answering and resolving are separate calls that
  the user interface must only make after the user has approved them.

## Layout
```
extension/manifest.json              development manifest (adapter only)
extension/adapters/phrase-adapter.js the Phrase adapter, window.CatBridgePhrase
docs/phrase-editor-notes.md          how the Phrase editor works, what is verified, test log
tools/readonly-smoke-test.js         read-only check to paste in the editor console
test/fixtures/                       invented en→da test job, TM, termbase and answer key
```

## Trying the adapter
1. Chrome → `chrome://extensions` → Developer mode → Load unpacked → select `extension/`.
2. Open a job in the Phrase web editor.
3. Open DevTools, choose the `editor.memsource.com` frame in the console's context menu and run
   `CatBridgePhrase.health()`, then paste `tools/readonly-smoke-test.js`.

`applyEdit`, `applyPlainEdit`, `setConfirmed`, `setPlainConfirmed` and `setIgnored` change the
job. Use them on test jobs only. Confirming writes to the project TM, and that cannot be undone
from the editor.

`capabilities()` answers what the editor allows right now: Phrase's read-only flag, the job
status, the number of workflow steps and the repetition settings. `applyPlainEdit` and
`setPlainConfirmed` are for callers that show targets without tags: they build the tag
notation from Phrase's own text model and refuse a change that crosses a tag.

The CAT Bridge product (`helgiholmgeirsson-hue/CAT-bridge`) carries this adapter unchanged in
`extension/phrase-state.js`, behind a message bridge for its side panel.

## Test material
`test/fixtures` holds an invented English → Danish job (XLIFF), a TM (TMX) and a termbase
(CSV) with planted issues; `EXPECTED.md` is the answer key. No client content belongs in
this repository.

Phrase and Memsource are trademarks of Phrase a.s. This project is not affiliated with Phrase.
