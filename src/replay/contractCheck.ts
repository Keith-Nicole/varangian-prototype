import type {
  CostSnapshot as EngineCostSnapshot,
  HostBanner as EngineHostBanner,
} from 'varangian-cost-engine';

// Compile-time check (task requirement): engine types vs our contract types.
// Direct assignability differences are captured below (no casts used to hide them).
type HostBannerDiff = Exclude<keyof HostBanner, keyof EngineHostBanner>;
type PricingMetaDiff = Exclude<keyof PricingMeta, keyof EngineHostBanner['pricing_meta']>;
type EnvironmentalDiff = Exclude<keyof EnvironmentalTotals, keyof EngineCostSnapshot['totals']['environmental']>;
type SystemOverheadDiff = Exclude<keyof CostTotals, keyof EngineCostSnapshot['totals']['system_overhead']>;

// These type aliases must remain the literal differences; if engine adds them, update mapping.
export type EngineHostBannerMissing = HostBannerDiff; // "source_label" | "is_placeholder"
export type EnginePricingMetaMissing = PricingMetaDiff; // "source_label" | "is_placeholder" | "io2_provisioned_gib"
export type EngineEnvironmentalMissing = EnvironmentalDiff; // "p_min_w" | "p_max_w"
export type EngineSystemOverheadMissing = SystemOverheadDiff; // "compute_usd_hr" | "memory_usd_hr" | "storage_usd_hr"

export const ENGINE_CONTRACT_DIFFS = {
  hostBannerMissing: ['source_label', 'is_placeholder'] as const,
  pricingMetaMissing: ['source_label', 'is_placeholder', 'io2_provisioned_gib'] as const,
  environmentalMissing: ['p_min_w', 'p_max_w'] as const,
  systemOverheadMissing: ['compute_usd_hr', 'memory_usd_hr', 'storage_usd_hr'] as const,
  activePolicyShape: 'engine uses string|null; contract uses ActivePolicy|null' as const,
} as const;

/**
 * Engine fields that are intentionally filled with 0 in replay mode because the
 * replay/engine contract does not provide them. UI should render these as "n/a"
 * (replay mode only) rather than misleading zeros.
 */
export const MISSING_FROM_ENGINE = [
  'pricing_meta.io2_provisioned_gib',
  'totals.system_overhead.compute_usd_hr',
  'totals.system_overhead.memory_usd_hr',
  'totals.system_overhead.storage_usd_hr',
  'totals.environmental.p_min_w',
  'totals.environmental.p_max_w',
] as const;

function mapActivePolicy(value: string | null): ActivePolicy | null {
  if (value == null) return null;
  // Engine currently emits null; preserve unknown string labels defensively.
  return { action: 'ThrottleCpu', label: value };
}

export function toContractHostBanner(engine: EngineHostBanner): HostBanner {
  return {
    ...engine,
    source_label: 'Engine (replay)',
    is_placeholder: false,
    pricing_meta: {
      ...engine.pricing_meta,
      source_label: 'Engine (replay)',
      is_placeholder: false,
      io2_provisioned_gib: 0,
    },
  };
}

export function toContractCostSnapshot(engine: EngineCostSnapshot): CostSnapshot {
  const sys = engine.totals.system_overhead;
  return {
    ...engine,
    totals: {
      ...engine.totals,
      system_overhead: {
        ...sys,
        compute_usd_hr: 0,
        memory_usd_hr: 0,
        storage_usd_hr: 0,
      },
      environmental: {
        ...engine.totals.environmental,
        p_min_w: 0,
        p_max_w: 0,
      },
    },
    slices: engine.slices.map((s) => ({
      ...s,
      active_policy: mapActivePolicy(s.active_policy),
    })),
  };
}

// Sanity: mapped outputs are assignable to contract.
type AssertAssignable<To, From extends To> = true;
export type HostBannerAssignable = AssertAssignable<HostBanner, ReturnType<typeof toContractHostBanner>>;
export type CostSnapshotAssignable = AssertAssignable<CostSnapshot, ReturnType<typeof toContractCostSnapshot>>;
