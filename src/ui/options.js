import browser from "webextension-polyfill";
import { SETTINGS_DEFAULTS } from "../lib/messages.js";

const $ = (id) => document.getElementById(id);

init();

async function init() {
  const s = await browser.storage.sync.get(SETTINGS_DEFAULTS);

  $("autoAnalyze").checked = s.autoAnalyze;
  $("highlightParagraphs").checked = s.highlightParagraphs;
  $("threshold").value = s.threshold;
  $("thresholdOut").value = Number(s.threshold).toFixed(2);
  $("minWords").value = s.minWords;
  $("modelId").value = s.modelId || "";
  $("disabledSites").value = (s.disabledSites || []).join("\n");

  $("threshold").addEventListener("input", (e) => {
    $("thresholdOut").value = Number(e.target.value).toFixed(2);
  });

  $("save").addEventListener("click", save);
}

async function save() {
  const disabledSites = $("disabledSites")
    .value.split("\n")
    .map((l) => l.trim().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, ""))
    .filter(Boolean);

  await browser.storage.sync.set({
    autoAnalyze: $("autoAnalyze").checked,
    highlightParagraphs: $("highlightParagraphs").checked,
    threshold: Number($("threshold").value),
    minWords: Math.max(100, Number($("minWords").value) || SETTINGS_DEFAULTS.minWords),
    modelId: $("modelId").value.trim(),
    disabledSites,
  });

  const status = $("status");
  status.textContent = "Saved.";
  setTimeout(() => (status.textContent = ""), 1500);
}
