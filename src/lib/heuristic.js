/**
 * A fast, fully-local, model-free estimate. This is a ROUGH signal — stylometry
 * only — and is deliberately weighted below the model. It exists so the badge can
 * show something in the first ~50ms while the model loads.
 */

const AI_PHRASES = [
  "it's important to note", "it is important to note", "it's worth noting",
  "in conclusion", "in summary", "overall,", "moreover,", "furthermore,",
  "as an ai", "a testament to", "plays a crucial role", "plays a vital role",
  "in today's fast-paced", "delve into", "delving into", "it's essential to",
  "a rich tapestry", "when it comes to", "in the realm of", "navigating the",
  "ever-evolving", "ever-changing", "underscores the", "sheds light on",
  "at the end of the day", "the world of", "buckle up", "look no further",
];

const clamp = (x, lo = 0, hi = 1) => Math.max(lo, Math.min(hi, x));
const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);

export function heuristicScore(text) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length < 400) return { score: null, reason: "too short" };

  const lower = clean.toLowerCase();
  const words = lower.match(/[a-z']+/g) || [];
  if (words.length < 120) return { score: null, reason: "too few words" };

  const sentences = clean.match(/[^.!?]+[.!?]+/g) || [clean];
  const sLens = sentences.map((s) => (s.match(/[a-z']+/gi) || []).length).filter((n) => n > 0);
  const meanLen = avg(sLens);
  const sd = Math.sqrt(avg(sLens.map((n) => (n - meanLen) ** 2)));
  const burstiness = meanLen ? sd / meanLen : 1; // lower => uniform => more AI-like

  const ttr = new Set(words).size / words.length; // lower => repetitive vocab
  const phraseHits = AI_PHRASES.reduce((n, p) => n + (lower.includes(p) ? 1 : 0), 0);
  const phraseDensity = phraseHits / (words.length / 500);
  const contractions = (lower.match(/\b\w+'(s|t|re|ve|ll|d|m)\b/g) || []).length;
  const contractionRate = contractions / (words.length / 100);

  // Sub-scores, each 0..1 where 1 == more AI-like.
  const sBurst = clamp(1 - (burstiness - 0.28) / 0.42);
  const sTtr = clamp((0.58 - ttr) / 0.26);
  const sPhrase = clamp(phraseDensity / 3);
  const sFormal = clamp((0.9 - contractionRate) / 0.9); // very few contractions => formal => AI-ish (weak)

  const score = clamp(0.42 * sBurst + 0.24 * sTtr + 0.24 * sPhrase + 0.1 * sFormal);

  return {
    score,
    features: {
      burstiness: round(burstiness),
      typeTokenRatio: round(ttr),
      meanSentenceLen: round(meanLen),
      aiPhraseHits: phraseHits,
    },
  };
}

const round = (x) => Math.round(x * 1000) / 1000;
