import { fileURLToPath, URL } from "node:url";

import { defineConfig, type Plugin } from "vite";

const repositoryRoot = fileURLToPath(new URL(".", import.meta.url));

function markResizeParserCallback(): Plugin {
  return {
    name: "resize-work-parser-tag",
    enforce: "pre",
    transform(code, id) {
      if (!id.replaceAll("\\", "/").endsWith("/@codemirror/language/dist/index.js")) return;
      const binding = "this.work = this.work.bind(this);";
      if (code.split(binding).length !== 2) this.error("Expected one CodeMirror ParseWorker binding");
      return code.replace(binding,
        binding + '\nObject.defineProperty(this.work, "__solidmdResizeParser", { value: true });');
    },
  };
}

export default defineConfig({
  plugins: [markResizeParserCallback()],
  root: fileURLToPath(new URL("./src/renderer", import.meta.url)),
  base: "./",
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
