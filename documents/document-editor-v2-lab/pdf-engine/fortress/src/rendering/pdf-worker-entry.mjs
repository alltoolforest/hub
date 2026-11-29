// Document Editor owns its bootstrap; the frozen Edit PDF worker stays intact.
// The main thread already imports these exact compatibility/retry modules, so
// PDF.js fallback does not introduce a second compatibility dependency graph.
import {ensurePdfjsRuntimeCompat,assertPdfjsRuntimeCompatible} from './browser-compat.js';
import {importPdfModule} from '../../../../../../assets/js/document-editor-v2/module-loader.js?release=2026-11-29-pdf-integrity-r3';
ensurePdfjsRuntimeCompat();
assertPdfjsRuntimeCompatible();
const {WorkerMessageHandler}=await importPdfModule(new URL('../../../../../edit-pdf/fortress/vendor/pdf.worker.mjs',import.meta.url));
export {WorkerMessageHandler};
