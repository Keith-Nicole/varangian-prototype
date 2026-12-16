import { execSync } from 'child_process';
import { readFileSync } from 'fs';

function fail(msg: string): never {
  console.error(`encoding-test: ${msg}`);
  process.exit(1);
}

const files = execSync('git ls-files', { encoding: 'utf8' })
  .trim()
  .split(/\r?\n/)
  .filter(Boolean);

const textExt = /\.(ts|tsx|js|mjs|cjs|json|md|html|css|yml|yaml|txt|proto|tf|svg|xml|ps1|sh)$/i;

// Mojibake markers built from code points (avoid embedding raw mojibake literals in this source).
// Marker A: U+00E2 followed by U+20AC (common prefix of mojibake for ellipsis/em dash/sub2/arrow/warning).
const e2_20ac = String.fromCharCode(0x00e2, 0x20ac);
// Marker B: U+00C2 followed by symbol/punctuation in common mojibake (middot/NBSP/multiply etc.).
const c2BeforeSymbol = new RegExp(String.fromCharCode(0x00c2) + '[\\u00A0-\\u00BF\\u00D7\\u00F7!"#$%&\'()*+,\\-./:;<=>?@\\[\\\\]^_`{|}~]', 'g');

const bad: string[] = [];

for (const f of files) {
  if (f === 'scripts/encoding-test.ts') continue; // this file defines marker code points/text
  if (!textExt.test(f) && f !== 'package.json') continue;
  const buf = readFileSync(f);
  if (buf.includes(0)) continue; // binary

  if (f === 'package.json') {
    if (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
      bad.push(`${f}: starts with UTF-8 BOM`);
    }
  }

  const text = buf.toString('utf8');
  const hits: string[] = [];
  if (text.includes(e2_20ac)) hits.push('U+00E2 U+20AC');
  const c2 = text.match(c2BeforeSymbol);
  if (c2) hits.push(`U+00C2+symbol(${[...new Set(c2)].join(',')})`);
  if (hits.length) bad.push(`${f}: ${hits.join(' ; ')}`);
}

if (bad.length) {
  for (const b of bad) console.error(' - ' + b);
  fail(`found mojibake/BOM in ${bad.length} file(s)`);
}

console.log(`encoding-test: ok (${files.length} tracked files checked)`);
