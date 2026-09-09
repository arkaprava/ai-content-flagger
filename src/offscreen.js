// Chrome-only offscreen document. Its job is to own a dedicated Web Worker
// that runs the model — the background service worker can't spawn a Worker or
// use dynamic import(), and inference must not block a main thread. This file
// is a thin relay: background -> here -> worker -> here -> background.
// Firefox never loads this.
import { MSG } from "./lib/messages.js";

const WORKER_URL = chrome.runtime.getURL("worker.js");

let worker = null;
let seq = 0;
const pending = new Map(); // id -> { respond, tabId }

function ensureWorker() {
  if (worker) return worker;
  worker = new Worker(WORKER_URL, { type: "module" });

  worker.onmessage = (e) => {
    const { id, type } = e.data || {};
    const entry = pending.get(id);
    if (!entry) return;

    if (type === "progress") {
      chrome.runtime
        .sendMessage({
          type: MSG.PROGRESS_RELAY,
          tabId: entry.tabId,
          status: e.data.status,
          file: e.data.file,
          progress: e.data.progress,
        })
        .catch(() => {});
      return;
    }
    pending.delete(id);
    if (type === "done") entry.respond({ ok: true, result: e.data.result });
    else entry.respond({ ok: false, error: e.data.error || "worker failed" });
  };

  worker.onerror = (e) => {
    const err = e.message || "worker crashed";
    for (const [id, entry] of pending) {
      entry.respond({ ok: false, error: err });
      pending.delete(id);
    }
    // Force a fresh worker next time.
    try {
      worker.terminate();
    } catch {}
    worker = null;
  };

  return worker;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== MSG.ANALYZE_OFFSCREEN) return;

  const id = ++seq;
  pending.set(id, { respond: sendResponse, tabId: msg.tabId });
  ensureWorker().postMessage({
    id,
    text: msg.text,
    blocks: msg.blocks,
    modelId: msg.modelId,
  });
  return true; // keep the channel open for the async sendResponse
});
