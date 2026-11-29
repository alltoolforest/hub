import {PDFRef,PDFDict,PDFArray} from './pdf-lib.js?release=2026-11-29-pdf-integrity-r3';

// Reconstructed pages get a new object reference. Retarget destinations and
// structure/widget page references after removing the old page-tree entry;
// the detached donor object remains available for subsequent slice embedding.
export function retargetPageReferences(doc,previous,replacement){
  const matches=value=>value instanceof PDFRef&&value.objectNumber===previous.objectNumber&&value.generationNumber===previous.generationNumber;
  const pending=doc.context.enumerateIndirectObjects().map(([,object])=>object),seen=new WeakSet();
  while(pending.length){
    const value=pending.pop();if(!value||typeof value!=='object'||seen.has(value))continue;seen.add(value);
    if(value instanceof PDFDict){for(const [key,child]of value.entries()){if(matches(child))value.set(key,replacement);else if(!(child instanceof PDFRef))pending.push(child);}}
    else if(value instanceof PDFArray){for(let i=0;i<value.size();i++){const child=value.get(i);if(matches(child))value.set(i,replacement);else if(!(child instanceof PDFRef))pending.push(child);}}
    else if(value.dict instanceof PDFDict)pending.push(value.dict);
  }
}
