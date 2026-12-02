import { build } from "esbuild";
import { readFile, writeFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";

await build({
  entryPoints: ["app/view.js"],
  bundle: true,
  format: "iife",
  minify: true,
  outfile: "src/app-view.txt",
  legalComments: "inline",
});

if (process.argv.includes("--package-cli")) {
  const layout = await readFile("app/layout.txt", "utf8");
  const script = await readFile("src/app-view.txt", "utf8");
  const html = layout.replace("APP_SCRIPT", () => script.replace(/<\/script/gi, "<\\/script"));
  await writeFile("../clients/cli/src/cayapa_cli/actor-view.html.gz", gzipSync(html, { level: 9 }));
}
