# Document Editor complex-PDF regression fixes — 29 November 2026

The supplied eight-page `Document_Editor_Complex_Manual_Test.pdf` exposed defects beyond the earlier generic corpus. This release fixes those defects within Document Editor's PDF engine. It does not reopen feature development or modify the other document engines, frozen Edit PDF, shared vendor libraries, or other frozen tools.

## Fixes

| Reproduced defect | Resulting behavior |
| --- | --- |
| An incremental PDF with superseded object generations exported duplicate xref object numbers and needed reader repair | An isolated PDFDocument subclass removes only superseded, unreachable generations before saving. Conflicting reachable generations fail atomically. Classic exported xrefs are checked against object headers and trailer size before acceptance. Shared PDFDocument methods are unchanged. |
| Page 2 continuation appeared after unrelated sections at the end of the document | Carry pages are inserted immediately after the source or contiguous continuation pages. Original subsequent pages, their object coordinates and validation checks are remapped. |
| Cold-session paragraph growth refused when the next section could not safely receive it | Pre-mutation receiving-page failures keep that page intact and insert carry immediately before it. Safe contiguous predecessors may still absorb content. |
| Page reconstruction lost bookmark targets | Outlines, named destinations and other exact page references are retargeted to the replacement page after page-tree removal. |
| A table quantity could not grow from 4 to 12 despite spare cell space | Width expansion is allowed only when painted horizontal and vertical borders independently prove an enclosing cell, with original padding and neighboring text clearance retained. Other collision checks remain enforced. |
| Removing an isolated heading moved two-column text | Repeated aligned column lanes prevent unsafe upward compaction; the heading is removed while the columns retain their positions. |
| OCR could be clicked before the scan was ready, and restoring a draft could leave controls disabled | OCR/Add text wait for rendering to finish; draft locks refresh control state on success and failure. Recognition and confidence behavior are unchanged. |

Entry points and affected module imports use release `2026-11-29-pdf-integrity-r4` to avoid mixing cached versions.

## Local validation

- Document Editor unit suite: **173 passed, zero failed or skipped**, including ten new revision/xref, cell-boundary, page-reference and carry-order tests.
- All nine existing PDF/OCR regression scripts passed. The OCR draft regression was additionally extended to assert controls are re-enabled after successful and failed restoration, then passed again.
- Exact supplied PDF at **1280px and 390px**: **10 supported cases passed at each width; zero failures**, in reused-session and fresh-page testing before the final self-contained worker packaging. The R4 exact-PDF rerun was interrupted and is not counted as a completed pass. An eleventh case records the form-filling scope limitation, not a feature pass. Cases cover unchanged export, growth, Enter, deletion/upward flow, column safety, table edits, links/captions, image resizing, OCR correction/searchable export and pagination, with Undo/Redo/recovery where applicable.
- Independent PyMuPDF/pypdf inspection checks edited exports without repair, expected text order, page/bookmark destinations, fields, links and protected content.
- Ten-PDF corpus: first run **38 passed, one failed** at PDF06 OCR after no-edit export. This diagnosed the draft-restore toolbar defect above. After the fix, PDF06 passed **3/3** (open, unchanged export, live OCR). The first failure is retained in the evidence rather than counted as a pass.
- TXT, DOCX, XLSX and CSV editing/export passed; delivery simulation and download retry bytes passed at phone width.
- Replacement and zoom browser regressions passed at desktop and phone widths. Word paragraph/table continuation regressions passed, including all 24 table cells and Undo/Redo.
- Mixed native-to-scan cascade passed: raster bands, existing images, new image, hyperlink and searchable/native text survived.
- Whitespace and source isolation checks passed.

## Release and freeze boundary

The first deployment (`b38519b0456962c315820d73ec8d487a7e1ca63f`) succeeded and all 35 changed runtime resources matched committed bytes, including a warm reload. Cold-session testing then found the receiving-page issue above; release r2 adds that fix and two regression cases.

Initial public testing also hit intermittent loading failures: the first ten-PDF run recorded 35 passes and one failed open (PDF03, so its remaining three checks did not run); a rerun recorded 37 passes and two recovery failures (PDF01/PDF05). The latter reported failure to import the existing compatibility worker. Reused-session exact-PDF runs passed their first three cases at both widths, then hit the same worker failure and consequent unavailable-session failures; they were stopped. A fresh-page retest additionally caught the diagnosed growth refusal, now fixed. These failed attempts are retained and are not counted as passes.

Public TXT/DOCX/XLSX/CSV and the phone delivery simulation passed with the required test-network proxy. Earlier test attempts without that proxy failed navigation; one proxied TXT run timed out before opening and passed on rerun. These transport/loading failures do not establish a root cause or a fix in the production loader. R2 results are recorded below; the final R4 verification supersedes the R2 decision. Freeze remains held while public loading reliability and physical-device acceptance remain unresolved.

Existing PDF form values and controls are preserved; **filling PDF fields is unavailable** and the interface now says so explicitly. This was previously an overstated capability, not a passing feature. Physical iPhone saving remains unverified; browser simulation is not device acceptance. These boundaries remain part of freeze review. This report does not declare the tool frozen or certify arbitrary PDFs.

## R2 verification and decision

Runtime release: [77448b60a49c798f4fc73d6136ed1c546477d3e0](https://github.com/alltoolforest/hub/commit/77448b60a49c798f4fc73d6136ed1c546477d3e0). [GitHub Pages deployment](https://github.com/alltoolforest/hub/actions/runs/46280180636) succeeded. All **35 changed runtime resources** matched the final tested files byte for byte; warm reload used `2026-11-29-pdf-integrity-r2`. A preliminary byte check begun before deployment finished saw the preceding release; the post-deployment check passed.

Final local checks: **172/172 unit tests**, **all nine PDF/OCR scripts**, **10 supported complex-PDF cases at each width in fresh pages**, mixed native/scan flow and replacement at both widths passed. Other engine implementations and frozen tools remain untouched; their preservation checks described above remain applicable.

Public r2 targeted runs covered cold paragraph growth, columns, table cells, OCR and overflow:

| Public run | Result |
| --- | --- |
| Desktop five-case run | 4 passed, 1 failed: table history/export hit a compatibility-worker import failure |
| Phone five-case run | 3 passed, 2 failed: table redo output lacked the revised label while worker requests failed; OCR case never opened the document |
| Isolated desktop table retest | Passed, including edit, quantity growth, Undo/Redo, recovery and export |
| Isolated phone table retest | Passed with the same assertions |
| Isolated phone OCR retest | Passed: code correction, searchable export and recovery |

Thus each targeted editing workflow passed a public run, but **a single clean combined public run was not established**. Retests do not erase failed attempts or establish their root cause. In particular, the phone table mismatch is recorded as an output failure; its causal relationship to failed worker requests is not proved. The PDF loader/worker was not changed speculatively on that evidence. An unrelated PDF Compressor workflow also failed during test-dependency installation; it did not test the compressor product, and this change did not modify its files or workflow.

**Decision: confirmed editing fixes are deployed; freeze remains on hold.** Public loading/history reliability still needs a diagnosed resolution and a clean combined run. Physical iPhone save acceptance is also outstanding. Do not label the tool FROZEN or treat field filling as an accepted feature.

## R3 worker-loading remediation

The frozen compatibility worker imports its own compatibility module before dynamically importing the raw worker. Document Editor already loads an identical local compatibility module (byte comparison verified). R3 gives Document Editor a local bootstrap that uses that local compatibility module and its existing bounded transport-retry helper for the unchanged, pinned raw worker. The frozen bootstrap and all vendor files remain unchanged. Syntax/evaluation failures are not retried; editing/export operations are not replayed. Legacy Safari/iOS build selection remains unchanged.

A new browser regression blocks both frozen compatibility routes and aborts the first two raw-worker requests. It passed: a retry URL was used, no blocked frozen compatibility route was requested, and editing, validated export, reload and draft recovery retained the changed text. This verifies recovery from those injected transport failures; it is not a guarantee of arbitrary network availability.

R3 local validation includes 172 passing unit tests, all nine PDF/OCR scripts and a clean 39/39 ten-PDF corpus. Final supplied-PDF and public verification results follow when completed. The earlier failed attempts above remain part of the record.

## R4 self-contained worker and execution interruption

R3 public fault injection and all eight other-engine/delivery checks passed; all 36 changed runtime files matched deployed bytes. Its combined exact-PDF runs still encountered aborted worker dependency requests: desktop growth recovery failed and phone opening failed. The partial runs were stopped; they are not counted as clean passes.

R4 generates the worker bootstrap from the unchanged compatibility and bounded-retry helpers, eliminating separate worker requests for either helper. A synchronization unit test guards against generated-code drift. The strengthened browser regression permits the parent compatibility request but blocks subsequent compatibility requests, aborts two raw-worker requests, and verifies editing/export/reload recovery. It passed locally, as did 173 unit tests, all nine PDF/OCR scripts and the ten-PDF corpus process. The final exact-PDF R4 run was interrupted when the execution workspace became unavailable, so it is not counted as completed. The complete exact-PDF runs before this packaging change passed locally at both widths.

The R4 change is preserved in a review branch with a dedicated Ubuntu 24.04 regression workflow. Final CI, deployment and public verification will be recorded when completed. No freeze declaration is justified by the interrupted run.

## CI log audit correction

The first candidate workflow's green status masked two script failures because its default shell did not propagate pipeline exit codes through `tee`. The geometry script lacked NumPy; the style script lacked the Nimbus Sans font package. The actual unit log recorded 173 passes and zero failures, and the corpus recorded 39 passes and zero failures; those results stand. The initial workflow status is not evidence that all nine scripts passed in CI.

The corrected workflow explicitly uses Bash with pipeline failure propagation and installs the missing pinned NumPy dependency and URW fonts. Product assertions and runtime files are unchanged by this correction. Final verification uses the corrected run rather than the earlier green badge.

## Final R4 verification — corrected workflow

Runtime release: **2026-11-29-pdf-integrity-r4**, merged through [PR 252](https://github.com/alltoolforest/hub/pull/252) in [f2cb9ed54f7dc4981870b283ebfa2089fde739fb](https://github.com/alltoolforest/hub/commit/f2cb9ed54f7dc4981870b283ebfa2089fde739fb). The CI-only correction is [b6ba58cc28c2655509609b86a6557379abcdaaf8](https://github.com/alltoolforest/hub/commit/b6ba58cc28c2655509609b86a6557379abcdaaf8); it did not change runtime code.

The authoritative [corrected regression run](https://github.com/alltoolforest/hub/actions/runs/46283270195) completed successfully. Its logs confirm Bash ran with `-e -o pipefail`, **173 unit passes, zero failures**, no uncaught assertion/dependency errors, and successful completion of all nine PDF/OCR scripts. [GitHub Pages deployment](https://github.com/alltoolforest/hub/actions/runs/46283270340) also succeeded.

| Final check | Result |
| --- | --- |
| Unit suite | 173 passed; zero failures or skips |
| PDF/OCR scripts | All nine passed with failure propagation enabled |
| Ten-PDF corpus against candidate source | 39/39 checks passed |
| Ten-PDF corpus against deployed site | 39/39 checks passed |
| Other document engines | TXT, DOCX, XLSX and CSV editing/export passed against candidate and deployed site |
| Phone delivery simulation | Fresh-tap sharing and fallback download bytes passed for all four other formats, locally in CI and publicly |
| Worker fault injection | Two interrupted raw-worker downloads recovered; no frozen compatibility route or separate worker compatibility fetch was needed; edited text survived export/reload/recovery |
| Replacement and zoom | Desktop and phone-width regressions passed |
| Word continuations | Unequal paragraph editing and 24-cell table integrity, Undo/Redo and export passed |
| Mixed native/scan flow | Raster bands, images, hyperlink, native text and searchable OCR text retained |
| Deployment byte verification | All 139 runtime JavaScript/module/entry files checked matched the repository byte for byte |
| Source isolation | All 44 changed files are within Document Editor runtime/tests/audit and its dedicated CI workflow; other engine implementation files and frozen vendor files are unchanged |

The supplied eight-page fixture is `Document_Editor_Complex_Manual_Test.pdf`, SHA-256 `eefbf02018c9634f01d124a7859b3efb259bc6fc446023d8911931520137978e`. Its ten supported cases passed at both widths before the final worker packaging change. Its final R4 rerun could not be completed after the execution workspace became unavailable. That interrupted run is not promoted to a pass, and the separate ten-PDF CI corpus is not presented as the same fixture.

**Final status: CONFIRMED FIXES DEPLOYED; AUTOMATED CI/PUBLIC GATES PASSED; READY FOR FINAL MANUAL ACCEPTANCE; NOT FROZEN.** The remaining acceptance checks are the complete final rerun of the exact supplied PDF when execution is available and physical iPhone saving. Feature development remains stopped. Form values are preserved; field filling remains unavailable. This decision supersedes the earlier R2/R3 loading hold while retaining their failed attempts as evidence.
