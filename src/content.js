import browser from "webextension-polyfill";
import { MSG, SETTINGS_DEFAULTS, band, combineScores } from "./lib/messages.js";
import { isArticlePage, collectBlocks, fullText, siteHost } from "./lib/extract.js";
import { heuristicScore } from "./lib/heuristic.js";

let host, shadow, ui;
let settings = SETTINGS_DEFAULTS;
let lastRun = null;

if (window.top === window) {
  init().catch((e) => console.warn("[AI Content Flagger]", e));
}

async function init() {
  settings = await browser.storage.sync.get(SETTINGS_DEFAULTS);

  browser.runtime.onMessage.addListener((m) => {
    if (m?.type === MSG.PROGRESS) {
      if (m.status === "ready") renderScoring();
      else renderLoading(m.progress, m.file);
    } else if (m?.type === MSG.RERUN) {
      run({ force: true });
    }
  });

  if (settings.disabledSites.includes(siteHost())) return;
  if (!settings.autoAnalyze) return;
  if (!isArticlePage()) return;

  run({ force: false });
}

const MAX_HEURISTIC_CHARS = 20000; // bound regex-heavy stylometry cost on very long pages
const ANALYZE_TIMEOUT_MS = 120000; // give up rather than hang the panel forever

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function run({ force }) {
  const blocks = collectBlocks();
  const text = fullText(blocks);
  const wordCount = text.split(/\s+/).filter(Boolean).length;

  if (wordCount < settings.minWords) {
    // Auto-runs stay quiet on thin pages; an explicit re-analyze must not.
    if (force) {
      mountPanel();
      renderState({ status: "tooshort", words: wordCount, need: settings.minWords });
    }
    return;
  }

  mountPanel();
  const heur = heuristicScore(text.slice(0, MAX_HEURISTIC_CHARS));
  renderState({ status: "analyzing", heuristic: heur.score });

  let resp;
  try {
    resp = await withTimeout(
      browser.runtime.sendMessage({
        type: MSG.ANALYZE,
        url: location.href,
        text,
        blocks,
        force,
      }),
      ANALYZE_TIMEOUT_MS,
      "Analysis",
    );
  } catch (e) {
    resp = { ok: false, error: String(e?.message || e) };
  }

  if (!resp?.ok) {
    renderState({ status: "error", error: resp?.error || "no response from background", heuristic: heur.score });
    return;
  }

  const { overall, perBlock, flaggedFraction, perplexity } = resp.result;
  const combined = combineScores(overall, heur.score);
  lastRun = {
    status: "done",
    model: overall,
    heuristic: heur.score,
    combined,
    flaggedFraction,
    perplexity,
    features: heur.features,
    words: wordCount,
    cached: !!resp.cached,
  };
  renderState(lastRun);

  // Calibration readout — copy this line from DevTools when tuning thresholds.
  console.log("[AI Content Flagger]", {
    url: location.href,
    words: wordCount,
    modelPct: overall == null ? null : Math.round(overall * 100),
    stylometryPct: heur.score == null ? null : Math.round(heur.score * 100),
    perplexity: perplexity == null ? null : Number(perplexity.toFixed(1)),
    burstiness: heur.features?.burstiness ?? null,
    combinedPct: Math.round(combined * 100),
    verdict: band(combined).label,
  });

  clearHighlights();
  if (settings.highlightParagraphs) {
    for (const b of perBlock) {
      if (b.pAi == null || b.pAi < settings.threshold) continue;
      const el = document.querySelector(`[data-acf-id="${b.id}"]`);
      if (!el) continue;
      el.classList.add("acf-flagged");
      el.setAttribute(
        "data-acf-tip",
        `~${Math.round(b.pAi * 100)}% likely AI — rough estimate`,
      );
    }
  }
}

/* ---------- overlay UI (shadow DOM so page CSS can't touch it) ---------- */

function mountPanel() {
  if (host) return;
  host = document.createElement("div");
  host.id = "acf-host";
  host.style.cssText = "all:initial;position:fixed;z-index:2147483647;right:16px;bottom:16px;";
  (document.documentElement || document.body).appendChild(host);
  shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
    <style>
      :host { all: initial; }
      * { box-sizing: border-box; font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif; }
      .card {
        width: 292px; background: #14141a; color: #e7e7ea; border: 1px solid #2a2a33;
        border-radius: 12px; box-shadow: 0 8px 30px rgba(0,0,0,.4); overflow: hidden;
      }
      .row { display: flex; align-items: center; gap: 8px; }
      .head { padding: 10px 12px; border-bottom: 1px solid #2a2a33; justify-content: space-between; }
      .title { font-size: 12px; font-weight: 600; letter-spacing: .02em; }
      .dot { width: 10px; height: 10px; border-radius: 50%; background: #555; flex: none; }
      .dot.human { background: #3ecf8e; } .dot.mixed { background: #e6b450; }
      .dot.maybe { background: #f0883e; } .dot.ai { background: #ff5c5c; }
      .dot.busy { background: #5b8cff; animation: pulse 1s ease-in-out infinite; }
      @keyframes pulse { 50% { opacity: .35; } }
      .body { padding: 12px; }
      .verdict { font-size: 15px; font-weight: 650; margin: 0 0 6px; }
      .meter { height: 6px; border-radius: 4px; background: #23232c; overflow: hidden; margin: 8px 0 10px; }
      .meter > i { display: block; height: 100%; background: linear-gradient(90deg,#3ecf8e,#e6b450,#ff5c5c); }
      .sub { font-size: 11px; color: #9a9aa5; line-height: 1.45; }
      .stats { display: grid; grid-template-columns: 1fr 1fr; gap: 6px 10px; margin: 10px 0 0; font-size: 11px; }
      .stats b { color: #cfcfd6; font-weight: 600; }
      .actions { display: flex; gap: 6px; padding: 10px 12px; border-top: 1px solid #2a2a33; }
      button {
        flex: 1; font-size: 11px; padding: 6px 8px; border-radius: 7px; cursor: pointer;
        background: #22222b; color: #e7e7ea; border: 1px solid #33333e;
      }
      button:hover { background: #2c2c37; }
      .x { flex: none; width: 24px; background: transparent; border: 0; color: #8a8a95; font-size: 15px; }
      .disclaim { padding: 8px 12px; font-size: 10px; color: #7d7d88; border-top: 1px solid #2a2a33; }
      .hidden { display: none; }
    </style>
    <div class="card">
      <div class="row head">
        <span class="row"><span class="dot busy" id="dot"></span><span class="title">AI Content Flagger</span></span>
        <button class="x" id="close" title="Hide">×</button>
      </div>
      <div class="body">
        <p class="verdict" id="verdict">Analyzing…</p>
        <div class="meter"><i id="bar" style="width:0%"></i></div>
        <p class="sub" id="sub">Reading the page.</p>
        <div class="stats hidden" id="stats"></div>
      </div>
      <div class="actions">
        <button id="rerun">Re-analyze</button>
        <button id="mute">Disable on this site</button>
      </div>
      <div class="disclaim">
        Statistical estimate from a local model + stylometry. Detectors are
        unreliable and misflag human writing — treat this as a weak hint, not proof.
      </div>
    </div>`;

  ui = {
    dot: shadow.getElementById("dot"),
    verdict: shadow.getElementById("verdict"),
    bar: shadow.getElementById("bar"),
    sub: shadow.getElementById("sub"),
    stats: shadow.getElementById("stats"),
  };
  shadow.getElementById("close").onclick = () => host.remove();
  shadow.getElementById("rerun").onclick = () => run({ force: true });
  shadow.getElementById("mute").onclick = muteSite;
}

function renderLoading(progress, file) {
  if (!ui) return;
  ui.dot.className = "dot busy";
  ui.verdict.textContent = "Loading model…";
  ui.bar.style.width = `${Math.max(3, progress || 0)}%`;
  ui.sub.textContent = file
    ? `Downloading ${file} — ${progress || 0}% (one-time, then cached)`
    : "Preparing the on-device model (one-time download).";
}

function renderScoring() {
  if (!ui) return;
  ui.dot.className = "dot busy";
  ui.verdict.textContent = "Scoring…";
  ui.bar.style.width = "90%";
  ui.sub.textContent = "Model loaded. Scoring paragraphs on-device.";
}

function renderState(s) {
  if (!ui) return;

  if (s.status === "analyzing") {
    ui.dot.className = "dot busy";
    ui.verdict.textContent = "Analyzing…";
    ui.bar.style.width = "8%";
    ui.sub.textContent =
      s.heuristic == null
        ? "Scoring paragraphs on-device."
        : `Quick stylometry: ${(s.heuristic * 100).toFixed(0)}%. Running the model…`;
    ui.stats.classList.add("hidden");
    return;
  }

  if (s.status === "tooshort") {
    ui.dot.className = "dot mixed";
    ui.verdict.textContent = "Not enough text";
    ui.bar.style.width = "0%";
    ui.stats.classList.add("hidden");
    ui.sub.textContent = `Found ${s.words} words of body text; need at least ${s.need}. Lower the minimum in Settings to analyze short pages.`;
    return;
  }

  if (s.status === "error") {
    ui.dot.className = "dot mixed";
    ui.verdict.textContent = "Couldn't finish";
    ui.bar.style.width = "0%";
    ui.stats.classList.add("hidden");
    ui.sub.textContent = `${s.error || "Unknown error"}. Stylometry-only estimate: ${
      s.heuristic == null ? "n/a" : (s.heuristic * 100).toFixed(0) + "%"
    }.`;
    return;
  }

  // done
  const b = band(s.combined);
  ui.dot.className = `dot ${b.key}`;
  ui.verdict.textContent = b.label;
  ui.bar.style.width = `${Math.round(s.combined * 100)}%`;
  ui.sub.textContent = `Combined estimate ${(s.combined * 100).toFixed(0)}% AI-like${
    s.cached ? " (cached)" : ""
  }. ~${Math.round((s.flaggedFraction || 0) * 100)}% of the text sits above the flag threshold.`;
  ui.stats.classList.remove("hidden");
  ui.stats.innerHTML = `
    <span>Model</span><span><b>${pct(s.model)}</b></span>
    <span>Stylometry</span><span><b>${pct(s.heuristic)}</b></span>
    <span>Perplexity</span><span><b>${s.perplexity == null ? "—" : s.perplexity.toFixed(1)}</b></span>
    <span>Burstiness</span><span><b>${s.features?.burstiness ?? "—"}</b></span>
    <span>Type/token</span><span><b>${s.features?.typeTokenRatio ?? "—"}</b></span>
    <span>Avg sentence</span><span><b>${s.features?.meanSentenceLen ?? "—"} w</b></span>
    <span>Cliché hits</span><span><b>${s.features?.aiPhraseHits ?? "—"}</b></span>`;
}

function pct(x) {
  return x == null ? "n/a" : `${(x * 100).toFixed(0)}%`;
}

async function muteSite() {
  const h = siteHost();
  const cur = await browser.storage.sync.get({ disabledSites: [] });
  if (!cur.disabledSites.includes(h)) {
    await browser.storage.sync.set({ disabledSites: [...cur.disabledSites, h] });
  }
  clearHighlights();
  host?.remove();
}

function clearHighlights() {
  for (const el of document.querySelectorAll(".acf-flagged")) {
    el.classList.remove("acf-flagged");
    el.removeAttribute("data-acf-tip");
  }
}
