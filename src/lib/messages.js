export const MSG = {
  ANALYZE: "acf:analyze",
  GET_CACHED: "acf:get-cached",
  PROGRESS: "acf:progress",
  RERUN: "acf:rerun",
  // Chrome only: background (a real service worker, where onnxruntime-web's
  // dynamic import() is disallowed by spec) relays inference to an offscreen
  // document (a normal window context) using these.
  ANALYZE_OFFSCREEN: "acf:analyze-offscreen",
  PROGRESS_RELAY: "acf:progress-relay",
};

export const SETTINGS_DEFAULTS = {
  autoAnalyze: true,
  // Per-paragraph P(AI) at or above this gets highlighted.
  threshold: 0.85,
  highlightParagraphs: true,
  // Hostnames (without leading www.) where the extension stays silent.
  disabledSites: [],
  // Pages with fewer words than this are skipped (too little signal).
  minWords: 400,
  // Optional override: a Hugging Face causal-LM id with ONNX weights. Blank = default (Xenova/distilgpt2).
  modelId: "",
};

/**
 * Blend the model (perplexity) score with the stylometry score. The model is
 * a weak signal near 0.5 — when it's close to "don't know", weight stylometry
 * more; only trust the model heavily when it's confident either way.
 */
export function combineScores(model, heuristic) {
  if (model == null) return heuristic ?? null;
  if (heuristic == null) return model;
  const modelConfidence = Math.min(1, Math.abs(model - 0.5) * 2); // 0 at 0.5, 1 at 0/1
  const wModel = 0.35 + 0.35 * modelConfidence; // 0.35 .. 0.70
  return wModel * model + (1 - wModel) * heuristic;
}

/**
 * Map a 0..1 combined score to a band. Boundaries tuned against a probe set:
 * cleanly AI essays combined to ~0.70-0.74, clearly-human prose to <0.30,
 * technical/edge human writing to ~0.42-0.45.
 */
export function band(score) {
  if (score == null || Number.isNaN(score)) return { key: "unknown", label: "No estimate" };
  if (score < 0.42) return { key: "human", label: "Likely human-written" };
  if (score < 0.58) return { key: "mixed", label: "Inconclusive / mixed" };
  if (score < 0.78) return { key: "maybe", label: "Possibly AI-assisted" };
  return { key: "ai", label: "Likely AI-generated" };
}
