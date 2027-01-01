/** Douyin live bridge: tinyasr voice fill for manual say (zh / ja). https://github.com/dkaraush/tinyasr */
(() => {
  const WASM_BASE = "/static/tinyasr/";
  const MODEL_BASE = "https://dkaraush.github.io/tinyasr/models/";
  const MODELS = {
    "zh-Hans": { file: "zh.tzf", label: "简体中文", mb: 37.2 },
    ja: { file: "ja.tzf", label: "日本語", mb: 37.0 },
  };

  const THREADS_SRC = `
let MEM, H = 0, ctl, runTask;
const mem = () => new Uint8Array(MEM.buffer);
function str(p) { if (!p) return null; const m = mem(); let e = p; while (m[e]) e++; return new TextDecoder().decode(m.slice(p, e)); }
const SPIN = 2000;
function parallel_for(n, task, ctx) {
  ctl[1] = n; ctl[4] = task; ctl[5] = ctx; Atomics.store(ctl, 2, 0); Atomics.store(ctl, 3, 0);
  Atomics.add(ctl, 0, 1); Atomics.notify(ctl, 0);
  for (;;) { const i = Atomics.add(ctl, 2, 1); if (i >= n) break; runTask(task, ctx, i); }
  for (let k = 0, done; (done = Atomics.load(ctl, 3)) < H; k++) if (k > SPIN) Atomics.wait(ctl, 3, done, 1);
}
async function instantiate(m, name) {
  const now = () => performance.now() / 1000;
  if (m.mt && m.threads > 1 && self.crossOriginIsolated && typeof SharedArrayBuffer === "function") {
    const helpers = [];
    let src, timeout;
    try {
      MEM = new WebAssembly.Memory({ initial: 1024, maximum: 16384, shared: true });
      ctl = new Int32Array(new SharedArrayBuffer(64));
      const mod = new WebAssembly.Module(m.mt);
      const ex = new WebAssembly.Instance(mod, { env: { memory: MEM, now, parallel_for } }).exports;
      runTask = ex[name + "_web_task"];
      if (!runTask) throw new Error("not a threaded build");
      const STACK = 1 << 20, alloc = ex[name + "_alloc"];
      src = URL.createObjectURL(new Blob([m.helper], { type: "text/javascript" }));
      await new Promise((resolve, reject) => {
        let up = 0;
        timeout = setTimeout(() => reject(new Error("helper startup timed out")), 10000);
        for (let k = 1; k < m.threads; k++) {
          const w = new Worker(src);
          helpers.push(w);
          w.onerror = w.onmessageerror = (e) => { e.preventDefault(); reject(e); };
          w.onmessage = () => { if (++up === m.threads - 1) resolve(); };
          w.postMessage({ mod, name, memory: MEM, ctl, top: alloc(STACK) + STACK, tls: alloc(ex.__tls_size.value), spin: SPIN });
        }
      });
      H = helpers.length;
      for (const w of helpers) w.onerror = w.onmessageerror = w.onmessage = null;
      return ex;
    } catch (err) {
      helpers.forEach((w) => w.terminate());
      runTask = null;
      console.warn(name + ": using one thread", err);
    } finally {
      clearTimeout(timeout);
      if (src) URL.revokeObjectURL(src);
    }
  }
  const ex = new WebAssembly.Instance(new WebAssembly.Module(m.wasm), { env: { now } }).exports;
  MEM = ex.memory;
  return ex;
}
`;

  const WORKER_SRC = `
let x = null;
const models = {};
const BEAM = 1;
let S = 0, M = 0;
function put(b) { const p = x.tinyasr_alloc(b.length); mem().set(b, p); return [p, b.length]; }
function cstr(s) { return put(new TextEncoder().encode(s + "\\0")); }
function free([p, n]) { x.tinyasr_dealloc(p, n); }
function withPcm(a, f) {
  const p = x.tinyasr_alloc(a.length * 4);
  new Float32Array(MEM.buffer, p, a.length).set(a);
  try { return f(p); } finally { x.tinyasr_dealloc(p, a.length * 4); }
}
let vad = null, para = null;
function load(file, buf) {
  if (models[file]) return;
  const a = put(new Uint8Array(buf)), v = put(vad), err = x.tinyasr_alloc(256);
  const m = x.tinyasr_load(a[0], a[1], v[0], v[1], err, 256);
  free(a); free(v);
  const e = str(err); x.tinyasr_dealloc(err, 256);
  if (!m) throw new Error(e || "could not load " + file);
  if (para) {
    const pb = put(para), pe = x.tinyasr_alloc(256);
    x.tinyasr_set_para(m, pb[0], pb[1], pe, 256);
    free(pb); x.tinyasr_dealloc(pe, 256);
  }
  if (H) x.tinyasr_set_parallel_for(m, x.tinyasr_web_parallel_for(), 0, H + 1);
  models[file] = m;
}
function create(make, lang) {
  const l = cstr(lang || ""), err = x.tinyasr_alloc(512);
  mem()[err] = 0;
  const p = make(l[0], err, 512), e = str(err);
  free(l); x.tinyasr_dealloc(err, 512);
  if (!p) throw new Error(e || "could not start recognition");
  return p;
}
const newSession = (lang) => create((l, err, n) => x.tinyasr_session_new(M, l, x.tinyasr_clock(), BEAM, 0, err, n), lang);
function stop() {
  if (!S) return;
  postMessage({ type: "events", ev: JSON.parse(str(x.tinyasr_session_finish(S))) });
  x.tinyasr_session_free(S); S = 0;
}
onmessage = async (ev) => {
  const m = ev.data;
  try {
    if (m.type === "init") {
      vad = new Uint8Array(m.vad);
      para = m.para ? new Uint8Array(m.para) : null;
      x = await instantiate(m, "tinyasr");
      postMessage({ type: "ready", threads: H + 1 });
    } else if (m.type === "model") {
      load(m.file, m.buf);
      postMessage({ type: "loaded", file: m.file });
    } else if (m.type === "start") {
      stop();
      M = models[m.file];
      S = newSession(m.lang);
    } else if (m.type === "audio") {
      if (S) postMessage({ type: "events", ev: JSON.parse(str(withPcm(m.x, (p) => x.tinyasr_session_push(S, p, m.x.length)))) });
    } else if (m.type === "stop") {
      stop(); postMessage({ type: "stopped" });
    }
  } catch (err) { postMessage({ type: "error", text: String(err && err.stack || err) }); }
};
`;

  const HELPER_SRC = `
onmessage = (ev) => {
  const w = ev.data;
  const e = new WebAssembly.Instance(w.mod, { env: { memory: w.memory, now: () => performance.now() / 1000, parallel_for: () => { throw new Error("nested parallel step"); } } }).exports;
  e.__stack_pointer.value = w.top; e.__wasm_init_tls(w.tls);
  postMessage("up");
  const ctl = w.ctl, runTask = e[w.name + "_web_task"]; let seen = 0;
  for (;;) {
    for (let k = 0; Atomics.load(ctl, 0) === seen; k++) if (k > w.spin) Atomics.wait(ctl, 0, seen);
    seen = Atomics.load(ctl, 0);
    const n = ctl[1], task = ctl[4], ctx = ctl[5];
    for (;;) { const i = Atomics.add(ctl, 2, 1); if (i >= n) break; runTask(task, ctx, i); }
    Atomics.add(ctl, 3, 1); Atomics.notify(ctl, 3);
  }
};
`;

  function wordsToText(ws) {
    return ws
      .map((w, i) => {
        if (w.text === "\n" || w.text === "\n\n") return "";
        return (i && !w.join ? " " : "") + w.text;
      })
      .join("")
      .replace(/\s+/g, " ")
      .trim();
  }

  async function gunzip(buf) {
    const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
    if (b[0] !== 0x1f || b[1] !== 0x8b) return buf;
    return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  }

  async function fetchModelFile(name) {
    const gz = await fetch(name + ".gz");
    if (gz.ok) return gz;
    const plain = await fetch(name);
    if (!plain.ok) throw new Error(`${name}: ${plain.status}`);
    return plain;
  }

  const IDB_NAME = "qiling-douyin-tinyasr";
  const IDB_STORE = "blobs";

  function openIdb() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onerror = () => reject(req.error);
      req.onupgradeneeded = () => {
        req.result.createObjectStore(IDB_STORE);
      };
      req.onsuccess = () => resolve(req.result);
    });
  }

  async function idbGet(key) {
    try {
      const db = await openIdb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(IDB_STORE, "readonly");
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return null;
    }
  }

  async function idbPut(key, value) {
    const db = await openIdb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.objectStore(IDB_STORE).put(value, key);
    });
  }

  async function downloadGunzipped(url) {
    const r = await fetchModelFile(url);
    const total = +r.headers.get("content-length") || 0;
    const rd = r.body.getReader();
    const parts = [];
    let got = 0;
    const onProgress = typeof downloadGunzipped.onProgress === "function" ? downloadGunzipped.onProgress : null;
    for (;;) {
      const { done, value } = await rd.read();
      if (done) break;
      parts.push(value);
      got += value.length;
      if (onProgress && total) onProgress(got, total);
    }
    return gunzip(await new Blob(parts).arrayBuffer());
  }

  async function cachedAsset(key, url) {
    const hit = await idbGet(key);
    if (hit instanceof ArrayBuffer) return hit;
    const buf = await downloadGunzipped(url);
    await idbPut(key, buf);
    return buf;
  }

  function engineWorker() {
    const src = URL.createObjectURL(new Blob([THREADS_SRC, WORKER_SRC], { type: "text/javascript" }));
    const w = new Worker(src);
    const release = () => URL.revokeObjectURL(src);
    w.addEventListener("message", release, { once: true });
    w.addEventListener("error", release, { once: true });
    return w;
  }

  function byId(id) {
    return document.getElementById(id);
  }

  document.addEventListener("DOMContentLoaded", () => {
    const mic = byId("voice-mic");
    const langSel = byId("voice-lang");
    const statusEl = byId("voice-status");
    const textArea = byId("manual-text");
    if (!mic || !langSel || !statusEl || !textArea) return;

    const threads = self.crossOriginIsolated && typeof SharedArrayBuffer === "function"
      ? Math.min(4, navigator.hardwareConcurrency || 1)
      : 1;
    const pick = (name) =>
      fetch(WASM_BASE + name + "-relaxed.wasm")
        .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject()))
        .catch(() => fetch(WASM_BASE + name + ".wasm").then((r) => {
          if (!r.ok) throw new Error(`wasm ${name}`);
          return r.arrayBuffer();
        }));

    let worker = null;
    let ready = false;
    const loaded = {};
    const loading = {};
    let recording = null;
    let words = [];
    let openW = [];
    let tail = [];
    let manualOverride = false;

    function setStatus(msg) {
      statusEl.textContent = msg;
    }

    function resetLiveTranscript() {
      words = [];
      openW = [];
      tail = [];
    }

    function applyTranscript() {
      if (manualOverride) return;
      const partial = wordsToText([...openW, ...tail]);
      const committed = wordsToText(words);
      const combined = [committed, partial].filter(Boolean).join(committed && partial ? " " : "").trim();
      textArea.value = combined ? combined.slice(0, 400) : "";
    }

    function setDictating(active) {
      window.dispatchEvent(new CustomEvent("douyin-voice-dictating", { detail: { active } }));
    }

    window.addEventListener("douyin-manual-text-cleared", () => {
      manualOverride = true;
      resetLiveTranscript();
    });

    function onWorker(ev) {
      const m = ev.data;
      if (m.type === "ready") {
        ready = true;
        mic.disabled = false;
        langSel.disabled = false;
        setStatus(`语音识别就绪${m.threads > 1 ? `（${m.threads} 线程）` : ""}。各语言模型首次约 37 MB，之后缓存在本浏览器。`);
      } else if (m.type === "loaded") {
        loaded[m.file] = true;
        if (loading[m.file]) loading[m.file].done();
      } else if (m.type === "error") {
        setStatus(`识别错误：${m.text}`);
        mic.disabled = false;
        langSel.disabled = false;
      } else if (m.type === "events") {
        for (const e of m.ev) {
          if (e.type === "commit") {
            words.push(...e.words);
            openW = [];
            tail = [];
          } else if (e.type === "replace") {
            words = [...e.words];
            openW = [];
            tail = [];
          } else if (e.type === "partial") {
            openW = e.open || [];
            tail = e.tail || [];
          }
        }
        applyTranscript();
      } else if (m.type === "stopped") {
        if (!manualOverride) applyTranscript();
        setDictating(false);
        setStatus("已停止录音，可编辑后点「立即播报」。");
        mic.textContent = "开始录音";
        mic.classList.remove("is-recording");
        mic.disabled = false;
        langSel.disabled = false;
      }
    }

    async function ensureModel(lang) {
      const spec = MODELS[lang];
      if (!spec) throw new Error("unsupported language");
      if (loaded[spec.file]) return spec;
      if (!loading[spec.file]) {
        let done;
        let reject;
        const p = new Promise((r, rej) => { done = r; reject = rej; });
        loading[spec.file] = { p, done, reject };
        (async () => {
          try {
            const cacheKey = `model:${spec.file}`;
            let buf = await idbGet(cacheKey);
            if (buf instanceof ArrayBuffer) {
              setStatus(`正在从本机缓存加载 ${spec.label} 模型…`);
            } else {
              setStatus(`正在下载 ${spec.label} 模型…`);
              downloadGunzipped.onProgress = (got, total) => {
                const max = total || spec.mb * 1e6;
                setStatus(`正在下载 ${spec.label} 模型… ${(got / 1e6).toFixed(1)} / ${(max / 1e6).toFixed(1)} MB`);
              };
              buf = await downloadGunzipped(MODEL_BASE + spec.file);
              downloadGunzipped.onProgress = null;
              await idbPut(cacheKey, buf);
            }
            setStatus(`正在载入 ${spec.label} 模型…`);
            const forWorker = buf.slice(0);
            worker.postMessage({ type: "model", file: spec.file, buf: forWorker }, [forWorker]);
          } catch (err) {
            setStatus(`模型下载失败：${err.message}`);
            const pending = loading[spec.file];
            delete loading[spec.file];
            pending?.reject?.(err);
          }
        })();
      }
      await loading[spec.file].p;
      return spec;
    }

    async function openMic(onChunk) {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
      const ctx = new AudioContext();
      const proc = `class P extends AudioWorkletProcessor{constructor(){super();this.r=sampleRate/16000;this.t=0;this.p=0;this.q=0;this.o=[]}
process(i){const c=i[0][0];if(!c)return true;const r=this.r,n=c.length,x=new Float32Array(n);
for(let j=0;j<n;j++){const a=j>0?c[j-1]:this.p,b=c[j],d=j+1<n?c[j+1]:c[j];x[j]=r>=2?(a+b+d)/3:b}
let t=this.t;while(t<n-1){const k=Math.floor(t),f=t-k,a=k<0?this.q:x[k];this.o.push(a+(x[k+1]-a)*f);t+=r}
this.t=t-n;this.p=c[n-1];this.q=x[n-1];
if(this.o.length>=640){const o=Float32Array.from(this.o);this.o=[];this.port.postMessage(o,[o.buffer])}return true}}
registerProcessor("p",P)`;
      await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([proc], { type: "text/javascript" })));
      const node = new AudioWorkletNode(ctx, "p");
      node.port.onmessage = (e) => onChunk(e.data);
      ctx.createMediaStreamSource(stream).connect(node);
      if (ctx.state === "suspended") await ctx.resume();
      return { stream, ctx };
    }

    function closeMic(m) {
      m.stream.getTracks().forEach((t) => t.stop());
      m.ctx.close();
    }

    mic.addEventListener("click", async () => {
      if (!ready) return;
      if (recording) {
        closeMic(recording);
        recording = null;
        worker.postMessage({ type: "stop" });
        return;
      }
      const lang = langSel.value;
      mic.disabled = true;
      langSel.disabled = true;
      manualOverride = false;
      resetLiveTranscript();
      setDictating(true);
      try {
        const spec = await ensureModel(lang);
        const micSession = await openMic((chunk) => {
          worker.postMessage({ type: "audio", x: chunk }, [chunk.buffer]);
        });
        worker.postMessage({ type: "start", file: spec.file, lang });
        recording = micSession;
        mic.textContent = "停止录音";
        mic.classList.add("is-recording");
        mic.disabled = false;
        setStatus(`正在聆听（${spec.label}）…`);
      } catch (err) {
        setDictating(false);
        setStatus(`无法使用麦克风：${err.message}`);
        mic.disabled = false;
        langSel.disabled = false;
      }
    });

  (async () => {
      setStatus("正在加载 tinyasr 引擎…");
      try {
        const [wasm, vad, para, mt] = await Promise.all([
          pick("tinyasr"),
          cachedAsset("asset:silero_vad.onnx", MODEL_BASE + "silero_vad.onnx"),
          cachedAsset("asset:tinypar.tpar", MODEL_BASE + "tinypar.tpar").catch(() => null),
          threads > 1 ? pick("tinyasr-mt").catch(() => null) : null,
        ]);
        worker = engineWorker();
        worker.onmessage = onWorker;
        worker.postMessage(
          { type: "init", wasm, vad, para, mt, threads, helper: HELPER_SRC },
          [wasm, vad].concat(para ? [para] : []).concat(mt ? [mt] : []),
        );
      } catch (err) {
        setStatus(`引擎加载失败：${err.message}`);
      }
    })();
  });
})();