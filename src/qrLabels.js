/* QR labels for stock cards and boxes.

   A label is a QR code holding a plain link to the card (/?stock=<id>) or the
   box (/?location=<name>) — the two links Stock has always answered — so any
   phone camera opens it: no app, no scanner. Beside the code go the stone, its
   shape and size, the box it lived in on the day of printing (so the label can
   be matched to the right bag), and the card's own code, which Stock search
   finds when a label is too scuffed to read.

   No quantity and no price are printed: both change, and the scan is what
   answers them.

   The sheet is its own window with its own page geometry, as Make Labels'
   sheet is, so it prints at true size. Its controls run inside that window, not
   from the ERP tab, so they keep working if the ERP reloads behind it. The
   paper chosen is remembered on this device. */
import QRCode from "qrcode";

/* The address labels carry. A label is printed once and stuck for years, so it
   must not be made from a development address. */
const LIVE = "https://project-nine-tan-22.vercel.app";
export const labelOrigin = () => {
  const { protocol, hostname, origin } = window.location;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(hostname) || /\.(localhost|test)$/.test(hostname);
  return protocol === "https:" && !local ? origin : LIVE;
};
export const stockLabelUrl = id => `${labelOrigin()}/?stock=${encodeURIComponent(id)}`;
export const boxLabelUrl = name => `${labelOrigin()}/?location=${encodeURIComponent(name)}`;

const clean = v => String(v ?? "").replace(/\s+/g, " ").trim();
const natural = (a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });

export const pieceLabel = s => ({
  kind: "piece",
  url: stockLabelUrl(s.id),
  l1: clean(s.material || s.name) || "Unnamed",
  l2: [s.shape, s.size, s.origin].map(clean).filter(Boolean).join(" · "),
  code: String(s.id || "").toUpperCase(),
  box: clean(s.location),
});
/* Labels for a run of cards, in the order they will be stuck on: box by box,
   then by stone. Cards with no box come last. */
export const pieceLabels = list => (list || []).filter(s => s && s.id).map(pieceLabel)
  .sort((a, b) => (!a.box - !b.box) || natural(a.box, b.box) || natural(a.l1, b.l1) || natural(a.l2, b.l2));
export const boxLabel = name => ({ kind: "box", url: boxLabelUrl(name), l1: clean(name), l2: "Box", code: "", box: "" });
export const boxLabels = names => [...new Set((names || []).map(clean).filter(Boolean))].sort(natural).map(boxLabel);

const esc = t => String(t ?? "").replace(/[&<>"]/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[ch]));

const SHEET_CSS = `
*{box-sizing:border-box}
html{--f:1;--z:1}
body{margin:0;background:#e9e6e1;font-family:-apple-system,"Helvetica Neue",Arial,sans-serif;color:#000}
.bar{position:sticky;top:0;z-index:2;background:#fff;border-bottom:1px solid #d6d0c7;padding:10px 16px;display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;font-size:13px}
.bar b{font-size:16px}
.bar .n{color:#7a7268;font-size:12px}
.bar select,.bar input[type=number]{font:inherit;padding:6px 8px;border:1px solid #c9c2b6;border-radius:6px;background:#fff;max-width:100%}
.bar input[type=number]{width:66px}
.bar button{margin-left:auto;background:#6f5430;color:#fff;border:0;border-radius:6px;padding:9px 16px;font-size:13px;cursor:pointer}
.hint{flex:1 1 100%;font-size:12px;color:#7a7268;line-height:1.4}
#out{zoom:var(--z);padding:16px 0}
.sheet{display:grid;justify-content:start;align-content:start;background:#fff;margin:0 auto 16px;overflow:hidden;box-shadow:0 1px 3px rgba(0,0,0,.18)}
.lab{display:flex;align-items:center;gap:calc(1.2mm*var(--f));padding:calc(1.5mm*var(--f));overflow:hidden;min-width:0;min-height:0}
.cut .lab{outline:.2mm dashed #b9b2a6;outline-offset:-.1mm}
.qr{flex:none;height:100%;aspect-ratio:1}
.qr svg{display:block;width:100%;height:100%}
.tx{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center;gap:calc(.45mm*var(--f))}
.l1,.l2{display:-webkit-box;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.l1{font-weight:700;font-size:calc(7pt*var(--f));line-height:1.12;-webkit-line-clamp:2}
.l2{font-size:calc(5.6pt*var(--f));line-height:1.15;-webkit-line-clamp:2}
.ft{display:flex;justify-content:space-between;align-items:baseline;gap:1mm;font-size:calc(5.2pt*var(--f));line-height:1.1;white-space:nowrap}
.cd{font-family:ui-monospace,Menlo,Consolas,monospace;letter-spacing:.03em}
.bx{font-weight:700;overflow:hidden;text-overflow:ellipsis}
.box .l1{font-size:calc(11pt*var(--f))}
.box .l2{text-transform:uppercase;letter-spacing:.14em}
.stack{flex-direction:column;justify-content:center}
.stack .qr{height:58%}
.stack .tx{flex:none;width:100%;text-align:center}
.stack .l1,.stack .l2{-webkit-line-clamp:1}
.stack .ft{justify-content:center}
@media print{body{background:#fff}.bar{display:none}#out{zoom:1;padding:0}.sheet{margin:0;box-shadow:none;break-after:page;page-break-after:always}.sheet:last-child{break-after:auto;page-break-after:auto}*{-webkit-print-color-adjust:exact;print-color-adjust:exact}}
`;

/* The sheet's own script. Plain old JavaScript in a string, so it is the same
   text in the window whatever the build does to this file.
   Sticker-sheet sizes are the standard A4 die-cut layouts (65-up 38.1 × 21.2 mm,
   24-up 63.5 × 33.9 mm): margins and pitches in millimetres. A label-printer
   roll is one label a page at the size typed. */
const SHEET_JS = `
var KEY="ng-qr-label-size-v1";
var SIZES={
  a65:{pw:210,ph:297,w:38.1,h:21.2,cols:5,rows:13,mt:10.7,ml:4.75,gx:2.5,gy:0},
  a24:{pw:210,ph:297,w:63.5,h:33.9,cols:3,rows:8,mt:12.9,ml:7.25,gx:2.5,gy:0},
  roll:{roll:true}
};
var saved={};try{saved=JSON.parse(localStorage.getItem(KEY)||"{}")||{};}catch(e){}
function mm(v,lo,hi,d){v=parseFloat(v);if(!(v>0))v=d;return Math.min(hi,Math.max(lo,v));}
var st={size:SIZES[saved.size]?saved.size:"a65",rw:mm(saved.rw,15,210,50),rh:mm(saved.rh,10,297,30),cut:saved.cut!==false};
function el(id){return document.getElementById(id);}
function add(parent,cls,text){if(!text)return null;var e=document.createElement("div");e.className=cls;e.textContent=text;parent.appendChild(e);return e;}
function label(it,g){
  var d=document.createElement("div");
  d.className="lab"+(it.kind==="box"?" box":"")+(g.w/g.h<1.45?" stack":"");
  var q=document.createElement("div");q.className="qr";q.innerHTML=it.svg;d.appendChild(q);
  var t=document.createElement("div");t.className="tx";
  add(t,"l1",it.l1);add(t,"l2",it.l2);
  if(it.code||it.box){var f=document.createElement("div");f.className="ft";add(f,"cd",it.code);add(f,"bx",it.box);t.appendChild(f);}
  d.appendChild(t);return d;
}
function fitScreen(){
  var z=SIZES[st.size],pw=z.roll?st.rw:z.pw;
  document.documentElement.style.setProperty("--z",Math.min(1,(window.innerWidth-24)/(pw*96/25.4)));
}
function render(){
  var z=SIZES[st.size];
  var g=z.roll?{pw:st.rw,ph:st.rh,w:st.rw,h:st.rh,cols:1,rows:1,mt:0,ml:0,gx:0,gy:0}:z;
  var per=g.cols*g.rows,out=el("out");out.innerHTML="";
  for(var i=0;i<ITEMS.length;i+=per){
    var s=document.createElement("div");s.className="sheet";
    /* A hair short of the page, so rounding never pushes a blank page out. */
    s.style.cssText="width:"+g.pw+"mm;height:"+(g.ph-(z.roll?0.4:1))+"mm;padding:"+g.mt+"mm 0 0 "+g.ml+"mm;grid-template-columns:repeat("+g.cols+","+g.w+"mm);grid-auto-rows:"+(g.h-(z.roll?0.4:0))+"mm;column-gap:"+g.gx+"mm;row-gap:"+g.gy+"mm";
    for(var j=i;j<Math.min(ITEMS.length,i+per);j++)s.appendChild(label(ITEMS[j],g));
    out.appendChild(s);
  }
  /* Type follows the label: a wide one is measured against the small sticker, a
     squarish one (code above, words below) against a 30 mm square. */
  var f=g.w/g.h<1.45?Math.min(g.w,g.h)/30:Math.min(g.h/21.2,g.w/38.1);
  document.documentElement.style.setProperty("--f",Math.max(.7,Math.min(2.6,f)));
  document.body.className=st.cut&&!z.roll?"cut":"";
  el("pg").textContent="@page{size:"+(z.roll?g.pw+"mm "+g.ph+"mm":"A4")+";margin:0}";
  var pages=Math.ceil(ITEMS.length/per);
  el("count").textContent=ITEMS.length+" label"+(ITEMS.length===1?"":"s")+" · "+pages+" page"+(pages===1?"":"s");
  el("rollbox").style.display=z.roll?"":"none";
  el("cutbox").style.display=z.roll?"none":"";
  el("hint").textContent=z.roll
    ?"Set the printer's paper to the same width and height. For a label printer that prints from its own phone app, save this as a PDF and open the PDF in that app."
    :"Print at 100% (\\"Actual size\\"), not \\"Fit to page\\", or the labels drift off the stickers. Try one page on plain paper and scan a label with a phone before using sticker sheets.";
  fitScreen();
  try{localStorage.setItem(KEY,JSON.stringify(st));}catch(e){}
}
el("size").value=st.size;el("rw").value=st.rw;el("rh").value=st.rh;el("cut").checked=st.cut;
el("size").onchange=function(){st.size=this.value;render();};
el("rw").onchange=function(){st.rw=mm(this.value,15,210,50);this.value=st.rw;render();};
el("rh").onchange=function(){st.rh=mm(this.value,10,297,30);this.value=st.rh;render();};
el("cut").onchange=function(){st.cut=this.checked;render();};
window.onresize=fitScreen;
render();
`;

/* Open the sheet. `win` is a window the caller opened in the click itself (one
   opened after an import or an await is blocked as a pop-up). */
export async function printQrLabels(items, win = null, title = "QR labels") {
  const list = (items || []).filter(it => it && it.url);
  const w = win || window.open("", "_blank");
  if (!w) return false;
  if (!list.length) { w.close(); return false; }
  // Level M reads through a scuffed corner; no margin, the label's own padding is the quiet zone.
  const data = await Promise.all(list.map(async it => ({
    kind: it.kind, l1: it.l1, l2: it.l2, code: it.code, box: it.box,
    svg: await QRCode.toString(it.url, { type: "svg", errorCorrectionLevel: "M", margin: 0 }),
  })));
  // "<" is escaped so nothing in a name or an SVG can close the script early; the two
  // Unicode line breaks are escaped because some browsers end a script line on them.
  const json = [0x2028, 0x2029].reduce((t, c) => t.split(String.fromCharCode(c)).join("\\u" + c.toString(16)),
    JSON.stringify(data).replace(/</g, "\\u003c"));
  w.document.open();
  w.document.write(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>${SHEET_CSS}</style><style id="pg"></style></head><body>
<div class="bar">
  <div><b>${esc(title)}</b> <span class="n" id="count"></span></div>
  <label>Paper <select id="size">
    <option value="a65">A4 sticker sheet · 65 small (38 × 21 mm)</option>
    <option value="a24">A4 sticker sheet · 24 medium (64 × 34 mm)</option>
    <option value="roll">Label printer roll · one label a page</option>
  </select></label>
  <span id="rollbox"><input id="rw" type="number" min="15" max="210" step="1" aria-label="Label width in mm"> × <input id="rh" type="number" min="10" max="297" step="1" aria-label="Label height in mm"> mm</span>
  <label id="cutbox"><input id="cut" type="checkbox"> Cut lines</label>
  <button onclick="window.print()">Print / Save as PDF</button>
  <div class="hint" id="hint"></div>
</div>
<div id="out"></div>
<script>var ITEMS=${json};${SHEET_JS}</script>
</body></html>`);
  w.document.close();
  return true;
}
