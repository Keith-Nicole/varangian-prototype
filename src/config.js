// All values here are MOCK placeholders. Replace with real data before quoting numbers.
module.exports = {
  tickMs: 2000,            // mock telemetry cadence (design: 1-2 s)
  volumeGiB: 100,          // provisioned gp3 volume size used for the storage share
  energy: {                // architecture energy model inputs (placeholders)
    pMinW: 30, pMaxW: 110, pue: 1.135, gco2Kwh: 400, wue: 0.18
  },
  protectedSlices: ['root', 'ssh.service', 'sshd.service', 'varangian.service'],
  throttle: { quota_us: 20000, period_us: 100000 },   // 20% of one core
  memoryHighBytes: 268435456                          // 256 MiB
};
