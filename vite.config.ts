import { jsxLocPlugin } from "@builder.io/vite-plugin-jsx-loc";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import { vitePluginManusRuntime } from "vite-plugin-manus-runtime";
import { publicUiPreviewPlugin } from "./tools/publicUiPreview";

/**
 * Manus's editor tooling: its preview runtime, and the source location
 * (`data-loc`) on every element that the runtime reads. Both serve the Manus
 * development sandbox only, so `apply: "serve"` keeps them on the dev server
 * and out of every production build. CI checks the built pages for them
 * (.github/scripts/check-built-pages.mjs).
 */
function devServerOnly(plugin: Plugin): Plugin {
  return { ...plugin, apply: "serve" };
}

const plugins = [react(), tailwindcss(), devServerOnly(jsxLocPlugin()), devServerOnly(vitePluginManusRuntime())];

export default defineConfig({
  plugins: [...plugins, publicUiPreviewPlugin()],
  define: { __PUBLIC_UI_PREVIEW__: "false" },
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "client", "src"),
      "@shared": path.resolve(import.meta.dirname, "shared"),
      "@assets": path.resolve(import.meta.dirname, "attached_assets"),
    },
  },
  envDir: path.resolve(import.meta.dirname),
  root: path.resolve(import.meta.dirname, "client"),
  publicDir: path.resolve(import.meta.dirname, "client", "public"),
  build: {
    outDir: path.resolve(import.meta.dirname, "dist/public"),
    emptyOutDir: true,
  },
  server: {
    host: true,
    allowedHosts: [
      ".manuspre.computer",
      ".manus.computer",
      ".manus-asia.computer",
      ".manuscomputer.ai",
      ".manusvm.computer",
      "localhost",
      "127.0.0.1",
    ],
    fs: {
      strict: true,
      deny: ["**/.*"],
    },
  },
});
