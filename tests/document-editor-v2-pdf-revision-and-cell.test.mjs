import test from 'node:test';import assert from 'node:assert/strict';import{createRequire}from'node:module';
const shared=createRequire(import.meta.url)('../assets/vendor/pdf-lib.js');globalThis.PDFLib=shared;
const originalLoad=shared.PDFDocument.load,originalSave=shared.PDFDocument.prototype.save;
const{PDFDocument,PDFName}=await import('../documents/document-editor-v2-lab/pdf-engine/fortress/src/core/pdf-lib.js');
const{validateClassicXref}=await import('../documents/document-editor-v2-lab/pdf-engine/fortress/src/core/pdf-revision-context.js');
const{validateStructure}=await import('../documents/document-editor-v2-lab/pdf-engine/fortress/src/export/structural-validator.js');
const{enclosedCellWidth}=await import('../documents/document-editor-v2-lab/pdf-engine/fortress/src/editing/table-cell-space.js');
async function revised(){
 const doc=await shared.PDFDocument.create();doc.addPage([300,300]).drawText('Original source text');const field=doc.getForm().createTextField('Keep');field.setText('Retain me');field.addToPage(doc.getPage(0),{x:30,y:40,width:120,height:22});
 const bytes=await doc.save({useObjectStreams:false}),text=Buffer.from(bytes).toString('latin1'),previous=Number(/startxref\s+(\d+)\s+%%EOF/.exec(text)[1]),root=doc.context.trailerInfo.Root;
 const offset=bytes.length,object=`${root.objectNumber} 1 obj\n${doc.catalog.toString()}\nendobj\n`,xref=offset+Buffer.byteLength(object,'latin1');
 return new Uint8Array(Buffer.concat([Buffer.from(bytes),Buffer.from(object+`xref\n${root.objectNumber} 1\n${String(offset).padStart(10,'0')} 00001 n \ntrailer\n<< /Size ${doc.context.largestObjectNumber+1} /Root ${root.objectNumber} 1 R /Prev ${previous} >>\nstartxref\n${xref}\n%%EOF\n`,'latin1')]));
}
test('isolated revised-PDF export keeps current generation, form values and valid xrefs without patching shared library',async()=>{
 const doc=await PDFDocument.load(await revised());assert.equal(doc.context.trailerInfo.Root.generationNumber,1);
 const rootNumber=doc.context.trailerInfo.Root.objectNumber;assert.equal(doc.context.enumerateIndirectObjects().filter(([ref])=>ref.objectNumber===rootNumber).length,2);
 const bytes=await doc.save({useObjectStreams:false,updateFieldAppearances:false});assert.deepEqual(validateClassicXref(bytes),{ok:true,checked:true});
 const reopened=await PDFDocument.load(bytes);assert.equal(reopened.getForm().getTextField('Keep').getText(),'Retain me');assert.equal(reopened.context.trailerInfo.Root.generationNumber,1);assert.equal(reopened.getPageCount(),1);
 assert.equal(shared.PDFDocument.load,originalLoad);assert.equal(shared.PDFDocument.prototype.save,originalSave);
});
test('conflicting reachable generations are refused atomically instead of redirecting references',async()=>{
 const doc=await PDFDocument.load(await revised()),root=doc.context.trailerInfo.Root,old=shared.PDFRef.of(root.objectNumber,0);
 doc.catalog.set(PDFName.of('ConflictingRoot'),old);const count=doc.context.enumerateIndirectObjects().length;
 await assert.rejects(()=>doc.save({useObjectStreams:false}),e=>e.code==='PDF_OBJECT_GENERATION_CONFLICT');assert.equal(doc.context.enumerateIndirectObjects().length,count);
});
test('strict output validation rejects a wrong xref size even when a permissive reader can recover it',async()=>{
 const d=await PDFDocument.create();d.addPage();const b=await d.save({useObjectStreams:false});const broken=new Uint8Array(Buffer.from(Buffer.from(b).toString('latin1').replace(/\/Size \d+/, '/Size 1'),'latin1'));
 assert.equal(validateClassicXref(broken).ok,false);assert.equal((await validateStructure(broken,1)).ok,false);
 const text=Buffer.from(b).toString('latin1'),corrupt=new Uint8Array(Buffer.from(text.replace(/(xref\s+0 \d+\s+\d{10} \d{5} f\s+)\d{10}/,'$10000000001'),'latin1'));assert.equal(validateClassicXref(corrupt).ok,false);
});
test('cell widening requires enclosing borders and respects neighbouring glyphs and original padding',()=>{
 const block={pageRotation:0,fontSize:10,sourceLines:[[]],lines:[{minX:28,maxX:34,y:25,fontSize:10}]};
 const boxes=[[19.5,0,20.5,50],[79.5,0,80.5,50],[20,-.5,80,.5],[20,49.5,80,50.5]];
 assert.equal(enclosedCellWidth(block,{boxes,items:[]}),44);
 assert.equal(enclosedCellWidth(block,{boxes:boxes.slice(1),items:[]}),null);
 assert.equal(enclosedCellWidth({...block,pageRotation:90},{boxes,items:[]}),null);
 assert.equal(enclosedCellWidth(block,{boxes,items:[{str:'Neighbour',transform:[10,0,0,10,45,25]}]}),14);
});
test('page reconstruction retargets outlines, named destinations, links and structure page references',async()=>{
 const{retargetPageReferences}=await import('../documents/document-editor-v2-lab/pdf-engine/fortress/src/core/page-identity.js');
 const doc=await PDFDocument.create(),old=doc.addPage([300,300]),destination=doc.context.obj([old.ref,PDFName.of('Fit')]);
 const outline=doc.context.obj({Dest:destination}),outlineRef=doc.context.register(outline);doc.catalog.set(PDFName.of('Outlines'),outlineRef);
 const names=doc.context.obj({Dests:{Names:[shared.PDFString.of('Section'),destination]}});doc.catalog.set(PDFName.of('Names'),names);
 const tag=doc.context.obj({Pg:old.ref});doc.catalog.set(PDFName.of('StructTreeRoot'),tag);
 const replacement=doc.insertPage(0,[300,300]);doc.removePage(1);retargetPageReferences(doc,old.ref,replacement.ref);
 assert.equal(destination.get(0).toString(),replacement.ref.toString());assert.equal(tag.get(PDFName.of('Pg')).toString(),replacement.ref.toString());assert.equal(doc.getPageCount(),1);
});
