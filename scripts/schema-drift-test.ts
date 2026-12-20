import * as fs from 'fs';
import * as path from 'path';
import * as protobuf from 'protobufjs';

type FieldInfo = { name: string; id: number; type: string; rule: string; keyType?: string };
type MsgMap = Map<string, FieldInfo>; // key = field name

const MESSAGES = [
  'ServerMessage',
  'HostProfile',
  'StorageMount',
  'TelemetrySnapshot',
  'SystemOverview',
  'CgroupMetric',
  'ProcessMetric',
  'StreamNotice',
  'CommandResponse',
  'DaemonStatus',
];

function collectFromType(t: protobuf.Type): MsgMap {
  const m: MsgMap = new Map();
  for (const f of t.fieldsArray) {
    const info: FieldInfo = { name: f.name, id: f.id, type: f.type, rule: f.rule || '' };
    // map fields have keyType
    const anyF = f as unknown as { keyType?: string };
    if (typeof anyF.keyType === 'string') info.keyType = anyF.keyType;
    m.set(f.name, info);
  }
  return m;
}

function collectFromDescriptor(obj: unknown): MsgMap {
  // descriptor format: { fields: { name: { type, id, rule?, keyType? } }, nested?:... }
  const m: MsgMap = new Map();
  const o = obj as { fields?: Record<string, { type: string; id: number; rule?: string; keyType?: string }> };
  const fields = o.fields || {};
  for (const [name, f] of Object.entries(fields)) {
    const info: FieldInfo = { name, id: f.id, type: f.type, rule: f.rule || '' };
    if (f.keyType) info.keyType = f.keyType;
    m.set(name, info);
  }
  return m;
}

function findDescriptorMessage(root: unknown, name: string): unknown | null {
  // The descriptor is a root namespace; messages live under nested.varangian.nested.v1.nested.<Name> or nested.<Name>
  const seen = new Set<unknown>();
  function walk(node: unknown): unknown | null {
    if (!node || typeof node !== 'object') return null;
    if (seen.has(node)) return null;
    seen.add(node);
    const n = node as { nested?: Record<string, unknown>; fields?: unknown };
    if (n.nested) {
      if (Object.prototype.hasOwnProperty.call(n.nested, name)) {
        const cand = n.nested[name] as { fields?: unknown };
        if (cand && typeof cand === 'object' && cand.fields) return cand;
      }
      for (const v of Object.values(n.nested)) {
        const found = walk(v);
        if (found) return found;
      }
    }
    return null;
  }
  return walk(root);
}

function fmt(f: FieldInfo | undefined): string {
  if (!f) return '(missing)';
  const rule = f.rule ? f.rule + ' ' : '';
  const key = f.keyType ? `map<${f.keyType},${f.type}>` : f.type;
  return `${rule}${key} #${f.id}`;
}

async function main(): Promise<void> {
  const repoRoot = path.resolve(__dirname, '..', '..');
  const protoPath = path.join(repoRoot, 'proto', 'varangian.proto');
  const descPath = path.join(repoRoot, 'node_modules', 'varangian-cost-engine', 'dist', 'src', 'engine', 'varangianProtoDescriptor.json');

  const protoRoot = new protobuf.Root();
  await protoRoot.load(protoPath, { keepCase: true });
  protoRoot.resolveAll();

  const descRaw = JSON.parse(fs.readFileSync(descPath, 'utf8')) as unknown;

  const rows: string[][] = [['message.field', 'vendored proto (varangian.proto)', 'engine descriptor (bundled)', 'status']];
  const failures: string[] = [];

  for (const name of MESSAGES) {
    let protoType: protobuf.Type;
    try {
      protoType = protoRoot.lookupType(`varangian.v1.${name}`);
    } catch {
      // try without package
      protoType = protoRoot.lookupType(name);
    }
    const protoMap = collectFromType(protoType);

    const descMsg = findDescriptorMessage(descRaw, name);
    if (!descMsg) {
      failures.push(`Message ${name} missing from engine descriptor`);
      rows.push([`${name}.*`, '(present)', '(MISSING MESSAGE)', 'FAIL']);
      continue;
    }
    const descMap = collectFromDescriptor(descMsg);

    const allNames = Array.from(new Set([...protoMap.keys(), ...descMap.keys()])).sort();
    for (const field of allNames) {
      const p = protoMap.get(field);
      const d = descMap.get(field);
      const label = `${name}.${field}`;
      if (p && d) {
        const sameNumber = p.id === d.id;
        const sameType = p.type === d.type && (p.rule || '') === (d.rule || '') && (p.keyType || '') === (d.keyType || '');
        if (sameNumber && sameType) {
          rows.push([label, fmt(p), fmt(d), 'OK']);
        } else if (!sameNumber || !sameType) {
          const reason = !sameNumber && !sameType ? 'DIFF(number+type)' : (!sameNumber ? 'DIFF(number)' : 'DIFF(type)');
          rows.push([label, fmt(p), fmt(d), `FAIL ${reason}`]);
          failures.push(`${label}: ${reason} proto=${fmt(p)} engine=${fmt(d)}`);
        }
      } else if (p && !d) {
        rows.push([label, fmt(p), '(missing)', 'ONLY_PROTO']);
      } else if (!p && d) {
        rows.push([label, '(missing)', fmt(d), 'ONLY_ENGINE']);
      }
    }
  }

  // print table
  const widths = rows[0].map((_, i) => Math.min(72, Math.max(...rows.map(r => (r[i] ?? '').length))));
  console.log('=== Proto schema drift (vendored proto vs engine bundled descriptor) ===');
  console.log('Compare: field names, numbers, types. FAIL on same-name field with different number or type.');
  console.log('ONLY_PROTO / ONLY_ENGINE are informational (no fail).\n');
  for (const r of rows) {
    console.log(r.map((c, i) => (c ?? '').padEnd(widths[i]).slice(0, widths[i])).join(' | '));
  }

  const onlyEngine = rows.filter(r => r[3] === 'ONLY_ENGINE').map(r => r[0]);
  const onlyProto = rows.filter(r => r[3] === 'ONLY_PROTO').map(r => r[0]);
  console.log(`\nOnly in engine descriptor (informational): ${onlyEngine.length ? onlyEngine.join(', ') : '(none)'}`);
  console.log(`Only in vendored proto (informational): ${onlyProto.length ? onlyProto.join(', ') : '(none)'}`);
  console.log(`Failures (same-name different number/type): ${failures.length}`);

  if (failures.length > 0) {
    console.error('\nSCHEMA DRIFT FAILURES:');
    for (const f of failures) console.error(' - ' + f);
    process.exit(1);
  }
  console.log('\nOK: no same-name field number/type drift detected.');
}

main().catch((e) => { console.error(e); process.exit(1); });
