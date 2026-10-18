import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  define: {
    __BUILD__: JSON.stringify(
      (globalThis as { process?: { env?: Record<string, string> } }).process?.env?.BUILD_ID ?? "dev",
    ),
  },
  plugins: [react(), tailwindcss()],
  build: { outDir: "dist", emptyOutDir: true, sourcemap: false },
});
