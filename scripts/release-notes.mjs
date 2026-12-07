// Prints one version's section of CHANGELOG.md, for GitHub release notes.
//   node scripts/release-notes.mjs 0.3.0           → the notes
//   node scripts/release-notes.mjs 0.3.0 --title   → "v0.3.0 "Brennhollow""
import { readFileSync } from "node:fs";

const [version, flag] = process.argv.slice(2);
if (!version) {
  console.error("usage: node scripts/release-notes.mjs <version> [--title]");
  process.exit(1);
}

const lines = readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8").split("\n");
const start = lines.findIndex((l) => l.startsWith(`## [${version}]`));
if (start < 0) {
  console.error(`CHANGELOG.md has no "## [${version}]" section. Add one before tagging.`);
  process.exit(1);
}

if (flag === "--title") {
  const name = lines[start].match(/"([^"]+)"/)?.[1];
  console.log(name ? `v${version} "${name}"` : `v${version}`);
  process.exit(0);
}

let end = lines.findIndex((l, i) => i > start && (l.startsWith("## ") || /^\[[^\]]+\]: /.test(l)));
if (end < 0) end = lines.length;
const body = lines.slice(start + 1, end).join("\n").trim();
console.log(`${body}\n\n**Play it:** https://tgf-nine.vercel.app · **All changes:** [CHANGELOG.md](https://github.com/dmoney25632/tgf/blob/main/CHANGELOG.md)`);
