// Local to Document Editor. Never mutate the shared PDF library or its prototypes.
export function pruneSupersededGenerations(doc,types){
  const {PDFRef,PDFDict,PDFArray}=types,context=doc.context,groups=new Map();
  for(const [ref]of context.enumerateIndirectObjects()){
    const list=groups.get(ref.objectNumber)||[];list.push(ref);groups.set(ref.objectNumber,list);
  }
  const duplicates=[...groups.values()].filter(refs=>refs.length>1);
  if(!duplicates.length)return;
  const reachable=new Set(),seen=new WeakSet(),pending=Object.values(context.trailerInfo);
  while(pending.length){
    const value=pending.pop();if(!value||typeof value!=='object')continue;
    if(value instanceof PDFRef){
      const key=value.toString();if(reachable.has(key))continue;
      reachable.add(key);pending.push(context.lookup(value));continue;
    }
    if(seen.has(value))continue;seen.add(value);
    if(value instanceof PDFDict)for(const [,child]of value.entries())pending.push(child);
    else if(value instanceof PDFArray)for(const child of value.asArray())pending.push(child);
    else if(value.dict instanceof PDFDict)pending.push(value.dict);
  }
  // Resolve every group before deleting anything. Two reachable generations
  // cannot both occupy one xref slot, so refuse rather than redirect references.
  const obsolete=[];
  for(const refs of duplicates){
    const live=refs.filter(ref=>reachable.has(ref.toString()));
    if(live.length>1)throw Object.assign(new Error('This PDF contains conflicting active object generations and cannot be exported safely.'),{code:'PDF_OBJECT_GENERATION_CONFLICT'});
    const keep=live[0]||refs.reduce((a,b)=>a.generationNumber>b.generationNumber?a:b);
    obsolete.push(...refs.filter(ref=>ref!==keep));
  }
  for(const ref of obsolete)context.delete(ref);
}

export function validateClassicXref(bytes){
  const fail=reason=>({ok:false,checked:true,reason});
  const ascii=data=>new TextDecoder('latin1').decode(data);
  const tail=ascii(bytes.subarray(Math.max(0,bytes.length-2048))),end=/startxref\s+(\d+)\s+%%EOF\s*$/.exec(tail);
  if(!end)return fail('PDF_STARTXREF_MISSING');
  const offset=Number(end[1]);if(!Number.isSafeInteger(offset)||offset<0||offset>=bytes.length)return fail('PDF_STARTXREF_INVALID');
  if(ascii(bytes.subarray(offset,offset+4))!=='xref')return {ok:true,checked:false,reason:'XREF_STREAM'};
  const section=ascii(bytes.subarray(offset)),trailerIndex=section.indexOf('trailer');
  if(trailerIndex<0)return fail('PDF_XREF_TRAILER_MISSING');
  const lines=section.slice(4,trailerIndex).trim().split(/\r\n|\n|\r/),trailer=section.slice(trailerIndex);
  const sizeMatch=/\/Size\s+(\d+)\b/.exec(trailer);if(!sizeMatch)return fail('PDF_XREF_SIZE_MISSING');
  const size=Number(sizeMatch[1]),seen=new Set();let cursor=0,max=-1;
  while(cursor<lines.length){
    const head=/^\s*(\d+)\s+(\d+)\s*$/.exec(lines[cursor++]);if(!head)return fail('PDF_XREF_SUBSECTION_INVALID');
    const first=Number(head[1]),count=Number(head[2]);
    if(!Number.isSafeInteger(first)||!Number.isSafeInteger(count)||count<1||count>lines.length-cursor)return fail('PDF_XREF_SUBSECTION_TRUNCATED');
    for(let i=0;i<count;i++){
      const entry=/^\s*(\d{10})\s+(\d{5})\s+([nf])\s*$/.exec(lines[cursor++]),number=first+i;
      if(!entry||seen.has(number))return fail('PDF_XREF_ENTRY_INVALID');seen.add(number);max=Math.max(max,number);
      if(entry[3]==='f')continue;
      const position=Number(entry[1]),generation=Number(entry[2]);
      if(position>=offset||position<0)return fail('PDF_XREF_OFFSET_INVALID');
      const header=ascii(bytes.subarray(position,Math.min(bytes.length,position+64)));
      if(!new RegExp(`^${number}\\s+${generation}\\s+obj\\b`).test(header))return fail('PDF_XREF_OBJECT_MISMATCH');
    }
  }
  if(size<=max)return fail('PDF_XREF_SIZE_INVALID');
  return {ok:true,checked:true};
}
