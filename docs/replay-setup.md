# Replay mode setup

Replay mode needs three repos cloned side by side in one parent folder:

    varangian-static/
      varangian-ext/                  (this repo)
      varangian-daemon/               (Juno)
      varangian-cloud-costing-engine/ (Dwyne)

Steps:
1. In varangian-cloud-costing-engine: npm install, npm run build
2. In varangian-ext: npm install, npm run build
3. Set varangian.dataSource to "replay"

The engine is a temporary file: dependency (package.json). Replace it once the
team agrees how to share the engine.

Built against: daemon commit 9e5a05f, engine commit 847657a.
