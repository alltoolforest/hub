import {withPdfDocument} from '../rendering/with-document.js';
import {loadPdfjs} from '../rendering/pdfjs.js';
import {collectGraphicsBounds} from '../export/graphics-flow-guard.js';

// Widen only a proven, axis-aligned, enclosed table cell. A page margin or a
// distant neighbour alone is not permission to cross a cell border.
export function enclosedCellWidth(block,{boxes,items}){
  if(Number(block.pageRotation||0)!==0||block.lines?.length!==1||block.sourceLines?.length!==1)return null;
  const line=block.lines[0],x=Number(line.minX),right=Number(line.maxX),y=Number(line.y),size=Number(line.fontSize||block.fontSize);
  if(![x,right,y,size].every(Number.isFinite)||size<=0||right<=x)return null;
  const vertical=boxes.filter(b=>b[2]-b[0]<=2.5&&b[3]-b[1]>=size*1.5&&b[1]<y-size*.3&&b[3]>y+size*.9);
  const lefts=vertical.map(b=>(b[0]+b[2])/2).filter(v=>v<x-.5),rights=vertical.map(b=>(b[0]+b[2])/2).filter(v=>v>right+.5);
  if(!lefts.length||!rights.length)return null;
  const left=Math.max(...lefts),edge=Math.min(...rights),horizontal=boxes.filter(b=>b[3]-b[1]<=2.5&&b[0]<=left+1&&b[2]>=edge-1);
  if(!horizontal.some(b=>(b[1]+b[3])/2<y-size*.3)||!horizontal.some(b=>(b[1]+b[3])/2>y+size*.9))return null;
  let safeRight=edge-Math.max(2,x-left);
  for(const item of items){const t=item.transform||[];if(item.str?.trim()&&Math.abs(Number(t[5])-y)<size*.4&&Number(t[4])>right+.5&&Number(t[4])<safeRight)safeRight=Number(t[4])-Math.max(2,size*.3);}
  return safeRight>right+.25?safeRight-x:null;
}

export async function verifiedCellWidths(bytes,pageIndex,block,cache){
  if(block.lines?.length!==1||block.sourceLines?.length!==1)return null;
  if(!cache.has(pageIndex))cache.set(pageIndex,withPdfDocument(bytes,async doc=>{
    const page=await doc.getPage(pageIndex+1),pdfjs=await loadPdfjs();
    const graphics=collectGraphicsBounds(await page.getOperatorList({annotationMode:pdfjs.AnnotationMode.DISABLE}),pdfjs.OPS);
    return graphics.ok?{boxes:graphics.boxes,items:(await page.getTextContent()).items}:null;
  }));
  const geometry=await cache.get(pageIndex),width=geometry&&enclosedCellWidth(block,geometry);
  return Number.isFinite(width)?[width]:null;
}
