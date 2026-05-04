# Changelog

## 0.1.0 — 2026-05-03

Initial hackathon build.

### Added
- 12-layer simulation engine (L0 through L10 + NASA FIRMS integration)
- 5-state voxel fire-state classifier (UNBURNT, HEATING, BURNING, EXTINGUISHED, BURNT)
- Cellular-automaton fire spread with wind-bias coupling and Anderson-13 fuel-class proxy
- Q-Nav cold-atom dead-reckoning with magnetic-anomaly map matching
- Tabular Q-learning RL agent (8-action space, ε-decay)
- Adaptive PID controller with wind+payload gain scheduling
- Water/retardant payload drop physics
- 4-drone fleet (3 plan-based + 1 RL-auto)
- Three.js 3D rotatable Earth globe with country texture, graticule, atmosphere, stars
- 2D tactical view (toggleable) with terrain, fuel, fire perimeter, drone routes
- 12-hour scrubbable timeline with RL reward overlay and fire acreage curve
- Plan compare modal with 5-metric Pareto scorecard
- NASA SBIR Solicitation 86 gap-coverage mapping in compare modal
- Live NASA FIRMS API integration (VIIRS NOAA-20/21/SNPP + MODIS)
- corsproxy.io CORS fallback chain
- Sample-replay fallback dataset (135 deterministic hotspots)
- GPS-Denied Drill button to demonstrate Q-Nav

### Notes
- Single self-contained HTML file (~132 KB)
- Zero npm dependencies (Three.js r128 loaded from cdnjs)
- Demo MAP_KEY embedded for hackathon judges
- Boot screen auto-connects FIRMS and starts app — no clicks required
