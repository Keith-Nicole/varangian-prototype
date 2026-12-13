// Generates all mock inputs: handshake, NDJSON telemetry, and AWS price-list-shaped JSON.
import * as fs from 'fs';
import * as path from 'path';

// Compiled to out/scripts, so the repository root is two levels up.
const root = path.join(__dirname, '..', '..', 'fixtures');
fs.mkdirSync(path.join(root, 'prices'), { recursive: true });
const w = (f: string, o: unknown, raw?: boolean): void => {
  fs.writeFileSync(path.join(root, f), raw ? String(o) : JSON.stringify(o, null, 2) + '\n');
};

// 1. Opening handshake (static host profile, kept in RAM by the extension)
fs.writeFileSync(path.join(root, 'handshake.json'), JSON.stringify({
  v: 1, type: 'HostProfile',
  instance: { type: 'c5.2xlarge', region: 'ap-southeast-1', az: 'ap-southeast-1a', source: 'imdsv2' }
}) + '\n');

interface NetSpec { s: string; a: string; p: number; tx: number; rx: number; }
interface ProcSpec {
  pid: number;
  comm: string;
  slice: string;
  cpu: number;
  rss: number;
  dr?: number;
  dw?: number;
  ops?: number;
  net: NetSpec[];
  azSpike?: boolean;
}

// 2. Telemetry batches (NDJSON, one TelemetryBatch per line, interval deltas)
const MB = 1048576, DEV = (259 << 20) | 0, N = 120, STEP = 2000;
const P: ProcSpec[] = [
  { pid: 4120, comm: 'postgres', slice: 'system.slice/postgresql.service', cpu: 0.30, rss: 512, dr: 2e5, dw: 6e5, ops: 40,
    net: [{ s: 'AmazonRDS', a: '172.28.2.10', p: 5432, tx: 3e5, rx: 9e5 }], azSpike: true },
  { pid: 4124, comm: 'postgres-wal', slice: 'system.slice/postgresql.service', cpu: 0.06, rss: 128, dr: 0, dw: 4e5, ops: 25, net: [] },
  { pid: 4130, comm: 'postgres-client', slice: 'system.slice/postgresql.service', cpu: 0.10, rss: 256, dr: 1e5, dw: 0, ops: 8,
    net: [{ s: 'AmazonRDS', a: '172.28.2.10', p: 5432, tx: 1e5, rx: 2e5 }] },
  { pid: 2102, comm: 'nginx', slice: 'system.slice/nginx.service', cpu: 0.07, rss: 64, dr: 0, dw: 0, ops: 0,
    net: [{ s: 'AmazonEC2', a: '172.28.1.20', p: 8080, tx: 2e5, rx: 4e5 }] },
  { pid: 3480, comm: 'api-gateway', slice: 'system.slice/api-gateway.service', cpu: 0.14, rss: 380, dr: 5e4, dw: 5e4, ops: 6,
    net: [{ s: 'PublicInternetEgress', a: '198.51.100.7', p: 443, tx: 8e5, rx: 3e5 }] },
  { pid: 5892, comm: 'batch-worker', slice: 'system.slice/batch-worker.service', cpu: 0.45, rss: 2048, dr: 4e6, dw: 1e6, ops: 120,
    net: [{ s: 'AmazonS3', a: '52.219.128.10', p: 443, tx: 1.8e6, rx: 2e5 },
          { s: 'PublicInternetEgress', a: '203.0.113.9', p: 443, tx: 7e5, rx: 1e5 }] },
  { pid: 811, comm: 'sshd', slice: 'ssh.service', cpu: 0.005, rss: 8, dr: 0, dw: 0, ops: 0,
    net: [{ s: 'PublicInternetEgress', a: '203.0.113.50', p: 22, tx: 4e3, rx: 4e3 }] }
];
const lines: string[] = [];
for (let i = 0; i < N; i++) {
  const processes = P.map((q, idx) => {
    const f = 0.75 + 0.5 * Math.abs(Math.sin(i * 0.37 + q.pid));
    const disk = (q.dr || q.dw || q.ops) ? [{ dev_id: DEV, service: 'AmazonEBS',
      read_bytes: Math.round((q.dr || 0) * f), write_bytes: Math.round((q.dw || 0) * f),
      read_ops: Math.round((q.ops || 0) * 0.4 * f), write_ops: Math.round((q.ops || 0) * 0.6 * f) }] : [];
    const net = q.net.map(n => ({ daddr: n.a, dport: n.p, proto: 'tcp', service: n.s,
      tx_bytes: Math.round(n.tx * f), rx_bytes: Math.round(n.rx * f) }));
    if (q.azSpike && i >= 40 && i < 60)
      net.push({ daddr: '172.28.3.10', dport: 5432, proto: 'tcp', service: 'CrossAZTransfer', tx_bytes: Math.round(2.5e6 * f), rx_bytes: 1e5 });
    return { pid: q.pid, comm: q.comm, cgroup_id: 9000 + idx, slice: q.slice,
      cpu_ns: Math.round(q.cpu * f * STEP * 1e6),
      rss_bytes: Math.round((q.rss + i * 0.05) * MB), exited: false, disk, net };
  });
  lines.push(JSON.stringify({ v: 1, type: 'TelemetryBatch', seq: 1000 + i, ts_ms: 1764300000000 + i * STEP, interval_ms: STEP, processes }));
}
w('telemetry.ndjson', lines.join('\n') + '\n', true);

// 3. Mock AWS Price List JSON (same structure as the real bulk files; values are PLACEHOLDERS)
w('prices/index.json', {
  formatVersion: 'v1.0', disclaimer: 'MOCK DATA', publicationDate: '2026-11-01T00:00:00Z',
  offers: { AmazonEC2: { offerCode: 'AmazonEC2',
    versionIndexUrl: '/offers/v1.0/aws/AmazonEC2/index.json',
    currentVersionUrl: '/offers/v1.0/aws/AmazonEC2/current/index.json',
    currentRegionIndexUrl: '/offers/v1.0/aws/AmazonEC2/current/region_index.json' } }
});
w('prices/region_index.json', {
  formatVersion: 'v1.0', disclaimer: 'MOCK DATA',
  regions: { 'ap-southeast-1': { regionCode: 'ap-southeast-1',
    currentVersionUrl: '/offers/v1.0/aws/AmazonEC2/20261101000000/ap-southeast-1/index.json' } }
});
const products: Record<string, unknown> = {}, OnDemand: Record<string, unknown> = {};
function add(sku: string, productFamily: string, attributes: Record<string, string>, unit: string, price: string): void {
  products[sku] = { sku, productFamily, attributes };
  const term = sku + '.JRTCKXETXF';
  OnDemand[sku] = { [term]: { offerTermCode: 'JRTCKXETXF', priceDimensions: { [term + '.6YS6EN2CT7']: { unit, pricePerUnit: { USD: price } } } } };
}
add('MOCKC52XL', 'Compute Instance', { instanceType: 'c5.2xlarge', vcpu: '8', memory: '16 GiB', operatingSystem: 'Linux', tenancy: 'Shared', location: 'Asia Pacific (Singapore)' }, 'Hrs', '0.3880000000');
add('MOCKC5XL', 'Compute Instance', { instanceType: 'c5.xlarge', vcpu: '4', memory: '8 GiB', operatingSystem: 'Linux', tenancy: 'Shared', location: 'Asia Pacific (Singapore)' }, 'Hrs', '0.1940000000');
add('MOCKGP3', 'Storage', { volumeApiName: 'gp3', location: 'Asia Pacific (Singapore)' }, 'GB-Mo', '0.0960000000');
add('MOCKOUT', 'Data Transfer', { transferType: 'AWS Outbound', location: 'Asia Pacific (Singapore)' }, 'GB', '0.1200000000');
add('MOCKAZ', 'Data Transfer', { transferType: 'IntraRegion', location: 'Asia Pacific (Singapore)' }, 'GB', '0.0100000000');
w('prices/ec2.json', { formatVersion: 'v1.0', disclaimer: 'MOCK DATA - placeholder prices', offerCode: 'AmazonEC2', products, terms: { OnDemand } });
console.log('fixtures written: ' + lines.length + ' telemetry lines');
