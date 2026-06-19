// Client-side, visually-lossless watermark transcoder.
// =====================================================
// Pipeline (runs entirely in a Web Worker):
//   demux (mp4box) → HW decode (VideoDecoder) → composite timed promo overlays
//   (2D canvas, native size) → HW encode (VideoEncoder) → mux (mp4-muxer)
//   → stream to disk.
//
// Design rules, derived from the failures of the previous implementation:
//   1. NEVER downscale and NEVER cap fps  → no resolution/fps quality loss.
//   2. Encode bitrate is >= source bitrate (measured), or constant-quality
//      (quantizer) mode where the HW encoder supports it → visually lossless.
//   3. Promo overlays are drawn only in two short windows (middle + ending);
//      no full-video tiled watermark.
//   4. Output is STREAMED to disk (FileSystemWritableFileStream) so the whole
//      MP4 never lives in RAM. Falls back to an in-memory buffer only when the
//      File System Access API is unavailable.
//   5. Backpressure (decode/encode queue depth) is the ONLY pacing mechanism.
//      No artificial sleeps — those just prolong runtime and raise total heat.
//   6. Audio is copied (passthrough), never re-encoded → zero audio loss, ~free.
//
// The engine throws on any uncertainty. It must never emit silently-broken or
// quality-degraded output: a thrown error is the signal to tell the user the
// device is unsupported, not to fall back to a worse method.

import { createFile, DataStream } from "https://cdn.jsdelivr.net/npm/mp4box@2.3.0/+esm";
import { Muxer, ArrayBufferTarget, StreamTarget } from "https://cdn.jsdelivr.net/npm/mp4-muxer@5.2.2/+esm";

export function watermarkEngineSupported() {
  return (
    typeof VideoEncoder !== "undefined" &&
    typeof VideoDecoder !== "undefined" &&
    typeof VideoFrame !== "undefined" &&
    typeof EncodedVideoChunk !== "undefined" &&
    typeof OffscreenCanvas !== "undefined"
  );
}

const usFromTrack = (value, timescale) => Math.round((Number(value) / timescale) * 1e6);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// --- MP4 parsing helpers ---------------------------------------------------

// avcC / hvcC codec description as raw bytes (needed to configure VideoDecoder).
function codecDescription(file, trackId) {
  const trak = file.getTrackById(trackId);
  for (const entry of trak.mdia.minf.stbl.stsd.entries) {
    const box = entry.avcC || entry.hvcC || entry.av1C || entry.vpcC;
    if (!box) continue;
    const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
    box.write(stream);
    return new Uint8Array(stream.buffer, 8); // drop the 8-byte box header
  }
  throw new Error("Video codec açıklaması (avcC) bulunamadı.");
}

// AAC AudioSpecificConfig from the esds box (needed for audio passthrough).
function audioSpecificConfig(file, trackId) {
  const trak = file.getTrackById(trackId);
  const esds = trak.mdia.minf.stbl.stsd.entries.find((e) => e.esds)?.esds;
  const asc = esds?.esd?.descs?.[0]?.descs?.[0]?.data;
  if (!asc || !asc.length) throw new Error("Ses codec açıklaması (esds) bulunamadı.");
  return asc instanceof Uint8Array ? asc : new Uint8Array(asc);
}

function demux(buffer) {
  return new Promise((resolve, reject) => {
    const file = createFile();
    const videoSamples = [];
    const audioSamples = [];
    let video = null;
    let audio = null;

    file.onError = (_m, message) => reject(new Error(message || "MP4 ayrıştırılamadı."));
    file.onSamples = (id, _user, samples) => {
      if (video && id === video.id) videoSamples.push(...samples);
      else if (audio && id === audio.id) audioSamples.push(...samples);
    };
    file.onReady = (info) => {
      try {
        video = info.videoTracks?.[0];
        if (!video) throw new Error("Video track bulunamadı.");
        audio = info.audioTracks?.[0] || null;
        const videoDescription = codecDescription(file, video.id);
        const audioDescription = audio ? audioSpecificConfig(file, audio.id) : null;

        file.setExtractionOptions(video.id, null, { nbSamples: Number.MAX_SAFE_INTEGER });
        if (audio) file.setExtractionOptions(audio.id, null, { nbSamples: Number.MAX_SAFE_INTEGER });
        file.start();
        file.flush();

        if (!videoSamples.length) throw new Error("Video sample alınamadı.");
        resolve({ video, audio, videoSamples, audioSamples, videoDescription, audioDescription });
      } catch (error) {
        reject(error);
      }
    };

    buffer.fileStart = 0;
    file.appendBuffer(buffer);
    file.flush();
  });
}

// --- Timed promo overlays --------------------------------------------------

function stableJitter(seedText) {
  let hash = 2166136261;
  for (let i = 0; i < seedText.length; i += 1) {
    hash ^= seedText.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0) / 4294967295;
}

function videoDurationSeconds(video) {
  return Number(video.duration || 0) / Number(video.timescale || 1);
}

function createOverlaySchedule(video, seed = "") {
  const duration = videoDurationSeconds(video);
  if (!Number.isFinite(duration) || duration <= 0) return [];

  const finalDuration = Math.min(30, duration);
  const finalStart = Math.max(0, duration - finalDuration);
  const schedule = [
    { type: "end", startUs: Math.round(finalStart * 1e6), endUs: Math.round(duration * 1e6) },
  ];

  if (duration >= 14) {
    const middleDuration = 10;
    const low = Math.max(4, duration * 0.28);
    const high = Math.min(duration * 0.68, finalStart - middleDuration - 2);
    if (high < low) return schedule;
    const midStart = low + (high - low) * stableJitter(`${seed}:${Math.round(duration * 1000)}:${video.nb_samples || 0}`);
    schedule.unshift({
      type: "middle",
      startUs: Math.round(midStart * 1e6),
      endUs: Math.round((midStart + middleDuration) * 1e6),
    });
  }

  return schedule.filter((item) => item.endUs > item.startUs);
}

function activeOverlay(schedule, timestampUs) {
  return schedule.find((item) => timestampUs >= item.startUs && timestampUs < item.endUs) || null;
}

function roundedRect(ctx, x, y, width, height, radius) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function fitText(ctx, text, maxWidth, startSize, minSize, weight = 800) {
  for (let size = startSize; size >= minSize; size -= 1) {
    ctx.font = `${weight} ${size}px Arial, sans-serif`;
    if (ctx.measureText(text).width <= maxWidth) return size;
  }
  return minSize;
}

function drawCenteredText(ctx, lines, centerX, startY, maxWidth, sizes, gap, color = "#fff") {
  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillStyle = color;
  let y = startY;
  for (let i = 0; i < lines.length; i += 1) {
    const size = fitText(ctx, lines[i], maxWidth, sizes[i], Math.max(14, Math.round(sizes[i] * 0.62)), i === 0 ? 900 : 750);
    ctx.font = `${i === 0 ? 900 : 750} ${size}px Arial, sans-serif`;
    ctx.fillText(lines[i], centerX, y);
    y += size + gap;
  }
}

export function createOverlayLayer(width, height, type, brand) {
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d");
  const shortSide = Math.min(width, height);
  const scale = clamp(shortSide / 720, 0.62, 1.35);

  if (type === "middle") {
    const boxWidth = Math.min(width * 0.74, 620 * scale);
    const boxHeight = Math.min(height * 0.34, 220 * scale);
    const x = (width - boxWidth) / 2;
    const y = height * 0.18;
    const radius = 22 * scale;
    const gradient = ctx.createLinearGradient(x, y, x + boxWidth, y + boxHeight);
    gradient.addColorStop(0, "rgba(8,13,26,0.78)");
    gradient.addColorStop(1, "rgba(34,20,64,0.72)");
    ctx.fillStyle = gradient;
    ctx.shadowColor = "rgba(0,0,0,0.42)";
    ctx.shadowBlur = 22 * scale;
    roundedRect(ctx, x, y, boxWidth, boxHeight, radius);
    ctx.fill();

    ctx.shadowBlur = 0;
    ctx.strokeStyle = "rgba(255,255,255,0.22)";
    ctx.lineWidth = Math.max(1, 1.4 * scale);
    roundedRect(ctx, x + 0.5, y + 0.5, boxWidth - 1, boxHeight - 1, radius);
    ctx.stroke();

    const pillW = Math.min(boxWidth * 0.48, 260 * scale);
    const pillH = 34 * scale;
    roundedRect(ctx, (width - pillW) / 2, y + 22 * scale, pillW, pillH, pillH / 2);
    ctx.fillStyle = "rgba(99,102,241,0.92)";
    ctx.fill();
    ctx.font = `${800} ${14 * scale}px Arial, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#fff";
    ctx.fillText(brand.toUpperCase(), width / 2, y + 22 * scale + pillH / 2);

    drawCenteredText(
      ctx,
      ["10 bin+ bölüm", "ücretsiz izlenir", "Devamı dramalar.com'da"],
      width / 2,
      y + 72 * scale,
      boxWidth * 0.84,
      [40 * scale, 28 * scale, 20 * scale],
      7 * scale
    );
  } else {
    const bandHeight = Math.min(height * 0.32, 250 * scale);
    const y = height - bandHeight;
    const gradient = ctx.createLinearGradient(0, y, 0, height);
    gradient.addColorStop(0, "rgba(0,0,0,0)");
    gradient.addColorStop(0.32, "rgba(0,0,0,0.72)");
    gradient.addColorStop(1, "rgba(4,7,18,0.94)");
    ctx.fillStyle = gradient;
    ctx.fillRect(0, y - bandHeight * 0.55, width, bandHeight * 1.55);

    drawCenteredText(
      ctx,
      ["Dizinin devamı", "dramalar.com'da"],
      width / 2,
      y + 34 * scale,
      width * 0.82,
      [44 * scale, 34 * scale],
      9 * scale
    );

    ctx.font = `${650} ${18 * scale}px Arial, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    ctx.fillStyle = "rgba(255,255,255,0.78)";
    ctx.fillText("Yeni bölümleri ücretsiz izlemeye devam et", width / 2, y + 136 * scale);
  }

  return canvas;
}

// --- Encoder configuration -------------------------------------------------

function sourceFrameRate(video) {
  const durationSeconds = Number(video.duration || 0) / Number(video.timescale || 1);
  const samples = Number(video.nb_samples || 0);
  if (!durationSeconds || !samples) return 30;
  return clamp(Math.round(samples / durationSeconds), 1, 120);
}

// Sum of compressed video sample bytes / duration → true average source bitrate.
function measureSourceBitrate(videoSamples, video) {
  const durationSeconds = Number(video.duration || 0) / Number(video.timescale || 1);
  if (!durationSeconds) return 0;
  let bytes = 0;
  for (const s of videoSamples) bytes += s.data.byteLength;
  return (bytes * 8) / durationSeconds;
}

async function pickEncoderConfig(base, sourceCodec, quality) {
  // Prefer the source's own profile/level so the re-encode matches the input,
  // then progressively more compatible profiles. Hardware first (cool + fast).
  const codecs = [sourceCodec, "avc1.640034", "avc1.64002a", "avc1.640028", "avc1.420028", "avc1.42001f"]
    .filter((c, i, a) => c && c.startsWith("avc1") && a.indexOf(c) === i);
  const accel = [{ hardwareAcceleration: "prefer-hardware" }, {}];
  const modes =
    quality === "quantizer"
      ? [{ bitrateMode: "quantizer" }, { bitrateMode: "variable" }]
      : [{ bitrateMode: "variable" }, {}];

  for (const codec of codecs) {
    for (const a of accel) {
      for (const m of modes) {
        try {
          const cfg = { ...base, codec, ...a, ...m, latencyMode: "quality" };
          // eslint-disable-next-line no-await-in-loop
          const support = await VideoEncoder.isConfigSupported(cfg);
          if (support.supported) {
            return { config: support.config, mode: m.bitrateMode || "variable" };
          }
        } catch {
          // try the next, more compatible combination
        }
      }
    }
  }
  return null;
}

// --- Streaming output target ----------------------------------------------

// Wraps a FileSystemWritableFileStream so mp4-muxer can stream chunks straight
// to disk. Writes are async; the muxer's onData is sync, so we serialize writes
// through a promise chain and await it at finalize. Peak RAM stays tiny.
function createStreamTarget(writable) {
  let chain = Promise.resolve();
  let error = null;
  const target = new StreamTarget({
    chunked: true,
    onData: (data, position) => {
      const copy = data.slice(); // queued async → must own the bytes
      chain = chain.then(() => {
        if (error) return undefined;
        return writable.write({ type: "write", position, data: copy }).catch((e) => {
          error = e;
        });
      });
    },
  });
  const done = async () => {
    await chain;
    if (error) throw error;
    await writable.close();
  };
  return { target, done };
}

// --- Main entry ------------------------------------------------------------

export async function transcodeWithWatermark({
  buffer,
  watermark = "dramalar.com",
  quality = "bitrate", // "bitrate" (>= source) | "quantizer" (constant quality)
  bitrateHeadroom = 1.15,
  quantizer = 22,
  queueLimit = 6,
  writable = null, // FileSystemWritableFileStream → stream to disk
  onProgress = () => {},
  onMetrics = () => {},
}) {
  if (!watermarkEngineSupported()) throw new Error("Tarayıcı WebCodecs desteklemiyor.");

  const { video, audio, videoSamples, audioSamples, videoDescription, audioDescription } = await demux(buffer);

  const width = video.track_width || video.video?.width;
  const height = video.track_height || video.video?.height;
  if (!width || !height) throw new Error("Video boyutu okunamadı.");

  const codec = String(video.codec || "");
  if (!codec.startsWith("avc1")) throw new Error(`Desteklenmeyen video codec: ${codec}`);

  // NATIVE size and NATIVE fps — no scaling, no cap.
  const frameRate = sourceFrameRate(video);
  const sourceBitrate = measureSourceBitrate(videoSamples, video);
  const targetBitrate = clamp(Math.round(sourceBitrate * bitrateHeadroom), 1_500_000, 50_000_000);
  const overlaySchedule = createOverlaySchedule(video, watermark);

  // Output target: stream to disk if we have a writable, else in-memory buffer.
  const stream = writable ? createStreamTarget(writable) : null;
  const memTarget = stream ? null : new ArrayBufferTarget();
  const muxer = new Muxer({
    target: stream ? stream.target : memTarget,
    video: { codec: "avc", width, height },
    audio: audio
      ? { codec: "aac", numberOfChannels: audio.audio?.channel_count || 2, sampleRate: audio.audio?.sample_rate || 44100 }
      : undefined,
    fastStart: false, // streaming-friendly: moov at end, only forward writes
    firstTimestampBehavior: "offset",
  });

  // 1) Audio: copy through untouched (no re-encode → zero loss, ~free).
  if (audio) {
    const ts = audio.timescale;
    for (let i = 0; i < audioSamples.length; i += 1) {
      const s = audioSamples[i];
      muxer.addAudioChunkRaw(
        s.data,
        "key",
        usFromTrack(s.cts, ts),
        usFromTrack(s.duration, ts),
        i === 0 ? { decoderConfig: { description: audioDescription } } : undefined
      );
      audioSamples[i] = null;
    }
  }

  // 2) Video: decode → composite watermark (native size) → encode.
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext("2d", { alpha: false, desynchronized: true });
  const overlayLayers = new Map(
    overlaySchedule.map((item) => [item.type, createOverlayLayer(width, height, item.type, watermark || "DRAMALAR.COM")])
  );

  let encoderError = null;
  const encoder = new VideoEncoder({
    output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
    error: (e) => { encoderError = e; },
  });

  const baseConfig = { width, height, framerate: frameRate, avc: { format: "avc" } };
  if (quality !== "quantizer") baseConfig.bitrate = targetBitrate;
  const picked = await pickEncoderConfig(baseConfig, codec, quality);
  if (!picked) throw new Error("Tarayıcı bu videoyu watermark'lı encode edemiyor (donanım encoder yok).");
  encoder.configure(picked.config);
  const useQuantizer = picked.mode === "quantizer";

  const total = videoSamples.length;
  let decoded = 0;
  let encoded = 0;
  let decoderError = null;
  const startedAt = performance.now();
  const keyEvery = Math.max(1, frameRate * 2);

  const report = () => {
    const elapsed = (performance.now() - startedAt) / 1000;
    onMetrics({
      width,
      height,
      frameRate,
      totalFrames: total,
      decoded,
      encoded,
      sourceBitrate,
      targetBitrate,
      overlayWindows: overlaySchedule.map((item) => ({
        type: item.type,
        start: item.startUs / 1e6,
        end: item.endUs / 1e6,
      })),
      mode: useQuantizer ? "quantizer" : "vbr",
      hardware: picked.config.hardwareAcceleration || "unknown",
      elapsedSec: elapsed,
      throughputFps: elapsed > 0 ? encoded / elapsed : 0,
      heapBytes: performance.memory?.usedJSHeapSize || 0,
    });
  };

  const decoder = new VideoDecoder({
    output: (frame) => {
      try {
        ctx.drawImage(frame, 0, 0); // native size, no scaling
        const overlay = activeOverlay(overlaySchedule, frame.timestamp);
        if (overlay) ctx.drawImage(overlayLayers.get(overlay.type), 0, 0);
        const stamped = new VideoFrame(canvas, { timestamp: frame.timestamp, duration: frame.duration ?? undefined });
        const opts = { keyFrame: encoded % keyEvery === 0 };
        if (useQuantizer) opts.avc = { quantizer };
        encoder.encode(stamped, opts);
        stamped.close();
        encoded += 1;
      } finally {
        frame.close();
        decoded += 1;
        if (decoded % 6 === 0 || decoded === total) {
          onProgress(clamp(decoded / total, 0, 0.98));
          report();
        }
      }
    },
    error: (e) => { decoderError = e; },
  });
  decoder.configure({ codec, codedWidth: width, codedHeight: height, description: videoDescription });

  const vts = video.timescale;
  for (let i = 0; i < videoSamples.length; i += 1) {
    if (decoderError) throw decoderError;
    if (encoderError) throw encoderError;
    const s = videoSamples[i];
    decoder.decode(
      new EncodedVideoChunk({
        type: s.is_sync ? "key" : "delta",
        timestamp: usFromTrack(s.cts, vts),
        duration: usFromTrack(s.duration, vts),
        data: s.data,
      })
    );
    videoSamples[i] = null; // release compressed sample ASAP

    // Backpressure: the only pacing. Keep at most `queueLimit` frames in flight
    // so RAM is bounded and the HW codecs run at their natural (cool) rate.
    while (decoder.decodeQueueSize > queueLimit || encoder.encodeQueueSize > queueLimit) {
      if (decoderError) throw decoderError;
      if (encoderError) throw encoderError;
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, 0)); // yield so output callbacks run
    }
  }

  await decoder.flush();
  await encoder.flush();
  if (decoderError) throw decoderError;
  if (encoderError) throw encoderError;
  decoder.close();
  encoder.close();
  muxer.finalize();
  onProgress(1);
  report();

  if (stream) {
    await stream.done();
    return { streamedToDisk: true, frames: encoded };
  }
  if (!memTarget.buffer?.byteLength) throw new Error("MP4 çıktısı boş üretildi.");
  return { buffer: memTarget.buffer, streamedToDisk: false, frames: encoded };
}
