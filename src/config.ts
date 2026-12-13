// All values here are MOCK placeholders. Replace with real data before quoting numbers.

interface AnomalyConfig {
  crossAzUsdHr?: number;
  egressUsdHr?: number;
  sliceUsdHr?: number;
}

interface ThrottleConfig {
  quota_us: number;
  period_us: number;
}

interface AppConfig {
  tickMs: number;
  hoursPerMonth: number;
  volumeGiB: number;
  energy: EnergyModel;
  anomalies: AnomalyConfig;
  protectedSlices: string[];
  throttle: ThrottleConfig;
  memoryHighBytes: number;
}

const config: AppConfig = {
  tickMs: 2000,            // mock telemetry cadence (design: 1-2 s)
  hoursPerMonth: 730,      // standard AWS billing hours/month for projections
  volumeGiB: 100,          // provisioned gp3 volume size used for the storage share
  energy: {                // architecture energy model inputs (placeholders)
    pMinW: 30, pMaxW: 110, pue: 1.135, gco2Kwh: 400, wue: 0.18
  },
  anomalies: {             // client-side FinOps alert thresholds ($/hr)
    crossAzUsdHr: 0.005,
    egressUsdHr: 0.12,
    sliceUsdHr: 0.24
  },
  protectedSlices: ['root', 'ssh.service', 'sshd.service', 'varangian.service'],
  throttle: { quota_us: 20000, period_us: 100000 },   // 20% of one core
  memoryHighBytes: 268435456                          // 256 MiB
};

// CommonJS default keeps `require('./config')` returning the config object
// directly, exactly as the pre-migration JavaScript module did.
export = config;
