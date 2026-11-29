export * from '../../../../../edit-pdf/fortress/vendor/pdf-lib.esm.min.js';
import {PDFDocument as SharedDocument} from '../../../../../edit-pdf/fortress/vendor/pdf-lib.esm.min.js';
import {pruneSupersededGenerations,validateClassicXref} from './pdf-revision-context.js?release=2026-11-29-pdf-integrity-r3';

// An instance-only adapter: the frozen product keeps the shared class unchanged.
export class PDFDocument extends SharedDocument {
  static async load(bytes,options){const doc=await SharedDocument.load(bytes,options);return Object.setPrototypeOf(doc,PDFDocument.prototype);}
  static async create(options){const doc=await SharedDocument.create(options);return Object.setPrototypeOf(doc,PDFDocument.prototype);}
  async save(options){
    pruneSupersededGenerations(this,globalThis.PDFLib);
    const bytes=await super.save(options),validation=validateClassicXref(bytes);
    if(!validation.ok)throw Object.assign(new Error('The exported PDF has an invalid cross-reference table. Your original file is unchanged.'),{code:validation.reason});
    return bytes;
  }
}
// Object editing needs PDFString; keep this export in the isolated adapter.
export const PDFString=globalThis.PDFLib.PDFString;
