import assert = require('assert');
import { cgroupIdFromPath } from '../src/replay/cgroupId';

// Known values from adapter-parity-test.ts (blocking diff table, fixture varangian_sample_v1.bin).
// These must remain identical to the legacy local mapping.
const cases: Array<{ path: string; id: string }> = [
  { path: '/system.slice/docker-b9350b71dcd674702d926609ddd6791ddaf368ef3acaae71a740ac231e4abf40.scope', id: '4445087518473314637' },
  { path: '/system.slice/containerd.service', id: '9369643739328830432' },
  { path: '/system.slice/docker.service', id: '36500507820186873' },
  { path: '/system.slice/docker-656a790f0737d16905d2f3130122b051f31dbc6928f9e417150270fd81957af2.scope', id: '1369390422123070985' },
];

for (const c of cases) {
  const got = cgroupIdFromPath(c.path);
  assert.strictEqual(got, c.id, `cgroupIdFromPath(${c.path}) expected ${c.id} got ${got}`);
  // decimal string, stable
  assert(/^[0-9]+$/.test(got), 'id is decimal string');
}

// Deterministic
assert.strictEqual(cgroupIdFromPath(cases[0].path), cases[0].id);

console.log('OK: cgroupIdFromPath known values match');
