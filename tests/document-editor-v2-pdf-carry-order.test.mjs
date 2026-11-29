import test from 'node:test';import assert from 'node:assert/strict';import{createRequire}from'node:module';
globalThis.PDFLib=createRequire(import.meta.url)('../assets/vendor/pdf-lib.js');
const{PDFDocument}=await import('../documents/document-editor-v2-lab/pdf-engine/fortress/src/core/pdf-lib.js');
const{cascadeOverflowIntoExistingPages}=await import('../documents/document-editor-v2-lab/pdf-engine/fortress/src/export/cascade-page-flow.js');
const{mapFlowRectangle}=await import('../documents/document-editor-v2-lab/pdf-engine/fortress/src/export/flow-map.js');
for(const mode of['none','gapped','unsafe-geometry','crossing-graphic'])test(`middle-page carry precedes untouched sections and maps later fields (${mode})`,async()=>{
 const doc=await PDFDocument.create();for(let i=0;i<4;i++)doc.addPage([300,300]).drawText(i?'Following section '+i:'Closing source line',{x:35,y:20,size:10});
 if(mode==='crossing-graphic')doc.getPage(1).drawRectangle({x:10,y:110,width:280,height:8});
 const geometry={pageIndex:1,width:300,height:300,textTopY:240,textBottomY:60,bodyTopY:250,footerGuardTop:20,contentBand:{left:20,right:280}};
 const pages=mode==='gapped'?[{pageIndex:2}]:mode==='unsafe-geometry'?[{...geometry,width:100}]:mode==='crossing-graphic'?[geometry]:[];
 const references=doc.getPages().map(p=>p.ref.toString());const source=doc.getPage(0),result=await cascadeOverflowIntoExistingPages(doc,{sourcePageIndex:0,sourceDonorPage:source,plan:{cascadePages:pages},overflowBottom:0,overflowTop:40,bandLeft:20,bandRight:280,width:300,height:300});
 assert.equal(result.applied,true);assert.equal(result.insertedPageCount,1);assert.equal(result.appendedPageCount,0);assert.equal(doc.getPageCount(),5);assert.equal(doc.getPage(2).ref.toString(),references[1]);
 assert.equal(mapFlowRectangle({x:30,y:50,width:70,height:20},2,[{pageIndex:0,...result}]).pageIndex,3);
 assert.equal(result.flowSlices.find(s=>s.sourcePageIndex===0).destinationPageIndex,1);
});
