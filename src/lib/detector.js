/**
 * On-device AI-text estimate via a perplexity probe.
 *
 * Method (the classic "GPTZero-style" approach): run the text through a small
 * causal language model and look at how well it predicts each next token.
 *   - low mean perplexity  -> text is very predictable -> more likely machine
 *   - low variance in per-token surprisal ("burstiness") -> uniform -> more likely machine
 * Human writing tends to be higher-perplexity and burstier.
 *
 * Model: Xenova/distilgpt2 (~40 MB quantized), fetched once from the Hugging
 * Face CDN and then cached by the browser. Text never leaves the machine.
 *
 * NOTE: the original design used a fine-tuned RoBERTa AI-text classifier
 * (Xenova/roberta-base-openai-detector), but that repo — and every mirror of
 * it checked — has been removed from Hugging Face (every file 401s). This
 * perplexity probe needs no classifier repo at all, just a base language
 * model, so it isn't exposed to a specific fine-tune disappearing.
 *
 * This is a HEURISTIC, calibrated by hand against typical values. It is not a
 * trained detector and will produce false positives. Treat output as a weak hint.
 */
import { AutoTokenizer, AutoModelForCausalLM, env } from "@huggingface/transformers";

env.allowLocalModels = false;
env.useBrowserCache = true;
env.backends.onnx.wasm.numThreads = 1;
// This module only ever runs off the UI thread — a dedicated Worker on Chrome,
// a background page on Firefox — never a service worker. So ORT can run
// synchronously on this thread (that's the point of the worker) and needs no
// proxy of its own.
env.backends.onnx.wasm.proxy = false;
try {
  // Resolve the bundled ORT wasm/mjs relative to this script's own URL, with
  // no extension API (chrome.runtime isn't fully available inside a Worker).
  env.backends.onnx.wasm.wasmPaths = new URL("ort/", self.location.href).href;
} catch {
  /* non-extension context (e.g. unit test) — leave ORT's default */
}

const DEFAULT_MODEL = "Xenova/distilgpt2";
const MAX_TOKENS = 256; // per chunk; distilgpt2 context is 1024
const MAX_CHUNKS = 3; // cap forward passes per page
// Score every Nth token position. Perplexity is stable under light
// subsampling and this cuts the (vocab-wide) softmax cost proportionally.
const NLL_STRIDE = 3;

// Perplexity -> P(AI). Lower perplexity => higher probability.
// Calibrated against a small probe set: cleanly AI-written essays scored
// distilgpt2 perplexity ~47-49, human prose ~60 (technical) to ~100.
const PPL_CENTER = 56;
const PPL_WIDTH = 8;
// Surprisal burstiness (std/mean of per-token NLL) -> P(AI). Lower => higher.
// This signal proved noisy in the probe (leaned "AI" on human text), so it
// carries only a small weight below.
const BURST_CENTER = 0.92;
const BURST_WIDTH = 0.22;

let modelPromise = null;
let loadedId = null;

async function getModel(modelId, onProgress) {
  const id = modelId || DEFAULT_MODEL;
  if (modelPromise && loadedId === id) return modelPromise;
  loadedId = id;
  modelPromise = Promise.all([
    AutoTokenizer.from_pretrained(id, { progress_callback: onProgress }),
    AutoModelForCausalLM.from_pretrained(id, {
      dtype: "q8",
      device: "wasm",
      progress_callback: onProgress,
    }),
  ])
    .then(([tokenizer, model]) => ({ tokenizer, model }))
    .catch((err) => {
      modelPromise = null;
      loadedId = null;
      throw err;
    });
  return modelPromise;
}

const sigmoid = (x) => 1 / (1 + Math.exp(x));

/** Per-token negative log-likelihood for one token window. */
async function tokenNLLs({ tokenizer, model }, text) {
  const enc = await tokenizer(text, {
    truncation: true,
    max_length: MAX_TOKENS,
  });
  const input_ids = enc.input_ids;
  const attention_mask = enc.attention_mask;
  const ids = Array.from(input_ids.data, (v) => Number(v));
  if (ids.length < 25) return null;

  const { logits } = await model({ input_ids, attention_mask });
  const [, seq, vocab] = logits.dims;
  const data = logits.data; // Float32Array, length seq*vocab

  const nlls = [];
  for (let t = 0; t < seq - 1; t += NLL_STRIDE) {
    const base = t * vocab;
    const target = ids[t + 1];
    let max = -Infinity;
    for (let v = 0; v < vocab; v++) {
      const x = data[base + v];
      if (x > max) max = x;
    }
    let sumExp = 0;
    for (let v = 0; v < vocab; v++) sumExp += Math.exp(data[base + v] - max);
    const logZ = max + Math.log(sumExp);
    nlls.push(logZ - data[base + target]); // -log p(target)
  }
  return nlls;
}

function scoreFromNLLs(nlls) {
  const n = nlls.length;
  const mean = nlls.reduce((s, x) => s + x, 0) / n;
  const variance = nlls.reduce((s, x) => s + (x - mean) ** 2, 0) / n;
  const std = Math.sqrt(variance);
  const perplexity = Math.exp(mean);
  const burstiness = mean > 0 ? std / mean : 1;

  const pPpl = sigmoid((perplexity - PPL_CENTER) / PPL_WIDTH);
  const pBurst = sigmoid((burstiness - BURST_CENTER) / BURST_WIDTH);
  const pAi = 0.85 * pPpl + 0.15 * pBurst;
  return { pAi, perplexity, burstiness };
}

/**
 * @param {{text:string, blocks?:{id:number,text:string}[], modelId?:string}} input
 * @returns {Promise<{overall:number, perBlock:{id:number,pAi:number|null,words:number}[],
 *                    flaggedFraction:number, perplexity:number|null}>}
 */
export async function analyzeText(input, onProgress) {
  const bundle = await getModel(input.modelId, onProgress);
  onProgress?.({ status: "ready" }); // model in memory; scoring next

  let units =
    input.blocks && input.blocks.length ? input.blocks : splitLongText(input.text || "");
  if (units.length > MAX_CHUNKS) {
    // Keep the longest chunks — most signal, bounded cost.
    units = [...units]
      .sort((a, b) => b.text.length - a.text.length)
      .slice(0, MAX_CHUNKS)
      .sort((a, b) => a.id - b.id);
  }

  const perBlock = [];
  const pplSamples = [];
  for (const u of units) {
    await new Promise((r) => setTimeout(r)); // let progress messages flush between passes
    const t = String(u.text || "");
    const words = (t.match(/\S+/g) || []).length;
    let nlls = null;
    try {
      nlls = words >= 20 ? await tokenNLLs(bundle, t) : null;
    } catch {
      nlls = null;
    }
    if (!nlls) {
      perBlock.push({ id: u.id, pAi: null, words });
      continue;
    }
    const { pAi, perplexity } = scoreFromNLLs(nlls);
    pplSamples.push(perplexity);
    perBlock.push({ id: u.id, pAi, words });
  }

  const scored = perBlock.filter((r) => r.pAi != null);
  const totalWords = scored.reduce((s, r) => s + r.words, 0) || 1;
  const overall = scored.reduce((s, r) => s + r.pAi * r.words, 0) / totalWords;
  const flaggedWords = scored
    .filter((r) => r.pAi >= 0.75)
    .reduce((s, r) => s + r.words, 0);
  const perplexity = pplSamples.length
    ? pplSamples.reduce((s, x) => s + x, 0) / pplSamples.length
    : null;

  return { overall, perBlock, flaggedFraction: flaggedWords / totalWords, perplexity };
}

function splitLongText(text) {
  const sentences = text.replace(/\s+/g, " ").match(/[^.!?]+[.!?]*/g) || [text];
  const chunks = [];
  let cur = "";
  for (const s of sentences) {
    if (cur && (cur + s).length > 1400) {
      chunks.push(cur.trim());
      cur = "";
    }
    cur += s;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks.map((t, i) => ({ id: i, text: t }));
}
