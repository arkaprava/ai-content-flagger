/**
 * Build script: produces dist/chrome and dist/firefox from src/.
 *
 *   node build.mjs           one-off build
 *   node build.mjs --watch   rebuild on change
 */
import * as esbuild from "esbuild";
import { cp, mkdir, rm, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const WATCH = process.argv.includes("--watch");
const TARGETS = ["chrome", "firefox"];

const BASE_MANIFEST = {
  manifest_version: 3,
  name: "AI Content Flagger",
  version: "0.1.0",
  description:
    "Estimates whether article text on a page is AI-generated. Runs a local model on-device. Estimates only — never proof.",
  permissions: ["storage", "activeTab", "tabs"],
  host_permissions: [
    "https://huggingface.co/*",
    "https://*.hf.co/*",
    "https://cdn-lfs.huggingface.co/*",
    "https://cdn-lfs-us-1.huggingface.co/*",
    "https://cdn-lfs-us-2.huggingface.co/*",
    "https://cas-bridge.xethub.hf.co/*",
    "https://*.xethub.hf.co/*",
  ],
  action: { default_popup: "ui/popup.html", default_title: "AI Content Flagger" },
  options_ui: { page: "ui/options.html", open_in_tab: true },
  content_scripts: [
    {
      matches: ["<all_urls>"],
      js: ["content.js"],
      css: ["ui/overlay.css"],
      run_at: "document_idle",
    },
  ],
  content_security_policy: {
    extension_pages:
      "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; object-src 'self'",
  },
};

function manifestFor(target) {
  if (target === "chrome") {
    return {
      ...BASE_MANIFEST,
      permissions: [...BASE_MANIFEST.permissions, "offscreen"],
      minimum_chrome_version: "116",
      background: { service_worker: "background.js", type: "module" },
    };
  }
  return {
    ...BASE_MANIFEST,
    browser_specific_settings: {
      gecko: { id: "ai-content-flagger@example.com", strict_min_version: "121.0" },
    },
    background: { scripts: ["background.js"], type: "module" },
    icons: { 48: "icons/icon.svg", 96: "icons/icon.svg" },
  };
}

/**
 * Copy the onnxruntime-web runtime files @huggingface/transformers loads at
 * runtime: the .wasm binary AND its companion .mjs loader (the threaded/JSEP
 * build dynamically imports the .mjs, which itself instantiates the .wasm —
 * both must sit side by side or the import 404s).
 */
async function copyOrtWasm(outDir) {
  const distDir = path.join(ROOT, "node_modules", "@huggingface", "transformers", "dist");
  if (!existsSync(distDir)) {
    console.warn("!  @huggingface/transformers not installed yet — run `npm install` then rebuild.");
    return;
  }
  const files = (await readdir(distDir)).filter((f) => /^ort-.*\.(wasm|mjs)$/.test(f));
  await mkdir(path.join(outDir, "ort"), { recursive: true });
  for (const f of files) {
    await cp(path.join(distDir, f), path.join(outDir, "ort", f));
  }
  console.log(`   copied ${files.length} ort runtime file(s)`);
}

async function buildTarget(target) {
  const outDir = path.join(ROOT, "dist", target);
  await rm(outDir, { recursive: true, force: true });
  await mkdir(outDir, { recursive: true });

  // Background + offscreen: ES modules, may reference node-only deps that we
  // exclude. offscreen.js also uses top-level await internally (via
  // @huggingface/transformers), which requires ESM output, not IIFE.
  await esbuild.build({
    entryPoints: {
      background: path.join(ROOT, "src", "background.js"),
      offscreen: path.join(ROOT, "src", "offscreen.js"),
      worker: path.join(ROOT, "src", "worker.js"),
    },
    outdir: outDir,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: "es2022",
    conditions: ["browser"],
    define: { "process.env.NODE_ENV": '"production"' },
    external: ["onnxruntime-node", "sharp"],
    legalComments: "none",
  });

  // Content script + UI: plain IIFE, no runtime imports.
  await esbuild.build({
    entryPoints: {
      content: path.join(ROOT, "src", "content.js"),
      "ui/popup": path.join(ROOT, "src", "ui", "popup.js"),
      "ui/options": path.join(ROOT, "src", "ui", "options.js"),
    },
    outdir: outDir,
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    define: { "process.env.NODE_ENV": '"production"' },
    legalComments: "none",
  });

  // Static assets.
  for (const rel of [
    "src/offscreen.html",
    "src/ui/overlay.css",
    "src/ui/popup.html",
    "src/ui/popup.css",
    "src/ui/options.html",
    "src/ui/options.css",
  ]) {
    await cp(path.join(ROOT, rel), path.join(outDir, rel.replace(/^src\//, "")));
  }
  await cp(path.join(ROOT, "icons"), path.join(outDir, "icons"), { recursive: true });

  await copyOrtWasm(outDir);

  await writeFile(
    path.join(outDir, "manifest.json"),
    JSON.stringify(manifestFor(target), null, 2),
  );

  console.log(`✓  built dist/${target}`);
}

async function buildAll() {
  const t0 = Date.now();
  for (const target of TARGETS) await buildTarget(target);
  console.log(`done in ${Date.now() - t0}ms`);
}

await buildAll();

if (WATCH) {
  const { watch } = await import("node:fs");
  let pending;
  watch(path.join(ROOT, "src"), { recursive: true }, () => {
    clearTimeout(pending);
    pending = setTimeout(() => buildAll().catch(console.error), 150);
  });
  console.log("watching src/ …");
}
