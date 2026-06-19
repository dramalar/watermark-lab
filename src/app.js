// Lab UI: drive the engine on a local file or URL, show hard metrics that prove
// the constraints (zero dropped frames, native res/fps, bitrate >= source, low
// heap), and let you eyeball original vs watermarked side by side.

const $ = (id) => document.getElementById(id);
const fmtMbps = (bps) => (bps ? (bps / 1e6).toFixed(2) + " Mbps" : "—");
const fmtMB = (b) => (b ? (b / 1048576).toFixed(0) + " MB" : "—");
const fmtPct = (r) => Math.round(r * 100) + "%";
const fmtWindow = (item) => `${item.type}: ${item.start.toFixed(1)}s → ${item.end.toFixed(1)}s`;

let worker = null;
let peakHeap = 0;
let lastMetrics = null;
let outputUrl = "";

function setStatus(text, kind = "") {
  const el = $("status");
  el.textContent = text;
  el.className = "status " + kind;
}

function renderMetrics(m) {
  lastMetrics = m;
  peakHeap = Math.max(peakHeap, m.heapBytes || 0);
  const noDrop = m.decoded === m.encoded;
  $("metrics").innerHTML = `
    <div class="grid">
      <div><span>Çözünürlük (native)</span><b>${m.width}×${m.height}</b></div>
      <div><span>FPS (native)</span><b>${m.frameRate}</b></div>
      <div><span>Kaynak bitrate</span><b>${fmtMbps(m.sourceBitrate)}</b></div>
      <div><span>Hedef bitrate</span><b>${m.mode === "quantizer" ? "QP (sabit kalite)" : fmtMbps(m.targetBitrate)}</b></div>
      <div><span>Encoder</span><b>${m.hardware}</b></div>
      <div><span>Mod</span><b>${m.mode}</b></div>
      <div><span>Decode / Encode</span><b class="${noDrop ? "ok" : "bad"}">${m.decoded} / ${m.encoded} / ${m.totalFrames}</b></div>
      <div><span>Hız (encode)</span><b>${m.throughputFps.toFixed(1)} fps (${(m.throughputFps / Math.max(1, m.frameRate)).toFixed(1)}×)</b></div>
      <div><span>Süre</span><b>${m.elapsedSec.toFixed(1)} s</b></div>
      <div><span>JS heap (anlık / tepe)</span><b>${fmtMB(m.heapBytes)} / ${fmtMB(peakHeap)}</b></div>
      <div><span>Reklam zamanları</span><b>${(m.overlayWindows || []).map(fmtWindow).join(" · ")}</b></div>
    </div>
    <p class="verdict ${noDrop ? "ok" : "bad"}">${noDrop ? "✓ 0 kare düşüşü — her decode edilen kare encode edildi." : "⚠ Kare sayısı uyuşmuyor!"}</p>`;
}

async function showOutput(blob) {
  if (outputUrl) URL.revokeObjectURL(outputUrl);
  outputUrl = URL.createObjectURL(blob);
  const v = $("outVideo");
  v.src = outputUrl;
  v.onloadedmetadata = () => {
    const match =
      lastMetrics && v.videoWidth === lastMetrics.width && v.videoHeight === lastMetrics.height;
    $("outInfo").innerHTML = `Çıktı: <b>${v.videoWidth}×${v.videoHeight}</b>, ${v.duration.toFixed(1)}s, ${fmtMB(blob.size)} ` +
      (match ? `<span class="ok">✓ çözünürlük korundu</span>` : `<span class="bad">⚠ çözünürlük değişti</span>`);
  };
  $("outputWrap").hidden = false;
}

async function run() {
  const file = $("file").files[0];
  const url = $("url").value.trim();
  if (!file && !url) { setStatus("Bir dosya seç ya da URL gir.", "bad"); return; }

  $("run").disabled = true;
  peakHeap = 0; lastMetrics = null;
  $("metrics").innerHTML = "";
  $("outputWrap").hidden = true;
  $("bar").style.width = "0%";

  // Preview the original for side-by-side comparison.
  if (file) { $("inVideo").src = URL.createObjectURL(file); $("inputWrap").hidden = false; }
  else if (url) { $("inVideo").src = url; $("inputWrap").hidden = false; }

  // Ask for a save location up-front (user gesture) → enables streaming to disk.
  let fileHandle = null;
  if (window.showSaveFilePicker) {
    try {
      fileHandle = await window.showSaveFilePicker({
        suggestedName: "watermarked.mp4",
        types: [{ description: "MP4", accept: { "video/mp4": [".mp4"] } }],
      });
    } catch {
      setStatus("Disk kaydı iptal edildi — bellek modunda devam.", "");
    }
  }

  worker?.terminate();
  worker = new Worker(new URL("./worker.js", import.meta.url), { type: "module" });

  worker.onmessage = async ({ data }) => {
    if (data.type === "progress") {
      $("bar").style.width = fmtPct(data.progress);
      setStatus(`${data.phase === "download" ? "İndiriliyor" : "İşleniyor"} — ${fmtPct(data.progress)}`);
    } else if (data.type === "metrics") {
      renderMetrics(data.metrics);
    } else if (data.type === "done") {
      $("bar").style.width = "100%";
      setStatus(`Bitti — ${data.frames} kare.`, "ok");
      $("run").disabled = false;
      if (data.streamedToDisk) {
        const f = await fileHandle.getFile();
        showOutput(f);
      } else {
        const blob = new Blob([data.buffer], { type: "video/mp4" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = "watermarked.mp4";
        a.click();
        showOutput(blob);
      }
    } else if (data.type === "error") {
      setStatus(data.message === "unsupported"
        ? "Bu cihaz/tarayıcı WebCodecs encode desteklemiyor (örn. bazı iOS sürümleri)."
        : "Hata: " + data.message, "bad");
      $("run").disabled = false;
    }
  };
  worker.onerror = (e) => { setStatus("Worker hatası: " + e.message, "bad"); $("run").disabled = false; };

  const msg = { watermark: $("wm").value || "dramalar.com", quality: $("quality").value, fileHandle };
  if (file) {
    const buffer = await file.arrayBuffer();
    worker.postMessage({ ...msg, buffer }, [buffer]);
  } else {
    worker.postMessage({ ...msg, src: url });
  }
}

$("run").addEventListener("click", run);
setStatus(
  ("VideoEncoder" in self) ? "Hazır. WebCodecs destekleniyor." : "Bu tarayıcı WebCodecs desteklemiyor.",
  ("VideoEncoder" in self) ? "ok" : "bad"
);
