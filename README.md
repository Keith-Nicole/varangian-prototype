# Project Varangian: VS Code extension prototype (mock data)

Zero-build, zero-dependency FinOps & GreenOps frontend for VS Code. Plain JavaScript, surgical DOM patching, High-DPI `<canvas>` charts, and visibility-gated IPC.

## Run it
1. Open this folder in VS Code.
2. Press **F5** (launch config "Run Varangian Prototype"). A second window opens on `demo/`.
3. Click the shield icon in the Activity Bar for the **FinOps Control Center** sidebar. Telemetry starts automatically.
4. Open the **Varangian Cost Pulse** tab in the bottom Panel (alongside Terminal/Output) for a live horizontal cost timeline and anomaly ticker.
5. Open `demo/example.tf`: lines with `# @varangian <slice>` show live `$/hr` (`$/mo`), CodeLens actions, rich Hover cost breakdowns, and native Problems diagnostics on cost anomalies.
6. Click the Status Bar item or run **Varangian: Open FinOps Studio** for the full 4-tab dashboard (`Cost Overview`, `Live Processes`, `Carbon & Water`, `Remediation & Audit`).
7. Click ⚡ on any slice to remediate (`ThrottleCpu`, `ThrottleMemory`, or `KillCgroup`) and watch live mock spend drop. Try `ssh.service` to see the allowlist reject it.
8. Use the collapsible **Mock Demo** menu (or Command Palette `Varangian Mock: Toggle Cross-AZ Spike` / `Reset Remediations`) during demos.

## The three mocks
| Input | File |
| --- | --- |
| Opening handshake (kept in RAM) | `fixtures/handshake.json` |
| NDJSON telemetry batches (120 lines, looped every 2 s) | `fixtures/telemetry.ndjson` |
| AWS Price List endpoints (index, region index, regional offer) | `fixtures/prices/*.json`, served by `src/prices.js` |

Regenerate with `npm run fixtures`. Headless checks: `npm test` (data layer + anomaly & mock mutation checks) and `npm run test:ui` (all 3 Webviews + per-tick render latency & IPC payload byte metrics).

## Going live
Replace `MockTransport` in `src/transport.js` with an `ssh2` (or future Protobuf) wrapper exposing the same `connect()`, `send()`, `disconnect()` and `'message'` interface (omit `isMock = true` so mock demo controls hide automatically), and swap `mockFetch` in `src/prices.js` for real HTTPS (filtering the regional EC2 offer file).

## Assumptions to confirm
- 9:1 split means 90% of instance price to vCPU, 10% to memory.
- Storage cost = share of provisioned gp3 price by IOPS.
- Monthly projections multiply hourly burn by 730 hours/month.
- Prices, energy constants, and anomaly thresholds (`src/config.js`, `fixtures/prices/ec2.json`) are placeholders.

## Colour guide
| Colour | Meaning |
| --- | --- |
| Blue | CPU (compute) |
| Purple | RSS memory |
| Green | Disk (storage) and carbon |
| Orange | Network TX (network cost) and active cost alerts |
| Yellow | Network RX, cost figures, and the ⚡ remediation icon and buttons |
| Cyan | Water |
| Red | Public internet egress tag, rejections, disconnects, anomaly markers |

AWS service tags use the same hues (EBS green, RDS purple, S3 yellow, CrossAZTransfer orange, PublicInternetEgress red).
