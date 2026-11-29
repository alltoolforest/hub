import { validateStructure } from './structural-validator.js?release=2026-11-29-pdf-integrity-r3';
import { validateExtraction } from './extraction-validator.js';
import { validateRenderable } from './render-validator.js';

export async function validateRoundTrip(bytes,{expectedPages,checks}){
  const structural=await validateStructure(bytes,expectedPages);
  if(!structural.ok)return {ok:false,structural,extraction:null,render:null,textVerified:false};
  const extraction=await validateExtraction(bytes,checks||[]);
  const pageIndexes=(checks||[]).map(c=>c.pageIndex);
  const render=await validateRenderable(bytes,pageIndexes);
  return {
    ok:structural.ok&&render.ok&&extraction.ok,
    structural,
    extraction,
    render,
    textVerified:extraction.ok,
    warning:extraction.ok?null:'TEXT_EXTRACTION_VERIFICATION_FAILED',
  };
}
