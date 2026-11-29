# powalert-wx

Collect-only archive of North America ensemble weather. It runs on Colin's Mac Mini under launchd, writes to object storage, and is not part of the Render Node app.

Render's test script is `node --test tests/*.test.js`. That glob does not enter this directory. The Node build installs `package.json` at the repo root and does not install this Python project.

This tree can move to its own repo later. Nothing here imports the Node app.

## Read these

- [PLAN.md](PLAN.md) — architecture, data flow, failure modes, storage cost
- [SETUP-MAC-MINI.md](SETUP-MAC-MINI.md) — what to do on the Mini, including disk size
- [BENCHMARK.md](BENCHMARK.md) — measured and estimated bytes, time, and RAM
- [follow-on/MERN-HEALTH-CHECK.md](follow-on/MERN-HEALTH-CHECK.md) — the missed-day check Render would run. Not wired up.

## Layout

`src/powalert_wx` is the package. `launchd/com.powalert.wx.plist` is the template. `bin/run-due.sh` loads `~/.config/powalert-wx/env` and refuses to run unless that file is mode 600 or 400.

## Tests

```bash
cd workers/powalert-wx
python3 -m venv .venv
.venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest
```

Unit tests do not download GRIB. A real cycle is `python -m powalert_wx run`.
