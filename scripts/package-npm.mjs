/**
 * Pack the built backend + frontend into a publishable npm package.
 *
 * Layout produced under release/sillytalk/:
 *   bin/sillytalk.js                  # entry point for `npx sillytalk` — with no
 *                                     # argument it runs the app, any argument
 *                                     # goes to backend/src/cli.ts
 *   backend/dist/**                   # compiled backend
 *   frontend/dist/frontend/browser/** # built Angular frontend
 *   package.json                      # publishable manifest (runtime deps only)
 *   README.md
 *
 * The frontend is placed at <root>/frontend/dist/frontend/browser — the first
 * candidate backend/src/index.ts looks for — so the server finds it unchanged.
 *
 * backend/dist is pruned first: tsc leaves the compiled output of deleted sources
 * where it is, so without this the package would keep shipping dead modules.
 *
 * Usage: node scripts/package-npm.mjs
 */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = path.join(rootDir, "backend", "src");
const distDir = path.join(rootDir, "backend", "dist");
const browserDir = path.join(rootDir, "frontend", "dist", "frontend", "browser");
const outDir = path.join(rootDir, "release", "sillytalk");

const required = [distDir, browserDir];
for (const dir of required) {
  if (!fs.existsSync(dir)) {
    console.error(`Missing ${path.relative(rootDir, dir)} — run "npm run build" first.`);
    process.exit(1);
  }
}

const rootManifest = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf-8"));

// tsc writes; it never removes the output of a source file that was deleted or
// renamed. A dist built up across refactors therefore keeps the compiled ghosts of
// domains that are gone — the old generator backends, the former service names —
// and this script would ship every one of them. Drop a compiled artifact whose
// TypeScript source no longer exists, and the folder the deletions leave empty.
// Anything else in dist is not tsc's output (a runtime asset a copy step put there,
// for instance) and stays exactly where it is.
const COMPILED_SUFFIXES = [".js", ".js.map", ".d.ts", ".d.ts.map"];
const SOURCE_SUFFIXES = [".ts", ".tsx"];

function staleCompiledFiles(dir) {
  const stale = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      stale.push(...staleCompiledFiles(file));
      continue;
    }
    const suffix = COMPILED_SUFFIXES.find((s) => entry.name.endsWith(s));
    if (!suffix) continue;
    const base = path.join(srcDir, path.relative(distDir, file).slice(0, -suffix.length));
    if (!SOURCE_SUFFIXES.some((s) => fs.existsSync(base + s))) stale.push(file);
  }
  return stale;
}

function emptyDirs(dir) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const child = path.join(dir, entry.name);
    found.push(...emptyDirs(child));
    if (fs.readdirSync(child).length === 0) found.push(child);
  }
  return found;
}

const stale = staleCompiledFiles(distDir);
for (const file of stale) fs.rmSync(file);
for (const dir of emptyDirs(distDir)) fs.rmdirSync(dir);
if (stale.length > 0) {
  console.log(`Pruned ${stale.length} stale file(s) from backend/dist — their sources are gone:`);
  for (const file of stale) console.log(`  ${path.relative(distDir, file)}`);
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(path.join(outDir, "bin"), { recursive: true });
fs.cpSync(distDir, path.join(outDir, "backend", "dist"), { recursive: true });
fs.cpSync(browserDir, path.join(outDir, "frontend", "dist", "frontend", "browser"), {
  recursive: true,
});

// Without arguments the bin keeps running the app (the documented way to start
// it); any argument goes to the CLI, so a mistyped command reports an error
// instead of silently starting a server the user did not ask for.
fs.writeFileSync(
  path.join(outDir, "bin", "sillytalk.js"),
  [
    "#!/usr/bin/env node",
    'if (process.argv.length > 2) {',
    '  require("../backend/dist/cli.js").main(process.argv.slice(2));',
    "} else {",
    '  require("../backend/dist/index.js");',
    "}",
    "",
  ].join("\n"),
  "utf-8",
);

fs.copyFileSync(path.join(rootDir, "scripts", "npm-package", "README.md"), path.join(outDir, "README.md"));

const manifest = {
  name: "sillytalk",
  version: rootManifest.version,
  description: "Chat with AI characters: a web app with a Node.js/Express backend and an Angular frontend",
  main: "backend/dist/index.js",
  bin: { sillytalk: "bin/sillytalk.js" },
  files: ["bin", "backend/dist", "frontend/dist", "README.md"],
  scripts: { start: "node bin/sillytalk.js" },
  keywords: ["ai", "chat", "characters", "llm", "image-generation"],
  author: "yar3333",
  license: "MIT",
  // The git+... form is what npm itself writes and what `npm pkg fix` corrects to;
  // a bare https url makes every publish print "auto-corrected some errors".
  repository: { type: "git", url: "git+https://github.com/yar3333/sillytalk.git" },
  engines: { node: ">=24" },
  dependencies: {
    cors: "^2.8.5",
    express: "^5.2.1",
  },
};
fs.writeFileSync(path.join(outDir, "package.json"), JSON.stringify(manifest, null, 2) + "\n", "utf-8");

console.log(`Packaged ${manifest.name} v${manifest.version} -> ${path.relative(rootDir, outDir)}`);
console.log(`Inspect:  npm pack ${path.relative(rootDir, outDir)} --dry-run`);
console.log(`Publish:  cd ${path.relative(rootDir, outDir)} && npm publish --access public`);
