import * as NodePath from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const rootDir = NodePath.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: [
      { find: /^react-native$/, replacement: "react-native-web" },
      {
        find: /^@getpaseo\/plugin\/client\/ui$/,
        replacement: NodePath.resolve(rootDir, "src/shims/paseoUi.tsx"),
      },
      {
        find: /^@getpaseo\/plugin\/client$/,
        replacement: NodePath.resolve(rootDir, "src/shims/paseoClient.ts"),
      },
      {
        find: /^@getpaseo\/plugin$/,
        replacement: NodePath.resolve(rootDir, "src/shims/paseoCore.ts"),
      },
    ],
    extensions: [".web.tsx", ".web.ts", ".tsx", ".ts", ".mjs", ".js", ".json"],
  },
  define: {
    __DEV__: JSON.stringify(process.env.NODE_ENV !== "production"),
    "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "production"),
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8787",
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: "dist",
    sourcemap: false,
  },
});
