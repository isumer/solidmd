import { fileURLToPath, URL } from "node:url";

import { defineConfig, type Plugin } from "vite";

const repositoryRoot = fileURLToPath(new URL(".", import.meta.url));

// Tag only the installed CodeMirror measure loop's anchor correction writes.
export function wheelMeasureWriter(): Plugin {
  return {
    name: "wheel-measure-writer",
    enforce: "pre",
    transform(code, id) {
      if (!/[/\\]@codemirror[/\\]view[/\\]dist[/\\]index\.js$/.test(id)) return;
      const original = /else if \(scrollAnchorPos < 0\)\s+scroll\.scrollTop = scroll\.scrollHeight;\s+else\s+scroll\.scrollTop \+= diff;/g;
      if ([...code.matchAll(original)].length !== 1) {
        this.error("Wheel diagnostic could not locate the unique CodeMirror anchor write");
      }
      return code.replace(original, `else {
        const top = scrollAnchorPos < 0 ? scroll.scrollHeight : scroll.scrollTop + diff;
        const write = globalThis.__r201Write;
        if (write) write(scroll, 2, top);
        else scroll.scrollTop = top;
      }`);
    },
  };
}

export default defineConfig({
  root: fileURLToPath(new URL("./src/renderer", import.meta.url)),
  base: "./",
  plugins: [wheelMeasureWriter()],
  build: {
    outDir: fileURLToPath(new URL("./dist/renderer", import.meta.url)),
    emptyOutDir: true,
  },
  resolve: {
    alias: {
      "@shared": `${repositoryRoot}src/shared`,
    },
  },
  worker: {
    format: "es",
  },
});
