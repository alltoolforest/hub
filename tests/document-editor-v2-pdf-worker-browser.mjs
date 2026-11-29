import assert from 'node:assert/strict';import fs from 'node:fs/promises';import{createRequire}from'node:module';
const{PDFDocument}=createRequire(import.meta.url)('../assets/vendor/pdf-lib.js');
const doc=await PDFDocument.create();doc.addPage().drawText('Worker recovery original.',{x:50,y:700,size:16});const source=Buffer.from(await doc.save());
const{chromium}=await import(process.env.PLAYWRIGHT_MODULE||'playwright'),options={headless:true,executablePath:process.env.CHROMIUM_PATH,args:['--no-sandbox']};
if(process.env.HTTPS_PROXY){options.proxy={server:new URL(process.env.HTTPS_PROXY).origin,bypass:'127.0.0.1,localhost'};options.args.push('--ignore-certificate-errors');}
const browser=await chromium.launch(options);
try{const context=await browser.newContext({acceptDownloads:true});let sharedCompatibilityRequests=0,aborted=0,localCompatibilityRequests=0,workerCompatibilityRequests=0;const rawRequests=[];
await context.route('**/document-editor-v2-lab/pdf-engine/fortress/src/rendering/browser-compat.js*',route=>{localCompatibilityRequests++;if(localCompatibilityRequests>1){workerCompatibilityRequests++;return route.abort();}return route.continue();});
await context.route('**/edit-pdf/fortress/vendor/pdf.worker.compat.mjs*',route=>{sharedCompatibilityRequests++;return route.abort();});
await context.route('**/edit-pdf/fortress/src/rendering/browser-compat.js*',route=>{sharedCompatibilityRequests++;return route.abort();});
await context.route('**/edit-pdf/fortress/vendor/pdf.worker.mjs*',route=>{rawRequests.push(route.request().url());if(aborted<2){aborted++;return route.abort();}return route.continue();});
const page=await context.newPage();page.on('dialog',dialog=>dialog.accept());page.setDefaultTimeout(60000);
await page.goto(process.env.DOCUMENT_EDITOR_URL||'http://127.0.0.1:8765/documents/document-editor/');
await page.locator('#document-v2-file').setInputFiles({name:'worker-recovery.pdf',mimeType:'application/pdf',buffer:source});
await page.getByRole('button',{name:'Edit text: Worker recovery original.',exact:true}).click();
await page.getByRole('textbox',{name:'Edit PDF text',exact:true}).fill('Worker recovery changed.');await page.locator('.pdf-done').click();
await page.getByRole('button',{name:'Edit text: Worker recovery changed.',exact:true}).waitFor();
async function verifyExport(){await page.waitForFunction(()=>!document.querySelector('#document-v2-file').disabled);const pending=page.waitForEvent('download');await page.locator('[data-action=export]').click();const bytes=await fs.readFile(await(await pending).path());assert.equal((await PDFDocument.load(bytes)).getPageCount(),1);
const text=await page.evaluate(async data=>{const root=new URL('../../',location.href),{loadPdfjs}=await import(new URL('documents/document-editor-v2-lab/pdf-engine/fortress/src/rendering/pdfjs.js',root)),j=await loadPdfjs(),task=j.getDocument({data:new Uint8Array(data)});try{const pdf=await task.promise,p=await pdf.getPage(1);return(await p.getTextContent()).items.map(x=>x.str).join(' ');}finally{await task.destroy();}},Array.from(bytes));assert.match(text,/Worker recovery changed/);}
await verifyExport();localCompatibilityRequests=0;await page.reload();await page.locator('#document-v2-restore').click();await page.getByRole('button',{name:'Edit text: Worker recovery changed.',exact:true}).waitFor();await verifyExport();
assert.equal(sharedCompatibilityRequests,0,'Document Editor must not fetch the frozen compatibility bootstrap');assert.equal(workerCompatibilityRequests,0,'Worker compatibility must not need a separate request');assert.equal(aborted,2);assert.ok(rawRequests.some(url=>new URL(url).searchParams.has('loadRetry')),'raw worker transport failure must use bounded retry');
console.log('PASS isolated worker bootstrap: two raw worker transport failures recover; frozen compatibility routes blocked; edit/export/reload recovery retain changed text');
}finally{await browser.close();}
