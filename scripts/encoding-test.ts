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

// Mojibake markers as decoded UTF-8 strings (avoid embedding the raw mojibake):
// U+00E2 followed by U+20AC (common prefix of "â€¦", "â€”", "â‚‚", "â†’", "âš ")
const e2_20ac = String.fromCharCode(0x00E2, 0x20AC);
// U+00C2 followed by a symbol/punctuation/symbol-range char (common "Â·", "Â ", "Â×")
const c2BeforeSymbol = /\u00C2[\u00A0-\u00BF\u00D7\u00F7!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/g;

const bad: string[] = [];

for (const f of files) {
  if (!textExt.test(f) && f !== 'package.json') continue;
  const buf = readFileSync(f);
  if (buf.includes(0)) continue; // binary

  if (f === 'package.json') {
    if (buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
      bad.push(`${f}: starts with UTF-8 BOM`);
    }
  }

  const s = buf.toString('utf8');
  const hits: string[] = [];
  if (s.includes(e2_20ac)) hits.push('U+00E2 U+20AC');
  const c2 = s.match(c2BeforeSymbol);
  if (c2) hits.push(`U+00C2+symbol(${[...new Set(c2)].join(',')})`);
  if (hits.length) bad.push(`${f}: ${hits.join(' ; ')}`);
}

if (bad.length) {
  for (const b of bad) console.error(' - ' + b);
  fail(`found mojibake/BOM in ${bad.length} file(s)`);
}

console.log(`encoding-test: ok (${files.length} tracked files checked)`);
