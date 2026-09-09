# AI Content Flagger

A cross-browser (Chrome/Edge + Firefox) MV3 extension that estimates whether the
article text on a page is AI-generated and highlights the paragraphs it is least
sure are human. Detection runs **entirely on-device** with a small ONNX model;
page text never leaves your machine.

> **Read this first.** AI-text detection is not reliable. These detectors produce
> false positives, disproportionately misflag non-native English writing and
> polished formal prose, and are trivially defeated by light paraphrasing. This
> extension shows a *weak statistical hint*, never a verdict. Do not use its
> output to make consequential judgements about a person or publication.

## How it works

| Stage | Where | What |
| --- | --- | --- |
| Article detection | content script | Mozilla Readability heuristic + word-count gate |
| Block extraction | content script | Collects `<p>/<li>/<blockquote>`, tags each with `data-acf-id` |
| Stylometry | content script | Instant model-free score: burstiness, type/token ratio, cliché density (rough, low weight) |
| Model | background worker | `Xenova/distilgpt2` via `@huggingface/transformers`, WASM backend — a perplexity probe (see below), per-paragraph P(AI) |
| Combine | content script | `0.7 * model + 0.3 * stylometry`, mapped to a band |
| Display | content script | Shadow-DOM panel bottom-right; paragraphs at/above the threshold get a red margin bar |

**Why a perplexity probe instead of a fine-tuned classifier.** The original design
used a fine-tuned AI-text classifier (`Xenova/roberta-base-openai-detector`). That
repo — and every mirror of it checked at the time — had been removed from Hugging
Face (every file under it returns HTTP 401). Rather than depend on a specific
fine-tune that can disappear, `lib/detector.js` runs the text through a small base
language model and scores it the classic GPTZero-style way: low perplexity (the
model isn't surprised by the text) plus low variance in per-token surprisal
("burstiness") pushes the score toward "AI-like". The thresholds in
`PPL_CENTER`/`BURST_CENTER` are hand-calibrated, not trained — expect the same
false-positive-prone behavior as any other detector, per the warning at the top.

The model (~40 MB quantized) downloads once from the Hugging Face CDN and is then
cached by the browser. First analysis on a fresh profile is slow; subsequent ones
are fast and offline. If you see "Unauthorized access to file" again, it means
whatever `modelId` is configured currently 401s on Hugging Face — check the repo
still exists before assuming it's a permissions bug.

## Build

```bash
npm install
npm run build      # outputs dist/chrome and dist/firefox
npm run watch      # rebuild on change
```

## Load it

**Chrome / Edge** — `chrome://extensions` → enable Developer mode → *Load
unpacked* → pick `dist/chrome`.

**Firefox** — `about:debugging#/runtime/this-firefox` → *Load Temporary Add-on* →
pick any file inside `dist/firefox` (e.g. `manifest.json`). For a permanent
install you must sign the package via AMO.

Open a news article and the panel appears automatically. Toolbar popup shows the
last result and a re-analyze button; the gear opens settings (threshold,
auto-analyze, per-site disable, model override).

## Project layout

```
build.mjs            esbuild bundling + per-target manifest generation
src/
  background.js      message router, runs the model, keep-alive, toolbar icon
  content.js         orchestration + shadow-DOM overlay
  lib/
    detector.js      transformers.js wrapper: perplexity probe, chunking + aggregation
    heuristic.js     model-free stylometry score
    extract.js       Readability gate + block collection
    messages.js      message + settings constants, score→band mapping
  ui/                popup + options pages, overlay.css
```

## Known limitations / next steps

- **Accuracy.** A hand-calibrated perplexity probe on a small base model is a
  weak signal, full stop — it will misfire on short, quoted, listy, or
  translated text. Swapping in a real trained ONNX detector (if/when a
  maintained one exists again) via the model override in settings, or by
  reworking `lib/detector.js`, is the highest-value improvement.
- **No provenance check.** A real product should also read C2PA / Content
  Credentials and any site-level AI-disclosure metadata and weight those far
  above the classifier.
- **Service-worker model lifetime.** MV3 workers are killed when idle; the model
  reloads from cache on the next run. A dedicated offscreen document (Chrome) or
  persistent page would keep it warm.
- **Firefox temporary add-on** unloads on browser restart until signed.
- No telemetry, no network calls except the one-time model fetch from
  `huggingface.co`.
