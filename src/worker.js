// Dedicated Web Worker that owns the model and runs inference off every main
// thread. Spawned by offscreen.js (Chrome). Firefox doesn't use this — its
// background page runs detector.js directly (a page context, not a service
// worker, so it has no dynamic-import restriction and no UI to freeze).
import { analyzeText } from "./lib/detector.js";

self.onmessage = async (e) => {
  const { id, text, blocks, modelId } = e.data || {};
  try {
    const result = await analyzeText(
      { text, blocks, modelId: modelId || undefined },
      (p) => {
        if (!p) return;
        self.postMessage({
          id,
          type: "progress",
          status: p.status,
          file: p.file,
          progress: Math.round(p.progress || 0),
        });
      },
    );
    self.postMessage({ id, type: "done", result });
  } catch (err) {
    self.postMessage({ id, type: "error", error: String(err?.message || err) });
  }
};
