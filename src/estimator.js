// Client-side synthesis: AWS 9:1 split cost allocation + the architecture's energy model.
// ASSUMPTION: 90% of the instance price is attributed to vCPU, 10% to memory. Confirm against your cost model.
const GIB = 2 ** 30;

function estimate(batch, rate, rates, energy) {
  const h = batch.interval_ms / 3.6e6;                         // interval length in hours
  const rCpu = 0.9 * rate.usdHr / rate.vcpu;                   // $/vCPU-hour
  const rMem = 0.1 * rate.usdHr / rate.gib;                    // $/GiB-hour
  const util = p => p.cpu_ns / (batch.interval_ms * 1e6 * rate.vcpu);   // share of whole instance
  const ops = p => p.disk.reduce((a, d) => a + d.read_ops + d.write_ops, 0);
  const sumV = batch.processes.reduce((a, p) => a + util(p), 0) || 1;
  const sumOps = batch.processes.reduce((a, p) => a + ops(p), 0) || 1;

  return batch.processes.map(p => {
    const v = util(p);
    const compute = p.cpu_ns / 3.6e12 * rCpu;                  // vCPU-hours x rate (per interval)
    const memory = p.rss_bytes / GIB * h * rMem;
    const storage = ops(p) / sumOps * rates.ebsHr * h;         // share of provisioned volume cost by IOPS
    const network = p.net.reduce((a, n) => a + n.tx_bytes / GIB *
      (n.service === 'PublicInternetEgress' ? rates.egressGb : n.service === 'CrossAZTransfer' ? rates.crossAzGb : 0), 0);
    const kWh = ((energy.pMinW * v / sumV + (energy.pMaxW - energy.pMinW) * v) * energy.pue) * batch.interval_ms / 3.6e6 / 1000;
    const perHr = x => x / h;
    return {
      pid: p.pid, comm: p.comm, slice: p.slice,
      catHr: { compute: perHr(compute), memory: perHr(memory), storage: perHr(storage), network: perHr(network) },
      usdPerHr: perHr(compute + memory + storage + network),
      gCO2PerHr: perHr(kWh * energy.gco2Kwh),
      waterLPerHr: perHr(kWh * energy.wue)
    };
  });
}

module.exports = { estimate };
