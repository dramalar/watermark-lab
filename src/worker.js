// Worker wrapper around the watermark engine. All heavy work (download, demux,
// decode, composite, encode, mux) happens here so the page never freezes.

import { transcodeWithWatermark, watermarkEngineSupported } from "./engine.js";

self.onmessage = async ({ data }) => {
  try {
    if (!watermarkEngineSupported()) throw new Error("unsupported");

    // Phase 1 — download (0 → 0.25), streamed for real progress.
    let buffer;
    if (data.buffer) {
      buffer = data.buffer; // local file, already in memory (transferred)
      self.postMessage({ type: "progress", phase: "download", progress: 0.25 });
    } else {
      buffer = await download(data.src, (r) =>
        self.postMessage({ type: "progress", phase: "download", progress: r * 0.25 })
      );
    }

    // Optional streaming-to-disk target (FileSystemFileHandle passed from page).
    let writable = null;
    if (data.fileHandle) writable = await data.fileHandle.createWritable();

    // Phase 2 — transcode (0.25 → 1.0).
    const result = await transcodeWithWatermark({
      buffer,
      watermark: data.watermark || "dramalar.com",
      quality: data.quality || "bitrate",
      writable,
      onProgress: (r) => self.postMessage({ type: "progress", phase: "transcode", progress: 0.25 + r * 0.75 }),
      onMetrics: (m) => self.postMessage({ type: "metrics", metrics: m }),
    });

    if (result.streamedToDisk) {
      self.postMessage({ type: "done", streamedToDisk: true, frames: result.frames });
    } else {
      self.postMessage({ type: "done", streamedToDisk: false, frames: result.frames, buffer: result.buffer }, [result.buffer]);
    }
  } catch (error) {
    self.postMessage({ type: "error", message: error?.message || "İşlem başarısız oldu." });
  }
};

async function download(url, onProgress) {
  const response = await fetch(url);
  if (!response.ok) throw new Error("Video alınamadı.");
  const total = Number(response.headers.get("content-length") || 0);
  if (!response.body || !total) return response.arrayBuffer();

  const reader = response.body.getReader();
  const chunks = [];
  let loaded = 0;
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onProgress(Math.min(1, loaded / total));
  }
  const out = new Uint8Array(loaded);
  let offset = 0;
  for (const c of chunks) { out.set(c, offset); offset += c.byteLength; }
  return out.buffer;
}
