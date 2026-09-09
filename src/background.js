import browser from "webextension-polyfill";
import { MSG, SETTINGS_DEFAULTS } from "./lib/messages.js";
import { analyzeText } from "./lib/detector.js";

/**
 * Chrome's MV3 background is a real ServiceWorker, and onnxruntime-web's wasm
 * backend does a dynamic import() while loading its loader module — which the
 * HTML spec disallows inside ServiceWorkerGlobalScope. Firefox's background
 * (declared via `background.scripts`, see build.mjs) is an ordinary page
 * context, not a service worker, so it never hits this and can run inference
 * inline. On Chrome we relay the actual work to an offscreen document, which
 * is a normal window context.
 */
const HAS_OFFSCREEN = typeof chrome !== "undefined" && !!chrome.offscreen;

/** url -> { overall, perBlock, flaggedFraction, ts } */
const cache = new Map();
const MAX_CACHE = 60;

function remember(url, result) {
  cache.set(url, { ...result, ts: Date.now() });
  while (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value);
}

let keepAliveTimer = null;
function keepAlive(on) {
  clearInterval(keepAliveTimer);
  keepAliveTimer = null;
  if (on) {
    keepAliveTimer = setInterval(() => {
      browser.runtime.getPlatformInfo().catch(() => {});
    }, 20_000);
  }
}

let offscreenReady = null;
async function ensureOffscreen() {
  if (offscreenReady) return offscreenReady;
  offscreenReady = (async () => {
    if (chrome.offscreen.hasDocument && (await chrome.offscreen.hasDocument())) return;
    try {
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["WORKERS"],
        justification:
          "Run a local ONNX language model to estimate whether page text is AI-generated (blocked in a service worker).",
      });
    } catch (err) {
      if (!String(err?.message || err).includes("single offscreen")) throw err;
    }
  })();
  return offscreenReady;
}

browser.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg.type !== "string") return;

  if (msg.type === MSG.GET_CACHED) {
    return Promise.resolve({ ok: true, result: cache.get(msg.url) || null });
  }
  if (msg.type === MSG.ANALYZE) {
    return handleAnalyze(msg, sender);
  }
  if (msg.type === MSG.PROGRESS_RELAY) {
    // Forwarded from the offscreen document, which has no chrome.tabs access.
    if (msg.tabId != null) {
      browser.tabs
        .sendMessage(msg.tabId, {
          type: MSG.PROGRESS,
          status: msg.status,
          file: msg.file,
          progress: msg.progress,
        })
        .catch(() => {});
    }
    return;
  }
});

async function handleAnalyze(msg, sender) {
  const url = msg.url || sender.tab?.url;
  if (!url) return { ok: false, error: "no url" };

  if (!msg.force && cache.has(url)) {
    return { ok: true, cached: true, result: cache.get(url) };
  }

  const { modelId } = await browser.storage.sync.get({ modelId: SETTINGS_DEFAULTS.modelId });
  const tabId = sender.tab?.id;

  keepAlive(true);
  try {
    const result = HAS_OFFSCREEN
      ? await analyzeViaOffscreen({ text: msg.text, blocks: msg.blocks, modelId, tabId })
      : await analyzeText(
          { text: msg.text, blocks: msg.blocks, modelId: modelId || undefined },
          (p) => forwardProgress(tabId, p),
        );
    remember(url, result);
    return { ok: true, result };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  } finally {
    keepAlive(false);
  }
}

async function analyzeViaOffscreen({ text, blocks, modelId, tabId }) {
  await ensureOffscreen();
  const resp = await chrome.runtime.sendMessage({
    type: MSG.ANALYZE_OFFSCREEN,
    text,
    blocks,
    modelId: modelId || undefined,
    tabId,
  });
  if (!resp?.ok) throw new Error(resp?.error || "offscreen analysis failed");
  return resp.result;
}

const FORWARDED_STATUSES = new Set(["progress", "download", "initiate", "ready"]);

function forwardProgress(tabId, p) {
  if (tabId == null || !p) return;
  if (FORWARDED_STATUSES.has(p.status)) {
    browser.tabs
      .sendMessage(tabId, {
        type: MSG.PROGRESS,
        status: p.status,
        file: p.file,
        progress: Math.round(p.progress || 0),
      })
      .catch(() => {});
  }
}

// Best-effort toolbar icon without shipping binary PNGs. Harmless if unsupported.
browser.runtime.onInstalled.addListener(drawIcon);
browser.runtime.onStartup?.addListener(drawIcon);

async function drawIcon() {
  try {
    const canvas = new OffscreenCanvas(32, 32);
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#101014";
    ctx.fillRect(0, 0, 32, 32);
    ctx.fillStyle = "#5b8cff";
    ctx.font = "bold 18px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("AI", 16, 18);
    const imageData = ctx.getImageData(0, 0, 32, 32);
    await browser.action.setIcon({ imageData: { 32: imageData } });
  } catch {
    /* Firefox SW may lack OffscreenCanvas; manifest icons cover it there. */
  }
}
