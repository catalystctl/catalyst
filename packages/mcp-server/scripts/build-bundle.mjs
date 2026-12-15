import { build } from "esbuild";
import { chmod, readFile, stat } from "node:fs/promises";

const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf-8"));

// Single-file bundle for GitHub Releases. tsc output needs node_modules at
// runtime; this file has the SDK and zod inlined so Node 20+ is enough.
// The entry shebang is preserved by esbuild, so no banner is added.
await build({
  entryPoints: ["src/cli.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  outfile: "dist/catalyst-mcp.mjs",
  minify: true,
  define: {
    __PACKAGE_VERSION__: JSON.stringify(pkg.version),
  },
});

await chmod("dist/catalyst-mcp.mjs", 0o755);
const { size } = await stat("dist/catalyst-mcp.mjs");
console.log(`bundled dist/catalyst-mcp.mjs (${(size / 1024).toFixed(1)} KiB)`);
