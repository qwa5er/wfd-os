# WFD-OS — Wildfire Drone Operating System

> **NASA SBIR FY2025 · Solicitation 86** — Nontraditional Aviation Operations for Wildfire Response
>
> A self-contained, browser-based wildfire drone command platform integrating real-time NASA FIRMS satellite data, GPS-denied quantum-inertial navigation, voxel-based fire spread simulation, reinforcement-learning fire suppression, and a 3D rotatable Earth globe — in a single HTML file with zero dependencies.

![NASA SBIR FY25](https://img.shields.io/badge/NASA-SBIR%20FY2025-0B3D91)
![Status](https://img.shields.io/badge/status-hackathon%20demo-ff6b1a)
![License](https://img.shields.io/badge/license-MIT-5be3b1)

---

## What this is

WFD-OS is a single-file demo platform that maps directly onto the seven gaps NASA flagged in Solicitation 86 of the FY2025 SBIR program. It runs in any modern browser by double-clicking `index.html`. No install, no build step, no server.

**Why one file:** the target audience is NASA evaluators and SBIR judges. A 60-second demo from a USB stick beats a 30-minute toolchain.

## What's inside

| Layer | What it does | Real or simulated? |
|---|---|---|
| **L0** Fire-state classifier | 5-state voxel model (UNBURNT / HEATING / BURNING / EXTINGUISHED / BURNT) with 100°C and 280°C thresholds | Real classifier, synthetic terrain |
| **L1** Sensor stack | Thermal (σ=5K), lidar, IMU, magnetometer | Synthetic with realistic noise |
| **L2** Sensor fusion | α=0.85 EMA filter | Real |
| **L3** Voxel world | 60×60×5 grid · 250m cells | Real CA over synthetic fuel |
| **L4** Fire spread | Cellular automaton · spread coef 28 · wind bias 0.6 · fuel decay 0.012/tick | Real algorithm |
| **L5** Q-Nav | Cold-atom dead reckoning + magnetic-anomaly map matching (SandboxAQ AQNav model) | Real drift physics, synthetic mag map |
| **L6** RL agent | Tabular Q-learning · α=0.05 γ=0.95 ε=0.30 · 8-action space | Real, learns live in browser |
| **L7** PID control | Adaptive Kp/Kd as a function of wind + payload mass | Real |
| **L8** Payload | Water (-180°C, -0.35 fuel) · Retardant (-120°C, -0.55 fuel) · radius 2 cells | Real |
| **L9** Swarm | 4 drones (3 plan-based mappers/recon + 1 RL-auto) | Real |
| **L10** Visualization | Three.js 3D Earth globe + 2D tactical canvas + telemetry HUD | Real |
| **NASA FIRMS** | Live VIIRS NOAA-20 / NOAA-21 / S-NPP and MODIS hotspot ingest | **Real NASA data** via FIRMS API |

## Quick start

```bash
git clone https://github.com/<your-username>/wfd-os.git
cd wfd-os
# That's it. Open index.html in any browser.
open index.html       # macOS
xdg-open index.html   # Linux
start index.html      # Windows
```

Or just double-click `index.html`.

### Demo flow (no clicks needed)

1. Boot screen plays for ~3 seconds (10 init lines).
2. FIRMS auto-connects with the embedded demo MAP_KEY → pulls live hotspots from VIIRS+MODIS.
3. Boot screen leaves, Earth globe appears centered on western Nebraska.
4. Drag the globe to rotate. Scroll to zoom. Press **PLAY** to run the sim.

### Key interactions

| Control | What it does |
|---|---|
| Drag globe | Rotate Earth |
| Scroll | Zoom (1.15× to 8× Earth radius) |
| **🌐 GLOBE / 🗺️ TAC** | Toggle between 3D global view and 2D tactical view |
| **HOME** button | Fly camera to Morrill Fire site |
| **PLAY** + speed buttons | Run sim (1× / 60× / 300× / 900× real time) |
| Click a drone | Open inspector |
| **NEW PLAN** + click points | Draft a new mission; right-click to finish |
| **COMPARE** | Pareto scorecard between two plans + NASA SBIR gap mapping |
| **GPS-DENIED DRILL** | Force all drones into Q-Nav mode (purple halos) |
| **FIRMS REFRESH** | Re-pull live hotspot data |

## NASA SBIR Solicitation 86 alignment

The Compare modal renders this block live, but here's the static map:

| Solicitation gap | WFD-OS solution |
|---|---|
| GPS-degraded navigation | L5 Q-Nav · cold-atom dead reckoning + mag-anomaly correction |
| Night operations | Autonomous RL agent (no human-in-loop required) |
| Persistent monitoring | 24/7 patrol loop · RL maintains coverage policy |
| Automated precision drops | L7 PID with wind+payload adaptive gains |
| Common operating picture | This UI · 5-state voxel grid · shareable across IC roles |
| Multi-mission planning | Plan compare · 5-metric Pareto scorecard |
| UTM extension | Plan-bus · waypoint submission + drift-aware tracking |
| Real-time satellite ingest | NASA FIRMS API · VIIRS + MODIS · live overlay |

## Repository structure

```
wfd-os/
├── index.html                          ← The demo (double-click to run)
├── src/
│   ├── wfd_os.shell.html               ← HTML/CSS shell (pre-injection)
│   └── engine.js                       ← Simulation engine + globe module
├── docs/
│   ├── NASA_Nontraditional_Aviation_Operations_for_Wildfire_Response__1_.pdf
│   ├── WFD_OS_Hackathon_Template.docx  ← 12-layer engineering reference
│   ├── Building_Prompts__1_.pdf        ← AQNav reference + advanced PID
│   ├── st0.pdf                         ← Stage 0 React/Cesium spec (alt build)
│   └── wildfire-ops_v2_original.html   ← Original Canvas 2D shell
├── assets/
│   └── wfd_unified_architecture.svg    ← Three-layer architecture diagram
├── build.sh                            ← Re-merges shell + engine into index.html
├── LICENSE
└── README.md
```

## Building from source

If you edit `src/wfd_os.shell.html` or `src/engine.js`, regenerate the single-file demo:

```bash
./build.sh
```

This replaces the placeholder marker in the shell with the full engine and writes `index.html`.

## NASA FIRMS MAP_KEY

The demo ships with a working MAP_KEY embedded for hackathon judges. For sustained use, get your own free key (5000 transactions per 10 minutes) from:

https://firms.modaps.eosdis.nasa.gov/api/map_key/

Replace the value in `src/wfd_os.shell.html`:

```html
<input type="text" id="firms-key" value="YOUR_KEY_HERE" ...>
```

Re-run `./build.sh`.

## Architecture

```
┌────────────────────────────────────────────────────────────┐
│  WFD-OS (single HTML file)                                 │
│                                                            │
│  ┌──────────────┬─────────────────────┬─────────────────┐  │
│  │  Left Panel  │     3D Earth Globe  │   Right Panel   │  │
│  │  · Drones    │     (Three.js)      │   · Inspector   │  │
│  │  · Telemetry │  ┌───────────────┐  │   · RL chart    │  │
│  │  · Layers    │  │   Voxel Sim   │  │   · State chart │  │
│  │  · Q-Nav     │  │   (Tac mode)  │  │   · SBIR gaps   │  │
│  └──────────────┴──┴───────────────┘──┴─────────────────┘  │
│              ┌────── 12hr Timeline ──────┐                 │
│              └────────────────────────────┘                │
│                                                            │
│  Engine: voxel CA · sensor fusion · Q-Nav · PID · Q-learn  │
│  Data:   NASA FIRMS API (VIIRS NOAA-20/21/SNPP + MODIS)    │
└────────────────────────────────────────────────────────────┘
```

See `assets/wfd_unified_architecture.svg` for the full three-layer diagram.

## What's mocked vs. real

**Real:**
- NASA FIRMS hotspot data (VIIRS + MODIS via FIRMS API)
- Cellular-automaton fire spread with Anderson-13 fuel-class proxy
- 5-state classifier with template-spec thresholds
- Q-Nav drift physics (cold-atom IMU bias model)
- Q-learning agent (state encoding, reward, learning, Q-table updates)
- PID controller (adaptive gains)
- Three.js 3D Earth rendering

**Synthetic (intentionally):**
- Terrain elevation field (procedural noise)
- Wind field (time-varying with synthetic turbulence)
- Magnetic anomaly map (spatially structured, synthetic)
- Morrill Fire ignition (seeded synthetic fire for replay determinism)

This split is deliberate: real NASA data and real algorithms, with synthetic environment so the demo runs anywhere without server-side data infrastructure.

## Tech stack

- **Vanilla JavaScript** — no frameworks, no build chain
- **Three.js r128** (loaded from cdnjs) — 3D globe rendering
- **Canvas 2D** — tactical view, timeline, mini-charts
- **NASA FIRMS API** — real-time satellite hotspot CSV
- **corsproxy.io** — fallback if FIRMS CORS blocks direct fetch
- **Single HTML file** — ~138 KB, ~4000 lines, zero install

## References

- NASA SBIR FY2025 Solicitation 86: Nontraditional Aviation Operations for Wildfire Response (`docs/`)
- SandboxAQ AQNav (cold-atom magnetic PNT): https://www.sandboxaq.com/solutions/aqnav
- NASA FIRMS API: https://firms.modaps.eosdis.nasa.gov/api/area/
- Anderson 13 fuel models (USDA Forest Service)
- Yoon & Doh 2022 (LSTM-optimized PID for UAV stabilization)

## License

MIT — see [LICENSE](LICENSE).

## Disclaimer

This is a hackathon demonstrator. The Q-Nav, RL agent, and fire spread implementations are functional but not flight-certified. The synthetic environment is for visualization purposes; real deployment would require NASA WorldWind / Cesium terrain, real fuel maps from LANDFIRE, real wind from HRRR, and real-world airspace integration with FAA UTM.

The NASA FIRMS data is real. The fire is not.
