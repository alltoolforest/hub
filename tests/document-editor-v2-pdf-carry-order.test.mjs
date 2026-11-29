import test from 'node:test';import assert from 'node:assert/strict';import{createRequire}from'node:module';
globalThis.PDFLib=createRequire(import.meta.url)('../assets/vendor/pdf-lib.js');
const{PDFDocument}=await import('../documents/document-editor-v2-lab/pdf-engine/fortress/src/core/pdf-lib.js');
const{cascadeOverflowIntoExistingPages}=await import('../documents/document-editor-v2-lab/pdf-engine/fortress/src/export/cascade-page-flow.js');
const{mapFlowRectangle}=await import('../documents/document-editor-v2-lab/pdf-engine/fortress/src/export/flow-map.js');
for(const gapped of[false,true])test(`middle-page carry precedes unrelated sections and maps later fields (${gapped?'missing intermediate geometry':'no following geometry'})`,async()=>{
 const doc=await PDFDocument.create();for(let i=0;i<4;i++)doc.addPage([300,300]).drawText(i?'Following section '+i:'Closing source line',{x:35,y:20,size:10});
 const references=doc.getPages().map(p=>p.ref.toString());const source=doc.getPage(0),result=await cascadeOverflowIntoExistingPages(doc,{sourcePageIndex:0,sourceDonorPage:source,plan:{cascadePages:gapped?[{pageIndex:2}]:[]},overflowBottom:0,overflowTop:40,bandLeft:20,bandRight:280,width:300,height:300});
 assert.equal(result.applied,true);assert.equal(result.insertedPageCount,1);assert.equal(result.appendedPageCount,0);assert.equal(doc.getPageCount(),5);assert.equal(doc.getPage(2).ref.toString(),references[1]);
 assert.equal(mapFlowRectangle({x:30,y:50,width:70,height:20},2,[{pageIndex:0,...result}]).pageIndex,3);
 assert.equal(result.flowSlices.find(s=>s.sourcePageIndex===0).destinationPageIndex,1);
});
