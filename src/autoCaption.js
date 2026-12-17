/* "EXACT PIECE SHOWN" / "SIMILAR PIECE SHOWN" written into a piece's photos by
   itself when it is listed from Photos (Sir, 17 Dec 2026), the same line the
   photo editor draws by hand (src/photoCaption.js): along the top, in white,
   or in black where the photo is light behind the words.

   The stamped copy is a new file; the photo as shot is kept, and the listing
   remembers which original each copy came from (original_images), which is
   how the trade site goes on showing the photos unmarked. */
import { drawCaption, loadCaptionFont, NO_CAPTION } from "./photoCaption.js";
import { uploadToStorage } from "./storageUtils.js";

export const captionFor = type => (type === "repeatable" ? "SIMILAR PIECE SHOWN" : "EXACT PIECE SHOWN");

/* Is the photo light where the line will sit? The band the caption is drawn
   in (the middle of the top edge), averaged: a white or pale backdrop reads
   as light, sky-blue, foliage or a dark cloth as not. */
export function lightBehind(ctx, W, H) {
  const edge = Math.min(W, H);
  const x = Math.round(W * 0.2), w = Math.round(W * 0.6), y = Math.round(edge * 0.045), h = Math.max(2, Math.round(edge * 0.06));
  const px = ctx.getImageData(x, y, w, h).data;
  let sum = 0, n = 0;
  const step = Math.max(1, Math.floor(px.length / 4 / 6000)) * 4;   // some six thousand samples are plenty
  for (let i = 0; i < px.length; i += step) { sum += 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2]; n++; }
  return n ? sum / n > 200 : false;   // white or close to it; a pale sky still takes white
}

// One photo with the line written in, uploaded: { url, dark }.
export async function stampPhoto(url, text) {
  await loadCaptionFont("jost");
  const res = await fetch(url);
  if (!res.ok) throw new Error(`the photo didn't load (${res.status})`);
  const bitmap = await createImageBitmap(await res.blob());
  const c = document.createElement("canvas");
  c.width = bitmap.width; c.height = bitmap.height;
  const ctx = c.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close?.();
  const dark = lightBehind(ctx, c.width, c.height);
  drawCaption(ctx, { ...NO_CAPTION, text, dark }, c.width, c.height);
  const blob = await new Promise((resolve, reject) => c.toBlob(b => (b ? resolve(b) : reject(new Error("couldn't read the photo back"))), "image/jpeg", 0.92));
  const name = `stamped-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
  return { url: await uploadToStorage(`listing-photos/${name}`, new File([blob], name, { type: "image/jpeg" })), dark };
}
