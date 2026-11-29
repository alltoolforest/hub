import {retargetPageReferences} from '../core/page-identity.js?release=2026-11-29-pdf-integrity-r3';
import {mapFlowRectangle} from './flow-map.js';
import {validateGraphicsFlow} from './graphics-flow-guard.js?release=2026-11-03-upward-flow';
import { PDFDocument, PDFName } from '../core/pdf-lib.js?release=2026-11-29-pdf-integrity-r3';
import { loadPdfjs } from '../rendering/pdfjs.js';
import { validateRoundTrip } from './roundtrip-validator.js?release=2026-11-29-pdf-integrity-r3';
import { embedExtractionCleanPageSlice } from './embedded-slice-sanitizer.js?release=2026-11-29-pdf-integrity-r3';

const ANN0TS=PDFName.of('Annots');
const SUBTYPE=PDFName.of('Subtype');
const RECT=PDFName.of('Rect');
const AP=PDFName.of('AP');
const QUAD_POINTS=PDFName.of('QuadPoints');
const PAGE=PDFName.of('P');

// These are movement constraints, not failures to remove the source text.
// Keep the validated deletion and the original coordinates when closing its
// gap would split a column, vector enclosure, image, link or form widget.
// Missing/malformed source geometry and inspection failures still fail closed.
const PRESERVE_LAYOUT_REASONS=new Set([
  'ROTATED_PAGE_REFLOW_UNSUPPORTED','MULTI_COLUMN_COMPACTION_UNSAFE',
  'COMPACTION_CONTENT_BAND_UNSAFE','COMPACTION_RELEASED_SPACE_TOO_SMALL',
  'COMPACTION_SHIFT_TOO_LARGE','NO_MOVABLE_CONTENT_ABOVE_FOOTER',
  'STRUCTURED_VECTOR_REFLOW_UNSAFE','GRAPHIC_CROSSES_REFLOW_BOUNDARY',
  'COMPLEX_GRAPHICS_REFLOW_PROTECTED','COMPLEX_ANNOTATION_REFLOW_UNSAFE',
  'COMPLEX_LINK_GEOMETRY_REFLOW_UNSAFE','FORM_WIDGET_REFLOW_PROTECTED',
  'LINK_CROSSES_FOOTER_GUARD','LINK_CROSSES_CONTENT_BAND','LINK_COMPACTION_OUT_OF_PAGE',
]);

function clamp(v,min,max){return Math.max(min,Math.min(max,v));}
function overlap(a1,a2,b1,b2){return Math.max(0,Math.min(a2,b2)-Math.max(a1,b1));}
function copyBytes(bytes){return bytes instanceof Uint8Array?new Uint8Array(bytes):new Uint8Array(bytes||0);}
function blockRect(block){const b=block?.bounds;if(!b)return null;const left=Number(b.x),bottom=Number(b.y),width=Number(b.width),height=Number(b.height);if(![left,bottom,width,height].every(Number.isFinite)||width<=0||height<=0)return null;return {left,right:left+width,bottom,top:bottom+height,width,height};}
function blockBaseline(block){const y=Number(block?.lines?.[0]?.y);if(Number.isFinite(y))return y;const r=blockRect(block);return r?r.bottom+Math.max(1,Number(block?.fontSize)||12)*.24:null;}
function needsCompaction(tx){return tx?.kind==='REPLACE_TEXT'&&!tx.expandedInsertId&&!!tx?.block&&String(tx?.originalUnicode??tx?.block?.text??'').trim().length>0&&String(tx?.replacementUnicode??'').trim().length===0;}

function compactionCandidates(transactions){
  return (transactions||[]).flatMap(tx=>{
    if(tx?.kind!=='REPLACE_TEXT'||tx.expandedInsertId||!tx.block||!String(tx.originalUnicode??tx.block.text??'').trim())return [];
    const lines=tx.block.lines||[],remaining=String(tx.replacementUnicode||'').trim()?String(tx.replacementUnicode).replace(/\r\n?/g,'\n').split('\n').length:0;
    if(!lines.length)return needsCompaction(tx)?[tx]:[];
    if(remaining>=lines.length)return [];
    if(lines.length===1)return [tx];
    return lines.slice(remaining).map((line,index)=>{const size=Number(line.fontSize||tx.block.fontSize)||12,x=Number.isFinite(line.minX)?line.minX:tx.block.bounds.x,right=Number.isFinite(line.maxX)?line.maxX:x+tx.block.bounds.width;return {...tx,id:`${tx.id}:released:${remaining+index}`,parentTransactionId:tx.id,replacementUnicode:'',block:{...tx.block,lines:[line],bounds:{x,y:Number(line.y)-size*.24,width:Math.max(1,right-x),height:size*1.1}}};});
  });
}

function textRect(item){
  const tr=item?.transform||[],left=Number(tr[4]),baseline=Number(tr[5]);
  const fontSize=Math.max(1,Math.abs(Number(item?.height))||Math.hypot(Number(tr[2])||0,Number(tr[3])||0)||Math.hypot(Number(tr[0])||0,Number(tr[1])||0)||10);
  const width=Math.abs(Number(item?.width))||Math.max(1,String(item?.str||'').length*fontSize*.45);
  if(![left,baseline,fontSize,width].every(Number.isFinite)||width<=0)return null;
  const descent=Math.max(1.5,fontSize*.24),ascent=Math.max(2,fontSize*.86);
  return {left,right:left+width,bottom:baseline-descent,top:baseline+ascent,baseline,width,fontSize,fontName:item?.fontName||null,text:String(item?.str||'')};
}
function lineGroups(items,fontSize){
  const rects=(items||[]).map(textRect).filter(r=>r&&r.text.trim()),tolerance=Math.max(1.8,fontSize*.22),lines=[];
  for(const rect of rects.sort((a,b)=>b.baseline-a.baseline||a.left-b.left)){
    let line=lines.find(entry=>Math.abs(entry.baseline-rect.baseline)<=tolerance);
    if(!line){line={baseline:rect.baseline,left:rect.left,right:rect.right,bottom:rect.bottom,top:rect.top,fontSize:rect.fontSize,fontNames:new Set(),rects:[]};lines.push(line);}
    line.rects.push(rect);if(rect.fontName)line.fontNames.add(rect.fontName);
    line.left=Math.min(line.left,rect.left);line.right=Math.max(line.right,rect.right);line.bottom=Math.min(line.bottom,rect.bottom);line.top=Math.max(line.top,rect.top);line.fontSize=Math.max(line.fontSize,rect.fontSize);
  }
  return lines.sort((a,b)=>b.baseline-a.baseline);
}
function separatedLineParts(line){
  const parts=[];
  for(const rect of [...(line.rects||[line])].sort((a,b)=>a.left-b.left)){
    const previous=parts.at(-1),gap=Math.max(8,Number(rect.fontSize||line.fontSize)*1.8);
    if(previous&&rect.left<=previous.right+gap)previous.right=Math.max(previous.right,rect.right);
    else parts.push({left:rect.left,right:rect.right});
  }
  return parts;
}
function sameLane(line,source,pageWidth,fontSize){if(overlap(line.left,line.right,source.left,source.right)>Math.min(8,Math.max(1,source.width)*.15))return true;return source.left<=pageWidth*.30&&Math.abs(line.left-source.left)<=Math.max(24,fontSize*2.2);}
function originalTransactionPitch(tx,candidates,pageWidth){
  const source=blockRect(tx?.block),baseline=blockBaseline(tx?.block);
  const fontSize=Math.max(6,Number(tx?.block?.lines?.[0]?.fontSize||tx?.block?.fontSize)||12);
  const sourceFont=tx?.block?.lines?.[0]?.fontName||tx?.block?.fontName||null;
  if(!source||!Number.isFinite(baseline))return null;
  const gaps=[];
  for(const peer of candidates||[]){
    if(peer===tx||Number(peer?.pageIndex)!==Number(tx?.pageIndex))continue;
    const peerRect=blockRect(peer?.block),peerBaseline=blockBaseline(peer?.block);
    if(!peerRect||!Number.isFinite(peerBaseline))continue;
    const peerFontSize=Math.max(6,Number(peer?.block?.lines?.[0]?.fontSize||peer?.block?.fontSize)||12);
    const peerFont=peer?.block?.lines?.[0]?.fontName||peer?.block?.fontName||null;
    if(sourceFont&&peerFont&&sourceFont!==peerFont)continue;
    if(Math.abs(peerFontSize-fontSize)>Math.max(1.1,fontSize*.16))continue;
    const peerLine={left:peerRect.left,right:peerRect.right};
    if(!sameLane(peerLine,source,pageWidth,fontSize))continue;
    const gap=Math.abs(baseline-peerBaseline),scale=Math.max(fontSize,peerFontSize);
    if(gap>=scale*.72&&gap<=scale*2.6)gaps.push(gap);
  }
  gaps.sort((a,b)=>a-b);
  return gaps[0]||null;
}
function fontIdentity(name){return String(name||'').replace(/^g_d\d+_/, '');}
function sourceLinePitch(lines,tx,source,{width,fontSize,baseline,preferredPitch=null}){
  if(Number.isFinite(Number(preferredPitch))&&Number(preferredPitch)>=fontSize*.72&&Number(preferredPitch)<=fontSize*2.6)return Number(preferredPitch);
  const sourceFont=tx?.block?.lines?.[0]?.fontName||tx?.block?.fontName||null,candidates=[];
  for(const line of lines){
    if(!sameLane(line,source,width,fontSize))continue;
    if(sourceFont&&line.fontNames?.size&&![...line.fontNames].some(name=>fontIdentity(name)===fontIdentity(sourceFont)))continue;
    if(Math.abs(Number(line.fontSize)-fontSize)>Math.max(1.1,fontSize*.16))continue;
    const gap=Math.abs(baseline-line.baseline);
    if(gap>=fontSize*.72&&gap<=fontSize*2.6)candidates.push(gap);
  }
  candidates.sort((a,b)=>a-b);return candidates[0]||Math.max(fontSize,fontSize*1.20);
}
function footerGuardTop(lines,{pageHeight,fontSize,bottomMargin}){
  const low=lines.filter(line=>line.top<=pageHeight*.20).sort((a,b)=>a.bottom-b.bottom);if(!low.length)return bottomMargin;
  let clusterTop=low[0].top;const minGap=Math.max(42,pageHeight*.05,fontSize*3.8);
  for(let i=1;i<low.length;i++){const line=low[i],gap=line.bottom-clusterTop;if(gap>=minGap&&clusterTop<=pageHeight*.16)return clamp(clusterTop+Math.max(5,fontSize*.45),bottomMargin,pageHeight*.18);clusterTop=Math.max(clusterTop,line.top);}
  return bottomMargin;
}
function inferGeometry(lines,tx,{width,height,preferredPitch=null}){
  const source=blockRect(tx.block);if(!source)return {ok:false,reason:'COMPACTION_SOURCE_GEOMETRY_MISSING'};
  const fontSize=Math.max(6,Number(tx.block?.lines?.[0]?.fontSize||tx.block?.fontSize)||12),baseline=blockBaseline(tx.block);
  if(!Number.isFinite(baseline))return {ok:false,reason:'COMPACTION_SOURCE_BASELINE_MISSING'};
  if(Number(tx.block?.pageRotation||0)!==0)return {ok:false,reason:'ROTATED_PAGE_REFLOW_UNSUPPORTED'};
  const downstream=lines.filter(line=>line.baseline<baseline-fontSize*.30),laneLines=downstream.filter(line=>sameLane(line,source,width,fontSize));
  if(!laneLines.length)return {ok:false,reason:'NO_CONTENT_BELOW_DELETED_LINE'};
  const nearest=laneLines[0],pitch=sourceLinePitch(lines,tx,source,{width,fontSize,baseline,preferredPitch});

  const sourceWide=source.width>=width*.42;
  if(!sourceWide){
    // Same-baseline columns are grouped into one visual row. Inspect their
    // separate text rectangles too, rather than treating that row as one lane.
    const pairs=[];
    for(const row of downstream){
      const parts=separatedLineParts(row);
      for(let i=0;i<parts.length-1;i++){
        const left=parts[i],right=parts[i+1];
        if(right.left-left.right>=Math.max(36,width*.07)&&left.right-left.left>=20&&right.right-right.left>=20)pairs.push({left:left.left,right:right.left});
      }
    }
    // Detect repeated lanes from their alignment, including a right column
    // beginning just left of the page midpoint threshold used previously.
    if(pairs.some((pair,i)=>pairs.some((other,j)=>i!==j&&Math.abs(pair.left-other.left)<=12&&Math.abs(pair.right-other.right)<=12)))return {ok:false,reason:'MULTI_COLUMN_COMPACTION_UNSAFE'};
  }

  const pad=Math.max(10,fontSize*.85),rightMargin=Math.max(18,width*.045);
  const related=laneLines.filter(line=>line.baseline<=nearest.baseline+.5).slice(0,32);
  const relatedLeft=Math.min(source.left,nearest.left,...related.map(line=>line.left));
  const relatedRight=Math.max(source.right,nearest.right,...related.map(line=>line.right));
  const bandLeft=clamp(relatedLeft-pad,0,width);
  const bandRight=clamp(sourceWide||source.left<=width*.30?Math.max(relatedRight+pad,width-rightMargin):relatedRight+pad,bandLeft+60,width);
  if(bandRight-bandLeft<Math.max(100,width*.24))return {ok:false,reason:'COMPACTION_CONTENT_BAND_UNSAFE'};

  // Start close to the top edge of the deleted visual row. vectorSafety can
  // snap this cut a few points upward to a real segmented vector boundary.
  // That lets simple resume/table enclosures contract without allowing cuts
  // through genuine internal table dividers.
  const cutPad=Math.max(.8,Math.min(2,fontSize*.10));
  const cutY=clamp(Math.max(nearest.top+cutPad,source.top),2,height-2);
  const maxSafeShift=Math.max(0,source.top-nearest.top+.5),shiftY=Math.min(pitch,maxSafeShift);
  if(shiftY<Math.max(2,fontSize*.35))return {ok:false,reason:'COMPACTION_RELEASED_SPACE_TOO_SMALL'};
  if(shiftY>height*.18)return {ok:false,reason:'COMPACTION_SHIFT_TOO_LARGE'};
  const bottomMargin=Math.max(10,fontSize*.75),footerTop=footerGuardTop(lines,{pageHeight:height,fontSize,bottomMargin});
  const movable=laneLines.filter(line=>line.top<=cutY+.75&&line.top>footerTop+.25&&overlap(line.left,line.right,bandLeft,bandRight)>Math.min(8,(line.right-line.left)*.2));
  if(!movable.length)return {ok:false,reason:'NO_MOVABLE_CONTENT_ABOVE_FOOTER'};
  return {ok:true,source,fontSize,baseline,nearest,pitch,shiftY,cutY,bandLeft,bandRight,bandWidth:bandRight-bandLeft,footerGuardTop:footerTop,bottomMargin};
}

function lookup(doc,value){if(!value)return null;try{return doc.context.lookup(value);}catch{return null;}}
function arrayItem(doc,array,index){try{if(typeof array?.lookup==='function')return array.lookup(index);}catch{}try{return lookup(doc,array?.get?.(index));}catch{return null;}}
function numberValue(doc,value){const resolved=lookup(doc,value)||value;if(typeof resolved?.asNumber==='function')return resolved.asNumber();const n=Number(String(resolved));return Number.isFinite(n)?n:null;}
function rectBounds(rect){return {left:Math.min(rect[0],rect[2]),right:Math.max(rect[0],rect[2]),bottom:Math.min(rect[1],rect[3]),top:Math.max(rect[1],rect[3])};}
function inspectAnnotations(doc,page){
  const raw=page?.node?.get?.(ANN0TS);if(!raw)return {ok:true,raw:null,links:[]};
  const array=lookup(doc,raw);if(!array||typeof array.size!=='function'||typeof array.get!=='function')return {ok:false,reason:'ANNOTATION_ARRAY_UNREADABLE'};
  const links=[];
  for(let i=0;i<array.size();i++){
    const dict=arrayItem(doc,array,i);if(!dict||typeof dict.get!=='function'||typeof dict.set!=='function')return {ok:false,reason:'ANNOTATION_DICTIONARY_UNREADABLE'};
    const subtype=String(dict.get(SUBTYPE)||'');const protectedWidget=subtype==='/Widget';if(!protectedWidget&&subtype!=='/Link'&&subtype!=='Link')return {ok:false,reason:'COMPLEX_ANNOTATION_REFLOW_UNSAFE'};
    if(!protectedWidget&&(dict.get(AP)||dict.get(QUAD_POINTS)))return {ok:false,reason:'COMPLEX_LINK_GEOMETRY_REFLOW_UNSAFE'};
    const arr=lookup(doc,dict.get(RECT));if(!arr||typeof arr.size!=='function'||arr.size()<4)return {ok:false,reason:'LINK_RECTANGLE_MISSING'};
    const rect=[];for(let j=0;j<4;j++){const value=numberValue(doc,arr.get(j));if(!Number.isFinite(value))return {ok:false,reason:'LINK_RECTANGLE_INVALID'};rect.push(value);}links.push({dict,rect,bounds:rectBounds(rect),protectedWidget});
  }
  return {ok:true,raw,links};
}
function classifyLink(link,g){const {left,right,bottom,top}=link.bounds;if(top<=g.footerGuardTop+.5)return 'STATIC_FOOTER';if(bottom<g.footerGuardTop-.5&&top>g.footerGuardTop+.5)return 'CROSSES_FOOTER';if(right<=g.bandLeft+.5||left>=g.bandRight-.5)return 'STATIC';if((left<g.bandLeft-.5&&right>g.bandLeft+.5)||(left<g.bandRight-.5&&right>g.bandRight+.5))return 'CROSSES_BAND';if(bottom<g.cutY-.5&&top>g.cutY+.5)return ((bottom+top)/2<=g.cutY?'MOVED':'STATIC');if(top<=g.cutY+.5)return 'MOVED';return 'STATIC';}
function validateLinks(info,g,pageHeight){const links=[];for(const link of info.links){if(link.protectedWidget){const b=link.bounds;if(b.bottom<g.cutY&&b.top>g.cutY||b.bottom<g.footerGuardTop&&b.top>g.footerGuardTop)return {ok:false,reason:'FORM_WIDGET_REFLOW_PROTECTED'};}const zone=classifyLink(link,g);if(zone==='CROSSES_FOOTER')return {ok:false,reason:'LINK_CROSSES_FOOTER_GUARD'};if(zone==='CROSSES_BAND')return {ok:false,reason:'LINK_CROSSES_CONTENT_BAND'};if(zone==='MOVED'&&link.bounds.top+g.shiftY>pageHeight-1)return {ok:false,reason:'LINK_COMPACTION_OUT_OF_PAGE'};links.push({...link,zone});}return {ok:true,links};}
function preserveLinks(doc,replacement,info,links,shiftY){if(!info.raw)return;for(const link of links){if(link.zone==='MOVED')link.dict.set(RECT,doc.context.obj([link.rect[0],link.rect[1]+shiftY,link.rect[2],link.rect[3]+shiftY]));if(link.dict.get(PAGE)&&replacement.ref)link.dict.set(PAGE,replacement.ref);}replacement.node.set(ANN0TS,info.raw);}
function crosses(bottom,top,y,tolerance=1){return Number.isFinite(y)&&bottom<y-tolerance&&top>y+tolerance;}
async function vectorSafety(bytes,pageIndex,g){
  try{
    const p=await loadPdfjs(),task=p.getDocument({data:bytes.slice(),isEvalSupported:false,useWorkerFetch:false,disableFontFace:true}),pdf=await task.promise,page=await pdf.getPage(pageIndex+1),ops=await page.getOperatorList(),shapes=[];
    for(let i=0;i<ops.fnArray.length;i++){
      if(ops.fnArray[i]!==p.OPS.constructPath||ops.argsArray[i]?.[0]===p.OPS.endPath)continue;const raw=ops.argsArray[i]?.[2];if(!raw)continue;
      const a=Number(raw[0]),b=Number(raw[1]),c=Number(raw[2]),d=Number(raw[3]);if(![a,b,c,d].every(Number.isFinite))continue;
      const x0=Math.min(a,c),x1=Math.max(a,c),y0=Math.min(b,d),y1=Math.max(b,d),w=x1-x0,h=y1-y0,hOverlap=overlap(x0,x1,g.bandLeft,g.bandRight),bandWidth=Math.max(1,g.bandRight-g.bandLeft);
      const vertical=w<=2.5&&h>=10&&((x0+x1)/2)>=g.bandLeft-1&&((x0+x1)/2)<=g.bandRight+1,horizontal=h<=2.5&&w>=12&&hOverlap>=8,cell=w>=8&&h>=6&&w<=bandWidth*.92&&h<=180&&hOverlap>=Math.min(8,w*.20);
      if(vertical||horizontal||cell)shapes.push({x0,x1,y0,y1,w,h,vertical,horizontal,cell});
    }
    const badAt=(cutY)=>{
      const bad=[];
      for(const shape of shapes){
        const {x0,x1,y0,y1,vertical,horizontal,cell}=shape;
        if((vertical&&crosses(y0,y1,cutY))||(horizontal&&crosses(y0,y1,cutY,.05))||(cell&&cutY>y0+.35&&cutY<y1-.35)){
          bad.push({x0,x1,y0,y1});if(bad.length>=8)break;
        }
      }
      return bad;
    };
    const initialBad=badAt(g.cutY);
    if(!initialBad.length){try{await pdf.destroy?.();}catch{}try{await task.destroy?.();}catch{}return {ok:true};}

    // Word-generated resumes often draw enclosure borders as adjacent thin
    // vertical rectangles. The visual text top can land 2-3pt inside one of
    // those rectangles even though a real segment boundary is immediately
    // above it. Snap only upward, only a few points, and accept the snap only
    // when every structured-vector crossing disappears. Internal table lines
    // therefore remain fail-closed.
    const snapDistance=Math.max(3,Math.min(8,g.fontSize*.58));
    const lower=g.cutY-.25,upper=Math.min(g.cutY+snapDistance,g.source.top+snapDistance);
    const candidates=[];
    for(const shape of shapes){
      if(!shape.vertical)continue;
      for(const y of [shape.y0,shape.y1]){
        if(y>=lower&&y<=upper&&y>g.nearest.top+.5)candidates.push(y);
      }
    }
    candidates.sort((a,b)=>Math.abs(a-g.cutY)-Math.abs(b-g.cutY)||a-b);
    let snappedCutY=null;
    for(const y of candidates){
      if(snappedCutY!==null&&Math.abs(y-snappedCutY)<.05)continue;
      if(!badAt(y).length){snappedCutY=y;break;}
    }
    try{await pdf.destroy?.();}catch{}try{await task.destroy?.();}catch{}
    if(Number.isFinite(snappedCutY))return {ok:true,snappedCutY,boundarySnap:true,snapDelta:snappedCutY-g.cutY};
    return {ok:false,reason:'STRUCTURED_VECTOR_REFLOW_UNSAFE',boundaries:initialBad};
  }catch(error){return {ok:false,reason:'VECTOR_REFLOW_PREFLIGHT_FAILED',error:String(error)};}
}
async function pageLines(bytes,pageIndex,fontSize){const p=await loadPdfjs(),task=p.getDocument({data:bytes.slice(),isEvalSupported:false,useWorkerFetch:false,disableFontFace:true}),pdf=await task.promise;try{const page=await pdf.getPage(pageIndex+1),tc=await page.getTextContent();return lineGroups(tc.items,fontSize);}finally{try{await pdf.destroy?.();}catch{}try{await task.destroy?.();}catch{}}}
async function embed(doc,donor,{left=0,bottom=0,right,top}){return embedExtractionCleanPageSlice(doc,donor,{left,bottom,right,top});}
function draw(page,obj,{x=0,y=0,width,height}){if(obj)page.drawPage(obj,{x,y,width,height});}

async function compactOne(doc,tx,sequenceIndex,candidates){
  const pageIndex=Number(tx.pageIndex);if(!Number.isInteger(pageIndex)||pageIndex<0||pageIndex>=doc.getPageCount())return {applied:false,reason:'COMPACTION_PAGE_MISSING'};
  const page=doc.getPage(pageIndex),rotation=((page.getRotation().angle||0)%360+360)%360;if(rotation!==0)return {applied:false,reason:'ROTATED_PAGE_REFLOW_UNSUPPORTED'};
  const {width,height}=page.getSize(),annotations=inspectAnnotations(doc,page);if(!annotations.ok)return {applied:false,reason:annotations.reason};
  const donorBytes=new Uint8Array(await doc.save({useObjectStreams:false,addDefaultPage:false,updateFieldAppearances:false})),lines=await pageLines(donorBytes,pageIndex,Math.max(6,Number(tx.block?.fontSize)||12)),preferredPitch=originalTransactionPitch(tx,candidates,width),g=inferGeometry(lines,tx,{width,height,preferredPitch});if(!g.ok)return {applied:false,reason:g.reason};
  const vectors=await vectorSafety(donorBytes,pageIndex,g);if(!vectors.ok)return {applied:false,reason:vectors.reason,vectorSafety:vectors};
  if(Number.isFinite(vectors.snappedCutY))g.cutY=vectors.snappedCutY;
  const graphics=await validateGraphicsFlow(donorBytes,pageIndex,{bandLeft:g.bandLeft,bandRight:g.bandRight,boundaries:[g.footerGuardTop,g.cutY]});if(!graphics.ok)return {applied:false,reason:graphics.reason};
  const links=validateLinks(annotations,g,height);if(!links.ok)return {applied:false,reason:links.reason};
  const donor=page; // Keep resources in this PDF context across successive row deletions.
  const top=await embed(doc,donor,{left:0,bottom:g.cutY,right:width,top:height}),footer=g.footerGuardTop>.5?await embed(doc,donor,{left:0,bottom:0,right:width,top:g.footerGuardTop}):null,moving=await embed(doc,donor,{left:g.bandLeft,bottom:g.footerGuardTop,right:g.bandRight,top:g.cutY}),left=g.bandLeft>1?await embed(doc,donor,{left:0,bottom:g.footerGuardTop,right:g.bandLeft,top:g.cutY}):null,right=g.bandRight<width-1?await embed(doc,donor,{left:g.bandRight,bottom:g.footerGuardTop,right:width,top:g.cutY}):null;
  const replacement=doc.insertPage(pageIndex,[width,height]);draw(replacement,top,{x:0,y:g.cutY,width,height:height-g.cutY});draw(replacement,footer,{x:0,y:0,width,height:g.footerGuardTop});draw(replacement,left,{x:0,y:g.footerGuardTop,width:g.bandLeft,height:g.cutY-g.footerGuardTop});draw(replacement,right,{x:g.bandRight,y:g.footerGuardTop,width:width-g.bandRight,height:g.cutY-g.footerGuardTop});draw(replacement,moving,{x:g.bandLeft,y:g.footerGuardTop+g.shiftY,width:g.bandWidth,height:g.cutY-g.footerGuardTop});preserveLinks(doc,replacement,annotations,links.links,g.shiftY);doc.removePage(pageIndex+1);retargetPageReferences(doc,donor.ref,replacement.ref);
  return {applied:true,metric:{transactionId:tx.id,pageIndex,sequenceIndex,direction:'UP',mode:'SAME_PAGE_UPWARD_COMPACTION',cutY:g.cutY,shiftY:g.shiftY,linePitch:g.pitch,delta:0,footerGuardTop:g.footerGuardTop,bandLeft:g.bandLeft,bandRight:g.bandRight,bandWidth:g.bandWidth,preservedLinkCount:annotations.links.length,vectorBoundarySnap:!!vectors.boundarySnap,cutSnapDelta:Number(vectors.snapDelta)||0,cascadedPageCount:0,appendedPageCount:0,overflowPageCount:0}};
}
function checks(txs){return (txs||[]).map(tx=>tx?.kind==='INSERT_TEXT'?{kind:'insert',pageIndex:Number(tx.pageIndex),newText:String(tx.replacementUnicode||'').replace(/\n/g,' '),oldText:''}:{kind:'replace',pageIndex:Number(tx.pageIndex),newText:String(tx?.replacementUnicode||'').replace(/\n/g,' '),oldText:String(tx?.originalUnicode||'').replace(/\n/g,' ')}).filter(x=>Number.isInteger(x.pageIndex)&&x.pageIndex>=0);}

export async function applyUpwardCompaction(result,transactions,{preview=false}={}){
  const candidates=compactionCandidates(transactions);if(!candidates.length)return result;
  // Native replacements have already cleared their original operators. Locate
  // each released row in the actual rebuilt page, after downward/page flow.
  const mappedCandidates=candidates.map(tx=>{
    const bounds=mapFlowRectangle(tx.block.bounds,Number(tx.pageIndex),result?.reflowMetrics||[]);
    const dx=bounds.x-tx.block.bounds.x,dy=bounds.y-tx.block.bounds.y;
    return {...tx,originalPageIndex:Number(tx.pageIndex),pageIndex:bounds.pageIndex,block:{...tx.block,pageIndex:bounds.pageIndex,bounds:{...tx.block.bounds,x:bounds.x,y:bounds.y},lines:(tx.block.lines||[]).map(line=>({...line,y:Number(line.y)+dy,minX:Number(line.minX)+dx,maxX:Number(line.maxX)+dx}))}};
  });
  const doc=await PDFDocument.load(copyBytes(result.bytes),{ignoreEncryption:true,updateMetadata:false}),metrics=[...(result?.reflowMetrics||[])],warnings=[...(result?.warnings||[])];
  const ordered=[...mappedCandidates].sort((a,b)=>Number(a.pageIndex)-Number(b.pageIndex)||(Number(a.block?.bounds?.y)||0)-(Number(b.block?.bounds?.y)||0));let appliedCount=0,totalShift=0,preservedDeletionCount=0;
  for(const tx of ordered){const sequenceIndex=(transactions||[]).findIndex(item=>item?.id===(tx.parentTransactionId||tx.id)),applied=await compactOne(doc,tx,sequenceIndex,mappedCandidates);if(!applied.applied){if(applied.reason==='NO_CONTENT_BELOW_DELETED_LINE')continue;
      if(PRESERVE_LAYOUT_REASONS.has(applied.reason)){
        preservedDeletionCount++;
        warnings.push({code:'DELETION_LAYOUT_PRESERVED',pageIndex:tx.originalPageIndex,transactionId:tx.parentTransactionId||tx.id,reason:applied.reason,message:'Text removed; surrounding content kept in its original position because closing the gap would alter the layout.'});
        continue;
      }
      throw Object.assign(new Error('The deleted line cannot be compacted upward without risking layout damage.'),{code:applied.reason||'UPWARD_COMPACTION_UNSAFE',compaction:applied});}appliedCount++;totalShift+=Number(applied.metric.shiftY)||0;const metric=applied.metric;metric.flowSlices=[{sourcePageIndex:metric.pageIndex,destinationPageIndex:metric.pageIndex,left:metric.bandLeft,right:metric.bandRight,bottom:metric.footerGuardTop,top:metric.cutY,dy:metric.shiftY}];metric.outputPageIndex=metric.pageIndex;metric.pageIndex=tx.originalPageIndex;metrics.push(metric);warnings.push({code:'LAYOUT_COMPACTED_UPWARD',pageIndex:Number(tx.pageIndex),transactionId:tx.id,shiftY:applied.metric.shiftY,linePitch:applied.metric.linePitch,message:'Content below the deleted line moved upward by one measured visual line advance.'});}
  if(!appliedCount)return preservedDeletionCount?{...result,warnings,preservedDeletionCount}:result;
  const bytes=new Uint8Array(await doc.save({useObjectStreams:false,addDefaultPage:false,updateFieldAppearances:false}));let validation=result?.validation||null;
  if(!preview){validation=await validateRoundTrip(bytes,{expectedPages:doc.getPageCount(),checks:result.validationChecks||checks(transactions)});if(!validation.ok)throw Object.assign(new Error('Upward-compacted PDF failed final validation.'),{code:'UPWARD_COMPACTION_VALIDATION_FAILED',validation});}
  return {...result,bytes,blob:typeof Blob!=='undefined'?new Blob([bytes],{type:'application/pdf'}):result?.blob||null,validation,warnings,reflowMetrics:metrics,upwardCompactionCount:appliedCount,upwardCompactionShift:totalShift,preservedDeletionCount};
}
