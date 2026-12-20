#!/usr/bin/env node
/**
 * Fails when the production build of the site carries Manus's editor tooling.
 *
 * That tooling serves the Manus development sandbox only. vite.config.ts limits
 * it to the dev server (`apply: "serve"`). This reads what was actually built,
 * so the tooling cannot come back by another route either: a plugin under a
 * new name, a script pasted into index.html, or a file dropped into
 * client/public.
 *
 * The public UI preview (docs/engineering/PUBLIC_UI_PREVIEW.md) is the same
 * kind of thing: a signed-out mode for the sandbox's standalone dev server. In
 * a build `import.meta.env.DEV` removes it; this proves that it did.
 *
 * Usage: node .github/scripts/check-built-pages.mjs dist/public
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** What the tooling leaves in a built file. */
export const MARKERS = [
  { name: "the Manus preview runtime", pattern: /manus-runtime|__MANUS_HOST_DEV__|SpacePreviewerChannel/ },
  { name: "source locations (data-loc)", pattern: /data-loc["']?\s*[:=]/ },
  { name: "the Manus debug collector", pattern: /__manus__/ },
  // Its banner, its fallback page, its API error and its flag. The banner and
  // page are plain JSX text, so they survive minification if the code does.
  {
    name: "the public UI preview",
    pattern: /Public UI preview|needs the application backend|PREVIEW_API_UNAVAILABLE|__PUBLIC_UI_PREVIEW__/,
  },
];

const SCANNED = new Set([".html", ".js", ".mjs", ".css"]);

function* files(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* files(full);
    else yield full;
  }
}

/** Every problem found in a built site, as "<file>: <what>". */
export function findEditorTooling(root) {
  if (!fs.existsSync(path.join(root, "index.html"))) {
    // A check that cannot find the build must not pass.
    return [`${root}: no index.html, so there is no build to check`];
  }
  const problems = [];
  for (const file of files(root)) {
    const shown = path.relative(root, file);
    if (shown.split(path.sep).includes("__manus__")) {
      problems.push(`${shown}: the Manus debug collector`);
      continue;
    }
    if (!SCANNED.has(path.extname(file))) continue;
    const text = fs.readFileSync(file, "utf8");
    for (const { name, pattern } of MARKERS) {
      if (pattern.test(text)) problems.push(`${shown}: ${name}`);
    }
  }
  return problems;
}

// Run as a script (CI), not when imported. Compared as real paths: a loose
// comparison that missed would exit 0 having checked nothing.
const invoked = process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (invoked) {
  const root = path.resolve(process.argv[2] ?? "dist/public");
  const problems = findEditorTooling(root);
  if (problems.length > 0) {
    console.error("The production build carries Manus editor tooling, which belongs on the dev server only:");
    for (const problem of problems) console.error(`  ${problem}`);
    process.exit(1);
  }
  console.log(`Built pages carry no Manus editor tooling (${root}).`);
}
