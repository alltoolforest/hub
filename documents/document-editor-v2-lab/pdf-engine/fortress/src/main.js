import {mapFlowRectangle} from './export/flow-map.js';
import {sourceDigest, nativeDraft, validateNativeDraft} from './workspace/native-draft.js';
import { loadPdfForEditing } from './core/pdf-loader.js?release=2026-11-29-pdf-integrity-r3';
import { DocumentModel, getPageContentStreams } from './core/document-model.js?release=2026-11-29-pdf-integrity-r3';
import { applyDocumentSafety } from './core/classifier.js?release=2026-11-29-pdf-integrity-r3';
import { PdfRenderer, configurePdfWorker } from './rendering/renderer.js';
import { extractVisualText } from './rendering/text-layer.js';
import { buildLogicalBlocks } from './text/text-blocks.js';
import { mapBlocksToSources } from './mapping/source-mapper.js?release=2026-11-29-pdf-integrity-r3';
import { pdfRectToScreen, screenPointToPdf } from './utils/coordinates.js';
import { InlineEditor } from './editing/inline-editor.js';
import { createEditTransaction, createInsertTransaction } from './editing/edit-transaction.js';
import { History } from './editing/history.js';
import { ViewportController } from './mobile/viewport-controller.js';
import { exportEditedPdf } from './export/exporter.js?release=2026-11-29-pdf-integrity-r3';
import { planInsertionReflow } from './layout/reflow-planner.js';
import { replanDependentInsertions } from './dependent-insert-replan.js';

export { configurePdfWorker };

const EDITABLE_TIERS=new Set(['DIRECT_EDIT','FONT_SUBSTITUTION']);
const isEditable=(block)=>EDITABLE_TIERS.has(block?.tier);

function lineHitBounds(line,block){
  const size=Math.max(1,line?.fontSize||block?.fontSize||12);
  const x=Number.isFinite(line?.minX)?line.minX:(block?.bounds?.x||0);
  const maxX=Number.isFinite(line?.maxX)?line.maxX:(x+(block?.bounds?.width||1));
  const baseline=Number.isFinite(line?.y)?line.y:(block?.bounds?.y||0);
  return {x,y:baseline-size*.30,width:Math.max(2,maxX-x),height:Math.max(4,size*1.18)};
}

function insertedHitBounds(tx){
  const size=Math.max(6,Number(tx.fontSize)||12);
  const lineHeight=Math.max(size,Number(tx.lineHeight)||size*1.2);
  const lineCount=Math.max(1,Number(tx._renderedLineCount)||String(tx.replacementUnicode||'').split('\n').length);
  const longest=Math.max(1,...String(tx.replacementUnicode||'').split('\n').map(s=>Array.from(s).length));
  const approxWidth=Math.max(28,Math.min(Number(tx._renderedWidth)||Number(tx.maxWidth)||300,longest*size*.58));
  const height=(lineCount-1)*lineHeight+size*1.2;
  return {x:tx.x,y:tx.y-(lineCount-1)*lineHeight-size*.28,width:approxWidth,height};
}

function inferBlockStyle(block){
  const raw=[block?.fontName,block?.lines?.[0]?.fontName,block?.sourceRuns?.[0]?.fontContext?.baseFont].filter(Boolean).join(' ').toLowerCase();
  const fontFamily=/courier|mono/.test(raw)?'mono':(/times|serif|roman/.test(raw)?'serif':'sans');
  const bold=/bold|black|semibold|demi/.test(raw);
  const italic=/italic|oblique/.test(raw);
  const fontSize=Math.max(6,Math.min(72,Number(block?.lines?.[0]?.fontSize||block?.fontSize)||12));
  return {fontFamily,fontSize,bold,italic};
}

function stylesDiffer(a,b){
  return a.fontFamily!==b.fontFamily||Math.abs(Number(a.fontSize)-Number(b.fontSize))>.15||!!a.bold!==!!b.bold||!!a.italic!==!!b.italic||(a.textColor!=null&&a.textColor!==b.textColor);
}

function shiftBlock(block,dy){
  if(!dy)return block;
  return {
    ...block,
    bounds:block.bounds?{...block.bounds,y:block.bounds.y+dy}:block.bounds,
    lines:(block.lines||[]).map(line=>({
      ...line,
      y:Number.isFinite(line.y)?line.y+dy:line.y,
      bounds:line.bounds?{...line.bounds,y:line.bounds.y+dy}:line.bounds,
      runs:(line.runs||[]).map(run=>({...run,y:Number.isFinite(run.y)?run.y+dy:run.y})),
    })),
  };
}

export function createAdvancedPdfTextEngine({container,workerUrl,onStatus=()=>{},onWarning=()=>{},onError=()=>{},onChange=()=>{},onExport=()=>{}}={}){
  if(!container)throw new Error('container is required');
  if(workerUrl)configurePdfWorker(workerUrl);
  let originalBytes=null,pdfDoc=null,model=null,renderer=null,previewRenderer=null,fileName='document.pdf',pageIndex=0,zoom=1,analysis=null;
  let draftSource=null;
  let replacementBatch=false;
  const notifyChange=onChange;
  onChange=(...args)=>{if(!replacementBatch)notifyChange(...args);};
  let previewToken=0;
  let addTextMode=false;
  let activeTextInput=null;
  let activeInputScale=1;
  let formatContext='none',recolorExisting=false;
  let currentPageGeometry=null;
  let previewReflowMetrics=[];
  const txByBlock=new Map();
  const history=new History(40);

  container.innerHTML='';
  container.classList.add('pdf-fortress-host');
  const root=document.createElement('div');root.className='pdf-fortress';
  const top=document.createElement('div');top.className='pdf-fortress-top';
  const back=button('Close','Close document');
  const name=document.createElement('div');name.className='pdf-fortress-name';name.textContent=fileName;
  const addText=button('Add text','Add new text or paragraph');
  addText.classList.add('pdf-add-text-button');
  const formatTools=document.createElement('div');formatTools.className='pdf-insert-tools pdf-format-tools';formatTools.hidden=true;
  const familySelect=document.createElement('select');familySelect.className='pdf-format-select';familySelect.setAttribute('aria-label','Text font family');
  familySelect.append(new Option('Serif','serif'),new Option('Sans','sans'),new Option('Mono','mono'));
  const sizeSelect=document.createElement('select');sizeSelect.className='pdf-format-select pdf-size-select';sizeSelect.setAttribute('aria-label','Text font size');
  for(const size of [6,8,9,10,11,12,14,16,18,20,24,28,32,36,48,60,72])sizeSelect.append(new Option(`${size} pt`,String(size),false,size===12));
  const bold=button('B','Bold text');bold.classList.add('pdf-format-toggle');bold.setAttribute('aria-pressed','false');
  const italic=button('I','Italic text');italic.classList.add('pdf-format-toggle','pdf-format-italic');italic.setAttribute('aria-pressed','false');
  const textColor=document.createElement('input');textColor.type='color';textColor.value='#000000';textColor.className='pdf-format-color';textColor.setAttribute('aria-label','Text colour');
  formatTools.append(familySelect,sizeSelect,bold,italic,textColor);
  const undo=button('Undo','Undo');
  const redo=button('Redo','Redo');
  const save=button('Save a copy','Save a copy','primary');
  top.append(back,name,addText,formatTools,undo,redo,save);
  const docArea=document.createElement('div');docArea.className='pdf-fortress-doc';
  const footer=document.createElement('div');footer.className='pdf-fortress-footer';
  const prev=button('‹','Previous page');
  const pageLabel=document.createElement('span');
  const next=button('›','Next page');
  const zoomControl=document.createElement('label');zoomControl.textContent='Zoom ';
  Object.assign(zoomControl.style,{display:'inline-flex',alignItems:'center',gap:'6px',minWidth:'0',flex:'0 1 260px'});
  const zoomSlider=document.createElement('input');zoomSlider.type='range';zoomSlider.min='60';zoomSlider.max='200';zoomSlider.step='5';zoomSlider.value='100';zoomSlider.setAttribute('aria-label','PDF zoom');
  Object.assign(zoomSlider.style,{width:'clamp(90px,20vw,180px)',minWidth:'60px',minHeight:'44px',margin:'0',accentColor:'var(--pdf-editor-focus,#2563eb)'});
  const zoomValue=document.createElement('output');zoomValue.setAttribute('aria-hidden','true');zoomValue.style.minWidth='42px';zoomControl.append(zoomSlider,zoomValue);
  const status=document.createElement('div');status.className='pdf-fortress-status';status.setAttribute('role','status');
  footer.append(prev,pageLabel,next,zoomControl,status);
  const overflowPreview=document.createElement('details');overflowPreview.className='pdf-overflow-preview';overflowPreview.hidden=true;
  root.append(top,docArea,footer,overflowPreview);
  container.append(root);
  const viewportCtl=new ViewportController(docArea);
  let inline=null;
  let insertEditorCleanup=null;
  function hasPendingEdit(){return !!activeTextInput?.isConnected;}
  function requireFinishedEdit(){
    if(!hasPendingEdit())return true;
    setStatus('Press Done to finish this text edit before saving, changing pages, zooming, or using Undo/Redo.','warning');
    activeTextInput.focus();return false;
  }

  function button(text,label,kind=''){
    const b=document.createElement('button');
    b.type='button';b.textContent=text;b.setAttribute('aria-label',label);b.className=`pdf-btn ${kind==='primary'?'pdf-btn-primary':''}`;
    return b;
  }
  function setStatus(msg,kind=''){status.textContent=msg||'';status.dataset.kind=kind;onStatus(msg);}
  function updateHistory(){undo.disabled=!history.state.canUndo;redo.disabled=!history.state.canRedo;}
  function syncZoom(){zoomSlider.value=String(Math.round(zoom*100));zoomValue.textContent=`${Math.round(zoom*100)}%`;zoomSlider.setAttribute('aria-valuetext',zoomValue.textContent);}
  function updatePageLabel(){syncZoom();pageLabel.textContent=pdfDoc?`${pageIndex+1} / ${pdfDoc.getPageCount()}`:'—';}
  function currentText(block){const tx=txByBlock.get(block.id);return tx?.displayUnicode??tx?.replacementUnicode??block.text;}
  function currentFormatStyle(){return {fontFamily:['serif','sans','mono'].includes(familySelect.value)?familySelect.value:'serif',fontSize:Number(sizeSelect.value)||12,bold:bold.getAttribute('aria-pressed')==='true',italic:italic.getAttribute('aria-pressed')==='true',textColor:formatContext==='existing'&&!recolorExisting?null:(/^#[0-9a-f]{6}$/i.test(textColor.value)?textColor.value:'#000000')};}
  function metricsForPage(index=pageIndex){return previewReflowMetrics.filter(m=>m.pageIndex===index&&(Number(m.delta)>0||m.direction==='UP'&&(m.outputPageIndex==null||m.outputPageIndex===index)));}

  function visualBlock(block,ignoreUp=false){
    let out=block;
    for(const metric of metricsForPage(block.pageIndex)){
      if(ignoreUp&&metric.direction==='UP')continue;
      const top=(out.bounds?.y||0)+(out.bounds?.height||0);
      if(top<=Number(metric.cutY)+.75)out=shiftBlock(out,metric.direction==='UP'?Number(metric.shiftY||0):-Number(metric.delta||0));
    }
    return out;
  }

  function visualInsertedTransaction(tx){
    const all=[...txByBlock.values()];
    const txIndex=all.findIndex(item=>item.id===tx.id);
    let y=Number(tx.y)||0;
    const size=Math.max(6,Number(tx.fontSize)||12);
    for(const metric of metricsForPage(tx.pageIndex)){
      if(metric.direction!=='UP'&&Number(metric.sequenceIndex)<=txIndex)continue;
      const top=y+size*.9;
      if(top<=Number(metric.cutY)+.75)y+=metric.direction==='UP'?Number(metric.shiftY||0):-Number(metric.delta||0);
    }
    return {...tx,y};
  }

  function setToggle(buttonEl,active){
    buttonEl.setAttribute('aria-pressed',String(!!active));
    buttonEl.classList.toggle('is-active',!!active);
  }

  function setFormatControls(style,{context='none',show=true}={}){
    familySelect.value=['serif','sans','mono'].includes(style?.fontFamily)?style.fontFamily:'serif';
    const requested=Math.max(6,Math.min(72,Number(style?.fontSize)||12));
    const available=[...sizeSelect.options].map(o=>Number(o.value));
    const nearest=available.reduce((best,n)=>Math.abs(n-requested)<Math.abs(best-requested)?n:best,available[0]);
    sizeSelect.value=String(nearest);
    setToggle(bold,!!style?.bold);
    setToggle(italic,!!style?.italic);
    textColor.value=/^#[0-9a-f]{6}$/i.test(style?.textColor||'')?style.textColor:'#000000';
    formatContext=context;
    recolorExisting=context==='existing'&&!!style?.textColor;
    textColor.hidden=false;
    formatTools.hidden=!show;
    updateActiveInputFormatting();
  }

  function hideFormatToolsIfIdle(){
    if(addTextMode)return;
    formatContext='none';
    formatTools.hidden=true;
    activeTextInput=null;
    activeInputScale=1;
  }

  function updateActiveInputFormatting(){
    if(!activeTextInput)return;
    const style=currentFormatStyle();
    activeTextInput.style.fontFamily=style.fontFamily==='sans'?'Arial, sans-serif':(style.fontFamily==='mono'?'Courier New, monospace':'Times New Roman, serif');
    activeTextInput.style.fontWeight=style.bold?'700':'400';
    activeTextInput.style.fontStyle=style.italic?'italic':'normal';
    activeTextInput.style.color=style.textColor||'var(--pdf-editor-text,#111)';
    activeTextInput.style.fontSize=`${Math.max(16,style.fontSize*Math.max(activeInputScale,.1))}px`;
  }

  function setAddTextMode(enabled,{announce=true}={}){
    addTextMode=!!enabled;
    addText.classList.toggle('is-active',addTextMode);
    addText.setAttribute('aria-pressed',String(addTextMode));
    docArea.classList.toggle('pdf-add-text-mode',addTextMode);
    if(addTextMode){
      if(formatContext==='none')setFormatControls({fontFamily:'serif',fontSize:12,bold:false,italic:false},{context:'insert-new',show:true});
      else formatTools.hidden=false;
    }else if(!activeTextInput){
      hideFormatToolsIfIdle();
    }
    if(announce)setStatus(addTextMode?'Add Text is on — choose formatting, then click anywhere on the PDF.':'Click existing text to edit and format it, or choose Add text for a new paragraph.');
  }

  async function open(file){
    try{
      setStatus('Reading document…');
      let bytes;
      if(file instanceof Uint8Array)bytes=file;
      else if(file instanceof ArrayBuffer)bytes=new Uint8Array(file);
      else{bytes=new Uint8Array(await file.arrayBuffer());fileName=file.name||fileName;}
      name.textContent=fileName;
      previewToken++;
      insertEditorCleanup?.();insertEditorCleanup=null;
      previewRenderer?.destroy();previewRenderer=null;
      renderer?.destroy();
      const loaded=await loadPdfForEditing(bytes);
      originalBytes=loaded.originalBytes;
      draftSource=await sourceDigest(originalBytes);
      pdfDoc=loaded.pdfDoc;
      model=new DocumentModel(pdfDoc);
      renderer=new PdfRenderer(originalBytes);
      await renderer.load();
      pageIndex=0;zoom=1;txByBlock.clear();history.undoStack=[];history.redoStack=[];updateHistory();
      activeTextInput=null;formatContext='none';formatTools.hidden=true;previewReflowMetrics=[];currentPageGeometry=null;setAddTextMode(false,{announce:false});
      await renderPage();
      return {pageCount:loaded.pageCount,flags:model.flags};
    }catch(e){setStatus(e.message,'error');onError(e);throw e;}
  }

  async function analyzePage(index=pageIndex,{announce=true}={}){
    if(!pdfDoc)throw new Error('No PDF open');
    if(announce)setStatus('Finding editable text…');
    const visual=await extractVisualText(renderer,index);
    const blocks=buildLogicalBlocks(visual.items,{pageIndex:index,pageRotation:model.page(index).rotation});
    const streams=getPageContentStreams(pdfDoc,index);
    const mapped=mapBlocksToSources(pdfDoc,index,streams,blocks);
    const safe=applyDocumentSafety(mapped.blocks,model.flags,{pageIndex:index});
    analysis={pageIndex:index,blocks:safe,sourceRuns:mapped.sourceRuns,streams};
    const editable=safe.filter(isEditable).length;
    if(announce)setStatus(editable?`${editable} editable text region${editable===1?'':'s'} — click text to edit and format`:'No safely editable existing text detected — Add text is still available');
    return analysis;
  }

  async function renderPage({announce=true}={}){
    inline?.cancel();
    insertEditorCleanup?.();insertEditorCleanup=null;
    activeTextInput=null;activeInputScale=1;
    if(!addTextMode){formatContext='none';formatTools.hidden=true;}
    docArea.innerHTML='';
    updatePageLabel();
    const wrap=document.createElement('div');wrap.className='pdf-page-wrap';
    const canvas=document.createElement('canvas');canvas.className='pdf-page-canvas';
    const layer=document.createElement('div');layer.className='pdf-hit-layer';
    wrap.append(canvas,layer);docArea.append(wrap);
    const displayRenderer=previewRenderer||renderer;
    const originalInfo=await renderer.pageInfo(pageIndex);
    const outputPageIndex=previewRenderer?mapFlowRectangle({x:0,y:originalInfo.height-.2,width:.1,height:.1},pageIndex,previewReflowMetrics).pageIndex:pageIndex;
    const info=await displayRenderer.pageInfo(outputPageIndex);
    currentPageGeometry={width:info.width,height:info.height,rotation:info.rotation};
    const fit=Math.min(Math.max((docArea.clientWidth-24)/Math.max(info.width,1),.25),2.5);
    const scale=fit*zoom;
    const r=await displayRenderer.render(outputPageIndex,canvas,{scale});
    wrap.style.width=`${r.cssWidth}px`;wrap.style.height=`${r.cssHeight}px`;layer.style.width=`${r.cssWidth}px`;layer.style.height=`${r.cssHeight}px`;
    analysis=await analyzePage(pageIndex,{announce});
    layer.__matrix=r.matrix;

    layer.addEventListener('click',(evt)=>{
      if(!addTextMode||evt.target!==layer)return;
      beginInsertEditor(layer,r.matrix,evt).catch(error=>{setStatus(error.code||error.message,'error');onError(error);});
    });

    for(const block of analysis.blocks){
      if(!isEditable(block))continue;
      const existingTx=txByBlock.get(block.id);
      if(existingTx?.expandedInsertId||existingTx&&!String(currentText(block)).trim())continue;
      const shown=visualBlock(block);
      const lines=shown.lines?.length?shown.lines:[{text:shown.text,...shown.bounds,minX:shown.bounds?.x,maxX:(shown.bounds?.x||0)+(shown.bounds?.width||1),y:(shown.bounds?.y||0)+(shown.fontSize||12)*.3,fontSize:shown.fontSize||12}];
      const visibleLines=existingTx?lines.slice(0,Math.max(1,String(currentText(block)).replace(/\r\n?/g,'\n').split('\n').length)):lines;
      for(const line of visibleLines){
        const rect=pdfRectToScreen(r.matrix,lineHitBounds(line,shown));
        const hit=document.createElement('button');
        hit.type='button';
        hit.className=`pdf-hit pdf-hit-${block.tier.toLowerCase()}`;hit.dataset.blockId=block.id;hit.dataset.lineIndex=String(Math.max(0,lines.indexOf(line)));
        Object.assign(hit.style,{left:`${rect.left}px`,top:`${rect.top}px`,width:`${Math.max(rect.width,4)}px`,height:`${Math.max(rect.height,4)}px`});
        hit.title=addTextMode?'Place new text here':'Click to edit and format text';
        hit.setAttribute('aria-label',`Edit text: ${currentText(block).slice(0,100)}`);
        hit.addEventListener('click',(evt)=>{
          evt.stopPropagation();
          if(addTextMode)beginInsertEditor(layer,r.matrix,evt).catch(error=>{setStatus(error.code||error.message,'error');onError(error);});
          else beginEdit(block,shown,layer,r.matrix,evt);
        });
        layer.append(hit);
      }
    }

    for(const tx of txByBlock.values()){
      if(tx.kind!=='INSERT_TEXT'||tx.pageIndex!==pageIndex)continue;
      const shownTx=visualInsertedTransaction(tx);
      const rect=pdfRectToScreen(r.matrix,insertedHitBounds(shownTx));
      const hit=document.createElement('button');
      hit.type='button';hit.className='pdf-hit pdf-hit-inserted';hit.title=addTextMode?'Place new text here':'Click to edit and format added text';
      Object.assign(hit.style,{left:`${rect.left}px`,top:`${rect.top}px`,width:`${Math.max(rect.width,12)}px`,height:`${Math.max(rect.height,12)}px`});
      hit.setAttribute('aria-label',`Edit added text: ${tx.replacementUnicode.slice(0,100)}`);
      hit.addEventListener('click',(evt)=>{
        evt.stopPropagation();
        if(addTextMode)beginInsertEditor(layer,r.matrix,evt).catch(error=>{setStatus(error.code||error.message,'error');onError(error);});
        else beginInsertEditor(layer,r.matrix,evt,tx).catch(error=>{setStatus(error.code||error.message,'error');onError(error);});
      });
      layer.append(hit);
    }
    await refreshOverflowPreview();
  }

  async function refreshOverflowPreview(){
    overflowPreview.replaceChildren();
    const display=previewRenderer,count=display?.doc?.numPages||0;
    overflowPreview.hidden=!(pdfDoc&&count>pdfDoc.getPageCount());
    if(overflowPreview.hidden)return;
    const summary=document.createElement('summary');summary.textContent=`Expanded PDF preview (${count} pages)`;summary.style.minHeight='44px';
    const help=document.createElement('p');help.textContent='Your text and following content continue on these pages. Edit a flowing paragraph from its starting page.';
    const label=document.createElement('label'),select=document.createElement('select');label.textContent='Output page ';select.setAttribute('aria-label','Expanded PDF output page');
    for(let i=0;i<count;i++)select.append(new Option(`Page ${i+1}`,String(i)));
    select.value=String(Math.min(pageIndex+1,count-1));label.append(select);
    const frame=document.createElement('div');Object.assign(frame.style,{maxHeight:'65vh',overflow:'auto'});
    const canvas=document.createElement('canvas');canvas.setAttribute('aria-label','Expanded PDF page preview');frame.append(canvas);overflowPreview.append(summary,help,label,frame);
    let serial=0,paint=Promise.resolve();
    const draw=()=>{const token=++serial,index=Number(select.value);paint=paint.catch(()=>{}).then(async()=>{if(token!==serial||display!==previewRenderer)return;try{const info=await display.pageInfo(index);if(token!==serial||display!==previewRenderer)return;await display.render(index,canvas,{scale:Math.min(1.5,Math.max(.3,(docArea.clientWidth-24)/info.width))});}catch(error){if(display===previewRenderer)setStatus(error.message,'error');}});return paint;};
    select.addEventListener('change',draw);overflowPreview.ontoggle=()=>{if(overflowPreview.open)draw();};
  }

  async function buildPreviewForTransactions(transactions){
    if(!transactions.length)return null;
    return exportEditedPdf(originalBytes,transactions,{validate:false,preview:true});
  }

  async function replacePreviewRenderer(result){
    const next=new PdfRenderer(result.bytes);
    await next.load();
    previewRenderer?.destroy();
    previewRenderer=next;
    previewReflowMetrics=result.reflowMetrics||[];
  }

  async function refreshPreviewFromCommittedState(message='Edit applied — continue editing or Save a copy.'){
    const token=++previewToken;
    try{
      if(!txByBlock.size){
        previewRenderer?.destroy();previewRenderer=null;previewReflowMetrics=[];
        await renderPage({announce:false});
        if(token===previewToken)setStatus(message);
        return;
      }
      setStatus('Applying edits…');
      const result=await buildPreviewForTransactions([...txByBlock.values()]);
      if(token!==previewToken)return;
      await replacePreviewRenderer(result);
      if(token!==previewToken)return;
      await renderPage({announce:false});
      if(token===previewToken)setStatus(message);
    }catch(e){
      if(token===previewToken){setStatus(e.code||e.message,'error');onError(e);}
      throw e;
    }
  }

  function beginEdit(sourceBlock,shownBlock,layer,matrix,evt){
    if(!requireFinishedEdit())return;
    insertEditorCleanup?.();insertEditorCleanup=null;
    inline?.cancel();
    const existing=txByBlock.get(sourceBlock.id);
    const originalStyle=inferBlockStyle(sourceBlock);
    const existingStyle=existing?.fontSize?{fontFamily:existing.fontFamily||originalStyle.fontFamily,fontSize:existing.fontSize,bold:existing.bold??originalStyle.bold,italic:existing.italic??originalStyle.italic,textColor:existing.textColor||null}:originalStyle;
    setFormatControls(existingStyle,{context:'existing',show:true});
    const editBlock={...shownBlock,text:existing?.displayUnicode??existing?.replacementUnicode??sourceBlock.text,fontSize:existingStyle.fontSize};
    inline=new InlineEditor(layer,{onCommit:(_b,text)=>queueEdit(sourceBlock,text,currentFormatStyle()),onCompositionBlocked:()=>setStatus('Finish text composition before Done.','warning')});
    const rect=layer.getBoundingClientRect();
    const tap=existing?null:{x:evt.clientX-rect.left,y:evt.clientY-rect.top};
    const input=inline.begin(editBlock,matrix,tap);
    activeTextInput=input;activeInputScale=Math.max(Math.abs(matrix[3]||1),.1);updateActiveInputFormatting();
    const lane=expansionGeometryForBlock(sourceBlock,existingStyle),scale=Math.max(Math.abs(matrix[0]||1),.1);
    if(lane)input.style.width=`${Math.min(layer.clientWidth-input.offsetLeft-4,Math.max(input.offsetWidth,lane.maxWidth*scale))}px`;
    const fitInput=()=>{input.style.height='auto';input.style.height=`${Math.min(Math.max(40,input.scrollHeight+4),Math.max(120,window.innerHeight*.45))}px`;input.style.overflowY='auto';};
    input.addEventListener('input',fitInput);fitInput();
    viewportCtl.watch(input);
    const done=document.createElement('button');done.className='pdf-done';done.textContent='Done';done.type='button';
    const inputLeft=input.offsetLeft,inputTop=input.offsetTop,inputWidth=input.offsetWidth,inputHeight=input.offsetHeight;
    const buttonWidth=72,gap=6;
    let doneLeft=inputLeft+inputWidth+gap;
    let doneTop=Math.max(4,inputTop);
    if(doneLeft+buttonWidth>layer.clientWidth-4){
      doneLeft=Math.min(Math.max(4,inputLeft),Math.max(4,layer.clientWidth-buttonWidth-4));
      doneTop=inputTop+inputHeight+gap;
    }
    Object.assign(done.style,{left:`${doneLeft}px`,top:`${doneTop}px`,right:'auto'});
    done.addEventListener('click',async()=>{
      done.disabled=true;
      commitDepth++;
      try{
      const result=await inline.commit();
      if(result?.blocked){done.disabled=false;if(result.error)setStatus(result.error.message||result.error.code,'error');return;}
      viewportCtl.stop();activeTextInput=null;done.remove();hideFormatToolsIfIdle();
      }finally{commitDepth--;}
    });
    layer.append(done);
    setStatus('Edit the text and use the formatting controls above, then press Done.');
  }

  async function beginInsertEditor(layer,matrix,evt,existingTx=null){
    evt?.preventDefault?.();
    if(!requireFinishedEdit())return;
    inline?.cancel();
    insertEditorCleanup?.();insertEditorCleanup=null;
    const layerRect=layer.getBoundingClientRect();
    const style=existingTx?{fontFamily:existingTx.fontFamily||'serif',fontSize:existingTx.fontSize||12,bold:!!existingTx.bold,italic:!!existingTx.italic,textColor:existingTx.textColor||'#000000'}:currentFormatStyle();
    setFormatControls(style,{context:existingTx?'insert-existing':'insert-new',show:true});
    const clickX=Math.max(4,Math.min(layer.clientWidth-4,(evt?.clientX??layerRect.left+12)-layerRect.left));
    const clickY=Math.max(4,Math.min(layer.clientHeight-4,(evt?.clientY??layerRect.top+12)-layerRect.top));
    const desiredWidth=existingTx?Math.max(180,Math.min(440,(existingTx._renderedWidth||existingTx.maxWidth||300)*Math.max(Math.abs(matrix[0]||1),.1))):Math.min(420,Math.max(180,layer.clientWidth-clickX-12));
    const left=Math.min(clickX,Math.max(4,layer.clientWidth-desiredWidth-6));
    const topPos=Math.min(clickY,Math.max(4,layer.clientHeight-96));
    const input=document.createElement('textarea');
    input.dataset.role='pdf-new-text-editor';input.setAttribute('aria-label',existingTx?'Edit added PDF text':'Type new PDF text');input.spellcheck=true;input.value=existingTx?.replacementUnicode||'';
    Object.assign(input.style,{position:'absolute',left:`${left}px`,top:`${topPos}px`,width:`${desiredWidth}px`,height:'112px',minHeight:'80px',lineHeight:'1.2',padding:'7px 8px',border:'2px solid var(--pdf-editor-focus,#2563eb)',borderRadius:'6px',background:'rgba(255,255,255,.985)',color:'var(--pdf-editor-text,#111)',zIndex:'90',resize:'vertical',boxSizing:'border-box',touchAction:'manipulation'});
    const actions=document.createElement('div');actions.className='pdf-insert-actions';
    const cancel=document.createElement('button');cancel.type='button';cancel.className='pdf-insert-cancel';cancel.textContent='Cancel';
    const done=document.createElement('button');done.type='button';done.className='pdf-insert-done';done.textContent='Done';
    actions.append(cancel,done);layer.append(input,actions);
    activeTextInput=input;activeInputScale=Math.max(Math.abs(matrix[3]||1),.1);updateActiveInputFormatting();
    const actionTop=Math.min(layer.clientHeight-48,topPos+input.offsetHeight+6);
    const actionLeft=Math.min(Math.max(4,left),Math.max(4,layer.clientWidth-150));
    Object.assign(actions.style,{left:`${actionLeft}px`,top:`${actionTop}px`});
    input.focus();if(existingTx)try{input.setSelectionRange(input.value.length,input.value.length);}catch{}
    viewportCtl.watch(input);

    let closed=false;
    const cleanup=()=>{
      if(closed)return;closed=true;
      input.removeEventListener('keydown',onKeyDown);input.remove();actions.remove();viewportCtl.stop();
      activeTextInput=null;activeInputScale=1;
      if(insertEditorCleanup===cleanup)insertEditorCleanup=null;
      hideFormatToolsIfIdle();
    };
    insertEditorCleanup=cleanup;
    const onKeyDown=(event)=>{
      if(event.key==='Escape'){event.preventDefault();cleanup();setStatus('Add text cancelled.');}
      else if((event.ctrlKey||event.metaKey)&&event.key==='Enter'){event.preventDefault();done.click();}
    };
    input.addEventListener('keydown',onKeyDown);
    cancel.addEventListener('click',(event)=>{event.stopPropagation();cleanup();setStatus('Add text cancelled.');});
    done.addEventListener('click',async(event)=>{
      event.stopPropagation();
      const text=input.value;
      if(!text.trim()&&!existingTx){setStatus('Type some text before pressing Done.','warning');input.focus();return;}
      done.disabled=true;cancel.disabled=true;input.disabled=true;
      commitDepth++;
      try{
        if(existingTx&&!text.trim()){const preview=await queueRemoveInsertion(existingTx);cleanup();setAddTextMode(false,{announce:false});setStatus(preview?.preservedDeletionCount?'Text deleted — surrounding layout preserved.':'Text deleted — page flow updated.');return;}
        const activeStyle=currentFormatStyle();
        let tx;
        if(existingTx){
          tx=createInsertTransaction({pageIndex:existingTx.pageIndex,text,x:existingTx.x,y:existingTx.y,fontSize:activeStyle.fontSize,bold:activeStyle.bold,italic:activeStyle.italic,fontFamily:activeStyle.fontFamily,textColor:activeStyle.textColor,lineHeight:activeStyle.fontSize*1.2,maxWidth:existingTx.maxWidth||existingTx._renderedWidth||300,reflowPlan:existingTx.reflowPlan});
          tx.id=existingTx.id;
          if(existingTx.expandedFromBlockId)tx.expandedFromBlockId=existingTx.expandedFromBlockId;
        }else{
          const scaleY=Math.max(Math.abs(matrix[3]||1),.1);
          const baselineScreenY=topPos+Math.max(16,activeStyle.fontSize*scaleY)*.88;
          const p=screenPointToPdf(matrix,left,baselineScreenY),pointerY=p.y;
          // Store new intent before final upward compaction, so adding after a
          // deletion does not apply the same upward shift twice.
          for(const metric of [...metricsForPage(pageIndex)].reverse())if(metric.direction==='UP'&&p.x>=metric.bandLeft&&p.x<=metric.bandRight&&p.y+activeStyle.fontSize*.9<=metric.cutY+metric.shiftY+.75&&p.y>=metric.footerGuardTop+metric.shiftY)p.y-=Number(metric.shiftY)||0;
          const p2=screenPointToPdf(matrix,left+desiredWidth,baselineScreenY);
          const pdfWidth=Math.max(40,Math.hypot(p2.x-p.x,p2.y-pointerY));
          const geometry=currentPageGeometry||{width:Math.max(p.x+pdfWidth,1),height:Math.max(p.y+activeStyle.fontSize*4,1),rotation:model?.page(pageIndex)?.rotation||0};
          const reflowPlan=planInsertionReflow({
            blocks:analysis?.blocks||[],
            x:p.x,
            y:p.y,
            maxWidth:pdfWidth,
            fontSize:activeStyle.fontSize,
            pageWidth:geometry.width,
            pageHeight:geometry.height,
            pageRotation:geometry.rotation,
            existingMetrics:metricsForPage(pageIndex),
          });
          tx=createInsertTransaction({pageIndex,text,x:p.x,y:p.y,fontSize:activeStyle.fontSize,bold:activeStyle.bold,italic:activeStyle.italic,fontFamily:activeStyle.fontFamily,textColor:activeStyle.textColor,lineHeight:activeStyle.fontSize*1.2,maxWidth:pdfWidth,reflowPlan});
        }
        const preview=await queueInsertion(tx,existingTx);
        cleanup();setAddTextMode(false,{announce:false});
        const metric=preview?.reflowMetrics?.find(m=>m.transactionId===tx.id&&Number(m.delta)>0);
        if(existingTx)setStatus(metric?.overflowPageCount?'Added text updated — lower content reflowed and overflow will continue on a new page when saved.':(metric?'Added text updated — lower content moved down automatically.':'Added text updated — continue editing or Save a copy.'));
        else setStatus(metric?.overflowPageCount?'New text added — lower content reflowed and overflow will continue on a new page when saved.':(metric?'New text added — lower content moved down automatically.':'New text added — existing spacing was sufficient.'));
      }catch(error){done.disabled=false;cancel.disabled=false;input.disabled=false;input.focus();setStatus(error.code||error.message,'error');onError(error);}finally{commitDepth--;}
    });
  }

  function growthNeedsParagraphFallback(error){
    return !!error&&['LAYOUT_COLLISION','TEXT_OVERFLOW'].includes(error.code);
  }

  function expansionGeometryForBlock(block,selectedStyle){
    const geometry=currentPageGeometry;
    if(!geometry||Number(geometry.rotation||0)!==0||!analysis?.blocks?.length)return null;
    const shown=visualBlock(block,true);
    const line=shown.lines?.[0];
    const originalStyle=inferBlockStyle(block);
    const size=Math.max(6,Math.min(72,Number(selectedStyle?.fontSize)||originalStyle.fontSize));
    const x=Number.isFinite(line?.minX)?line.minX:Number(shown.bounds?.x);
    const baseline=Number.isFinite(line?.y)?line.y:(Number(shown.bounds?.y)||0)+size*.30;
    const ownRight=Number.isFinite(line?.maxX)?line.maxX:x+Number(shown.bounds?.width||0);
    if(![x,baseline,ownRight].every(Number.isFinite)||ownRight<=x)return null;

    const nearbyRights=[];
    for(const candidate of analysis.blocks){
      if(candidate.id===block.id||!isEditable(candidate))continue;
      const cStyle=inferBlockStyle(candidate);
      if(cStyle.fontFamily!==originalStyle.fontFamily||cStyle.bold!==originalStyle.bold||cStyle.italic!==originalStyle.italic)continue;
      if(Math.abs(cStyle.fontSize-originalStyle.fontSize)>Math.max(1.25,originalStyle.fontSize*.12))continue;
      const visual=visualBlock(candidate,true);
      const cLine=visual.lines?.[0];
      const cBaseline=Number.isFinite(cLine?.y)?cLine.y:(Number(visual.bounds?.y)||0)+cStyle.fontSize*.30;
      if(Math.abs(cBaseline-baseline)>size*4.2)continue;
      const cX=Number.isFinite(cLine?.minX)?cLine.minX:Number(visual.bounds?.x);
      if(!Number.isFinite(cX)||Math.abs(cX-x)>Math.max(48,size*4))continue;
      const cRight=Number.isFinite(cLine?.maxX)?cLine.maxX:cX+Number(visual.bounds?.width||0);
      if(Number.isFinite(cRight)&&cRight>cX)nearbyRights.push(cRight);
    }

    const rightMargin=Math.max(18,geometry.width*.055);
    const pageRight=Math.max(x+40,geometry.width-rightMargin);
    const inferredRight=Math.min(pageRight,Math.max(ownRight,...nearbyRights));
    const inferredWidth=Math.max(ownRight-x,inferredRight-x);
    const maxWidth=inferredWidth<Math.max(140,geometry.width*.38)?pageRight-x:inferredWidth;
    if(maxWidth<40)return null;

    const reflowPlan=planInsertionReflow({
      blocks:analysis.blocks.filter(candidate=>candidate.id!==block.id),
      x,
      y:Number.isFinite(Number(shown.bounds?.y))?Number(shown.bounds.y):baseline-size*.30,
      maxWidth,
      fontSize:size,
      pageWidth:geometry.width,
      pageHeight:geometry.height,
      pageRotation:geometry.rotation,
      existingMetrics:metricsForPage(block.pageIndex),
    });
    if(!reflowPlan.enabled&&reflowPlan.reason!=='NO_CONTENT_BELOW_INSERTION')return null;
    return {x,y:baseline,maxWidth,size,reflowPlan};
  }

  function paragraphExpansionError(cause=null){
    return Object.assign(new Error('This replacement needs more space than the PDF can safely provide here. Shorten the text or use Add text.'),{code:'LAYOUT_COLLISION',cause});
  }

  async function queueExpandedEdit(block,newText,selectedStyle,originalStyle,old,cause){
    const geometry=expansionGeometryForBlock(block,selectedStyle);
    if(!geometry)throw paragraphExpansionError(cause);

    const clearTx=createEditTransaction({pageIndex:block.pageIndex,block,replacementUnicode:'',style:{...originalStyle,styleChanged:false}});
    clearTx.originalUnicode=old?.originalUnicode??block.text;
    clearTx.status='COMMITTED';

    const insertTx=createInsertTransaction({
      pageIndex:block.pageIndex,
      text:newText,
      x:geometry.x,
      y:geometry.y,
      fontSize:geometry.size,
      bold:!!selectedStyle.bold,
      italic:!!selectedStyle.italic,
      fontFamily:selectedStyle.fontFamily,
      textColor:selectedStyle.textColor,
      lineHeight:geometry.size*1.2,
      maxWidth:geometry.maxWidth,
      reflowPlan:geometry.reflowPlan,
    });
    clearTx.expandedInsertId=insertTx.id;
    clearTx.displayUnicode=newText;
    insertTx.expandedFromBlockId=block.id;

    const oldInsertId=old?.expandedInsertId||null;
    const oldInsert=oldInsertId?txByBlock.get(oldInsertId):null;
    const nextMap=new Map(txByBlock);
    if(oldInsertId)nextMap.delete(oldInsertId);
    nextMap.set(block.id,clearTx);
    nextMap.set(insertTx.id,insertTx);
    setStatus('Replacement needs more space — checking safe paragraph reflow…');

    let preview;
    try{preview=await buildPreviewForTransactions([...nextMap.values()]);}
    catch(error){throw paragraphExpansionError(error);}

    const metric=preview?.reflowMetrics?.find(item=>item.transactionId===insertTx.id);
    if(geometry.reflowPlan.enabled&&!metric)throw paragraphExpansionError(cause);

    const nextRenderer=new PdfRenderer(preview.bytes);
    await nextRenderer.load();

    if(oldInsertId)txByBlock.delete(oldInsertId);
    txByBlock.set(block.id,clearTx);
    txByBlock.set(insertTx.id,insertTx);
    history.push({
      undo:()=>{
        txByBlock.delete(insertTx.id);
        if(old)txByBlock.set(block.id,old);else txByBlock.delete(block.id);
        if(oldInsert)txByBlock.set(oldInsert.id,oldInsert);
        onChange([...txByBlock.values()]);
      },
      redo:()=>{
        if(oldInsert)txByBlock.delete(oldInsert.id);
        txByBlock.set(block.id,clearTx);
        txByBlock.set(insertTx.id,insertTx);
        onChange([...txByBlock.values()]);
      }
    });
    updateHistory();onChange([...txByBlock.values()]);previewToken++;
    previewRenderer?.destroy();previewRenderer=nextRenderer;previewReflowMetrics=preview.reflowMetrics||[];
    await renderPage({announce:false});
    if(metric?.overflowPageCount)setStatus('Paragraph expanded safely — lower content moved and overflow will continue on a new page when saved.');
    else if(Number(metric?.delta)>0)setStatus('Paragraph expanded safely — content below moved down automatically.');
    else setStatus('Paragraph expanded safely within the available spacing.');
  }

  async function queueEdit(block,newText,selectedStyle){
    const old=txByBlock.get(block.id);
    const originalStyle=inferBlockStyle(block);
    const style={...selectedStyle,styleChanged:stylesDiffer(selectedStyle,originalStyle)};
    const tx=createEditTransaction({pageIndex:block.pageIndex,block,replacementUnicode:newText,style});
    tx.originalUnicode=old?.originalUnicode??block.text;
    tx.status='COMMITTED';
    const nextMap=new Map(txByBlock);
    nextMap.set(block.id,tx);
    setStatus(style.styleChanged?'Applying text and formatting…':'Applying edit…');

    let preview;
    let nextRenderer;
    try{
      preview=await buildPreviewForTransactions([...nextMap.values()]);
      nextRenderer=new PdfRenderer(preview.bytes);
      await nextRenderer.load();
    }catch(error){
      if(growthNeedsParagraphFallback(error,block,newText,selectedStyle,originalStyle)){
        return queueExpandedEdit(block,newText,selectedStyle,originalStyle,old,error);
      }
      throw error;
    }

    txByBlock.set(block.id,tx);
    history.push({
      undo:()=>{if(old)txByBlock.set(block.id,old);else txByBlock.delete(block.id);onChange([...txByBlock.values()]);},
      redo:()=>{txByBlock.set(block.id,tx);onChange([...txByBlock.values()]);}
    });
    updateHistory();onChange([...txByBlock.values()]);
    previewToken++;
    previewRenderer?.destroy();
    previewRenderer=nextRenderer;
    previewReflowMetrics=preview.reflowMetrics||[];
    await renderPage({announce:false});
    const layoutPreserved=preview.warnings?.some(w=>w.code==='DELETION_LAYOUT_PRESERVED'&&w.transactionId===tx.id);
    setStatus(layoutPreserved?'Text deleted — surrounding layout preserved.':style.styleChanged?'Text and formatting applied — continue editing or Save a copy.':'Edit applied — continue editing or Save a copy.');
  }

  async function queueRemoveInsertion(old){
    const before=[...txByBlock.values()],nextMap=new Map(txByBlock);nextMap.delete(old.id);
    if(old.expandedFromBlockId){const clear=nextMap.get(old.expandedFromBlockId);if(!clear)throw new Error('The paragraph source is unavailable.');const unpaired={...clear,displayUnicode:''};delete unpaired.expandedInsertId;nextMap.set(old.expandedFromBlockId,unpaired);}
    const after=[...nextMap.values()],preview=await buildPreviewForTransactions(after),nextRenderer=preview?new PdfRenderer(preview.bytes):null;await nextRenderer?.load();
    applyTransactionList(after);history.push({undo:()=>{applyTransactionList(before);onChange([...txByBlock.values()]);},redo:()=>{applyTransactionList(after);onChange([...txByBlock.values()]);}});updateHistory();onChange(after);previewToken++;previewRenderer?.destroy();previewRenderer=nextRenderer;previewReflowMetrics=preview?.reflowMetrics||[];await renderPage({announce:false});return preview;
  }

  async function queueInsertion(tx,old=null){
    const nextMap=new Map(txByBlock);nextMap.set(tx.id,tx);
    const oldClear=tx.expandedFromBlockId?nextMap.get(tx.expandedFromBlockId):null;
    const nextClear=oldClear?{...oldClear,displayUnicode:tx.replacementUnicode}:null;
    if(nextClear)nextMap.set(tx.expandedFromBlockId,nextClear);
    setStatus(old?'Updating added text…':'Adding text and checking page flow…');
    const preview=await buildPreviewForTransactions([...nextMap.values()]);
    const nextRenderer=new PdfRenderer(preview.bytes);await nextRenderer.load();
    txByBlock.set(tx.id,tx);if(nextClear)txByBlock.set(tx.expandedFromBlockId,nextClear);
    history.push({
      undo:()=>{if(old)txByBlock.set(tx.id,old);else txByBlock.delete(tx.id);if(oldClear)txByBlock.set(tx.expandedFromBlockId,oldClear);onChange([...txByBlock.values()]);},
      redo:()=>{txByBlock.set(tx.id,tx);if(nextClear)txByBlock.set(tx.expandedFromBlockId,nextClear);onChange([...txByBlock.values()]);}
    });
    updateHistory();onChange([...txByBlock.values()]);previewToken++;
    previewRenderer?.destroy();previewRenderer=nextRenderer;previewReflowMetrics=preview.reflowMetrics||[];
    await renderPage({announce:false});
    return preview;
  }


  function transactionMapKey(tx){
    return tx?.kind==='INSERT_TEXT'?tx.id:(tx?.blockId||tx?.id);
  }

  function applyTransactionList(transactions){
    txByBlock.clear();
    for(const tx of transactions||[]){
      const key=transactionMapKey(tx);
      if(key)txByBlock.set(key,tx);
    }
  }

  function planningGeometry(index){
    if(Number(index)===Number(pageIndex)&&currentPageGeometry)return {...currentPageGeometry};
    const page=model?.page?.(Number(index));
    const box=page?.cropBox||page?.mediaBox||{};
    return {
      width:Math.max(1,Number(box.width)||595),
      height:Math.max(1,Number(box.height)||842),
      rotation:Number(page?.rotation)||0,
    };
  }

  async function moveInsertTransaction({id,x,y,maxWidth}={}){
    const current=[...txByBlock.values()];
    const target=current.find(tx=>tx?.id===id);
    if(!target)throw Object.assign(new Error('The added text could not be found.'),{code:'MOVE_TRANSACTION_MISSING'});
    if(Number(target.pageIndex)!==Number(pageIndex)){
      throw Object.assign(new Error('Open the page containing this added text before moving it.'),{code:'MOVE_PAGE_NOT_ACTIVE'});
    }

    const oldTransactions=current.slice();
    setStatus('Moving added text and recalculating dependent page flow…');
    const replanned=await replanDependentInsertions({
      transactions:current,
      targetId:id,
      patch:{x,y,maxWidth},
      blocks:analysis?.blocks||[],
      geometryForPage:planningGeometry,
      previewTransactions:buildPreviewForTransactions,
    });
    const nextRenderer=new PdfRenderer(replanned.preview.bytes);
    await nextRenderer.load();

    const oldPreviewRenderer=previewRenderer;
    const oldReflowMetrics=previewReflowMetrics;
    applyTransactionList(replanned.transactions);
    previewToken++;
    previewRenderer=nextRenderer;previewReflowMetrics=replanned.preview.reflowMetrics||[];
    try{
      await renderPage({announce:false});
    }catch(error){
      applyTransactionList(oldTransactions);
      previewToken++;
      previewRenderer=oldPreviewRenderer;previewReflowMetrics=oldReflowMetrics;
      nextRenderer.destroy();
      try{await renderPage({announce:false});}catch{}
      throw error;
    }
    oldPreviewRenderer?.destroy();
    history.push({
      undo:()=>{applyTransactionList(oldTransactions);onChange([...txByBlock.values()]);},
      redo:()=>{applyTransactionList(replanned.transactions);onChange([...txByBlock.values()]);},
    });
    updateHistory();onChange([...txByBlock.values()]);
    const dependent=Math.max(0,replanned.replannedCount-1);
    setStatus(dependent?`Added text moved safely — ${dependent} later insertion${dependent===1?'':'s'} replanned. Undo restores the previous layout.`:'Added text moved safely — Undo restores its previous position.');
    return {...replanned,transactions:[...txByBlock.values()]};
  }

  async function saveCopy(){
    if(!originalBytes)throw new Error('No PDF open');
    if(!requireFinishedEdit())throw new Error('Press Done to finish this text edit before saving.');
    try{
      setStatus('Validating edited PDF…');
      const result=await exportEditedPdf(originalBytes,[...txByBlock.values()]);
      setStatus(result.overflowPageCount?`Edited PDF validated — ${result.overflowPageCount} continuation page${result.overflowPageCount===1?'':'s'} added.`:'Edited PDF validated — download ready.');
      onExport({...result,filename:fileName.replace(/\.pdf$/i,'')+'-edited.pdf'});
      return result;
    }catch(e){
      let message=e.code||e.message;
      if(e.code==='EXPORT_VALIDATION_FAILED'){
        if(e.validation?.structural&&!e.validation.structural.ok)message='Save failed: the generated PDF structure did not reopen correctly.';
        else if(e.validation?.render&&!e.validation.render.ok)message='Save failed: the edited page could not be rendered safely.';
        else if(e.validation?.extraction&&!e.validation.extraction.ok)message='Save failed: the new text could not be verified in the exported PDF.';
      }else if(e.code==='LAYOUT_COLLISION'){
        message='The replacement needs more room than this PDF region can safely provide. Shorten the text, reduce the font size, or use Add text.';
      }else if(e.code==='INSERT_TEXT_OVERFLOW'){
        message='This paragraph starts too close to the bottom edge to fit safely. Place it slightly higher and try again.';
      }
      setStatus(message,'error');onError(e);throw e;
    }
  }

  async function textEntries(){
    if(!requireFinishedEdit()||viewBusy)throw new Error('Finish the current PDF operation before searching.');
    const oldAnalysis=analysis,entries=[];
    try{
      for(let index=0;index<pdfDoc.getPageCount();index++){
        const result=await analyzePage(index,{announce:false});
        for(const block of result.blocks)if(!txByBlock.get(block.id)?.expandedInsertId)entries.push({id:block.id,pageIndex:index,text:currentText(block),protected:!isEditable(block)});
      }
      for(const tx of txByBlock.values())if(tx.kind==='INSERT_TEXT')entries.push({id:tx.id,pageIndex:tx.pageIndex,text:tx.displayUnicode??tx.replacementUnicode,protected:false});
      return entries;
    }finally{analysis=oldAnalysis;}
  }
  async function replaceTextRanges(matches,replacement){
    if(typeof replacement!=='string'||!Array.isArray(matches))throw new Error('Invalid PDF replacement.');
    const entries=new Map((await textEntries()).map(entry=>[entry.id,entry]));
    const grouped=new Map();
    for(const match of matches){
      const entry=entries.get(match.id);
      if(!entry||entry.protected||entry.text!==match.text||!Number.isInteger(match.start)||!Number.isInteger(match.end)||match.start<0||match.end<=match.start||match.end>entry.text.length)
        throw new Error('Search results changed. Search again before replacing.');
      if(!grouped.has(match.id))grouped.set(match.id,[]);grouped.get(match.id).push(match);
    }
    const edits=[];
    for(const [id,ranges] of grouped){
      const entry=entries.get(id);let text=entry.text,last=entry.text.length;
      for(const match of [...ranges].sort((a,b)=>b.start-a.start)){
        if(match.end>last)throw new Error('Overlapping PDF replacements are not supported.');
        text=text.slice(0,match.start)+replacement+text.slice(match.end);last=match.start;
      }
      edits.push({id,entry,text});
    }
    if(!edits.length)return 0;
    const before=[...txByBlock.values()],oldPage=pageIndex;
    const undoStack=[...history.undoStack],redoStack=[...history.redoStack];
    replacementBatch=true;commitDepth++;
    try{
      // Use the same measured paragraph flow as tapping existing text. Keep the
      // whole batch private until every replacement has passed export checks.
      for(const {id,entry,text} of edits){
        pageIndex=entry.pageIndex;await renderPage({announce:false});
        const old=txByBlock.get(id);
        if(old?.kind==='INSERT_TEXT'){
          if(!text.length)await queueRemoveInsertion(old);
          else await queueInsertion({...old,replacementUnicode:text,...(old.displayUnicode!==undefined?{displayUnicode:text}:{})},old);
        }else{
          const block=analysis?.blocks.find(block=>block.id===id);
          if(!block||!isEditable(block))throw new Error('This text region is no longer editable. Search again.');
          const originalStyle=inferBlockStyle(block),style=old?.fontSize?{fontFamily:old.fontFamily||originalStyle.fontFamily,fontSize:old.fontSize,bold:old.bold??originalStyle.bold,italic:old.italic??originalStyle.italic,textColor:old.textColor||null}:originalStyle;
          if(old?.expandedInsertId)await queueExpandedEdit(block,text,style,originalStyle,old);
          else await queueEdit(block,text,style);
        }
      }
      pageIndex=oldPage;await renderPage({announce:false});
      const after=[...txByBlock.values()];
      history.undoStack=undoStack;history.redoStack=redoStack;
      history.push({undo:()=>{applyTransactionList(before);onChange([...txByBlock.values()]);},redo:()=>{applyTransactionList(after);onChange([...txByBlock.values()]);}});
      updateHistory();
    }catch(error){
      applyTransactionList(before);pageIndex=oldPage;
      history.undoStack=undoStack;history.redoStack=redoStack;updateHistory();
      await refreshPreviewFromCommittedState('Replacement was not applied. Your previous document is unchanged.');
      throw error;
    }finally{replacementBatch=false;commitDepth--;}
    setStatus('Replacements applied — continue editing or Download copy.');
    onChange([...txByBlock.values()]);
    return matches.length;
  }
  async function revealText(id,page){
    if(!requireFinishedEdit()||viewBusy)throw new Error('Finish the current PDF edit before navigating.');
    pageIndex=page;await renderPage();
    const entry=analysis?.blocks.find(block=>block.id===id),tx=txByBlock.get(id);
    const prefix=entry?'Edit text: ':'Edit added text: ';
    const text=entry?currentText(entry):tx?.replacementUnicode;
    const target=[...container.querySelectorAll('button[aria-label]')].find(button=>button.getAttribute('aria-label')===prefix+String(text||'').slice(0,100));
    target?.focus();target?.scrollIntoView?.({block:'nearest'});
  }

  function snapshot(){
    if(!draftSource)throw new Error('No PDF open.');
    if(hasPendingEdit()||viewBusy)throw new Error('Finish the current PDF operation before saving a draft.');
    return nativeDraft([...txByBlock.values()],draftSource,pageIndex,zoom);
  }

  async function restore(snapshot){
    if(!requireFinishedEdit()||viewBusy)throw new Error('Finish the current PDF operation before restoring a draft.');
    const draft=validateNativeDraft(snapshot,draftSource,pdfDoc?.getPageCount()||0);
    const previousAnalysis=analysis;
    const rebuilt=[];
    const byPage=new Map();
    // Reconstruct PDF references from the original document, not stored objects.
    try{
      for(const intent of draft.transactions){
        if(intent.kind==='INSERT_TEXT'){rebuilt.push({...intent});continue;}
        if(!byPage.has(intent.pageIndex))byPage.set(intent.pageIndex,await analyzePage(intent.pageIndex,{announce:false}));
        const block=byPage.get(intent.pageIndex).blocks.find(block=>block.id===intent.blockId);
        if(!block||!isEditable(block)||block.text!==intent.originalUnicode)
          throw new Error('The PDF draft text no longer matches an editable source region.');
        rebuilt.push({...createEditTransaction({pageIndex:intent.pageIndex,block,replacementUnicode:intent.replacementUnicode,style:intent}),...intent});
      }
      // Validate the whole reconstructed result before mutating the live session.
      if(rebuilt.length)await exportEditedPdf(originalBytes,rebuilt);
    }finally{analysis=previousAnalysis;}
    const oldTransactions=[...txByBlock.values()], oldPage=pageIndex, oldZoom=zoom;
    try{
      applyTransactionList(rebuilt);pageIndex=draft.pageIndex;zoom=draft.zoom;
      await refreshPreviewFromCommittedState('PDF draft restored.');
    }catch(error){
      applyTransactionList(oldTransactions);pageIndex=oldPage;zoom=oldZoom;
      try{await refreshPreviewFromCommittedState('Previous PDF session retained.');}catch{}
      throw error;
    }
    // The shared workspace owns history across snapshots. Never retain closures
    // from the pre-recovery session against a newly restored transaction list.
    history.undoStack=[];history.redoStack=[];updateHistory();
    onChange([...txByBlock.values()]);
  }

  function setMode(mode){setAddTextMode(mode==='add-text');}
  async function undoAction(){if(requireFinishedEdit()&&history.undo()){updateHistory();await refreshPreviewFromCommittedState('Undone');}}
  async function redoAction(){if(requireFinishedEdit()&&history.redo()){updateHistory();await refreshPreviewFromCommittedState('Redone');}}
  function destroy(){initialFitObserver?.disconnect();previewToken++;viewportCtl.stop();insertEditorCleanup?.();insertEditorCleanup=null;inline?.cancel();previewRenderer?.destroy();renderer?.destroy();container.innerHTML='';originalBytes=null;pdfDoc=null;model=null;analysis=null;previewRenderer=null;activeTextInput=null;previewReflowMetrics=[];currentPageGeometry=null;}

  addText.addEventListener('click',()=>{if(requireFinishedEdit())setAddTextMode(!addTextMode);});
  familySelect.addEventListener('change',updateActiveInputFormatting);
  sizeSelect.addEventListener('change',updateActiveInputFormatting);
  bold.addEventListener('click',()=>{setToggle(bold,bold.getAttribute('aria-pressed')!=='true');updateActiveInputFormatting();});
  italic.addEventListener('click',()=>{setToggle(italic,italic.getAttribute('aria-pressed')!=='true');updateActiveInputFormatting();});
  textColor.addEventListener('input',()=>{if(formatContext==='existing')recolorExisting=true;updateActiveInputFormatting();});
  back.addEventListener('click',destroy);
  undo.addEventListener('click',()=>undoAction().catch(()=>{}));
  redo.addEventListener('click',()=>redoAction().catch(()=>{}));
  save.addEventListener('click',()=>saveCopy().catch(()=>{}));
  let viewBusy=false,commitDepth=0;
  async function changeView(change){
    if(viewBusy||!requireFinishedEdit())return;
    viewBusy=true;
    try{change();await renderPage();}catch(error){setStatus(error.message,'error');onError(error);}
    finally{viewBusy=false;}
  }
  prev.addEventListener('click',()=>{if(pageIndex>0)changeView(()=>pageIndex--);});
  next.addEventListener('click',()=>{if(pdfDoc&&pageIndex<pdfDoc.getPageCount()-1)changeView(()=>pageIndex++);});
  zoomSlider.addEventListener('input',()=>{zoomValue.textContent=`${zoomSlider.value}%`;zoomSlider.setAttribute('aria-valuetext',zoomValue.textContent);});
  zoomSlider.addEventListener('change',async()=>{const requested=Math.max(.6,Math.min(2,Number(zoomSlider.value)/100));zoomSlider.disabled=true;try{await changeView(()=>{zoom=requested;});}finally{zoomSlider.disabled=false;syncZoom();}});
  // The hybrid workspace can open this view while its host is still hidden.
  // Once visible, apply the same zoom action so 100% starts at the fitted size.
  const initialFitObserver=typeof ResizeObserver==='function'?new ResizeObserver(()=>{
    if(!pdfDoc||!docArea.clientWidth||viewBusy||hasPendingEdit())return;
    initialFitObserver.disconnect();zoomSlider.dispatchEvent(new Event('change',{bubbles:true}));
  }):null;
  initialFitObserver?.observe(docArea);
  updateHistory();updatePageLabel();

  return {open,snapshot,restore,textEntries,replaceTextRanges,revealText,analyzePage,beginEdit:(blockId)=>{const b=analysis?.blocks.find(x=>x.id===blockId);if(!b)throw new Error('Unknown block');return b;},setMode,undo:undoAction,redo:redoAction,save:saveCopy,moveInsertTransaction,destroy,getState:()=>({pageIndex,analysis,transactions:[...txByBlock.values()],flags:model?.flags,hasPreview:!!previewRenderer,hasPendingEdit:hasPendingEdit(),commitPending:commitDepth>0||!!inline?.busy||!!activeTextInput?.disabled,viewBusy,addTextMode,formatContext,reflowMetrics:previewReflowMetrics})};
}
