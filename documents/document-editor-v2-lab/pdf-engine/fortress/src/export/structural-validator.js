import { PDFDocument } from '../core/pdf-lib.js?release=2026-11-29-pdf-integrity-r4';
import {validateClassicXref} from '../core/pdf-revision-context.js?release=2026-11-29-pdf-integrity-r4';
export async function validateStructure(bytes,expectedPages){
  try{const xref=validateClassicXref(bytes);if(!xref.ok)return {...xref,pageCount:null};const doc=await PDFDocument.load(bytes,{ignoreEncryption:true,updateMetadata:false});const pageCount=doc.getPageCount();return {ok:pageCount===expectedPages,pageCount};}catch(err){return {ok:false,error:String(err)};}
}
