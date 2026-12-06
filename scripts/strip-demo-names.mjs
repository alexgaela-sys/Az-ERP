// Post-build guard for the public demo bundle.
//
// The demo link goes to strangers, and anyone can open dev tools and read the
// shipped JavaScript. `--mode demo` swaps in neutral catalogs at build time; this
// script is the belt-and-braces pass: it rewrites any real product, material,
// packaging, supplier, rep or bank name that still made it into the output, then
// fails the build if one survives.
//
// Run by `npm run build:demo` after `vite build --mode demo`.

import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DIST = 'dist';
const PLACEHOLDER = 'صنف تجريبي';
const blocklist = JSON.parse(readFileSync('scripts/demo-name-blocklist.json', 'utf-8'))
  // Longest first, so a longer real name is replaced before its own substring.
  .sort((a, b) => b.length - a.length);

function collect(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collect(path, out);
    else if (/\.(js|html|css)$/.test(entry.name)) out.push(path);
  }
  return out;
}

let replaced = 0;
for (const file of collect(DIST)) {
  let text = readFileSync(file, 'utf-8');
  let touched = false;
  for (const name of blocklist) {
    if (!text.includes(name)) continue;
    const hits = text.split(name).length - 1;
    replaced += hits;
    text = text.split(name).join(PLACEHOLDER);
    touched = true;
  }
  if (touched) writeFileSync(file, text, 'utf-8');
}

const leftovers = [];
for (const file of collect(DIST)) {
  const text = readFileSync(file, 'utf-8');
  for (const name of blocklist) if (text.includes(name)) leftovers.push(`${file}: ${name}`);
}

console.log(`demo bundle: replaced ${replaced} real name occurrence(s)`);
if (leftovers.length > 0) {
  console.error('demo bundle still contains real names:');
  for (const row of leftovers.slice(0, 20)) console.error('  ' + row);
  process.exit(1);
}
console.log('demo bundle: no real product, material, packaging, supplier or bank name found');
