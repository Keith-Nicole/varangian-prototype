# Project Varangian: VS Code extension prototype (mock data)

No build step, no dependencies. Plain JavaScript.

## Run it
1. Open this folder in VS Code.
2. Press **F5** (launch config "Run Varangian Prototype"). A second window opens on `demo/`.
3. Click the shield icon in the Activity Bar. Telemetry starts automatically.
4. Open `demo/example.tf`: lines under `# @varangian <slice>` show live $/hr, gCO₂eq/hr and L/hr inline.
5. Command Palette: **Varangian: Open Telemetry Console** (or click the status bar item).
6. Right-click is not needed: hover a slice in the tree and click the ⚡ icon to remediate. Try `ssh.service` to see the allowlist reject it.
7. **Varangian: Disconnect** shows the disconnected state.

## The three mocks
| Input | File |
| --- | --- |
| Opening handshake (kept in RAM) | `fixtures/handshake.json` |
| NDJSON telemetry batches (120 lines, looped every 2 s) | `fixtures/telemetry.ndjson` |
| AWS Price List endpoints (index, region index, regional offer) | `fixtures/prices/*.json`, served by `src/prices.js` |

Regenerate with `npm run fixtures`. Headless checks: `npm test` (data layer) and `npm run test:ui` (console rendering).

## Going live
Replace `MockTransport` in `src/transport.js` with an `ssh2` wrapper exposing the same `connect()`, `send()`, `disconnect()` and `'message'` interface, and swap `mockFetch` in `src/prices.js` for real HTTPS (filter the large EC2 offer file).

## Assumptions to confirm
- 9:1 split means 90% of instance price to vCPU, 10% to memory.
- Storage cost = share of provisioned gp3 price by IOPS.
- Prices and energy constants (`src/config.js`, `fixtures/prices/ec2.json`) are placeholders.

## Colour guide
| Colour | Meaning |
| --- | --- |
| Blue | CPU (compute) |
| Purple | RSS memory |
| Green | Disk (storage) and carbon |
| Orange | Network TX (network cost) |
| Yellow | Network RX, cost figures, and the ⚡ remediation icon and buttons |
| Cyan | Water |
| Red | Public internet egress tag, rejections, disconnects |

AWS service tags use the same hues (EBS green, RDS purple, S3 yellow, CrossAZTransfer orange, PublicInternetEgress red).

Inline notes beside `# @varangian <slice>` lines: green = live telemetry, yellow = no telemetry for that slice, orange = daemon offline. Each note has a tinted pill and a coloured bar on its line.

The ⚡ icon in the sidebar is yellow (separate light and dark theme variants in `media/zap-*.svg`).
