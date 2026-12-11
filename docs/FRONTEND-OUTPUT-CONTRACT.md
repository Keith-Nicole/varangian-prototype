# Project Varangian — Frontend Output Contract (`v1.0`)

**Boundary:** Extension Host (`costEngine.ts`, `pricingStore.ts`, `budgetGuard.ts`, `sshStream.ts`, `focusLogger.ts`) → VS Code Webviews (Sidebar, Bottom Panel, FinOps Studio) & Editor Decorators.  
**Replaces:** Temporary mock `estimator.js` and placeholder AWS rate tables inside `varangian-prototype`.  
**Cross-Checked Against:** `varangian_frontend_data_inventory.csv` (52 items), `WIRE-CONTRACT-v1.0.md`, and `project_varangian_progress_report_2026_11_21.md`.

---

## 1. Required Frontend Modifications (Action Items for Keith & Jayson)

### High Priority (Fixes Bugs, Security Mislabeling, or Thesis Accuracy Gaps)
- [ ] **Fix Row #36 Allowlist vs. Denylist terminology (Critical):** The inventory currently labels `root, ssh.service, sshd.service, varangian.service` as the "Allowlist." In `varangian-daemon` (`remediator.rs`), those are **Protected / Denylisted System Slices**, while **`varangian-workloads.slice`** is the strict **Allowlist**. Update the UI badge/tooltips so only slices with `remediable: true` (inside `varangian-workloads.slice`) enable remediation buttons, and show protected slices as denylisted (`target_protected`).
- [ ] **Switch Process Row Keys to `process_key` (`tgid:start_time_ticks`):** Replace bare `pid` keys in the Live Processes table and 60-tick chart state with `process_key` (e.g., `"4182:984210"`) so Linux PID reuse never corrupts or merges unrelated process rows. Keep `cgroup_id` stored as a **string** (never parse as a JS `number`, which truncates 64-bit inodes above `2^53 - 1`).
- [ ] **Separate Workload Spend vs. System Overhead (`scope: "workload" | "system"`):** Render `totals.workloads_only` as the primary application burn rate and monthly forecast, with `totals.system_overhead` (e.g., `sshd`, `systemd`, `kubelet`) shown separately and rolled into `totals.host_reconciliation`. This prevents Varangian's own SSH telemetry stream from skewing small-instance forecasts while keeping full AWS invoice reconciliation accurate.
- [ ] **Display Pricing Basis & Snapshot Provenance (Row #47 + Free Tier Safeguard):** Show `pricing_meta.pricing_basis` (`"On-Demand List Equivalent"` vs. `"ESR Adjusted"`), `price_snapshot_date`, and `price_snapshot_region` in the FinOps Studio header, plus a subtle footnote for AWS's account-wide 100 GB/month free egress tier so testers on AWS Free Tier or private EDPs do not mistake list pricing for algorithm error.
- [ ] **Render `warnings[]` Array in FinOps Studio / Sidebar:** Surface engine-emitted warnings automatically—specifically **Burstable T-Series Unlimited Mode** (`t3.*`/`t4g.*`), **GPU 9:9:1 SCAD** (`p*`/`g*`), **EBS `io2` 1,000:1 Forced Storage Bloat**, and **Placeholder Identity** when `discovery_mode !== "imdsv2"` (Row #44).
- [ ] **Add Direct vs. Amortized Clarity Alongside Idle Waste (Row #21):** Keep showing `idle_host_usd_hr` side-by-side with `direct_usd_hr` (already great in the prototype), and if an Amortized view is toggled on, label it clearly so a 1% CPU process on a quiet host does not shock developers by displaying 100% of the host's `$0.392/hr` rate.

### Medium Priority (Unlocks Full AWS FinOps & Chapter 4 Data Gathering)
- [ ] **Remove Hardcoded Mock AWS Rates from `estimator.js` (Row #27):** Consume `pricing_meta.unit_rates` emitted by `pricingStore.ts` (all Linux On-Demand EC2 SKUs for `ap-southeast-1` & `us-east-1`, EBS `gp3`/`io2`, EFS, Cross-AZ, PrivateLink, Regional DTO, NAT Gateway stacking, Public IPv4, and S3 API micro-rates).
- [ ] **Wire a "Export FOCUS 1.2 CSV" Button in FinOps Studio:** Trigger `focusLogger.ts` in the Extension Host to save standardized FOCUS 1.2 + CUR 2.0 split-cost session logs (`ChargePeriodStart`, `BilledCost`, `EffectiveCost`, `ChargeCategory`, `SplitCost`, `UnusedCost`) for late-December tester data gathering.
- [ ] **Surface Stream Health & Pending Request Timeouts (Rows #39, #45, #50, #51):** Display `connection.state` (`connected` | `reconnecting` | `disconnected`), `dropped_frames`, `malformed_lines`, and `seq_gaps` in the connection banner, and show `"timeout"` when a remediation request exceeds `5000 ms` without a `RemediationAck`.
- [ ] **Handle Short-Lived Exited Processes (`exited: true`, Row #46):** Keep exited processes visible for one tick (or in an "Exited" badge) so short-lived burst scripts captured by `EXIT_RINGBUF` are not silently dropped from the UI.

### Deferred / Keep Hidden for December MVP (No UI Work Needed Now)
- **Row #13 (Per-connection IP/port & per-device disk drill-down):** Keep hidden for the December MVP; `costEngine.ts` aggregates `storage_io[]` and `network_flows[]` into the exact per-process totals (`disk_*`, `net_*`, `primary_aws_service`) and `service_breakdown[]` the prototype already renders.
- **Row #48 (`KillPid`):** Keep `ThrottleCpu`, `ThrottleMemory`, `ThrottleIo`, and `KillCgroup` as the primary `v1.0` actions (`KillCgroup` prevents fork-bomb escapes); defer `KillPid` unless Session 4 explicitly adds it.

---

## 2. Engine → Frontend Data Contract (`webview.postMessage`)

### A. Initial Host & Pricing Context (`host_banner`)
Sent once on daemon connect (and whenever workspace settings like ESR discount % or OS billing mode change). Covers Inventory Rows **#1–5, #27, #44, #47, #52**.

```json
{
  "schema_version": "1.0",
  "daemon_version": "0.2.0",
  "discovery_mode": "imdsv2",
  "hostname": "varangian-host",
  "instance_id": "i-0varangianlce0001",
  "instance_type": "c5.2xlarge",
  "region": "ap-southeast-1",
  "availability_zone": "ap-southeast-1a",
  "ami_os": "linux",
  "instance_life_cycle": "on-demand",
  "vcpu_count": 8,
  "total_mem_gib": 16,
  "public_ipv4_present": false,
  "nat_routed": true,
  "pricing_meta": {
    "pricing_basis": "On-Demand List Equivalent",
    "esr_discount_pct": 0.0,
    "os_billing_mode": "linux_60s_floor",
    "instance_hourly_rate_usd": 0.392,
    "r_vcpu_usd_hr": 0.04009091,
    "r_mem_gib_usd_hr": 0.00445455,
    "price_snapshot_date": "2026-12-10",
    "price_snapshot_region": "ap-southeast-1",
    "unit_rates": {
      "ebs_gp3_gb_month": 0.08,
      "ebs_io2_gb_month": 0.125,
      "efs_standard_gb_month": 0.3,
      "cross_az_gb": 0.02,
      "privatelink_gb": 0.01,
      "public_egress_gb": 0.12,
      "nat_processing_gb": 0.045,
      "nat_uptime_hr": 0.045,
      "public_ipv4_hr": 0.005,
      "s3_put_per_1k": 0.005,
      "s3_get_per_1k": 0.0004
    }
  }
}
```

### B. Live Interval Update (`cost_snapshot`)
Sent every **1–2 seconds** after `costEngine.ts` + `budgetGuard.ts` process a `TelemetryBatch`. Covers Inventory Rows **#6–12, #14–26, #31, #38–42, #45–46, #51**.

```json
{
  "schema_version": "1.0",
  "type": "cost_snapshot",
  "seq": 42,
  "timestamp_ms": 1796554802000,
  "interval_ms": 2000,
  "connection": {
    "state": "connected",
    "retry_in_ms": null,
    "dropped_frames": 0,
    "malformed_lines": 0,
    "seq_gaps": 0
  },
  "host_metrics": {
    "cpu_util_pct": 14.2,
    "mem_used_bytes": 2147483648,
    "mem_total_bytes": 17179869184,
    "mem_util_pct": 12.5,
    "load_avg_1m": 1.05,
    "load_avg_5m": 0.48
  },
  "totals": {
    "window_seconds": 60,
    "workloads_only": {
      "direct_usd_hr": 0.0412,
      "projected_monthly_usd": 30.08,
      "compute_usd_hr": 0.0398,
      "memory_usd_hr": 0.0003,
      "storage_usd_hr": 0.0004,
      "network_usd_hr": 0.0007
    },
    "system_overhead": {
      "direct_usd_hr": 0.0018,
      "projected_monthly_usd": 1.31,
      "network_usd_hr": 0.0006
    },
    "host_reconciliation": {
      "provisioned_instance_usd_hr": 0.392,
      "public_ipv4_usd_hr": 0.0,
      "nat_uptime_usd_hr": 0.045,
      "idle_host_usd_hr": 0.349,
      "idle_host_pct": 89.03,
      "total_host_usd_hr": 0.4381,
      "projected_monthly_usd": 319.81
    },
    "environmental": {
      "energy_kwh_interval": 2.4e-05,
      "gco2eq_hr": 16.4,
      "water_liters_hr": 0.019,
      "grid_intensity_gco2_kwh": 408.0,
      "pue": 1.15,
      "wue_l_kwh": 0.49,
      "source_label": "Mock / WattTime Placeholder",
      "is_placeholder": true
    }
  },
  "service_breakdown": [
    {
      "aws_service": "AmazonEC2",
      "category": "compute_memory",
      "usd_hr": 0.0401,
      "projected_monthly_usd": 29.27
    },
    {
      "aws_service": "AmazonEBS",
      "category": "storage",
      "usd_hr": 0.0004,
      "projected_monthly_usd": 0.29
    },
    {
      "aws_service": "AmazonElastiCache",
      "category": "network",
      "usd_hr": 0.0007,
      "projected_monthly_usd": 0.51
    }
  ],
  "slices": [
    {
      "cgroup_id": "4294967298",
      "cgroup_path": "/varangian.slice/varangian-workloads.slice/lce-workload-cpu.service",
      "slice_name": "lce-workload-cpu.service",
      "scope": "workload",
      "remediable": true,
      "cpu_pct": 99.2,
      "rss_bytes": 67108864,
      "direct_usd_hr": 0.0412,
      "amortized_usd_hr": 0.392,
      "projected_monthly_usd": 30.08,
      "categories": {
        "compute_usd_hr": 0.0398,
        "memory_usd_hr": 0.0003,
        "storage_usd_hr": 0.0004,
        "network_usd_hr": 0.0007
      },
      "environmental": {
        "gco2eq_hr": 15.8,
        "water_liters_hr": 0.018
      },
      "primary_aws_service": "AmazonEC2",
      "active_policy": null
    }
  ],
  "processes": [
    {
      "process_key": "4182:984210",
      "tgid": 4182,
      "start_time_ticks": 984210,
      "comm": "stress-ng",
      "cgroup_id": "4294967298",
      "cgroup_path": "/varangian.slice/varangian-workloads.slice/lce-workload-cpu.service",
      "scope": "workload",
      "exited": false,
      "cpu_delta_ns": 1985000000,
      "cpu_pct": 99.25,
      "rss_bytes": 67108864,
      "disk_read_bytes": 0,
      "disk_write_bytes": 52428800,
      "disk_iops": 128,
      "net_tx_bytes": 5120000,
      "net_rx_bytes": 64000,
      "primary_aws_service": "AmazonElastiCache",
      "direct_usd_hr": 0.0412,
      "amortized_usd_hr": 0.392,
      "projected_monthly_usd": 30.08,
      "categories": {
        "compute_usd_hr": 0.0398,
        "memory_usd_hr": 0.0003,
        "storage_usd_hr": 0.0004,
        "network_usd_hr": 0.0007
      },
      "environmental": {
        "gco2eq_hr": 15.8,
        "water_liters_hr": 0.018
      }
    }
  ],
  "warnings": [
    {
      "code": "FREE_EGRESS_TIER_NOTE",
      "severity": "info",
      "message": "Marginal egress rates shown; AWS 100 GB/month account-wide free tier is not subtracted per host."
    }
  ]
}
```

### C. Remediation Status & Audit Entry (`remediation_event`)
Sent whenever a user clicks Throttle/Kill (or a budget alert fires) and updated on `RemediationAck` or timeout. Covers Inventory Rows **#32–37, #43, #48–50**.

```json
{
  "id": "rem-001",
  "target_cgroup_path": "/varangian.slice/varangian-workloads.slice/lce-workload-cpu.service",
  "target_tgid": 4182,
  "action": "ThrottleCpu",
  "status": "applied",
  "kernel_file": "cpu.max",
  "applied_value": "50000 100000",
  "latency_ms": 1.8,
  "rejection_reason": null,
  "timeout_ms": 5000
}
```

**Valid `status` values:** `"pending"` | `"applied"` | `"rejected"` | `"timeout"` | `"not_yet_implemented"`.  
**Valid `action` values:** `"ThrottleCpu"` | `"ThrottleMemory"` | `"ThrottleIo"` | `"KillCgroup"`.

---

## 3. Clean Division of Responsibilities (Zero Duplicated Math)

| Layer | Owner | Exact Responsibility |
| :--- | :--- | :--- |
| **Host Daemon (`varangian-daemon`)** | Juno | Raw kernel `/proc` & eBPF deltas + IMDSv2 + local AWS tags via `WIRE-CONTRACT-v1.0.md` (NDJSON) + `cgroups v2` actuator (`varangian-workloads.slice`). |
| **Extension Host (`src/engine/`)** | You | `sshStream.ts`, `pricingStore.ts`, `costEngine.ts` (9:1 SCAD, EBS/EFS, Cross-AZ/NAT/PrivateLink/DTO/S3, ESR, 60s floor), `budgetGuard.ts`, `focusLogger.ts` (FOCUS 1.2 CSV), and GreenOps hook. |
| **Webview UI & Editor Decorators** | Keith & Jayson | Pure presentation & interaction: Sidebar, Bottom Panel, FinOps Studio charts/tables, `@varangian` CodeLens/Hover/Inline notes, confirmation dialogs, and sending UI actions back to the Extension Host. |
