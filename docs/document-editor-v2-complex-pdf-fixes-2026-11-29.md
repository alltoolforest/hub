# Document Editor complex-PDF regression fixes — 29 November 2026

The supplied eight-page `Document_Editor_Complex_Manual_Test.pdf` exposed defects beyond the earlier generic corpus. This release fixes those defects within Document Editor's PDF engine. It does not reopen feature development or modify the other document engines, frozen Edit PDF, shared vendor libraries, or other frozen tools.

## Fixes

| Reproduced defect | Resulting behavior |
| --- | --- |
| An incremental PDF with superseded object generations exported duplicate xref object numbers and needed reader repair | An isolated PDFDocument subclass removes only superseded, unreachable generations before saving. Conflicting reachable generations fail atomically. Classic exported xrefs are checked against object headers and trailer size before acceptance. Shared PDFDocument methods are unchanged. |
| Page 2 continuation appeared after unrelated sections at the end of the document | Carry pages are inserted immediately after the source or contiguous continuation pages. Original subsequent pages, their object coordinates and validation checks are remapped. |
| Page reconstruction lost bookmark targets | Outlines, named destinations and other exact page references are retargeted to the replacement page after page-tree removal. |
| A table quantity could not grow from 4 to 12 despite spare cell space | Width expansion is allowed only when painted horizontal and vertical borders independently prove an enclosing cell, with original padding and neighboring text clearance retained. Other collision checks remain enforced. |
| Removing an isolated heading moved two-column text | Repeated aligned column lanes prevent unsafe upward compaction; the heading is removed while the columns retain their positions. |
| OCR could be clicked before the scan was ready, and restoring a draft could leave controls disabled | OCR/Add text wait for rendering to finish; draft locks refresh control state on success and failure. Recognition and confidence behavior are unchanged. |

Entry points and affected module imports use release `2026-11-29-pdf-integrity` to avoid mixing cached versions.

## Local validation

- Document Editor unit suite: **170 passed, zero failed or skipped**, including seven new revision/xref, cell-boundary, page-reference and carry-order tests.
- All nine existing PDF/OCR regression scripts passed. The OCR draft regression was additionally extended to assert controls are re-enabled after successful and failed restoration, then passed again.
- Exact supplied PDF at **1280px and 390px**: **10 supported cases passed at each width; zero failures**. An eleventh case records the form-filling scope limitation, not a feature pass. Cases cover unchanged export, growth, Enter, deletion/upward flow, column safety, table edits, links/captions, image resizing, OCR correction/searchable export and pagination, with Undo/Redo/recovery where applicable.
- Independent PyMuPDF/pypdf inspection checks edited exports without repair, expected text order, page/bookmark destinations, fields, links and protected content.
- Ten-PDF corpus: first run **38 passed, one failed** at PDF06 OCR after no-edit export. This diagnosed the draft-restore toolbar defect above. After the fix, PDF06 passed **3/3** (open, unchanged export, live OCR). The first failure is retained in the evidence rather than counted as a pass.
- TXT, DOCX, XLSX and CSV editing/export passed; delivery simulation and download retry bytes passed at phone width.
- Replacement and zoom browser regressions passed at desktop and phone widths. Word paragraph/table continuation regressions passed, including all 24 table cells and Undo/Redo.
- Mixed native-to-scan cascade passed: raster bands, existing images, new image, hyperlink and searchable/native text survived.
- Whitespace and source isolation checks passed.

## Release and freeze boundary

Local regression fixes are complete. Deployment and public verification are recorded below when completed.

Existing PDF form values and controls are preserved; **filling PDF fields is unavailable** and the interface now says so explicitly. This was previously an overstated capability, not a passing feature. Physical iPhone saving remains unverified; browser simulation is not device acceptance. These boundaries remain part of freeze review. This report does not declare the tool frozen or certify arbitrary PDFs.
