/** Vite development proxy keeps HTTP and WebSocket traffic on the same browser origin. */
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/ws": { target: "ws://127.0.0.1:8000", ws: true },
      "/health": { target: "http://127.0.0.1:8000" },
    },
  },
  test: { environment: "jsdom", restoreMocks: true },
});
