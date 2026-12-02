import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { testTimeout: 20_000 },
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.self-host.jsonc" },
      miniflare: { bindings: { ADMIN_TOKEN: "test-admin-token", PUBLIC_URL: "https://cayapa.test", SIGNUP: "open" } },
    }),
  ],
});
