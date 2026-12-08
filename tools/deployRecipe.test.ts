/**
 * Release 1 proposes moving the deploy recipe to Railway service settings.
 * This candidate removes the repository recipe; it proves no hosted adoption
 * or completed cutover (CLAUDE.md §12, docs/DEPLOYMENT_RAILWAY.md). Nothing here can read
 * those settings, but the repository can still change the build behind their
 * back. These checks refuse the files and dependencies that would:
 *
 *   - a root Dockerfile. Railway always builds with one when it exists, so it
 *     would replace the Railpack recipe without anyone touching the settings;
 *   - railway.json / railway.toml. The recorded planning cutoff is 1 January
 *     2027, with timezone/unlock/platform behavior still uncertain. A restored
 *     file could override settings or misleadingly appear authoritative;
 *   - railpack.json / nixpacks.toml, builder config files. Railpack reads the
 *     first, so it would change the build outside the recorded recipe;
 *   - pnpm as a project dependency. Railpack's image puts /app/node_modules/.bin
 *     first on PATH, so that copy runs instead of the pinned packageManager
 *     version, then fetches the pinned one from the npm registry on every
 *     deploy and start. The Railpack rehearsal found exactly this (#236).
 *
 * Changing any of these on purpose is fine: update the recipe in CLAUDE.md §12
 * and docs/DEPLOYMENT_RAILWAY.md, and this test, in the same change.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";

const ROOT = path.join(__dirname, "..");
const PNPM = "pnpm@10.4.1+sha512.c753b6c3ad7afa13af388fa6d808035a008e30ea9993f58c6663e2bc5ff21679aa834db094987129aa4d488b86df57f7b634981b2f827cdcacc698cc0cfb88af";

type PackageJson = {
  packageManager?: string;
  scripts?: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as PackageJson;

const BUILD_CHANGING_ROOT_FILES = [
  "Dockerfile",
  "railway.json",
  "railway.toml",
  "railpack.json",
  "nixpacks.toml",
  ".node-version",
  ".tool-versions",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
];

describe("when the repository root is read", () => {
  it.each(BUILD_CHANGING_ROOT_FILES)(
    "should hold no %s, which would change the build outside the recorded recipe",
    (file) => {
      expect(fs.existsSync(path.join(ROOT, file))).toBe(false);
    },
  );
});

describe("when package.json is read", () => {
  it("should not list pnpm itself as a dependency of any kind", () => {
    const sections = {
      dependencies: pkg.dependencies,
      devDependencies: pkg.devDependencies,
      optionalDependencies: pkg.optionalDependencies,
      peerDependencies: pkg.peerDependencies,
    };
    const listing = Object.entries(sections)
      .filter(([, deps]) => Object.entries(deps ?? {}).some(([name, value]) => name === "pnpm" || /^npm:(?:@pnpm\/exe|pnpm)(?:@|$)/.test(value)))
      .map(([name]) => name);
    expect(listing).toEqual([]);
  });

  it("should retain the exact reviewed pnpm version and integrity", () => {
    expect(pkg.packageManager).toBe(PNPM);
  });

  it("should retain reviewed build and pre-deploy commands without lifecycle hooks", () => {
    expect(pkg.scripts?.build).toBe("vite build && esbuild server/_core/bootstrap.ts --platform=node --packages=external --bundle --format=esm --splitting --outdir=dist --entry-names=index --chunk-names=server-[name]-[hash]");
    expect(pkg.scripts?.["db:migrate"]).toBe("drizzle-kit migrate");
    for (const hook of ["prebuild", "postbuild", "predb:migrate", "postdb:migrate", "preinstall", "install", "postinstall", "prepare"]) {
      expect(pkg.scripts?.[hook], hook).toBeUndefined();
    }
  });
});

describe("when Railpack looks for the Node version", () => {
  it("should retain Node major 22 in .nvmrc", () => {
    // Without it, Railpack falls back to the newest LTS rather than the Node 22
    // production runs.
    const nvmrc = fs.readFileSync(path.join(ROOT, ".nvmrc"), "utf8").trim();
    expect(nvmrc).toBe("22");
  });

  it("should retain no project pnpm entry or snapshot in the frozen lockfile", () => {
    const lock = parse(fs.readFileSync(path.join(ROOT, "pnpm-lock.yaml"), "utf8")) as {
      importers?: Record<string, Record<string, Record<string, { specifier?: string }>>>;
      packages?: Record<string, unknown>;
      snapshots?: Record<string, unknown>;
    };
    for (const importer of Object.values(lock.importers ?? {})) {
      for (const section of ["dependencies", "devDependencies", "optionalDependencies"]) {
        expect(Object.entries(importer[section] ?? {}).filter(([name, entry]) => name === "pnpm" || /^(?:npm:)?(?:@pnpm\/exe|pnpm)@/.test(entry.specifier ?? ""))).toEqual([]);
      }
    }
    for (const section of [lock.packages, lock.snapshots]) {
      expect(Object.keys(section ?? {}).filter(name => /^(?:@pnpm\/exe|pnpm)@/.test(name))).toEqual([]);
    }
  });
});
