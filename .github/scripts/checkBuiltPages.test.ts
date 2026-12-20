/**
 * check-built-pages.mjs keeps Manus's editor tooling out of the production
 * build. These run the REAL script as CI runs it, against small built sites
 * made here, so a check that silently checked nothing would fail them.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const run = promisify(execFile);
const SCRIPT = path.resolve(__dirname, "check-built-pages.mjs");
const CLEAN_PAGE =
  '<!doctype html><html><head><title>ReconcileAI</title></head><body><div id="root"></div><script type="module" src="/assets/index.js"></script></body></html>';

let site: string;
beforeEach(() => {
  site = fs.mkdtempSync(path.join(os.tmpdir(), "built-pages-"));
  fs.mkdirSync(path.join(site, "assets"));
  fs.writeFileSync(path.join(site, "index.html"), CLEAN_PAGE);
  fs.writeFileSync(path.join(site, "assets", "index.js"), 'jsx("div",{className:"card",children:"ok"});');
});
afterEach(() => fs.rmSync(site, { recursive: true, force: true }));

async function check(dir = site): Promise<{ code: number; output: string }> {
  try {
    const { stdout } = await run(process.execPath, [SCRIPT, dir]);
    return { code: 0, output: stdout };
  } catch (error) {
    const failed = error as { code: number; stderr: string };
    return { code: failed.code, output: failed.stderr };
  }
}

describe("when the production build is checked for Manus editor tooling", () => {
  it("should pass a build that carries none of it", async () => {
    expect(await check()).toMatchObject({ code: 0 });
  });

  it("should fail a page that carries the Manus preview runtime, naming the page", async () => {
    fs.writeFileSync(
      path.join(site, "index.html"),
      CLEAN_PAGE.replace("</head>", '<script id="manus-runtime">window.__MANUS_HOST_DEV__ = false;</script></head>')
    );
    const result = await check();
    expect(result.code).toBe(1);
    expect(result.output).toContain("index.html: the Manus preview runtime");
  });

  it("should fail a script that carries source locations", async () => {
    fs.writeFileSync(path.join(site, "assets", "index.js"), 'jsx("div",{"data-loc":"client/src/App.tsx:12"});');
    const result = await check();
    expect(result.code).toBe(1);
    expect(result.output).toContain(`${path.join("assets", "index.js")}: source locations (data-loc)`);
  });

  it("should fail a build that ships the Manus debug collector", async () => {
    fs.mkdirSync(path.join(site, "__manus__"));
    fs.writeFileSync(path.join(site, "__manus__", "debug-collector.js"), "/* collector */");
    const result = await check();
    expect(result.code).toBe(1);
    expect(result.output).toContain(`${path.join("__manus__", "debug-collector.js")}: the Manus debug collector`);
  });

  it("should fail a script that carries the public UI preview", async () => {
    fs.writeFileSync(
      path.join(site, "assets", "index.js"),
      'jsx("strong",{children:"Public UI preview \u2014 signed out."});',
    );
    const result = await check();
    expect(result.code).toBe(1);
    expect(result.output).toContain(`${path.join("assets", "index.js")}: the public UI preview`);
  });

  it("should fail rather than pass when there is no build to check", async () => {
    const result = await check(path.join(site, "missing"));
    expect(result.code).toBe(1);
    expect(result.output).toContain("no index.html");
  });
});
