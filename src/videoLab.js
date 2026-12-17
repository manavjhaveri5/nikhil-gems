import {
  ALL_FORMATS, BlobSource, Input, Output, Mp4OutputFormat, BufferTarget,
  CanvasSink, EncodedPacketSink, EncodedVideoPacketSource, EncodedAudioPacketSource,
  VideoSample, VideoSampleSource, Quality, getFirstEncodableVideoCodec, Conversion,
} from "mediabunny";
import { createPipeline, cropGeometry, renderPipeline, setPipelineSource } from "./glPipeline.js";

/* The engine behind the listing video editor.

   Two ways out of here, and which one runs is the whole design:

   • Copy. If all you did was choose where the clip starts and stops (and, when
     merging, the pieces were shot on the same camera), the encoded frames are
     lifted out of the source and dropped into a new container untouched. Not
     "high quality" — the same bytes. A clip can be trimmed and re-trimmed all
     week without ever losing a generation.

   • Render. The moment a colour slider moves or the frame is cropped, the
     pixels have to change, so every frame is decoded, run through the same
     WebGL pass the photo editor uses, and re-encoded. Quality is set by a
     quantizer rather than a bitrate, so a still, well-lit shot of a stone on a
     white sweep costs what it costs instead of being padded to a target.

   Audio is never re-encoded either way: nothing here touches it, so its packets
   are copied across and only the timestamps move. */

/* Etsy's listing video is capped at 15 seconds and wants at least 5, and it is
   the tightest of the marketplaces this app publishes to — so it sets the
   limits the editor draws. Etsy also plays listing videos muted. */
export const ETSY_MAX_SECONDS = 15;
export const ETSY_MIN_SECONDS = 5;
export const ETSY_MAX_BYTES = 100 * 1024 * 1024;

/* Marketplaces re-encode anything they are given, and they do it from whatever
   resolution arrives — so there's nothing to gain from handing over 4K. 1080 on
   the long edge is what every one of them displays at, and it keeps the render
   inside a hardware encoder's comfortable range. */
export const MAX_RENDER_EDGE = 1920;

const codecKey = cfg => cfg
  ? [cfg.codec, cfg.codedWidth, cfg.codedHeight, cfg.description ? [...new Uint8Array(cfg.description)].join(",") : ""].join("|")
  : "";

/* Opens a clip and reads everything the editor needs to draw its own UI before
   a single frame is decoded. The blob is held rather than the URL: the file is
   read many times over (scrub, filmstrip, export) and re-fetching it each time
   would put the whole clip back on the wire. */
export async function openClip(src, label = "") {
  const blob = typeof src === "string"
    ? await (async () => {
        /* The listing card has usually played this file already, and the
           browser can hand back that copy — or a long download can drop part
           way — and either surfaces as a bare "Failed to fetch". The whole
           download is retried, past the cache, before giving up, and the
           error then says which file and what happened. */
        let last = null;
        for (let i = 0; i < 3; i++) {
          try {
            const u = i ? src + (src.includes("?") ? "&" : "?") + "_v=" + Date.now() : src;
            const res = await fetch(u, { mode: "cors", ...(i ? { cache: "no-store" } : {}) });
            if (!res.ok) throw new Error(`the server answered ${res.status}`);
            return await res.blob();
          } catch (e) { last = e; console.error("[video] load attempt", i + 1, src, e); if (i < 2) await new Promise(r => setTimeout(r, 800 * (i + 1))); }
        }
        const file = src.split("/").pop().split("?")[0];
        throw new Error(`Couldn't download the video (${file}): ${last?.message || last}. Reload the page and try again.`);
      })()
    : src;
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(blob) });
  const video = await input.getPrimaryVideoTrack();
  if (!video) throw new Error("That file has no video track.");
  if (!(await video.canDecode())) throw new Error("This browser can't decode that video's format.");
  const audio = await input.getPrimaryAudioTrack();
  const [duration, width, height, codec, decoderConfig, rotation] = await Promise.all([
    input.computeDuration(), video.getDisplayWidth(), video.getDisplayHeight(),
    video.getCodec(), video.getDecoderConfig(), video.getRotation(),
  ]);
  let fps = 30;
  try { fps = (await video.computeFrameRateMetrics()).bestGuessFrameRate || 30; } catch {}
  return {
    id: Math.random().toString(36).slice(2, 9),
    label: label || (typeof src === "string" ? src.split("/").pop().split("?")[0] : src.name) || "clip",
    url: typeof src === "string" ? src : "",
    blob, input, video, audio, duration, width, height, codec, rotation, fps,
    bytes: blob.size,
    audioKey: audio ? codecKey(await audio.getDecoderConfig()) : "",
    videoKey: codecKey(decoderConfig),
    // Where the clip is cut. Whole clip to start with.
    in: 0, out: duration,
  };
}

export function closeClip(clip) { try { clip?.input?.dispose(); } catch {} }

export const clipLength = c => Math.max(0, c.out - c.in);
export const totalLength = clips => clips.reduce((n, c) => n + clipLength(c), 0);

/* A sink that hands back ready-to-draw canvases rather than raw frames: it has
   already applied the file's own rotation and pixel aspect ratio, which is what
   keeps a portrait clip off an iPhone from arriving on its side. */
export function frameSink(clip, opts = {}) {
  return new CanvasSink(clip.video, { poolSize: 2, ...opts });
}

/* The strip of stills under the timeline. Deliberately short and wide: it is
   there to find the moment the stone turns, not to be looked at. */
export async function buildFilmstrip(clip, count, height = 44) {
  const sink = frameSink(clip, { height, poolSize: 0 });
  const step = clip.duration / count;
  const times = Array.from({ length: count }, (_, i) => Math.min(clip.duration - 0.01, i * step + step / 2));
  const out = [];
  for await (const wrapped of sink.canvasesAtTimestamps(times)) out.push(wrapped?.canvas || null);
  return out;
}

/* Whether the encoded frames can simply be moved across. Colour and crop both
   rewrite pixels, and merging demands every piece decode the same way — one
   iPhone clip and one from a DSLR cannot share a track without re-encoding. */
export function canCopy({ clips, recipeTouched }) {
  if (recipeTouched) return { ok: false, why: "the colour or the frame was changed" };
  if (clips.length > 1 && clips.some(c => c.videoKey !== clips[0].videoKey))
    return { ok: false, why: "the clips came off different cameras, so they don't share an encoding" };
  if (clips.some(c => c.codec !== "avc" && c.codec !== "hevc" && c.codec !== "av1" && c.codec !== "vp9"))
    return { ok: false, why: "that codec can't go into an MP4 as-is" };
  return { ok: true, why: "" };
}

/* Where a copy actually starts. An encoded frame in the middle of the clip is
   described as a difference from the ones before it, so the earliest point that
   can be copied without decoding anything is the last key frame at or before
   the mark. The editor shows the seller this number rather than silently moving
   their cut. */
export async function keyframeBefore(clip, t) {
  const sink = new EncodedPacketSink(clip.video);
  const key = await sink.getKeyPacket(t, { verifyKeyPackets: true });
  return key ? key.timestamp : 0;
}

/* Audio rides along untouched in both paths: copy its packets from the one
   covering the in-point and slide the timestamps. Every AAC packet is a key
   packet, so there is no snapping to do here.

   The packet the cut lands inside starts fractionally before it, which would
   put the first sound at a negative time — and an MP4 has nowhere to put that.
   So that one packet is left behind. It costs about twenty milliseconds at the
   head, which is under a frame and well under anything an ear finds. */
async function pumpAudio(clip, source, startTs, offset, endTs) {
  const sink = new EncodedPacketSink(clip.audio);
  const meta = { decoderConfig: await clip.audio.getDecoderConfig() };
  const first = await sink.getPacket(startTs);
  for await (const p of sink.packets(first ?? undefined)) {
    if (p.timestamp >= endTs) break;
    const timestamp = p.timestamp - startTs + offset;
    if (timestamp < 0) continue;
    await source.add(p.clone({ timestamp }), meta);
  }
}

/* Storage takes files up to 50 MB, and a few seconds of 4K off a DJI is more
   than that. A clip that fits goes up untouched; one that doesn't is brought
   down to 1080 on the long edge (what every marketplace shows anyway) at a high
   bitrate and its own frame rate (up to 60), sized so the result lands under the cap however long the clip is. */
export const STORAGE_MAX_BYTES = 50 * 1024 * 1024;
const FIT_TARGET_BYTES = 44 * 1024 * 1024;
export async function fitVideoForStorage(file, { onProgress } = {}) {
  if (!file || file.size <= FIT_TARGET_BYTES) return file;
  /* 1080 first; a long clip that still won't fit steps down to 720, then 540,
     rather than refusing. Each step aims under the cap for the clip's length. */
  const steps = [[MAX_RENDER_EDGE, 2_000_000], [1280, 1_000_000], [960, 600_000]];
  let last = 0;
  for (let k = 0; k < steps.length; k++) {
    const [edge, floor] = steps[k];
    const blob = await fitOnce(file, edge, floor, p => onProgress?.((k + p) / steps.length, edge));
    last = blob.size;
    if (blob.size <= STORAGE_MAX_BYTES) {
      const base = (file.name || "video").replace(/\.[^.]+$/, "");
      return new File([blob], `${base}-${edge === MAX_RENDER_EDGE ? 1080 : edge === 1280 ? 720 : 540}p.mp4`, { type: "video/mp4" });
    }
  }
  throw new Error(`Even at 540p this video is ${Math.round(last / 1048576)} MB — trim it shorter in the editor.`);
}
/* A 4K take from the Photos module is always brought down to 1080 on the long
   edge, whatever its size: marketplaces show 1080, and a 4K original is three to
   five times the storage. Capped at 10 Mbit/s (30 fps) or 14 (60 fps), so a
   15-second clip is about 20 MB. A clip already at 1080 or smaller goes up as it
   is. */
export async function videoTo1080(file, { onProgress } = {}) {
  if (!file) return file;
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  let w = 0, h = 0;
  try {
    const v = await input.getPrimaryVideoTrack();
    if (v) [w, h] = await Promise.all([v.getDisplayWidth(), v.getDisplayHeight()]);
  } finally { try { input.dispose(); } catch {} }
  if (Math.max(w, h) <= MAX_RENDER_EDGE) return fitVideoForStorage(file, { onProgress });
  const blob = await fitOnce(file, MAX_RENDER_EDGE, 2_000_000, p => onProgress?.(p, MAX_RENDER_EDGE), 10_000_000);
  const base = (file.name || "video").replace(/\.[^.]+$/, "");
  const out = new File([blob], `${base}-1080p.mp4`, { type: "video/mp4" });
  return out.size <= STORAGE_MAX_BYTES ? out : fitVideoForStorage(out, { onProgress });
}
async function fitOnce(file, edge, floorBits, onProgress, cap30 = 16_000_000) {
  const input = new Input({ formats: ALL_FORMATS, source: new BlobSource(file) });
  try {
    const video = await input.getPrimaryVideoTrack();
    if (!video) throw new Error("That file has no video track.");
    if (!(await video.canDecode())) throw new Error("This browser can't read this video's format. Try Chrome or Safari, or export it at 1080p from the DJI app first.");
    const [duration, w, h] = await Promise.all([input.computeDuration(), video.getDisplayWidth(), video.getDisplayHeight()]);
    let fps = 30;
    try { fps = (await video.computeFrameRateMetrics()).bestGuessFrameRate || 30; } catch {}
    const scale = Math.min(1, edge / Math.max(w, h));
    const even = v => Math.max(2, 2 * Math.round((v * scale) / 2));
    const audioBits = edge >= MAX_RENDER_EDGE ? 192_000 : 128_000;
    // Frame rate is kept (up to 60) so slow turns shot at 60 stay smooth.
    const outFps = Math.min(60, Math.round(fps));
    const ceiling = outFps > 30 ? (cap30 === 16_000_000 ? 20_000_000 : Math.round(cap30 * 1.4)) : cap30;
    const bitrate = Math.max(floorBits, Math.min(ceiling, Math.floor((FIT_TARGET_BYTES * 8) / Math.max(1, duration)) - audioBits));
    const codec = await getFirstEncodableVideoCodec(["avc", "hevc", "vp9", "av1"], { width: even(w), height: even(h), bitrate });
    if (!codec) throw new Error("This browser can't encode video. Chrome, Edge or Safari 17+ can.");
    const output = newOutput();
    const conv = await Conversion.init({
      input, output,
      video: { width: even(w), height: even(h), fit: "contain", codec, bitrate, frameRate: outFps, forceTranscode: true },
      audio: { bitrate: audioBits },
    });
    if (!conv.isValid) throw new Error("This browser can't convert this video. Try Chrome or Safari, or export it at 1080p from the DJI app first.");
    conv.onProgress = p => onProgress(p);
    await conv.execute();
    return new Blob([output.target.buffer], { type: "video/mp4" });   // execute() finalizes the output
  } finally { try { input.dispose(); } catch {} }
}

function newOutput() {
  return new Output({
    format: new Mp4OutputFormat({ fastStart: "in-memory" }),
    target: new BufferTarget(),
  });
}

async function finish(output) {
  await output.finalize();
  return new Blob([output.target.buffer], { type: "video/mp4" });
}

/* ── The copy path ────────────────────────────────────────────────────────── */
async function exportCopy(clips, { onProgress, cancelled, muted = false }) {
  const output = newOutput();
  const first = clips[0];
  const videoSource = new EncodedVideoPacketSource(first.codec);
  output.addVideoTrack(videoSource, { rotation: first.rotation });

  // Muted: the sound track is simply left out; the frames are copied as they are.
  const withAudio = !muted && clips.every(c => c.audio && c.audioKey && c.audioKey === first.audioKey);
  let audioSource = null;
  if (withAudio) {
    audioSource = new EncodedAudioPacketSource(await first.audio.getCodec());
    output.addAudioTrack(audioSource);
  }
  await output.start();

  const total = totalLength(clips) || 1;
  let offset = 0, done = 0;
  const snapped = [];
  for (const clip of clips) {
    const sink = new EncodedPacketSink(clip.video);
    const key = await sink.getKeyPacket(clip.in, { verifyKeyPackets: true });
    const startTs = key ? key.timestamp : 0;
    snapped.push(startTs);
    const meta = { decoderConfig: await clip.video.getDecoderConfig() };
    let end = startTs;
    for await (const p of sink.packets(key ?? undefined, undefined, { verifyKeyPackets: true })) {
      if (cancelled?.()) throw new Error("Export cancelled.");
      if (p.timestamp >= clip.out) break;
      await videoSource.add(p.clone({ timestamp: p.timestamp - startTs + offset }), meta);
      end = Math.max(end, p.timestamp + p.duration);
      onProgress?.((done + (p.timestamp - startTs)) / total);
    }
    if (audioSource) await pumpAudio(clip, audioSource, startTs, offset, clip.out);
    const used = Math.max(0, end - startTs);
    offset += used;
    done += used;
  }
  return { blob: await finish(output), snapped };
}

/* ── The render path ──────────────────────────────────────────────────────── */
/* Every frame goes source → canvas (rotation and aspect resolved) → the shared
   WebGL pass (colour, curves, hue bands, crop, straighten) → encoder. The
   editor's own preview canvas is not used: a hidden one is, at the output's
   true size, so what the seller was watching stays on screen while the export
   runs. */
async function exportRender(clips, recipe, { onProgress, cancelled, quantizer }) {
  const first = clips[0];
  const box = cropGeometry({ w: first.width, h: first.height }, recipe.geo);
  const scale = Math.min(1, MAX_RENDER_EDGE / Math.max(box.w, box.h));
  const even = v => Math.max(2, 2 * Math.round((v * scale) / 2));
  const outW = even(box.w), outH = even(box.h);

  const canvas = document.createElement("canvas");
  canvas.width = outW; canvas.height = outH;
  const ctx = createPipeline(canvas);
  if (!ctx) throw new Error("This browser has no WebGL, so the video can't be rendered here.");

  const codec = await getFirstEncodableVideoCodec(["avc", "hevc", "vp9", "av1"], { width: outW, height: outH });
  if (!codec) throw new Error("This browser can't encode video. Chrome, Edge or Safari 17+ can.");
  /* A quantizer rather than a bitrate: these are static shots of a small object
     on a plain sweep, and a bitrate target would spend the same bits on a still
     frame as on a moving one. The bitrate is only there as the fallback for
     encoders that won't take a quantizer. */
  const quality = new Quality({ quantizer, bitrate: Math.round(outW * outH * 0.22 * (first.fps || 30)) });
  const videoSource = new VideoSampleSource({ codec, quality, keyFrameInterval: 2, sizeChangeBehavior: "passThrough" });

  const output = newOutput();
  output.addVideoTrack(videoSource);
  const withAudio = !recipe.muted && clips.every(c => c.audio && c.audioKey && c.audioKey === first.audioKey);
  let audioSource = null;
  if (withAudio) {
    audioSource = new EncodedAudioPacketSource(await first.audio.getCodec());
    output.addAudioTrack(audioSource);
  }
  await output.start();

  const total = totalLength(clips) || 1;
  let offset = 0, done = 0;
  try {
    for (const clip of clips) {
      const sink = frameSink(clip);
      let end = clip.in;
      for await (const frame of sink.canvases(clip.in, clip.out)) {
        if (cancelled?.()) throw new Error("Export cancelled.");
        setPipelineSource(ctx, frame.canvas);
        renderPipeline(ctx, canvas, {
          sw: frame.canvas.width, sh: frame.canvas.height,
          values: recipe.adjust, bands: recipe.bands, curves: recipe.curves,
          geo: recipe.geo, outW, outH,
        });
        const sample = new VideoSample(canvas, {
          timestamp: offset + Math.max(0, frame.timestamp - clip.in),
          duration: frame.duration,
        });
        await videoSource.add(sample);
        sample.close();
        end = Math.max(end, frame.timestamp + frame.duration);
        onProgress?.((done + (frame.timestamp - clip.in)) / total);
      }
      if (audioSource) await pumpAudio(clip, audioSource, clip.in, offset, clip.out);
      const used = Math.max(0, Math.min(end, clip.out) - clip.in);
      offset += used;
      done += used;
    }
    return { blob: await finish(output), snapped: clips.map(c => c.in) };
  } catch (e) {
    await output.cancel().catch(() => {});
    throw e;
  }
}

/* The one entry point. `recipe` carries the colour and geometry the editor is
   showing; when nothing in it has been touched and the clips agree, this
   returns the original frames in a new box. */
export async function exportVideo({ clips, recipe, quantizer = 20, onProgress, cancelled }) {
  if (!clips.length) throw new Error("There's nothing to export.");
  const copy = canCopy({ clips, recipeTouched: recipe.touched });
  const result = copy.ok
    ? await exportCopy(clips, { onProgress, cancelled, muted: !!recipe.muted })
    : await exportRender(clips, recipe, { onProgress, cancelled, quantizer });
  onProgress?.(1);
  return { ...result, lossless: copy.ok, why: copy.why };
}
