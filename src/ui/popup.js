import browser from "webextension-polyfill";
import { MSG, band, combineScores } from "../lib/messages.js";

const $ = (id) => document.getElementById(id);
const pct = (x) => (x == null ? "n/a" : `${(x * 100).toFixed(0)}%`);

let activeTab = null;
let pollTimer = null;

init();

async function init() {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  activeTab = tab;

  $("options").onclick = () => browser.runtime.openOptionsPage();
  $("rerun").onclick = rerun;

  if (tab?.url) render(await getCached(tab.url));
}

async function getCached(url) {
  try {
    const res = await browser.runtime.sendMessage({ type: MSG.GET_CACHED, url });
    return res?.result || null;
  } catch {
    return null; // background asleep / no response
  }
}

async function rerun() {
  if (!activeTab?.id || !activeTab.url) return;
  clearInterval(pollTimer);

  const before = (await getCached(activeTab.url))?.ts || 0;

  setBusy("Re-analyzing…");
  try {
    await browser.tabs.sendMessage(activeTab.id, { type: MSG.RERUN });
  } catch {
    setBusy("");
    $("verdict").textContent = "No content script here";
    $("sub").textContent =
      "This page can't be analyzed (e.g. a file:// page without file access, or a browser page). Try a normal http(s) page and reload it.";
    return;
  }

  // The run can take tens of seconds on first use (model download). Poll for a
  // result newer than the one we had before, then stop.
  const started = Date.now();
  pollTimer = setInterval(async () => {
    const r = await getCached(activeTab.url);
    if (r && r.ts > before) {
      clearInterval(pollTimer);
      render(r);
    } else if (Date.now() - started > 130000) {
      clearInterval(pollTimer);
      setBusy("");
      $("verdict").textContent = "No result";
      $("sub").textContent =
        "Analysis didn't return. Check the page's own panel (bottom-right), or chrome://extensions → this extension → Inspect views: offscreen.html for errors.";
    }
  }, 1500);
}

function setBusy(text) {
  $("dot").className = "dot busy";
  $("verdict").textContent = "Working…";
  $("bar").style.width = "8%";
  $("sub").textContent = text;
  $("stats").hidden = true;
}

function render(r) {
  if (!r) {
    $("verdict").textContent = "No estimate yet";
    $("sub").textContent = "Open an article and it is analyzed automatically, or press Re-analyze.";
    return;
  }

  const combined = combineScores(r.overall, r.heuristic);
  const b = band(combined);

  $("dot").className = `dot ${b.key}`;
  $("verdict").textContent = b.label;
  $("bar").style.width = `${Math.round(combined * 100)}%`;
  $("sub").textContent = `Combined ${pct(combined)} AI-like · ~${Math.round(
    (r.flaggedFraction || 0) * 100,
  )}% of text flagged`;

  const stats = $("stats");
  stats.hidden = false;
  stats.innerHTML = `
    <dt>Model</dt><dd>${pct(r.overall)}</dd>
    <dt>Stylometry</dt><dd>${pct(r.heuristic)}</dd>
    <dt>Checked</dt><dd>${new Date(r.ts).toLocaleTimeString()}</dd>`;
}
