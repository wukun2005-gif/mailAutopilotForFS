// Single-file build: everything the app needs in one .html.
//
// Why: a library page is imported as ONE file — `import_html.py` takes a single
// .html or .zip, and the zip path is rejected by the upload-credential endpoint
// in this client. So the page build folds the JS/CSS bundles back into the
// document, and it must not emit a second chunk: a dynamic `import()` would
// point at a file that no longer exists once inlined.
//
//   VITE_MOCK_MODE=inpage npx vite build -c vite.page.config.ts
//   node scripts/inline-single-page.mjs            # → dist-single/index.html
import { defineConfig } from "vite";
import baseConfig from "./vite.config.ts";

export default defineConfig((env) => {
  const cfg = (typeof baseConfig === "function" ? baseConfig(env) : baseConfig) as Record<string, unknown>;
  return {
    ...cfg,
    base: "./",
    build: {
      outDir: "dist-single",
      emptyOutDir: true,
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  };
});
