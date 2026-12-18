/* A shoot can arrive as a .zip or as a dropped folder, not only as loose files
   (Photos, src/PhotoShoots.jsx; Sir, 17 Dec 2026).

   The zip is opened here, in the browser, with what the browser already has
   (DecompressionStream), so there is no library to add. Each photo and video
   inside comes out as an ordinary File with its own name and date, and the
   upload treats it like any other. Folders inside the zip are flattened; the
   Mac's own extras (__MACOSX, .DS_Store, ._ files) are left behind. Big zips
   (over 4 GB, or with a video over 4 GB) are read too. */

export const isZip = f => /\.zip$/i.test(f?.name || "") || /zip/.test(f?.type || "");

const TYPES = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", heic: "image/heic", heif: "image/heif", mov: "video/quicktime", mp4: "video/mp4", m4v: "video/x-m4v" };
const typeOf = name => TYPES[String(name).split(".").pop().toLowerCase()] || "";
const junk = path => /(^|\/)(__MACOSX\/|\.)/.test(path) || path.endsWith("/");
const view = async blob => new DataView(await blob.arrayBuffer());
const big = (dv, at) => Number(dv.getBigUint64(at, true));
// The date a zip keeps for a file: two-second steps, local time.
const dosDate = (d, t) => new Date(1980 + (d >> 9), ((d >> 5) & 15) - 1, d & 31, t >> 11, (t >> 5) & 63, (t & 31) * 2).getTime();

/* The list at the end of the zip: every file's name, size and where it starts. */
async function entriesOf(zip) {
  const tailFrom = Math.max(0, zip.size - 66000);
  const tail = await view(zip.slice(tailFrom));
  let at = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { at = i; break; }
  if (at < 0) throw new Error("this doesn't look like a zip file");
  let count = tail.getUint16(at + 10, true), size = tail.getUint32(at + 12, true), start = tail.getUint32(at + 16, true);
  // Too big for the old fields: the real numbers are in the zip64 record just before.
  if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) {
    const loc = at - 20;
    if (loc < 0 || tail.getUint32(loc, true) !== 0x07064b50) throw new Error("the zip is too large to read here");
    const rec = await view(zip.slice(big(tail, loc + 8), big(tail, loc + 8) + 56));
    if (rec.getUint32(0, true) !== 0x06064b50) throw new Error("the zip is damaged");
    count = big(rec, 32); size = big(rec, 40); start = big(rec, 48);
  }
  const dir = await view(zip.slice(start, start + size));
  const utf8 = new TextDecoder("utf-8"), out = [];
  for (let p = 0, i = 0; i < count && p + 46 <= dir.byteLength; i++) {
    if (dir.getUint32(p, true) !== 0x02014b50) break;
    const method = dir.getUint16(p + 10, true), nameLen = dir.getUint16(p + 28, true), extraLen = dir.getUint16(p + 30, true), noteLen = dir.getUint16(p + 32, true);
    let packed = dir.getUint32(p + 20, true), full = dir.getUint32(p + 24, true), offset = dir.getUint32(p + 42, true);
    const path = utf8.decode(new Uint8Array(dir.buffer, dir.byteOffset + p + 46, nameLen));
    // zip64: whichever of the three didn't fit is in the extra field, in this order.
    for (let e = p + 46 + nameLen, end = e + extraLen; e + 4 <= end;) {
      const id = dir.getUint16(e, true), len = dir.getUint16(e + 2, true);
      if (id === 1) { let q = e + 4; if (full === 0xffffffff) { full = big(dir, q); q += 8; } if (packed === 0xffffffff) { packed = big(dir, q); q += 8; } if (offset === 0xffffffff) offset = big(dir, q); }
      e += 4 + len;
    }
    out.push({ path, method, packed, full, offset, at: dosDate(dir.getUint16(p + 14, true), dir.getUint16(p + 12, true)), locked: !!(dir.getUint16(p + 8, true) & 1) });
    p += 46 + nameLen + extraLen + noteLen;
  }
  return out;
}

async function fileOf(zip, e) {
  const head = await view(zip.slice(e.offset, e.offset + 30));
  if (head.getUint32(0, true) !== 0x04034b50) throw new Error("the zip is damaged");
  const from = e.offset + 30 + head.getUint16(26, true) + head.getUint16(28, true);
  const packed = zip.slice(from, from + e.packed);
  const name = e.path.split("/").pop();
  let blob;
  if (e.method === 0) blob = packed;                       // stored as it is: nothing to unpack, nothing held in memory
  else if (e.method === 8) blob = await new Response(packed.stream().pipeThrough(new DecompressionStream("deflate-raw"))).blob();
  else throw new Error(`${name} is packed in a way this can't open`);
  return new File([blob], name, { type: typeOf(name), lastModified: e.at || Date.now() });
}

/* files: whatever was chosen or dropped. Each zip among them is replaced by
   the photos and videos inside it; everything else passes through. `wanted`
   says which names are worth unpacking (the upload's own kindOf). Answers
   { files, problems } and never throws: a zip that can't be read is a problem
   to show, not a reason to lose the loose files beside it. */
export async function expandZips(files, { wanted = () => true, onStep } = {}) {
  const out = [], problems = [];
  for (const f of files) {
    if (!isZip(f)) { out.push(f); continue; }
    try {
      if (typeof DecompressionStream === "undefined") throw new Error("this browser can't open zips; unzip it first");
      const entries = (await entriesOf(f)).filter(e => !junk(e.path) && wanted({ name: e.path.split("/").pop(), type: typeOf(e.path) }));
      if (!entries.length) { problems.push(`${f.name}: no photos or videos inside`); continue; }
      let n = 0;
      for (const e of entries) {
        onStep?.(f.name, ++n, entries.length);
        if (e.locked) { problems.push(`${f.name}: it has a password`); break; }
        try { const file = await fileOf(f, e); try { file._dir = e.path.split("/").slice(0, -1).join("/"); } catch {} out.push(file); } catch (err) { problems.push(`${e.path.split("/").pop()}: ${err.message || err}`); }
      }
    } catch (err) { problems.push(`${f.name}: ${err.message || err}`); }
  }
  return { files: out, problems };
}

/* What was dropped, folders opened up. The entries have to be taken from the
   event at once (the browser forgets them after), then read at leisure. */
export function droppedFiles(e) {
  const items = [...(e.dataTransfer?.items || [])].map(i => i.webkitGetAsEntry?.()).filter(Boolean);
  if (!items.some(i => i.isDirectory)) return Promise.resolve([...(e.dataTransfer?.files || [])]);
  /* Each file remembers the folder it sat in (_dir): a shoot dropped as a
     folder of folders, one per stone, is split by them (Photos). */
  const walk = (entry, dir = "") => new Promise(resolve => {
    if (entry.isFile) return entry.file(f => { try { f._dir = dir; } catch {} resolve(/^\./.test(f.name) ? [] : [f]); }, () => resolve([]));
    const reader = entry.createReader(), all = [], here = dir ? `${dir}/${entry.name}` : entry.name;
    const more = () => reader.readEntries(async batch => {
      if (!batch.length) return resolve((await Promise.all(all.map(x => walk(x, here)))).flat());
      all.push(...batch); more();   // a folder is handed over a hundred entries at a time
    }, () => resolve([]));
    more();
  });
  return Promise.all(items.map(i => walk(i))).then(lists => lists.flat());
}
