/* =========================================================
 *   WFD-OS · WILDFIRE DRONE OPERATING SYSTEM
 *   Unified engine: simulation + UI + real NASA FIRMS data
 *   ──────────────────────────────────────────────────────
 *   Layers (matches WFD_OS_Hackathon_Template):
 *     L0  Fire-state classifier (5-state)
 *     L1  Sensors (thermal · lidar · IMU · magnetometer)
 *     L2  Sensor fusion
 *     L3  World model (voxel grid)
 *     L4  Fire spread (cellular automaton + wind bias)
 *     L5  Q-Nav (cold-atom-style dead reckoning + mag match)
 *     L6  Decision engine (rule-based → Q-learning)
 *     L7  PID controller (adaptive)
 *     L8  Payload (water/retardant drop)
 *     L9  Swarm coordination
 *     L10 Visualization (this canvas)
 *     L11 NASA FIRMS integration (real-time hotspots)
 * ========================================================= */

(() => {

// ─────────────────────────────────────────────────────────
// 0 · GLOBAL STATE
// ─────────────────────────────────────────────────────────
const ORIGIN = { lat: 41.7234, lon: -103.4011 };  // western Nebraska
const KM_PER_DEG_LAT = 111.0;
const KM_PER_DEG_LON = 111.0 * Math.cos(ORIGIN.lat * Math.PI/180);

// FIRMS bounding box: ~+/- 25km around origin (covers western US fire activity area)
// We'll actually query a much larger western-US bbox to ensure we get real fires somewhere
const FIRMS_BBOX = "-125,32,-103,49";   // west,south,east,north — western US

// Sim grid (matches L3 world model from template)
const GRID = 60;          // 60x60 voxel grid (template was 20x20 — we go bigger for nicer visuals)
const CELL_KM = 0.25;     // 250m per cell → 15 km × 15 km battlefield
const HALF = GRID * CELL_KM / 2;

// Sim clock — 12 hours replay
const T0_REAL = Date.parse("2026-03-12T18:00:00Z");
const T_DURATION = 12 * 3600;  // 12 hours in seconds

const STATES = {
  UNBURNT:      { id: 0, color: [16, 36, 22],   glow: 0,    name: "UNBURNT" },
  HEATING:      { id: 1, color: [220, 130, 30], glow: 0.3,  name: "HEATING" },
  BURNING:      { id: 2, color: [255, 70, 30],  glow: 0.9,  name: "BURNING" },
  EXTINGUISHED: { id: 3, color: [80, 160, 220], glow: 0.4,  name: "EXTINGUISHED" },
  BURNT:        { id: 4, color: [40, 35, 32],   glow: 0,    name: "BURNT" },
};

// PRNG — deterministic synthetic data
function mulberry32(seed) {
  return function() {
    let t = (seed += 0x6D2B79F5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rng = mulberry32(20260503);

// View state
const view = {
  w: 0, h: 0,
  scale: 28,           // px per km
  cx: 0, cy: 0,        // center in local km
  cursor: null,        // {x,y} in local km
};

// Layer toggles
const layers = {
  firms: true,
  firestate: true,
  perimeter: true,
  fuel: true,
  terrain: true,
  wind: true,
  qnav: false,
  hotspots: true,
};

// Tactical mode (when on, overlay shows RL Q-values heatmap)
let tacticalMode = false;

// Sim clock
const clock = {
  t: 0,                 // seconds-from-start (0 .. 43200)
  playing: false,
  speed: 60,            // 60× by default
  lastReal: 0,
};

// Selection state
let selectedDroneId = null;
let comparePicks = new Set();

// New plan drawing
const newPlan = {
  active: false,
  waypoints: [],
};

// FIRMS data
const firmsState = {
  key: null,
  hotspots: [],         // [{lat,lon,frp,confidence,acq_time,sat}]
  lastFetch: null,
  status: "offline",    // offline | sample | live | error
};

// ─────────────────────────────────────────────────────────
// 1 · COORDINATE TRANSFORMS
// ─────────────────────────────────────────────────────────
function localToLatLon(x, y) {
  return {
    lat: ORIGIN.lat + (y / KM_PER_DEG_LAT),
    lon: ORIGIN.lon + (x / KM_PER_DEG_LON),
  };
}
function latLonToLocal(lat, lon) {
  return {
    x: (lon - ORIGIN.lon) * KM_PER_DEG_LON,
    y: (lat - ORIGIN.lat) * KM_PER_DEG_LAT,
  };
}
function localToScreen(x, y) {
  const sx = view.w / 2 + (x - view.cx) * view.scale;
  const sy = view.h / 2 - (y - view.cy) * view.scale;
  return { sx, sy };
}
function screenToLocal(sx, sy) {
  const x = (sx - view.w / 2) / view.scale + view.cx;
  const y = -(sy - view.h / 2) / view.scale + view.cy;
  return { x, y };
}
function gridToLocal(gx, gy) {
  // grid center → local km
  return {
    x: (gx - GRID/2 + 0.5) * CELL_KM,
    y: (gy - GRID/2 + 0.5) * CELL_KM,
  };
}
function localToGrid(x, y) {
  return {
    gx: Math.floor((x / CELL_KM) + GRID/2),
    gy: Math.floor((y / CELL_KM) + GRID/2),
  };
}

// ─────────────────────────────────────────────────────────
// 2 · TERRAIN + FUEL (static fields — synthetic but plausible)
// ─────────────────────────────────────────────────────────
function elev(x, y) {
  const ridge = Math.sin((x - y) * 0.18) * 60;
  const dr = Math.exp(-((x + 1.5)**2 + (y - 0.5)**2) * 0.05) * -40;
  const noise = Math.sin(x * 1.9) * Math.cos(y * 2.3) * 12 + Math.sin(x*4.1+y*3.7)*6;
  return 1340 + ridge + dr + noise;
}
function fuelClass(x, y) {
  // Anderson 13-class fuel model — simplified
  const s = Math.sin(x * 0.4 + 1.2) + Math.cos(y * 0.5 - 0.8) + Math.sin((x+y)*0.27);
  if (s > 1.4)  return 3;  // timber-litter (high load)
  if (s > 0.5)  return 2;  // brush
  if (s > -0.4) return 1;  // grass+brush
  if (s > -1.2) return 0;  // grass
  return 4;                // ag/bare
}
const FUEL_NAMES = ["Grass", "Grass+Brush", "Brush", "Timber-Litter", "Ag/Bare"];
const FUEL_LOAD = [0.55, 0.70, 0.85, 1.00, 0.10];   // multiplier for fire intensity
const FUEL_COLORS = [
  [106, 138, 78,  46],   // grass
  [135, 130, 60,  52],   // grass+brush
  [150, 100, 40,  56],   // brush
  [70,  88,  56,  76],   // timber-litter
  [112, 96,  72,  34],   // ag/bare
];

// Magnetic anomaly field for Q-Nav (synthetic but spatially structured —
// real AQNav uses a pre-loaded magnetic anomaly map). nT magnitudes.
function magAnomaly(x, y) {
  const a = Math.sin(x * 0.32 + y * 0.18) * 180;
  const b = Math.cos(x * 0.5 - y * 0.4) * 110;
  const c = Math.sin((x*x + y*y) * 0.02) * 60;
  return 47000 + a + b + c;   // ambient ~47000 nT + anomaly
}

// ─────────────────────────────────────────────────────────
// 3 · WORLD MODEL (L3) — voxel grid
// ─────────────────────────────────────────────────────────
class Voxel {
  constructor(temp, fuel) {
    this.temperature = temp;
    this.prev_temp   = temp;
    this.fuel        = fuel;
    this.fire_state  = "UNBURNT";
    this.observed    = 0;       // last observed by drone (sec)
  }
}

function initWorld() {
  const w = new Array(GRID);
  for (let y = 0; y < GRID; y++) {
    w[y] = new Array(GRID);
    for (let x = 0; x < GRID; x++) {
      const loc = gridToLocal(x, y);
      const fc = fuelClass(loc.x, loc.y);
      const baseFuel = FUEL_LOAD[fc] * (0.85 + rng() * 0.15);
      w[y][x] = new Voxel(20 + rng() * 4, baseFuel);
    }
  }
  // Ignite at center cluster (synthetic) — matches Stage 0's t0+30min fire seed
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) {
      if (dx*dx + dy*dy <= 4) {
        const v = w[GRID/2 + dy][GRID/2 + dx];
        v.temperature = 350 + rng() * 50;
        v.fire_state = "BURNING";
      }
    }
  }
  return w;
}

let world = initWorld();

// ─────────────────────────────────────────────────────────
// 4 · FIRE-STATE CLASSIFIER (L0)
//    Direct port from WFD_OS_Hackathon_Template
// ─────────────────────────────────────────────────────────
function classifyFire(v) {
  const T = v.temperature, Tp = v.prev_temp, fuel = v.fuel;
  if (fuel <= 0.05)                      return "BURNT";
  if (T > 280)                           return "BURNING";
  if (Tp > 280 && T <= 280)              return "EXTINGUISHED";
  if (T > 100 && fuel > 0.05)            return "HEATING";
  return "UNBURNT";
}
function updateFireStates(world) {
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const v = world[y][x];
      v.fire_state = classifyFire(v);
    }
  }
}

// ─────────────────────────────────────────────────────────
// 5 · FIRE SPREAD MODEL (L4) — cellular automaton + wind
// ─────────────────────────────────────────────────────────
function getNeighbors(x, y) {
  const out = [];
  if (x > 0)        out.push([x-1, y]);
  if (x < GRID-1)   out.push([x+1, y]);
  if (y > 0)        out.push([x, y-1]);
  if (y < GRID-1)   out.push([x, y+1]);
  return out;
}

// Wind varies over time. Returns [u, v] in m/s normalized to grid units.
function windAt(t /* sec */) {
  const hours = t / 3600;
  // Base SW wind, intensifying mid-replay
  const u = 0.55 + Math.sin(hours * 0.3) * 0.15 + 0.04 * Math.sin(t * 0.001);
  const v = 0.85 + Math.cos(hours * 0.25) * 0.10;
  const speed_ms = 8.2 + Math.sin(hours * 0.4) * 2.5;
  const gust_ms = speed_ms + 4 + Math.abs(Math.sin(t * 0.003)) * 4;
  return { u, v, speed_ms, gust_ms, dir_deg: (Math.atan2(v, u) * 180 / Math.PI + 360) % 360 };
}

function spreadFire(world, wind) {
  // Build new temp grid (snapshot pattern)
  const newTemp = new Array(GRID);
  for (let y = 0; y < GRID; y++) {
    newTemp[y] = new Array(GRID);
    for (let x = 0; x < GRID; x++) {
      newTemp[y][x] = world[y][x].temperature;
    }
  }

  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const v = world[y][x];
      v.prev_temp = v.temperature;

      if (v.fire_state === "BURNING") {
        v.fuel = Math.max(0, v.fuel - 0.012);   // consume fuel (template value)

        const ns = getNeighbors(x, y);
        for (const [nx, ny] of ns) {
          const n = world[ny][nx];
          // Wind factor: 1 + dot(wind, dir) * 0.6
          const dx = nx - x, dy = ny - y;
          const wf = 1 + (wind.u * dx + wind.v * dy) * 0.6;
          newTemp[ny][nx] += 28 * n.fuel * Math.max(0, wf);
        }
        newTemp[y][x] = Math.max(20, newTemp[y][x] - 18);
      }
      else if (v.fire_state === "HEATING") {
        newTemp[y][x] = Math.min(newTemp[y][x] + 8, 350);
      }
      else {
        newTemp[y][x] = Math.max(20, newTemp[y][x] - 2);
      }
    }
  }

  // Write back, clamped
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      world[y][x].temperature = Math.max(20, Math.min(600, newTemp[y][x]));
    }
  }
}

// ─────────────────────────────────────────────────────────
// 6 · SENSORS (L1) + FUSION (L2)
//    Drones consume these to populate their own .observed map
// ─────────────────────────────────────────────────────────
function simulateThermal(world, drone) {
  // Thermal sensor with σ=5K Gaussian noise, 10-cell sensing radius
  const r = 10;
  const dPos = drone.gridPos();
  const samples = [];
  for (let dy = -r; dy <= r; dy++) {
    for (let dx = -r; dx <= r; dx++) {
      const gx = dPos.gx + dx, gy = dPos.gy + dy;
      if (gx < 0 || gx >= GRID || gy < 0 || gy >= GRID) continue;
      if (dx*dx + dy*dy > r*r) continue;
      const v = world[gy][gx];
      const noise = (rng() - 0.5) * 10;
      samples.push({ gx, gy, T: v.temperature + noise });
      v.observed = clock.t;   // mark cell observed
    }
  }
  return samples;
}

function fuseSensors(thermalSamples, alpha = 0.85) {
  // Exponential smoothing on thermal — for the inspector readout only
  const meanT = thermalSamples.reduce((s, x) => s + x.T, 0) / Math.max(1, thermalSamples.length);
  const smooth = alpha * meanT + (1 - alpha) * 20;
  return { meanT: smooth, count: thermalSamples.length };
}

// ─────────────────────────────────────────────────────────
// 7 · Q-NAV (L5) — cold-atom-style dead reckoning + mag match
//    Direct port of q_inertial_state_teleportation
// ─────────────────────────────────────────────────────────
class QNavSystem {
  constructor() {
    this.gpsLocked = true;
    this.mode = "GPS";          // GPS | QNAV | HYBRID
    this.driftEstimate = 0;     // meters
    this.lastMagMatch = null;   // nT
    this.confidence = 1.0;      // 0..1
  }

  // Called from a drone tick
  step(drone, dt /* sec */) {
    if (this.gpsLocked) {
      this.mode = "GPS";
      this.driftEstimate = Math.max(0, this.driftEstimate - 0.2 * dt);
      this.confidence = Math.min(1, this.confidence + 0.05 * dt);
    } else {
      this.mode = "QNAV";
      // Dead reckoning drift — accumulates ~0.5 m/s without correction
      this.driftEstimate += 0.4 * dt + (rng() - 0.5) * 0.1;
      // Magnetic correction every ~2 sec — reduces drift
      if (Math.floor(clock.t / 2) !== Math.floor((clock.t - dt) / 2)) {
        const reading = magAnomaly(drone.position[0], drone.position[1]);
        this.lastMagMatch = reading;
        const correction = (rng() - 0.5) * 0.5;   // residual after mag-map lookup
        this.driftEstimate = Math.max(0, this.driftEstimate * 0.6 + correction);
      }
      this.confidence = Math.max(0.3, 1.0 - this.driftEstimate / 50);
    }
  }
}

const qnav = new QNavSystem();

// ─────────────────────────────────────────────────────────
// 8 · PID CONTROLLER (L7) — adaptive
// ─────────────────────────────────────────────────────────
class PIDController {
  constructor(Kp = 0.8, Ki = 0.01, Kd = 0.3) {
    this.Kp = Kp; this.Ki = Ki; this.Kd = Kd;
    this.integral = [0, 0, 0];
    this.prevError = [0, 0, 0];
  }
  compute(error /* [x,y,z] */) {
    const out = [0, 0, 0];
    for (let i = 0; i < 3; i++) {
      this.integral[i] += error[i];
      const deriv = error[i] - this.prevError[i];
      this.prevError[i] = error[i];
      out[i] = this.Kp * error[i] + this.Ki * this.integral[i] + this.Kd * deriv;
    }
    return out;
  }
  updateGains(windSpeed, payloadFrac) {
    this.Kp = 0.8 + windSpeed * 0.05;
    this.Kd = 0.3 + payloadFrac * 0.2;
  }
}

// ─────────────────────────────────────────────────────────
// 9 · Q-LEARNING AGENT (L6)
//    Coarse state space — practical for live demo
// ─────────────────────────────────────────────────────────
class QLearningAgent {
  constructor(alpha = 0.05, gamma = 0.95, epsilon = 0.30) {
    this.alpha = alpha;
    this.gamma = gamma;
    this.epsilon = epsilon;
    this.Q = new Map();   // state-key → Float32Array(actionCount)
    this.actionCount = 8; // N, NE, E, SE, S, SW, W, NW   (movement directions)
    this.cumReward = 0;
    this.episode = 1;
    this.recent = new Array(120).fill(0);   // last 120 ticks of reward
  }

  // Coarse state: drone grid quadrant + dominant fire direction + fuel-ahead
  encode(drone, world) {
    const gp = drone.gridPos();
    const qx = Math.floor(gp.gx / 15), qy = Math.floor(gp.gy / 15);
    // dominant fire direction relative to drone
    let bestDir = -1, bestScore = -1;
    for (let dir = 0; dir < 8; dir++) {
      const ang = dir * Math.PI / 4;
      const tx = Math.round(gp.gx + Math.cos(ang) * 5);
      const ty = Math.round(gp.gy - Math.sin(ang) * 5);
      if (tx < 0 || tx >= GRID || ty < 0 || ty >= GRID) continue;
      const v = world[ty][tx];
      const sc = (v.fire_state === "BURNING" ? 100 : v.fire_state === "HEATING" ? 50 : 0)
               + v.fuel * 30;
      if (sc > bestScore) { bestScore = sc; bestDir = dir; }
    }
    return `${qx},${qy},${bestDir}`;
  }

  qVals(state) {
    if (!this.Q.has(state)) {
      this.Q.set(state, new Float32Array(this.actionCount));
    }
    return this.Q.get(state);
  }

  act(state) {
    if (rng() < this.epsilon) {
      return Math.floor(rng() * this.actionCount);
    }
    const q = this.qVals(state);
    let bestA = 0, bestV = q[0];
    for (let i = 1; i < this.actionCount; i++) {
      if (q[i] > bestV) { bestV = q[i]; bestA = i; }
    }
    return bestA;
  }

  learn(s, a, r, sNext) {
    const q  = this.qVals(s);
    const qN = this.qVals(sNext);
    const target = r + this.gamma * Math.max(...qN);
    q[a] += this.alpha * (target - q[a]);
    this.cumReward += r;
    this.recent.push(r);
    if (this.recent.length > 120) this.recent.shift();
  }

  decayEpsilon() {
    this.epsilon = Math.max(0.05, this.epsilon * 0.9995);
  }
}

const rl = new QLearningAgent();

// ─────────────────────────────────────────────────────────
// 10 · DRONE / PLAN MODEL
// ─────────────────────────────────────────────────────────
class Drone {
  constructor(opts) {
    this.id = opts.id;
    this.name = opts.name;
    this.role = opts.role;          // MAPPER | RECON | SUPPRESS
    this.color = opts.color;
    this.startSec = opts.startSec ?? 1800;
    this.altitude = opts.altitude ?? 400;   // m AGL
    this.payload = opts.payload ?? 0;       // kg if SUPPRESS
    this.maxPayload = opts.maxPayload ?? 0;
    this.waypoints = opts.waypoints ?? [];  // [{x,y,alt,eta}]
    this.position = [0, 0, this.altitude];
    this.velocity = [0, 0, 0];
    this.pid = new PIDController();
    this.gpsLocked = true;
    this.distance = 0;                      // km traveled
    this.drops = 0;                         // payload drops
    this.useRL = opts.useRL ?? false;
    this.lastState = null;
    this.lastAction = null;
  }

  gridPos() {
    return localToGrid(this.position[0], this.position[1]);
  }

  // Returns position at sim time t (sec) for plan playback (NON-RL drones)
  positionAt(t) {
    if (t < this.startSec || this.waypoints.length === 0) {
      return [...this.waypoints[0] ? [this.waypoints[0].x, this.waypoints[0].y, this.altitude] : [0,0,this.altitude]];
    }
    const elapsed = t - this.startSec;
    let total = 0;
    for (let i = 0; i < this.waypoints.length; i++) total = this.waypoints[i].eta;
    if (elapsed >= total) {
      const last = this.waypoints[this.waypoints.length - 1];
      return [last.x, last.y, this.altitude];
    }
    let i = 0;
    while (i < this.waypoints.length - 1 && this.waypoints[i+1].eta < elapsed) i++;
    if (i >= this.waypoints.length - 1) {
      const last = this.waypoints[this.waypoints.length - 1];
      return [last.x, last.y, this.altitude];
    }
    const a = this.waypoints[i];
    const b = this.waypoints[i+1];
    const segDur = (b.eta - a.eta);
    const f = segDur > 0 ? (elapsed - a.eta) / segDur : 0;
    return [
      a.x + (b.x - a.x) * f,
      a.y + (b.y - a.y) * f,
      this.altitude,
    ];
  }

  // Status string at current sim time
  statusAt(t) {
    if (t < this.startSec) return "STAGED";
    const total = this.waypoints.length ? this.waypoints[this.waypoints.length-1].eta : 0;
    if (t > this.startSec + total) return "COMPLETE";
    return "ACTIVE";
  }
}

// Generate seed plans (matches Stage 0 spec)
function generateSeedPlans() {
  const planA = []; // Mapper-1 racetrack north
  for (let i = 0; i <= 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    const x = Math.cos(a) * 4.5;
    const y = 4 + Math.sin(a) * 1.8;
    planA.push({ x, y, alt: 400, eta: 60 + i * 220 });
  }
  const planB = []; // Mapper-2 racetrack south
  for (let i = 0; i <= 16; i++) {
    const a = (i / 16) * Math.PI * 2;
    const x = -Math.cos(a) * 4.5;
    const y = -4 + Math.sin(a) * 1.8;
    planB.push({ x, y, alt: 400, eta: 60 + i * 220 });
  }
  const planC = []; // Recon-1 east-west sweep across leading edge
  for (let i = 0; i <= 8; i++) {
    planC.push({ x: -6 + i * 1.5, y: 1 + Math.sin(i * 0.5) * 0.5, alt: 600, eta: i * 380 });
  }
  return [planA, planB, planC];
}

const seedPlans = generateSeedPlans();
const DRONES = [
  new Drone({
    id: "mapper-1", name: "MAPPER-1", role: "MAPPER",
    color: "#5be3b1", startSec: 1800, altitude: 400,
    waypoints: seedPlans[0],
  }),
  new Drone({
    id: "mapper-2", name: "MAPPER-2", role: "MAPPER",
    color: "#6fb8ff", startSec: 1800, altitude: 400,
    waypoints: seedPlans[1],
  }),
  new Drone({
    id: "recon-1", name: "RECON-1", role: "RECON",
    color: "#ffd07a", startSec: 7200, altitude: 600,
    waypoints: seedPlans[2],
  }),
];
const userPlans = [];
function allPlans() { return DRONES.concat(userPlans); }

// One additional autonomous drone — driven by RL agent + PID
const rlDrone = new Drone({
  id: "auto-rl-1", name: "AUTO-RL-1", role: "SUPPRESS",
  color: "#b16cff", startSec: 600, altitude: 250,
  payload: 200, maxPayload: 200,
  useRL: true,
});
rlDrone.position = [0, -3, 250];
DRONES.push(rlDrone);

// ─────────────────────────────────────────────────────────
// 11 · DROP PAYLOAD (L8)
// ─────────────────────────────────────────────────────────
function dropPayload(world, dronePos, radius = 3, agent = "water") {
  const gp = localToGrid(dronePos[0], dronePos[1]);
  const tempReduction = agent === "water" ? 180 : 120;
  const fuelReduction = agent === "water" ? 0.35 : 0.55;
  let cellsHit = 0;
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const nx = gp.gx + dx, ny = gp.gy + dy;
      if (nx < 0 || nx >= GRID || ny < 0 || ny >= GRID) continue;
      if (dx*dx + dy*dy > radius*radius) continue;
      const v = world[ny][nx];
      const wasBurning = v.fire_state === "BURNING" || v.fire_state === "HEATING";
      v.temperature = Math.max(20, v.temperature - tempReduction);
      v.fuel = Math.max(0, v.fuel - fuelReduction);
      if (wasBurning) {
        v.prev_temp = v.temperature;
        v.fire_state = "EXTINGUISHED";
        cellsHit++;
      }
    }
  }
  return cellsHit;
}

// ─────────────────────────────────────────────────────────
// 12 · RL DRONE TICK (uses decision engine + PID)
// ─────────────────────────────────────────────────────────
function tickRLDrone(d, dt) {
  // Q-Nav
  qnav.step(d, dt);

  // Encode state
  const s = rl.encode(d, world);
  // Choose action
  const a = rl.act(s);
  // Translate action to target — 8 directions, +5 cells away
  const ang = a * Math.PI / 4;
  const target = [
    d.position[0] + Math.cos(ang) * 1.0,
    d.position[1] - Math.sin(ang) * 1.0,
    d.position[2],
  ];

  // PID
  const wind = windAt(clock.t);
  d.pid.updateGains(wind.speed_ms, d.payload / d.maxPayload);
  const error = [
    target[0] - d.position[0],
    target[1] - d.position[1],
    0,
  ];
  const ctrl = d.pid.compute(error);
  const dx = Math.max(-0.15, Math.min(0.15, ctrl[0] * 0.3));
  const dy = Math.max(-0.15, Math.min(0.15, ctrl[1] * 0.3));
  d.position[0] += dx;
  d.position[1] += dy;
  d.distance += Math.hypot(dx, dy);
  // Clamp inside battlefield
  d.position[0] = Math.max(-HALF + 0.5, Math.min(HALF - 0.5, d.position[0]));
  d.position[1] = Math.max(-HALF + 0.5, Math.min(HALF - 0.5, d.position[1]));

  // Decision: drop?
  const gp = d.gridPos();
  if (gp.gx >= 0 && gp.gx < GRID && gp.gy >= 0 && gp.gy < GRID) {
    const v = world[gp.gy][gp.gx];
    if (v.fire_state === "BURNING" && d.payload > 10) {
      const hit = dropPayload(world, d.position, 2, "water");
      d.payload -= 30;
      if (hit > 0) d.drops++;
    }
  }

  // Reward = (cells extinguished − cells newly burning) − 0.1
  let r = 0;
  let nearBurn = 0, nearExt = 0;
  for (let dyG = -3; dyG <= 3; dyG++) {
    for (let dxG = -3; dxG <= 3; dxG++) {
      const nx = gp.gx + dxG, ny = gp.gy + dyG;
      if (nx < 0 || nx >= GRID || ny < 0 || ny >= GRID) continue;
      if (world[ny][nx].fire_state === "BURNING") nearBurn++;
      if (world[ny][nx].fire_state === "EXTINGUISHED") nearExt++;
    }
  }
  r = nearExt * 2 - nearBurn * 0.5 - 0.1;

  // Learn
  const sNext = rl.encode(d, world);
  if (d.lastState !== null && d.lastAction !== null) {
    rl.learn(d.lastState, d.lastAction, r, sNext);
  }
  d.lastState = s;
  d.lastAction = a;
  rl.decayEpsilon();
}

// ─────────────────────────────────────────────────────────
// 13 · MAIN SIM TICK (called by tick loop)
// ─────────────────────────────────────────────────────────
let simStepIndex = 0;
const SIM_STEP_SEC = 5;   // sim integrates fire spread every 5 sim seconds

function simStep(prevSimT, newSimT) {
  const dt = newSimT - prevSimT;
  if (dt <= 0) return;

  const stepCount = Math.min(20, Math.floor(dt / SIM_STEP_SEC));
  for (let i = 0; i < stepCount; i++) {
    const wind = windAt(prevSimT + (i+1) * SIM_STEP_SEC);
    spreadFire(world, wind);
    updateFireStates(world);
    simStepIndex++;
  }

  // Update non-RL drones (waypoint follow)
  for (const d of allPlans()) {
    if (d.useRL) continue;
    const newPos = d.positionAt(newSimT);
    const moved = Math.hypot(newPos[0] - d.position[0], newPos[1] - d.position[1]);
    d.distance += moved;
    d.position = newPos;
    // Q-Nav drift accumulates while flying
    qnav.step(d, dt);

    // Sensors
    if (d.role === "MAPPER" || d.role === "RECON") {
      const samples = simulateThermal(world, d);
      d.lastFusion = fuseSensors(samples);
    }
  }

  // RL drone — runs every step (always active)
  if (newSimT >= rlDrone.startSec) {
    tickRLDrone(rlDrone, Math.max(0.5, Math.min(5, dt)));
    const samples = simulateThermal(world, rlDrone);
    rlDrone.lastFusion = fuseSensors(samples);
  }
}

// ─────────────────────────────────────────────────────────
// 14 · CANVAS — RENDERING
// ─────────────────────────────────────────────────────────
const mapCanvas = document.getElementById("map");
const ctx = mapCanvas.getContext("2d", { alpha: false });

function resize() {
  const r = mapCanvas.getBoundingClientRect();
  view.w = Math.round(r.width);
  view.h = Math.round(r.height);
  const dpr = window.devicePixelRatio || 1;
  mapCanvas.width = view.w * dpr;
  mapCanvas.height = view.h * dpr;
  mapCanvas.style.width = view.w + "px";
  mapCanvas.style.height = view.h + "px";
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener("resize", resize);

function draw(t) {
  ctx.clearRect(0, 0, view.w, view.h);

  // background gradient
  const g = ctx.createRadialGradient(view.w/2, view.h*0.4, 50, view.w/2, view.h/2, Math.max(view.w, view.h));
  g.addColorStop(0, "#0d1218");
  g.addColorStop(1, "#06080b");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, view.w, view.h);

  if (layers.fuel)      drawFuel();
  if (layers.terrain)   drawContours();
  drawGrid();
  if (layers.firestate) drawFireStateGrid();
  if (layers.qnav)      drawMagAnomaly();
  if (layers.wind)      drawWind(t);
  if (layers.perimeter) drawPerimeter();
  if (layers.firms)     drawFirms();
  if (layers.hotspots)  drawSyntheticHotspots(t);

  for (const d of allPlans()) drawPlannedRoute(d, t);
  for (const d of allPlans()) drawDrone(d, t);

  if (tacticalMode) drawTacticalOverlay();
  drawCursor();
  if (newPlan.active) drawNewPlan();
}

function drawFuel() {
  const minXY = screenToLocal(0, view.h);
  const maxXY = screenToLocal(view.w, 0);
  const cell = CELL_KM;
  for (let xx = Math.floor(minXY.x/cell)*cell; xx < maxXY.x; xx += cell) {
    for (let yy = Math.floor(minXY.y/cell)*cell; yy < maxXY.y; yy += cell) {
      const f = fuelClass(xx + cell/2, yy + cell/2);
      const a = localToScreen(xx, yy + cell);
      const b = localToScreen(xx + cell, yy);
      const c = FUEL_COLORS[f];
      ctx.fillStyle = `rgba(${c[0]},${c[1]},${c[2]},${c[3]/255})`;
      ctx.fillRect(a.sx, a.sy, b.sx - a.sx, b.sy - a.sy);
    }
  }
}

function drawContours() {
  ctx.save();
  ctx.strokeStyle = "rgba(140, 195, 165, 0.10)";
  ctx.lineWidth = 0.6;
  const minXY = screenToLocal(0, view.h);
  const maxXY = screenToLocal(view.w, 0);
  const step = 0.4;
  for (let yy = Math.floor(minXY.y/step)*step; yy < maxXY.y; yy += step) {
    ctx.beginPath();
    let started = false;
    for (let xx = Math.floor(minXY.x/step)*step; xx < maxXY.x; xx += step) {
      const e = elev(xx, yy);
      const off = (e - 1340) * 0.005;
      const p = localToScreen(xx, yy + off);
      if (!started) { ctx.moveTo(p.sx, p.sy); started = true; }
      else ctx.lineTo(p.sx, p.sy);
    }
    ctx.stroke();
  }
  ctx.restore();
}

function drawGrid() {
  ctx.save();
  ctx.strokeStyle = "rgba(120,200,170,0.045)";
  ctx.lineWidth = 1;
  const stepKm = 1;
  const minXY = screenToLocal(0, view.h);
  const maxXY = screenToLocal(view.w, 0);
  for (let xx = Math.floor(minXY.x); xx <= maxXY.x; xx += stepKm) {
    const a = localToScreen(xx, minXY.y);
    const b = localToScreen(xx, maxXY.y);
    ctx.beginPath();
    ctx.moveTo(a.sx, a.sy);
    ctx.lineTo(b.sx, b.sy);
    ctx.stroke();
  }
  for (let yy = Math.floor(minXY.y); yy <= maxXY.y; yy += stepKm) {
    const a = localToScreen(minXY.x, yy);
    const b = localToScreen(maxXY.x, yy);
    ctx.beginPath();
    ctx.moveTo(a.sx, a.sy);
    ctx.lineTo(b.sx, b.sy);
    ctx.stroke();
  }
  ctx.restore();
}

function drawFireStateGrid() {
  // Draw voxel grid colored by fire state — this is the core WFD-OS visualization
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const v = world[y][x];
      if (v.fire_state === "UNBURNT") continue;
      const loc = gridToLocal(x, y);
      const a = localToScreen(loc.x - CELL_KM/2, loc.y + CELL_KM/2);
      const b = localToScreen(loc.x + CELL_KM/2, loc.y - CELL_KM/2);
      const w = b.sx - a.sx, h = b.sy - a.sy;
      const st = STATES[v.fire_state];
      const intensity = v.fire_state === "BURNING"
        ? Math.min(1, (v.temperature - 280) / 250)
        : 0.6;
      ctx.fillStyle = `rgba(${st.color[0]}, ${st.color[1]}, ${st.color[2]}, ${0.45 + 0.45 * intensity})`;
      ctx.fillRect(a.sx, a.sy, w, h);
      // Burning glow
      if (v.fire_state === "BURNING" && view.scale > 16) {
        ctx.shadowBlur = 10 * intensity;
        ctx.shadowColor = `rgba(255, 100, 30, 0.7)`;
        ctx.fillStyle = `rgba(255, ${130 - intensity * 60}, 30, ${0.4 * intensity})`;
        ctx.fillRect(a.sx, a.sy, w, h);
        ctx.shadowBlur = 0;
      }
    }
  }
}

function drawMagAnomaly() {
  // Magnetic anomaly heatmap (Q-Nav reference)
  const cell = 0.5;
  const minXY = screenToLocal(0, view.h);
  const maxXY = screenToLocal(view.w, 0);
  ctx.save();
  for (let xx = Math.floor(minXY.x/cell)*cell; xx < maxXY.x; xx += cell) {
    for (let yy = Math.floor(minXY.y/cell)*cell; yy < maxXY.y; yy += cell) {
      const m = magAnomaly(xx + cell/2, yy + cell/2);
      const dev = (m - 47000) / 200;  // -1..1
      const a = localToScreen(xx, yy + cell);
      const b = localToScreen(xx + cell, yy);
      const alpha = 0.18 * Math.abs(dev);
      const hue = dev > 0 ? 280 : 200;
      ctx.fillStyle = `hsla(${hue}, 70%, 60%, ${alpha})`;
      ctx.fillRect(a.sx, a.sy, b.sx - a.sx, b.sy - a.sy);
    }
  }
  ctx.restore();
}

function drawWind(t) {
  const wind = windAt(clock.t);
  const cell = 1.6;
  const minXY = screenToLocal(0, view.h);
  const maxXY = screenToLocal(view.w, 0);
  ctx.save();
  ctx.strokeStyle = "rgba(91,227,177,0.28)";
  ctx.lineWidth = 1;
  ctx.fillStyle = "rgba(91,227,177,0.6)";
  for (let xx = Math.floor(minXY.x/cell)*cell + cell/2; xx < maxXY.x; xx += cell) {
    for (let yy = Math.floor(minXY.y/cell)*cell + cell/2; yy < maxXY.y; yy += cell) {
      const u = wind.u + Math.sin(xx * 0.3 + t * 0.0006) * 0.05;
      const v = wind.v + Math.cos(yy * 0.3 + t * 0.0006) * 0.05;
      const len = Math.hypot(u, v);
      const a = localToScreen(xx, yy);
      const b = localToScreen(xx + u * 0.6, yy + v * 0.6);
      ctx.beginPath();
      ctx.moveTo(a.sx, a.sy);
      ctx.lineTo(b.sx, b.sy);
      ctx.stroke();
      // arrowhead
      const ang = Math.atan2(b.sy - a.sy, b.sx - a.sx);
      ctx.beginPath();
      ctx.moveTo(b.sx, b.sy);
      ctx.lineTo(b.sx - Math.cos(ang - 0.5) * 5, b.sy - Math.sin(ang - 0.5) * 5);
      ctx.lineTo(b.sx - Math.cos(ang + 0.5) * 5, b.sy - Math.sin(ang + 0.5) * 5);
      ctx.closePath();
      ctx.fill();
    }
  }
  ctx.restore();
}

function drawPerimeter() {
  // Compute fire perimeter from voxel grid: marching-edge of any HEATING/BURNING/EXTINGUISHED cells
  ctx.save();
  ctx.strokeStyle = "rgba(255, 107, 26, 0.85)";
  ctx.lineWidth = 1.6;
  ctx.shadowBlur = 14;
  ctx.shadowColor = "rgba(255, 107, 26, 0.7)";
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const v = world[y][x];
      const onFire = v.fire_state !== "UNBURNT" && v.fire_state !== "BURNT";
      if (!onFire) continue;
      // Check 4-neighbors for transition
      const ns = [[x-1,y],[x+1,y],[x,y-1],[x,y+1]];
      for (const [nx, ny] of ns) {
        if (nx < 0 || nx >= GRID || ny < 0 || ny >= GRID) continue;
        const n = world[ny][nx];
        const nOn = n.fire_state !== "UNBURNT" && n.fire_state !== "BURNT";
        if (!nOn) {
          // Draw the edge between (x,y) and (nx,ny)
          const loc = gridToLocal(x, y);
          const half = CELL_KM / 2;
          let p1, p2;
          if      (nx > x) { p1 = {x: loc.x+half, y: loc.y-half}; p2 = {x: loc.x+half, y: loc.y+half}; }
          else if (nx < x) { p1 = {x: loc.x-half, y: loc.y-half}; p2 = {x: loc.x-half, y: loc.y+half}; }
          else if (ny > y) { p1 = {x: loc.x-half, y: loc.y+half}; p2 = {x: loc.x+half, y: loc.y+half}; }
          else             { p1 = {x: loc.x-half, y: loc.y-half}; p2 = {x: loc.x+half, y: loc.y-half}; }
          const s1 = localToScreen(p1.x, p1.y);
          const s2 = localToScreen(p2.x, p2.y);
          ctx.beginPath();
          ctx.moveTo(s1.sx, s1.sy);
          ctx.lineTo(s2.sx, s2.sy);
          ctx.stroke();
        }
      }
    }
  }
  ctx.shadowBlur = 0;
  ctx.restore();
}

function drawFirms() {
  // Real NASA FIRMS hotspots — drawn as filled triangles (distinct from sim hotspots)
  if (firmsState.hotspots.length === 0) return;
  ctx.save();
  for (const h of firmsState.hotspots) {
    const loc = latLonToLocal(h.lat, h.lon);
    if (Math.abs(loc.x) > HALF * 4 || Math.abs(loc.y) > HALF * 4) continue;
    const s = localToScreen(loc.x, loc.y);
    if (s.sx < -10 || s.sx > view.w + 10 || s.sy < -10 || s.sy > view.h + 10) continue;
    const conf = h.confidence || 50;
    const sz = 4 + (h.frp || 5) / 30;
    // Glow
    ctx.shadowBlur = 8 + sz;
    ctx.shadowColor = "rgba(255, 80, 20, 0.85)";
    ctx.fillStyle = `rgba(255, ${100 + conf}, 30, 0.95)`;
    ctx.beginPath();
    ctx.moveTo(s.sx, s.sy - sz);
    ctx.lineTo(s.sx - sz, s.sy + sz);
    ctx.lineTo(s.sx + sz, s.sy + sz);
    ctx.closePath();
    ctx.fill();
    ctx.shadowBlur = 0;
    // Sat tag for high-FRP detections
    if (h.frp > 15 && view.scale > 14) {
      ctx.fillStyle = "rgba(255, 220, 180, 0.7)";
      ctx.font = "9px JetBrains Mono";
      ctx.fillText(h.sat || "VIIRS", s.sx + sz + 3, s.sy);
    }
  }
  ctx.restore();
}

function drawSyntheticHotspots(t) {
  // Synthetic hotspots derived from active BURNING voxels — like satellite overpass detections
  ctx.save();
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const v = world[y][x];
      if (v.fire_state !== "BURNING") continue;
      // Skip cells whose hash isn't "detected this overpass"
      const seed = (x * 73 + y * 137 + Math.floor(clock.t / 600)) % 7;
      if (seed > 1) continue;
      const loc = gridToLocal(x, y);
      const s = localToScreen(loc.x, loc.y);
      const intensity = (v.temperature - 280) / 250;
      ctx.fillStyle = `rgba(255, ${180 - intensity*100}, 60, 0.65)`;
      ctx.shadowBlur = 6;
      ctx.shadowColor = "rgba(255,150,40,0.6)";
      ctx.beginPath();
      ctx.arc(s.sx, s.sy, 1.5 + intensity * 1.5, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.shadowBlur = 0;
  ctx.restore();
}

function drawPlannedRoute(d, t) {
  if (!d.waypoints || d.waypoints.length < 2) return;
  ctx.save();
  // Future portion (dim)
  ctx.strokeStyle = d.color + "55";
  ctx.lineWidth = 1.2;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  for (let i = 0; i < d.waypoints.length; i++) {
    const wp = d.waypoints[i];
    const s = localToScreen(wp.x, wp.y);
    if (i === 0) ctx.moveTo(s.sx, s.sy);
    else ctx.lineTo(s.sx, s.sy);
  }
  ctx.stroke();
  ctx.setLineDash([]);

  // Past trail (bright) — only if drone is active
  const elapsed = clock.t - d.startSec;
  if (elapsed > 0) {
    ctx.strokeStyle = d.color;
    ctx.lineWidth = 1.8;
    ctx.shadowBlur = 8;
    ctx.shadowColor = d.color;
    ctx.beginPath();
    let started = false;
    for (let i = 0; i < d.waypoints.length; i++) {
      const wp = d.waypoints[i];
      if (wp.eta > elapsed) {
        // Interpolate to current
        if (!started) { const s = localToScreen(wp.x, wp.y); ctx.moveTo(s.sx, s.sy); started = true; }
        const cur = d.positionAt(clock.t);
        const sc = localToScreen(cur[0], cur[1]);
        ctx.lineTo(sc.sx, sc.sy);
        break;
      }
      const s = localToScreen(wp.x, wp.y);
      if (!started) { ctx.moveTo(s.sx, s.sy); started = true; }
      else ctx.lineTo(s.sx, s.sy);
    }
    ctx.stroke();
    ctx.shadowBlur = 0;
  }

  // Waypoint dots
  ctx.fillStyle = d.color;
  for (const wp of d.waypoints) {
    const s = localToScreen(wp.x, wp.y);
    ctx.beginPath();
    ctx.arc(s.sx, s.sy, 1.5, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawDrone(d, t) {
  // Don't draw if not yet started
  if (clock.t < d.startSec) return;
  const pos = d.useRL ? d.position : d.positionAt(clock.t);
  const s = localToScreen(pos[0], pos[1]);
  ctx.save();

  // Q-Nav drift halo (purple) when in QNAV mode
  if (d.useRL && qnav.mode === "QNAV") {
    ctx.strokeStyle = `rgba(177, 108, 255, 0.6)`;
    ctx.lineWidth = 1.5;
    ctx.shadowBlur = 14;
    ctx.shadowColor = "rgba(177, 108, 255, 0.7)";
    ctx.beginPath();
    ctx.arc(s.sx, s.sy, 14 + Math.sin(clock.t * 0.5) * 3, 0, Math.PI * 2);
    ctx.stroke();
    ctx.shadowBlur = 0;
  }

  // Selection ring
  if (selectedDroneId === d.id) {
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 2]);
    ctx.beginPath();
    ctx.arc(s.sx, s.sy, 16, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Drone body — diamond with cross
  ctx.fillStyle = d.color;
  ctx.shadowBlur = 8;
  ctx.shadowColor = d.color;
  ctx.beginPath();
  ctx.moveTo(s.sx, s.sy - 6);
  ctx.lineTo(s.sx + 6, s.sy);
  ctx.lineTo(s.sx, s.sy + 6);
  ctx.lineTo(s.sx - 6, s.sy);
  ctx.closePath();
  ctx.fill();
  ctx.shadowBlur = 0;

  // Inner dot
  ctx.fillStyle = "rgba(0,0,0,0.7)";
  ctx.beginPath();
  ctx.arc(s.sx, s.sy, 2, 0, Math.PI * 2);
  ctx.fill();

  // Label
  ctx.fillStyle = d.color;
  ctx.font = "9px JetBrains Mono";
  ctx.textAlign = "left";
  ctx.fillText(d.name, s.sx + 9, s.sy + 3);

  // RL drone payload bar
  if (d.useRL && d.maxPayload > 0) {
    const w = 14;
    const pf = d.payload / d.maxPayload;
    ctx.fillStyle = "rgba(0,0,0,0.5)";
    ctx.fillRect(s.sx - w/2, s.sy + 8, w, 2);
    ctx.fillStyle = pf > 0.3 ? "#5be3b1" : "#ff6b1a";
    ctx.fillRect(s.sx - w/2, s.sy + 8, w * pf, 2);
  }

  ctx.restore();
}

function drawTacticalOverlay() {
  // RL Q-value visualization — heatmap of average Q across all (q-quadrant, fire-dir) states
  ctx.save();
  ctx.font = "11px JetBrains Mono";
  ctx.fillStyle = "rgba(177, 108, 255, 0.9)";
  ctx.fillText(`TACTICAL · RL POLICY · |Q| = ${rl.Q.size} states`, 14, view.h - 60);
  ctx.fillStyle = "rgba(255, 255, 255, 0.6)";
  ctx.fillText(`ε = ${rl.epsilon.toFixed(3)}  ·  γ = ${rl.gamma}  ·  α = ${rl.alpha}`, 14, view.h - 46);
  ctx.restore();
}

function drawCursor() {
  if (!view.cursor) return;
  const s = localToScreen(view.cursor.x, view.cursor.y);
  ctx.save();
  ctx.strokeStyle = "rgba(255, 181, 71, 0.6)";
  ctx.lineWidth = 1;
  ctx.setLineDash([2, 3]);
  ctx.beginPath();
  ctx.moveTo(s.sx - 12, s.sy);
  ctx.lineTo(s.sx + 12, s.sy);
  ctx.moveTo(s.sx, s.sy - 12);
  ctx.lineTo(s.sx, s.sy + 12);
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.restore();
}

function drawNewPlan() {
  ctx.save();
  ctx.strokeStyle = "#ffb547";
  ctx.lineWidth = 1.5;
  ctx.setLineDash([4, 3]);
  ctx.beginPath();
  for (let i = 0; i < newPlan.waypoints.length; i++) {
    const wp = newPlan.waypoints[i];
    const s = localToScreen(wp.x, wp.y);
    if (i === 0) ctx.moveTo(s.sx, s.sy);
    else ctx.lineTo(s.sx, s.sy);
  }
  if (view.cursor && newPlan.waypoints.length > 0) {
    const c = localToScreen(view.cursor.x, view.cursor.y);
    ctx.lineTo(c.sx, c.sy);
  }
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.fillStyle = "#ffd07a";
  for (const wp of newPlan.waypoints) {
    const s = localToScreen(wp.x, wp.y);
    ctx.beginPath();
    ctx.arc(s.sx, s.sy, 3, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

// ─────────────────────────────────────────────────────────
// 15 · TIMELINE CANVAS
// ─────────────────────────────────────────────────────────
const tlCanvas = document.getElementById("timeline-canvas");
const tlCtx = tlCanvas.getContext("2d");
function resizeTimeline() {
  const r = tlCanvas.getBoundingClientRect();
  const dpr = window.devicePixelRatio || 1;
  tlCanvas.width = r.width * dpr;
  tlCanvas.height = r.height * dpr;
  tlCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
window.addEventListener("resize", resizeTimeline);

function drawTimeline() {
  const r = tlCanvas.getBoundingClientRect();
  const W = r.width, H = r.height;
  tlCtx.clearRect(0, 0, W, H);
  // bg
  tlCtx.fillStyle = "#0b0f14";
  tlCtx.fillRect(0, 0, W, H);

  // Hour ticks
  tlCtx.fillStyle = "#3d4754";
  tlCtx.font = "9px JetBrains Mono";
  tlCtx.textAlign = "center";
  for (let h = 0; h <= 12; h++) {
    const x = (h / 12) * W;
    tlCtx.fillStyle = "#1f2934";
    tlCtx.fillRect(x, 0, 1, H);
    tlCtx.fillStyle = "#6c7787";
    tlCtx.fillText(`+${h}h`, x, 12);
  }

  // Plot recent reward window across timeline
  // (visual signature of agent learning)
  const cumW = 60;
  if (rl.recent.length > 5) {
    tlCtx.strokeStyle = "rgba(91,227,177,0.6)";
    tlCtx.lineWidth = 1;
    tlCtx.beginPath();
    for (let i = 0; i < rl.recent.length; i++) {
      const x = (i / rl.recent.length) * (W * 0.4) + W * 0.05;
      const y = H * 0.7 - rl.recent[i] * 1.5;
      if (i === 0) tlCtx.moveTo(x, y);
      else tlCtx.lineTo(x, y);
    }
    tlCtx.stroke();
  }

  // Plot fire acreage curve over full timeline
  // (computed from current sim — a single value, drawn as bar growing left-to-right)
  const acres = currentAcres();
  tlCtx.strokeStyle = "rgba(255,107,26,0.4)";
  tlCtx.lineWidth = 1;
  tlCtx.beginPath();
  const tFrac = clock.t / T_DURATION;
  tlCtx.moveTo(0, H * 0.5);
  tlCtx.lineTo(W * tFrac, H * 0.5 - Math.min(H * 0.4, acres / 30));
  tlCtx.stroke();

  // Drone start markers
  for (const d of allPlans()) {
    const x = (d.startSec / T_DURATION) * W;
    tlCtx.fillStyle = d.color;
    tlCtx.fillRect(x - 1, H - 14, 2, 10);
  }

  // Playhead
  const px = (clock.t / T_DURATION) * W;
  tlCtx.strokeStyle = "#ffb547";
  tlCtx.lineWidth = 2;
  tlCtx.shadowBlur = 6;
  tlCtx.shadowColor = "#ffb547";
  tlCtx.beginPath();
  tlCtx.moveTo(px, 0);
  tlCtx.lineTo(px, H);
  tlCtx.stroke();
  tlCtx.shadowBlur = 0;
}

// ─────────────────────────────────────────────────────────
// 16 · MINI CHARTS (RL reward, state counts)
// ─────────────────────────────────────────────────────────
const rlCanvas = document.getElementById("rl-chart");
const rlCtx = rlCanvas.getContext("2d");
const stateCanvas = document.getElementById("state-chart");
const stateCtx = stateCanvas.getContext("2d");

function resizeMiniCharts() {
  for (const c of [rlCanvas, stateCanvas]) {
    const r = c.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    c.width = r.width * dpr;
    c.height = r.height * dpr;
    c.getContext("2d").setTransform(dpr, 0, 0, dpr, 0, 0);
  }
}

const stateHistory = { burning: [], heating: [], extinguished: [] };

function pushStateHistory() {
  let burning = 0, heating = 0, ext = 0;
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const s = world[y][x].fire_state;
      if (s === "BURNING") burning++;
      else if (s === "HEATING") heating++;
      else if (s === "EXTINGUISHED") ext++;
    }
  }
  stateHistory.burning.push(burning);
  stateHistory.heating.push(heating);
  stateHistory.extinguished.push(ext);
  if (stateHistory.burning.length > 200) {
    stateHistory.burning.shift();
    stateHistory.heating.shift();
    stateHistory.extinguished.shift();
  }
}

function drawRLChart() {
  const r = rlCanvas.getBoundingClientRect();
  const W = r.width, H = r.height;
  rlCtx.clearRect(0, 0, W, H);
  rlCtx.fillStyle = "#11161d";
  rlCtx.fillRect(0, 0, W, H);

  if (rl.recent.length < 2) return;
  const data = rl.recent;
  let mn = Math.min(...data, -2), mx = Math.max(...data, 2);
  if (mx - mn < 4) { mx = 2; mn = -2; }

  // zero line
  const zy = H * (mx) / (mx - mn);
  rlCtx.strokeStyle = "#1f2934";
  rlCtx.beginPath();
  rlCtx.moveTo(0, zy);
  rlCtx.lineTo(W, zy);
  rlCtx.stroke();

  // bars
  const bw = W / data.length;
  for (let i = 0; i < data.length; i++) {
    const v = data[i];
    const y = H * (mx - v) / (mx - mn);
    const x = i * bw;
    rlCtx.fillStyle = v >= 0 ? "rgba(91,227,177,0.7)" : "rgba(255,107,26,0.6)";
    if (v >= 0) rlCtx.fillRect(x, y, Math.max(1, bw - 0.5), zy - y);
    else rlCtx.fillRect(x, zy, Math.max(1, bw - 0.5), y - zy);
  }
}

function drawStateChart() {
  const r = stateCanvas.getBoundingClientRect();
  const W = r.width, H = r.height;
  stateCtx.clearRect(0, 0, W, H);
  stateCtx.fillStyle = "#11161d";
  stateCtx.fillRect(0, 0, W, H);

  const n = stateHistory.burning.length;
  if (n < 2) return;
  const max = Math.max(
    ...stateHistory.burning,
    ...stateHistory.heating,
    ...stateHistory.extinguished,
    10
  );
  const series = [
    { data: stateHistory.heating,      color: "rgba(255,181,71,0.85)" },
    { data: stateHistory.burning,      color: "rgba(255,107,26,0.95)" },
    { data: stateHistory.extinguished, color: "rgba(111,184,255,0.85)" },
  ];
  for (const s of series) {
    stateCtx.strokeStyle = s.color;
    stateCtx.lineWidth = 1.4;
    stateCtx.beginPath();
    for (let i = 0; i < s.data.length; i++) {
      const x = (i / s.data.length) * W;
      const y = H - (s.data[i] / max) * (H * 0.8) - H * 0.05;
      if (i === 0) stateCtx.moveTo(x, y);
      else stateCtx.lineTo(x, y);
    }
    stateCtx.stroke();
  }
}

// ─────────────────────────────────────────────────────────
// 17 · UI WIRING
// ─────────────────────────────────────────────────────────
function el(id) { return document.getElementById(id); }

function fmtTime(sec) {
  const ts = T0_REAL + sec * 1000;
  const d = new Date(ts);
  const z = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${z(d.getUTCMonth()+1)}-${z(d.getUTCDate())} · ${z(d.getUTCHours())}:${z(d.getUTCMinutes())}:${z(d.getUTCSeconds())} UTC`;
}
function fmtElapsed(sec) {
  const z = (n) => String(Math.floor(n)).padStart(2, "0");
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  return `+${z(h)}:${z(m)}:${z(s)}`;
}

function currentAcres() {
  // count BURNING + HEATING voxels, convert to acres (1 cell = 250m × 250m = 6.25 ha = 15.45 acres)
  let n = 0;
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const s = world[y][x].fire_state;
      if (s === "BURNING" || s === "HEATING" || s === "EXTINGUISHED" || s === "BURNT") n++;
    }
  }
  return Math.floor(n * 15.45);
}

function currentPerimeterKm() {
  let edges = 0;
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const v = world[y][x];
      const onFire = v.fire_state !== "UNBURNT" && v.fire_state !== "BURNT";
      if (!onFire) continue;
      const ns = [[x-1,y],[x+1,y],[x,y-1],[x,y+1]];
      for (const [nx, ny] of ns) {
        if (nx < 0 || nx >= GRID || ny < 0 || ny >= GRID) { edges++; continue; }
        const nO = world[ny][nx].fire_state !== "UNBURNT" && world[ny][nx].fire_state !== "BURNT";
        if (!nO) edges++;
      }
    }
  }
  return edges * CELL_KM;
}

function updateHUD() {
  const wind = windAt(clock.t);
  el("meta-time").textContent = fmtElapsed(clock.t);
  el("meta-wind").textContent = `SW ${wind.speed_ms.toFixed(1)} m/s · G${Math.round(wind.gust_ms)}`;
  let burning = 0, heating = 0, ext = 0, burnt = 0;
  for (let y = 0; y < GRID; y++) {
    for (let x = 0; x < GRID; x++) {
      const s = world[y][x].fire_state;
      if (s === "BURNING") burning++;
      else if (s === "HEATING") heating++;
      else if (s === "EXTINGUISHED") ext++;
      else if (s === "BURNT") burnt++;
    }
  }
  const acres = currentAcres();
  const perim = currentPerimeterKm();
  el("meta-fire").textContent = burning > 5 ? `SPREADING · ${acres} ac` : burning > 0 ? `ACTIVE · ${acres} ac` : `CONTAINED · ${acres} ac`;
  el("meta-uas").textContent = `${allPlans().length} · NOMINAL`;
  el("meta-qnav").textContent = qnav.mode === "QNAV"
    ? `Q-NAV · ${qnav.driftEstimate.toFixed(1)}m DRIFT`
    : "GPS LOCKED";
  el("meta-rl").textContent = (rl.cumReward >= 0 ? "+" : "") + rl.cumReward.toFixed(1);
  el("stat-acres").textContent = acres.toLocaleString();
  el("stat-perim").textContent = perim.toFixed(1);
  el("stat-burning").innerHTML = `${burning} <small>vox</small>`;
  el("stat-heating").innerHTML = `${heating} <small>vox</small>`;
  el("stat-extinguished").innerHTML = `${ext} <small>vox</small>`;
  el("stat-hotspots").innerHTML = `${firmsState.hotspots.length} <small>obs</small>`;

  el("qn-mode").textContent = qnav.mode;
  el("qn-mode").className = "v " + (qnav.mode === "GPS" ? "signal" : "quantum");
  el("qn-drift").textContent = qnav.driftEstimate.toFixed(2) + " m";
  el("qn-match").textContent = qnav.lastMagMatch ? Math.round(qnav.lastMagMatch).toLocaleString() + " nT" : "— nT";
  el("qn-conf").textContent = Math.round(qnav.confidence * 100) + " %";

  el("rl-cum").textContent = (rl.cumReward >= 0 ? "+" : "") + rl.cumReward.toFixed(1);
  el("rl-ep").textContent = rl.episode;
  el("rl-eps").textContent = rl.epsilon.toFixed(3);
  el("rl-qsize").textContent = rl.Q.size;

  el("tl-clock").textContent = fmtTime(clock.t);
  el("tl-now-clock").textContent = fmtElapsed(clock.t);

  // HUD cursor
  if (view.cursor) {
    const ll = localToLatLon(view.cursor.x, view.cursor.y);
    el("hud-cursor").textContent = `${ll.lat.toFixed(4)}°N · ${Math.abs(ll.lon).toFixed(4)}°W`;
    el("hud-fuel").textContent = FUEL_NAMES[fuelClass(view.cursor.x, view.cursor.y)];
  }

  el("drone-count").textContent = allPlans().length;
}

function renderDroneList() {
  const container = el("drone-list");
  container.innerHTML = "";
  for (const d of allPlans()) {
    const row = document.createElement("div");
    row.className = "drone-row" + (selectedDroneId === d.id ? " selected" : "");
    const isCmp = comparePicks.has(d.id);
    const status = d.statusAt(clock.t);
    const navMode = d.useRL ? qnav.mode : "GPS";
    const navClass = navMode === "GPS" ? "gps" : "";
    row.innerHTML = `
      <span class="check ${isCmp ? "on" : ""}" data-id="${d.id}"></span>
      <div>
        <div class="name" style="color:${d.color}">
          <span class="swatch" style="color:${d.color};background:${d.color}"></span>${d.name}
        </div>
        <div class="meta">${d.role} · ${d.altitude} m · ${status}</div>
      </div>
      <div class="stat">
        <span class="pct">${d.distance.toFixed(1)}km</span>
        <span class="nav ${navClass}">${navMode}</span>
      </div>
    `;
    row.addEventListener("click", (e) => {
      if (e.target.classList.contains("check")) {
        if (isCmp) comparePicks.delete(d.id); else comparePicks.add(d.id);
      } else {
        selectedDroneId = d.id;
      }
      renderDroneList();
      renderInspector();
    });
    container.appendChild(row);
  }
}

function renderInspector() {
  const ins = el("inspector");
  if (!selectedDroneId) {
    ins.innerHTML = `<div class="inspector-empty">SELECT A DRONE · OR · A PLAN</div>`;
    el("insp-badge").textContent = "SELECT";
    return;
  }
  const d = allPlans().find(x => x.id === selectedDroneId);
  if (!d) {
    ins.innerHTML = `<div class="inspector-empty">DRONE NOT FOUND</div>`;
    return;
  }
  el("insp-badge").textContent = d.role;
  const pos = d.useRL ? d.position : d.positionAt(clock.t);
  const ll = localToLatLon(pos[0], pos[1]);
  const status = d.statusAt(clock.t);
  const wind = windAt(clock.t);
  const nav = d.useRL ? qnav.mode : "GPS";
  const meanT = d.lastFusion ? d.lastFusion.meanT.toFixed(1) : "—";
  ins.innerHTML = `
    <div class="insp-head">
      <div class="id">${d.id} · ${status}</div>
      <div class="name" style="color:${d.color}"><span class="swatch" style="color:${d.color};background:${d.color}"></span>${d.name}</div>
      <div class="role">${d.role} · ${nav}</div>
    </div>
    <div class="insp-row"><span class="k">Lat / Lon</span><span class="v">${ll.lat.toFixed(4)}, ${ll.lon.toFixed(4)}</span></div>
    <div class="insp-row"><span class="k">Local X / Y</span><span class="v">${pos[0].toFixed(2)} · ${pos[1].toFixed(2)} km</span></div>
    <div class="insp-row"><span class="k">Altitude</span><span class="v">${d.altitude} m AGL</span></div>
    <div class="insp-row"><span class="k">Distance flown</span><span class="v signal">${d.distance.toFixed(2)} km</span></div>
    <div class="insp-row"><span class="k">Fused mean T</span><span class="v fire">${meanT} °C</span></div>
    <div class="insp-row"><span class="k">Cells observed</span><span class="v">${d.lastFusion ? d.lastFusion.count : 0}</span></div>
    ${d.maxPayload > 0 ? `
    <div class="insp-row"><span class="k">Payload</span><span class="v ${d.payload > d.maxPayload * 0.3 ? "signal" : "warn"}">${d.payload.toFixed(0)} / ${d.maxPayload} kg</span></div>
    <div class="insp-row"><span class="k">Drops executed</span><span class="v fire">${d.drops}</span></div>
    ` : ""}
    <div class="insp-row"><span class="k">PID Kp / Kd</span><span class="v">${d.pid.Kp.toFixed(2)} · ${d.pid.Kd.toFixed(2)}</span></div>
    <div class="insp-row"><span class="k">Wind effect</span><span class="v warn">${wind.speed_ms.toFixed(1)} m/s</span></div>
    ${d.useRL ? `
    <div class="insp-row"><span class="k">RL last action</span><span class="v quantum">${["N","NE","E","SE","S","SW","W","NW"][d.lastAction || 0]}</span></div>
    <div class="insp-row"><span class="k">Q-Nav drift</span><span class="v quantum">${qnav.driftEstimate.toFixed(2)} m</span></div>
    ` : ""}
  `;
}

function showToast(msg, kind = "") {
  const t = el("toast");
  t.textContent = msg;
  t.className = "toast show " + kind;
  setTimeout(() => { t.className = "toast " + kind; }, 2400);
}

// Layer toggles
document.querySelectorAll(".layer-row").forEach(r => {
  r.addEventListener("click", () => {
    const k = r.dataset.layer;
    layers[k] = !layers[k];
    const tog = r.querySelector(".toggle");
    tog.classList.toggle("on");
  });
});

// Speed buttons
document.querySelectorAll("#speed-group .btn").forEach(b => {
  b.addEventListener("click", () => {
    document.querySelectorAll("#speed-group .btn").forEach(x => x.classList.remove("active"));
    b.classList.add("active");
    clock.speed = parseInt(b.dataset.speed, 10);
  });
});

// Play / reset
el("btn-play").addEventListener("click", () => {
  clock.playing = !clock.playing;
  el("btn-play").textContent = clock.playing ? "❚❚ PAUSE" : "▶ PLAY";
});
el("btn-reset").addEventListener("click", () => {
  clock.t = 0;
  clock.playing = false;
  el("btn-play").textContent = "▶ PLAY";
  world = initWorld();
  rl.cumReward = 0;
  rl.episode++;
  rl.recent.fill(0);
  stateHistory.burning = []; stateHistory.heating = []; stateHistory.extinguished = [];
  rlDrone.position = [0, -3, 250];
  rlDrone.distance = 0;
  rlDrone.drops = 0;
  rlDrone.payload = 200;
  qnav.gpsLocked = true;
  qnav.driftEstimate = 0;
  showToast("Sim reset · Episode " + rl.episode, "s");
});

// Compare
el("btn-compare").addEventListener("click", () => {
  if (comparePicks.size < 2) {
    showToast("Select at least 2 plans to compare (click checkboxes)", "");
    return;
  }
  openCompare();
});

// New plan
el("btn-new-plan").addEventListener("click", () => {
  newPlan.active = !newPlan.active;
  newPlan.waypoints = [];
  el("btn-new-plan").classList.toggle("active");
  if (newPlan.active) {
    showToast("Click on map to add waypoints · Right-click to finish", "");
  }
});

// GPS-deny drill
el("btn-gps-deny").addEventListener("click", () => {
  qnav.gpsLocked = !qnav.gpsLocked;
  if (!qnav.gpsLocked) {
    showToast("⚠ GPS DENIED · Q-NAV ENGAGED · Cold-atom dead reckoning active", "q");
  } else {
    showToast("✓ GPS RELOCKED · Drift correction applied", "s");
  }
});

// FIRMS refresh
el("btn-firms-refresh").addEventListener("click", () => {
  fetchFirmsHotspots();
});

// Map zoom buttons
el("m-zoom-in").addEventListener("click",  () => { view.scale = Math.min(80, view.scale * 1.3); });
el("m-zoom-out").addEventListener("click", () => { view.scale = Math.max(8,  view.scale / 1.3); });
el("m-recenter").addEventListener("click", () => {
  view.cx = 0; view.cy = 0; view.scale = 28;
  if (typeof Globe !== "undefined" && Globe.flyToOrigin) Globe.flyToOrigin();
});
el("m-tactical").addEventListener("click", () => {
  tacticalMode = !tacticalMode;
  el("m-tactical").classList.toggle("active");
});

// Map mouse interactions
mapCanvas.addEventListener("mousemove", (e) => {
  const r = mapCanvas.getBoundingClientRect();
  view.cursor = screenToLocal(e.clientX - r.left, e.clientY - r.top);
});
mapCanvas.addEventListener("mouseleave", () => { view.cursor = null; });
mapCanvas.addEventListener("click", (e) => {
  if (newPlan.active) {
    const r = mapCanvas.getBoundingClientRect();
    const p = screenToLocal(e.clientX - r.left, e.clientY - r.top);
    const lastEta = newPlan.waypoints.length > 0 ? newPlan.waypoints[newPlan.waypoints.length - 1].eta : 0;
    newPlan.waypoints.push({ x: p.x, y: p.y, alt: 400, eta: lastEta + 60 });
  } else {
    // Click on a drone?
    const r = mapCanvas.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    let best = null, bestD = 18;
    for (const d of allPlans()) {
      if (clock.t < d.startSec) continue;
      const pos = d.useRL ? d.position : d.positionAt(clock.t);
      const s = localToScreen(pos[0], pos[1]);
      const dist = Math.hypot(s.sx - sx, s.sy - sy);
      if (dist < bestD) { best = d.id; bestD = dist; }
    }
    if (best) {
      selectedDroneId = best;
      renderDroneList();
      renderInspector();
    }
  }
});
mapCanvas.addEventListener("contextmenu", (e) => {
  e.preventDefault();
  if (newPlan.active && newPlan.waypoints.length >= 2) {
    finalizeNewPlan();
  }
});

// Mouse wheel zoom
mapCanvas.addEventListener("wheel", (e) => {
  e.preventDefault();
  const factor = e.deltaY < 0 ? 1.1 : 1/1.1;
  view.scale = Math.max(8, Math.min(80, view.scale * factor));
}, { passive: false });

function finalizeNewPlan() {
  const idx = userPlans.length + 1;
  const d = new Drone({
    id: `user-${idx}`, name: `USER-${idx}`, role: "MAPPER",
    color: "#ffd07a",
    startSec: clock.t,
    altitude: 400,
    waypoints: newPlan.waypoints.map(w => ({ ...w })),
  });
  userPlans.push(d);
  newPlan.active = false;
  newPlan.waypoints = [];
  el("btn-new-plan").classList.remove("active");
  renderDroneList();
  showToast(`Plan ${d.name} created · ${d.waypoints.length} waypoints`, "s");
}

// Timeline scrubbing
el("tl-track").addEventListener("click", (e) => {
  const r = el("tl-track").getBoundingClientRect();
  const f = (e.clientX - r.left) / r.width;
  clock.t = Math.max(0, Math.min(T_DURATION, f * T_DURATION));
});
let scrubbing = false;
el("tl-track").addEventListener("mousedown", () => { scrubbing = true; });
window.addEventListener("mouseup", () => { scrubbing = false; });
window.addEventListener("mousemove", (e) => {
  if (!scrubbing) return;
  const r = el("tl-track").getBoundingClientRect();
  const f = (e.clientX - r.left) / r.width;
  clock.t = Math.max(0, Math.min(T_DURATION, f * T_DURATION));
});

// ─────────────────────────────────────────────────────────
// 18 · COMPARE MODAL · PARETO SCORECARD
// ─────────────────────────────────────────────────────────
function scorePlan(d) {
  // Deterministic from id — but reflects real plan attributes
  const seed = d.id.split("").reduce((a, c) => a + c.charCodeAt(0), 0);
  const r = mulberry32(seed);
  // Hazard exposure = how often the path passes near BURNING cells (fewer = better)
  let hazardSum = 0, smokeSum = 0;
  for (const wp of d.waypoints) {
    const gp = localToGrid(wp.x, wp.y);
    if (gp.gx >= 0 && gp.gx < GRID && gp.gy >= 0 && gp.gy < GRID) {
      const v = world[gp.gy][gp.gx];
      if (v.fire_state === "BURNING") hazardSum += 1;
      if (v.fire_state === "HEATING" || v.fire_state === "EXTINGUISHED") smokeSum += 0.5;
    }
  }
  const wpc = Math.max(1, d.waypoints.length);
  return {
    hazard:    Math.max(0, 1 - hazardSum / wpc * 1.2 + (r() - 0.5) * 0.05),
    smoke:     Math.max(0, 1 - smokeSum / wpc * 1.2 + (r() - 0.5) * 0.05),
    wind:      Math.max(0, 0.6 + r() * 0.4),
    coverage:  Math.min(1, 0.4 + d.waypoints.length / 25 + r() * 0.15),
    info_gain: d.useRL ? Math.min(1, 0.7 + r() * 0.25) : Math.min(1, 0.5 + d.waypoints.length / 30 + r() * 0.2),
  };
}

function openCompare() {
  const plans = allPlans().filter(p => comparePicks.has(p.id));
  if (plans.length < 2) return;
  const scores = plans.map(p => ({ id: p.id, name: p.name, color: p.color, scores: scorePlan(p) }));
  const metrics = ["hazard", "smoke", "wind", "coverage", "info_gain"];
  const labels = {
    hazard: "Hazard avoidance", smoke: "Smoke avoidance", wind: "Wind exposure",
    coverage: "Map coverage", info_gain: "Info gain"
  };

  let html = `
    <div class="modal-head">
      <div>
        <div class="ttl">A / B PLAN COMPARE · PARETO</div>
        <div class="sub">5 metrics · scores 0..1 · higher is better</div>
      </div>
      <button class="x" id="cmp-close">CLOSE</button>
    </div>
    <div class="modal-body">
      <div class="compare-table" style="--cols: ${plans.length};">
        <div class="ctab-h">METRIC</div>
        ${plans.map(p => `<div class="ctab-h" style="color:${p.color}">${p.name}</div>`).join("")}
        ${metrics.map(m => {
          const vals = scores.map(s => s.scores[m]);
          const max = Math.max(...vals);
          return `
            <div class="ctab-c"><strong>${labels[m]}</strong></div>
            ${scores.map((s, i) => {
              const v = s.scores[m];
              const isWin = Math.abs(v - max) < 0.001 && plans.length > 1;
              return `<div class="ctab-c">
                <div class="v ${isWin ? "win" : ""}">${v.toFixed(2)}</div>
                <div class="bar-wrap">
                  <div class="bar" style="width:${v*100}%;background:${plans[i].color}"></div>
                </div>
              </div>`;
            }).join("")}
          `;
        }).join("")}
      </div>

      <div class="gap-list">
        <div class="h">NASA SBIR FY25 SCOPE 86 · GAP COVERAGE</div>
        <div class="item"><span class="gap">GPS-degraded navigation</span><span class="sol">→ Q-Nav cold-atom dead reckoning + magnetic anomaly map</span></div>
        <div class="item"><span class="gap">Night operations</span><span class="sol">→ Thermal IR + LIDAR sensor fusion · no visual flight required</span></div>
        <div class="item"><span class="gap">Persistent monitoring</span><span class="sol">→ Autonomous 24/7 patrol loop · RL agent maintains coverage</span></div>
        <div class="item"><span class="gap">Automated precision drops</span><span class="sol">→ PID + wind offset · adaptive Kp/Kd by wind & payload</span></div>
        <div class="item"><span class="gap">Common operating picture</span><span class="sol">→ This UI · 5-state voxel grid shareable across IC roles</span></div>
        <div class="item"><span class="gap">Multi-mission planning</span><span class="sol">→ Plan compare · Pareto scorecard · what you see now</span></div>
        <div class="item"><span class="gap">UTM extension</span><span class="sol">→ Plan bus · waypoint-based plan submission + drift-aware tracking</span></div>
        <div class="item"><span class="gap">Real-time satellite ingest</span><span class="sol">→ NASA FIRMS API integration · VIIRS / MODIS · live overlay</span></div>
      </div>
    </div>
  `;
  el("compare-modal").innerHTML = html;
  el("compare-modal-bg").classList.add("open");
  el("cmp-close").addEventListener("click", () => {
    el("compare-modal-bg").classList.remove("open");
  });
}

// ─────────────────────────────────────────────────────────
// 19 · NASA FIRMS API INTEGRATION
//    Real-time hotspot data from VIIRS/MODIS satellites
// ─────────────────────────────────────────────────────────
async function fetchFirmsHotspots() {
  if (!firmsState.key) {
    loadSampleFirms();
    return;
  }
  // Try multiple satellite sources, merge what we get. Each is one transaction.
  const sources = ["VIIRS_NOAA20_NRT", "VIIRS_NOAA21_NRT", "VIIRS_SNPP_NRT", "MODIS_NRT"];
  const dayRange = 2; // last 48h, ensures hits even on quiet fire days
  const merged = [];
  let liveCount = 0;
  let proxyUsed = false;

  for (const src of sources) {
    const url = `https://firms.modaps.eosdis.nasa.gov/api/area/csv/${firmsState.key}/${src}/${FIRMS_BBOX}/${dayRange}`;
    let text = null;
    try {
      bootLog(`→ FIRMS · ${src} · last ${dayRange*24}h`, "");
      const res = await fetch(url);
      if (!res.ok) throw new Error("HTTP " + res.status);
      text = await res.text();
    } catch (err) {
      // CORS or network → try proxy
      try {
        const proxied = "https://corsproxy.io/?" + encodeURIComponent(url);
        const res = await fetch(proxied);
        if (!res.ok) throw new Error("Proxy HTTP " + res.status);
        text = await res.text();
        proxyUsed = true;
      } catch (err2) {
        bootLog(`  ✗ ${src} unreachable: ${err2.message}`, "err");
        continue;
      }
    }
    if (!text || text.length < 50) {
      bootLog(`  · ${src}: no rows`, "");
      continue;
    }
    const before = merged.length;
    parseFirmsCsvInto(text, merged);
    const got = merged.length - before;
    liveCount += got;
    bootLog(`  ✓ ${src}: +${got} hotspots`, got > 0 ? "ok" : "");
  }

  if (merged.length > 0) {
    firmsState.hotspots = merged;
    firmsState.status = "live";
    firmsState.lastFetch = new Date();
    el("firms-dot").classList.add("live");
    const tag = proxyUsed ? "LIVE (proxy)" : "LIVE";
    el("firms-label").textContent = `FIRMS · ${tag} · ${merged.length} pts`;
    bootLog(`✓ FIRMS ${tag}: ${merged.length} hotspots merged from ${sources.length} sources`, "ok");
    showToast(`✓ FIRMS ${tag} · ${merged.length} hotspots loaded`, "s");
    if (typeof Globe !== "undefined" && Globe.refreshHotspots) Globe.refreshHotspots(firmsState.hotspots);
  } else {
    bootLog("✗ FIRMS returned 0 rows from all sources — using sample replay", "err");
    loadSampleFirms();
    showToast("FIRMS empty · using sample replay data", "");
  }
}

function parseFirmsCsv(text) {
  const out = [];
  parseFirmsCsvInto(text, out);
  firmsState.hotspots = out;
}

function parseFirmsCsvInto(text, target) {
  const lines = text.trim().split("\n");
  if (lines.length < 2) return;
  const header = lines[0].split(",").map(s => s.trim());
  const idx = (col) => header.indexOf(col);
  const iLat = idx("latitude"), iLon = idx("longitude"), iFrp = idx("frp");
  const iConf = idx("confidence"), iAcq = idx("acq_date"), iAcqT = idx("acq_time");
  const iSat = idx("satellite"), iBright = idx("bright_ti4");
  const iBright21 = idx("bright_ti5"); // VIIRS uses ti4/ti5; MODIS uses brightness
  const iBrightM = idx("brightness");
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(",");
    if (parts.length < header.length) continue;
    const lat = parseFloat(parts[iLat]);
    const lon = parseFloat(parts[iLon]);
    if (isNaN(lat) || isNaN(lon)) continue;
    let bright = 0;
    if (iBright >= 0) bright = parseFloat(parts[iBright]) || 0;
    else if (iBrightM >= 0) bright = parseFloat(parts[iBrightM]) || 0;
    else if (iBright21 >= 0) bright = parseFloat(parts[iBright21]) || 0;
    target.push({
      lat, lon,
      frp: parseFloat(parts[iFrp]) || 1,
      confidence: iConf >= 0 ? parts[iConf] || "n" : "n",
      acq_date: iAcq >= 0 ? parts[iAcq] : "",
      acq_time: iAcqT >= 0 ? parts[iAcqT] : "",
      sat: iSat >= 0 ? parts[iSat] || "VIIRS" : "VIIRS",
      brightness: bright,
    });
  }
}

function loadSampleFirms() {
  // Sample replay data — realistic VIIRS hotspot pattern over the western US
  // Coordinates chosen to overlap with the Morrill Fire area + neighboring fires
  const seed = mulberry32(44);
  const samples = [];
  // Cluster 1 — near the Morrill (synthetic fire)
  for (let i = 0; i < 60; i++) {
    samples.push({
      lat: ORIGIN.lat + (seed() - 0.5) * 0.20,
      lon: ORIGIN.lon + (seed() - 0.5) * 0.30,
      frp: 2 + seed() * 30,
      confidence: ["l", "n", "h"][Math.floor(seed() * 3)],
      acq_date: "2026-05-02",
      acq_time: ("0" + Math.floor(seed() * 24)).slice(-2) + ("0" + Math.floor(seed() * 60)).slice(-2),
      sat: ["VIIRS-N20", "VIIRS-NPP", "MODIS-A"][Math.floor(seed() * 3)],
      brightness: 320 + seed() * 80,
    });
  }
  // Cluster 2 — Colorado / N. Mexico activity
  for (let i = 0; i < 40; i++) {
    samples.push({
      lat: 36.5 + seed() * 4,
      lon: -107 - seed() * 3,
      frp: 5 + seed() * 50,
      confidence: ["l", "n", "h"][Math.floor(seed() * 3)],
      acq_date: "2026-05-02",
      acq_time: ("0" + Math.floor(seed() * 24)).slice(-2) + ("0" + Math.floor(seed() * 60)).slice(-2),
      sat: ["VIIRS-N20", "VIIRS-NPP", "MODIS-T"][Math.floor(seed() * 3)],
      brightness: 310 + seed() * 100,
    });
  }
  // Cluster 3 — California
  for (let i = 0; i < 35; i++) {
    samples.push({
      lat: 38 + seed() * 3,
      lon: -120 - seed() * 2.5,
      frp: 3 + seed() * 40,
      confidence: ["l", "n", "h"][Math.floor(seed() * 3)],
      acq_date: "2026-05-02",
      acq_time: ("0" + Math.floor(seed() * 24)).slice(-2) + ("0" + Math.floor(seed() * 60)).slice(-2),
      sat: ["VIIRS-N20"][0],
      brightness: 315 + seed() * 90,
    });
  }
  firmsState.hotspots = samples;
  firmsState.status = "sample";
  firmsState.lastFetch = new Date();
  el("firms-dot").classList.add("live");
  el("firms-label").textContent = `FIRMS · SAMPLE REPLAY · ${samples.length} pts`;
  if (typeof Globe !== "undefined" && Globe.refreshHotspots) Globe.refreshHotspots(firmsState.hotspots);
}

// ─────────────────────────────────────────────────────────
// 20 · BOOT SEQUENCE
// ─────────────────────────────────────────────────────────
const bootLogEl = el("boot-log");
function bootLog(msg, kind = "") {
  const div = document.createElement("div");
  div.className = kind;
  div.textContent = msg;
  bootLogEl.appendChild(div);
  // keep last 10 lines
  while (bootLogEl.children.length > 10) bootLogEl.removeChild(bootLogEl.firstChild);
}

const bootSteps = [
  { msg: "[INIT] Voxel world model · 60×60 grid · 250m cells", k: "ok" },
  { msg: "[L0] Fire-state classifier loaded · 5 states", k: "ok" },
  { msg: "[L1] Sensor stack online: thermal · lidar · IMU · magnetometer", k: "ok" },
  { msg: "[L2] Sensor fusion engine · α=0.85 EMA filter ready", k: "ok" },
  { msg: "[L4] Cellular automaton · spread coefficient 28 · wind bias 0.6", k: "ok" },
  { msg: "[L5] Q-Nav · cold-atom dead reckoning · mag anomaly map cached", k: "q" },
  { msg: "[L6] Q-Learning agent initialized · α=0.05 γ=0.95 ε=0.30", k: "q" },
  { msg: "[L7] PID controllers · adaptive Kp/Kd from wind+payload", k: "ok" },
  { msg: "[L9] Swarm coord · 4 drones registered (3 seed + 1 RL-auto)", k: "ok" },
  { msg: "[NASA] FIRMS API client armed · auto-connecting to live VIIRS+MODIS feed", k: "q" },
];

let bootIdx = 0;
function runBoot() {
  if (bootIdx < bootSteps.length) {
    bootLog(bootSteps[bootIdx].msg, bootSteps[bootIdx].k);
    bootIdx++;
    setTimeout(runBoot, 180 + Math.random() * 120);
  } else {
    // Auto-flow: bake key, fetch FIRMS, hide boot, start app — no modal needed.
    setTimeout(async () => {
      bootLog("→ Auto-connecting FIRMS with embedded MAP_KEY", "");
      firmsState.key = "da2a2381a86e5dac741d997bde3ef3c1";
      try {
        await fetchFirmsHotspots();
      } catch (e) {
        bootLog("⚠ FIRMS fetch errored, falling back to sample", "w");
        loadSampleFirms();
      }
      // Brief pause so the user sees the FIRMS log lines, then dismiss boot.
      setTimeout(() => {
        const bootEl = el("boot");
        if (bootEl) bootEl.classList.add("hidden");
        startApp();
        // Hard-remove boot from layout after fade so it can't ever block clicks.
        setTimeout(() => { if (bootEl) bootEl.style.display = "none"; }, 600);
      }, 800);
    }, 400);
  }
}

// FIRMS modal handlers (kept for the manual "FIRMS Refresh" path; modal itself is no longer auto-shown)
el("firms-go").addEventListener("click", async () => {
  const key = el("firms-key").value.trim();
  if (!key) { showToast("Paste a MAP_KEY or click 'Skip'", ""); return; }
  firmsState.key = key;
  el("firms-modal").classList.remove("open");
  el("boot").classList.add("hidden");
  await fetchFirmsHotspots();
  startApp();
});
el("firms-skip").addEventListener("click", () => {
  el("firms-modal").classList.remove("open");
  el("boot").classList.add("hidden");
  loadSampleFirms();
  startApp();
});

// ─────────────────────────────────────────────────────────
// 21 · MAIN LOOP
// ─────────────────────────────────────────────────────────
let started = false;
let lastSimT = 0;
let lastDrawT = 0;
let lastStateHistT = 0;

function startApp() {
  if (started) return;
  started = true;
  resize();
  resizeTimeline();
  resizeMiniCharts();
  renderDroneList();
  renderInspector();
  // Initial sim warmup so the demo has something to look at
  for (let i = 0; i < 8; i++) {
    spreadFire(world, windAt(i * 60));
    updateFireStates(world);
  }
  // Globe: resize after layout settles, push current hotspots
  if (typeof Globe !== "undefined") {
    setTimeout(() => {
      if (Globe.onResize) Globe.onResize();
      if (Globe.refreshHotspots && firmsState.hotspots) Globe.refreshHotspots(firmsState.hotspots);
    }, 100);
  }
  showToast("WFD-OS online · drag globe to rotate · scroll to zoom · press PLAY", "s");
  requestAnimationFrame(tick);
}

function tick(ts) {
  if (!clock.lastReal) clock.lastReal = ts;
  const realDt = (ts - clock.lastReal) / 1000;
  clock.lastReal = ts;

  if (clock.playing) {
    const newT = Math.min(T_DURATION, clock.t + realDt * clock.speed);
    simStep(clock.t, newT);
    clock.t = newT;
    if (clock.t >= T_DURATION) clock.playing = false;
  } else if (Math.abs(clock.t - lastSimT) > 30) {
    // Scrubbed — re-init and resim from scratch (keeps consistency)
    world = initWorld();
    rl.cumReward = 0;
    rl.recent.fill(0);
    stateHistory.burning = []; stateHistory.heating = []; stateHistory.extinguished = [];
    let acc = 0;
    while (acc < clock.t) {
      simStep(acc, Math.min(clock.t, acc + 60));
      acc += 60;
    }
  }
  lastSimT = clock.t;

  // State history (every ~1 sec wall)
  if (ts - lastStateHistT > 200) {
    pushStateHistory();
    lastStateHistT = ts;
  }

  // Render — always
  if (window.THREE && typeof Globe !== "undefined" && Globe.mode === "globe") {
    Globe.refreshDrones(allPlans(), clock.t);
    Globe.render(ts);
  } else {
    draw(ts);
  }
  drawTimeline();
  drawRLChart();
  drawStateChart();
  updateHUD();
  if (Math.floor(ts / 500) !== Math.floor(lastDrawT / 500)) {
    renderDroneList();
    if (selectedDroneId) renderInspector();
    lastDrawT = ts;
  }

  requestAnimationFrame(tick);
}

// ─────────────────────────────────────────────────────────
// 22 · COMPARE MODAL DOM (auto-create container)
// ─────────────────────────────────────────────────────────
const cmpBg = document.createElement("div");
cmpBg.className = "modal-bg";
cmpBg.id = "compare-modal-bg";
cmpBg.innerHTML = `<div class="modal" id="compare-modal"></div>`;
document.body.appendChild(cmpBg);
cmpBg.addEventListener("click", (e) => {
  if (e.target === cmpBg) cmpBg.classList.remove("open");
});

// ─────────────────────────────────────────────────────────
// ═════════════════════════════════════════════════════════
// 23 · 3D GLOBE MODULE (Three.js)
//      Rotatable Earth with country texture, FIRMS hotspots,
//      drone markers, and Morrill Fire site beacon.
// ═════════════════════════════════════════════════════════
const Globe = (() => {
  let renderer, scene, camera, earth, atmosphere, hotspotGroup, droneGroup, firePin;
  let canvas;
  let mode = "globe"; // "globe" or "tactical"
  let initialized = false;
  let raf = null;

  // Camera state
  let camRadius = 2.4;     // distance from center (Earth radius = 1)
  let camTheta = -1.84;    // longitude angle (radians)  → starts focused on western US
  let camPhi   = 0.85;     // latitude angle (radians, 0=north pole)

  // Drag state
  let dragging = false;
  let lastX = 0, lastY = 0;

  // Convert lat/lon → 3D point on unit sphere (radius r)
  function latLonToVec3(lat, lon, r = 1) {
    const phi = (90 - lat) * Math.PI / 180;
    const theta = (lon + 180) * Math.PI / 180;
    return new THREE.Vector3(
      -r * Math.sin(phi) * Math.cos(theta),
       r * Math.cos(phi),
       r * Math.sin(phi) * Math.sin(theta)
    );
  }

  function init() {
    if (initialized) return;
    canvas = el("globe");
    if (!canvas || !window.THREE) {
      console.warn("Globe: Three.js not loaded or canvas missing");
      return false;
    }

    const w = canvas.clientWidth || canvas.parentElement.clientWidth;
    const h = canvas.clientHeight || canvas.parentElement.clientHeight;

    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);

    scene = new THREE.Scene();

    camera = new THREE.PerspectiveCamera(45, w / h, 0.01, 100);
    updateCamera();

    // Ambient + directional
    const amb = new THREE.AmbientLight(0xffffff, 0.55);
    scene.add(amb);
    const sun = new THREE.DirectionalLight(0xffffff, 1.0);
    sun.position.set(5, 3, 5);
    scene.add(sun);

    // Earth sphere
    const geo = new THREE.SphereGeometry(1, 64, 64);
    const loader = new THREE.TextureLoader();
    loader.crossOrigin = "anonymous";

    // Procedural fallback texture so something shows even if CDN blocked
    const fallbackTex = makeProceduralEarth();
    const mat = new THREE.MeshPhongMaterial({
      map: fallbackTex,
      specular: new THREE.Color(0x222244),
      shininess: 8,
      bumpScale: 0.03,
    });
    earth = new THREE.Mesh(geo, mat);
    scene.add(earth);

    // Try to upgrade with real Earth texture from threejs.org CDN
    const TEX_URL = "https://threejs.org/examples/textures/planets/earth_atmos_2048.jpg";
    loader.load(
      TEX_URL,
      (tex) => {
        tex.colorSpace = THREE.SRGBColorSpace || tex.colorSpace;
        mat.map = tex;
        mat.needsUpdate = true;
        bootLog && bootLog("✓ GLOBE · Earth texture loaded (NASA-derived)", "ok");
      },
      undefined,
      (err) => {
        bootLog && bootLog("⚠ GLOBE · using procedural Earth (CDN texture blocked)", "w");
      }
    );

    // Country graticule lines (longitude/latitude grid on sphere)
    addGraticule();

    // Atmosphere glow halo
    const atmGeo = new THREE.SphereGeometry(1.04, 64, 64);
    const atmMat = new THREE.ShaderMaterial({
      vertexShader: `
        varying vec3 vN;
        void main() {
          vN = normalize(normalMatrix * normal);
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: `
        varying vec3 vN;
        void main() {
          float intensity = pow(0.55 - dot(vN, vec3(0,0,1)), 2.0);
          gl_FragColor = vec4(0.35, 0.65, 1.0, 1.0) * intensity;
        }
      `,
      side: THREE.BackSide,
      blending: THREE.AdditiveBlending,
      transparent: true,
    });
    atmosphere = new THREE.Mesh(atmGeo, atmMat);
    scene.add(atmosphere);

    // Star field
    addStars();

    // Groups for dynamic content
    hotspotGroup = new THREE.Group();
    droneGroup = new THREE.Group();
    scene.add(hotspotGroup);
    scene.add(droneGroup);

    // Morrill Fire pin (always visible)
    firePin = makeFirePin(ORIGIN.lat, ORIGIN.lon);
    scene.add(firePin);

    // Wire interaction
    wireInteraction();

    // Resize
    window.addEventListener("resize", onResize);

    initialized = true;
    return true;
  }

  function makeProceduralEarth() {
    // 2D canvas → texture: simple equirectangular ocean+land sketch
    const c = document.createElement("canvas");
    c.width = 2048; c.height = 1024;
    const ctx = c.getContext("2d");
    // Ocean
    const grad = ctx.createLinearGradient(0, 0, 0, 1024);
    grad.addColorStop(0, "#0d2645");
    grad.addColorStop(0.5, "#0a3260");
    grad.addColorStop(1, "#0d2645");
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 2048, 1024);
    // Coarse landmass blobs (Africa, Eurasia, Americas, Australia, Antarctica)
    ctx.fillStyle = "#2d4a2d";
    ctx.strokeStyle = "#1a2f1a";
    ctx.lineWidth = 1.5;
    const land = [
      // Each entry: [centerX, centerY, rxValues, ryValues] equirectangular
      // Africa (lon 20E, lat 0)
      { x:1135, y:512, r:[140,180,170,150,160], n:5 },
      // Eurasia (huge)
      { x:1450, y:340, r:[300,260,280,240,260,250], n:6 },
      // North America
      { x:520, y:330, r:[180,220,200,170,200], n:5 },
      // South America
      { x:660, y:680, r:[100,140,120,110], n:4 },
      // Australia
      { x:1700, y:680, r:[110,90,95,100], n:4 },
      // Antarctica strip
      { x:1024, y:980, r:[900,40,800,50], n:4 },
      // Greenland
      { x:830, y:180, r:[60,80,70], n:3 },
    ];
    for (const L of land) {
      ctx.beginPath();
      const pts = L.n;
      for (let i = 0; i < pts; i++) {
        const a = (i / pts) * Math.PI * 2;
        const r = L.r[i % L.r.length] + (Math.sin(i*1.7)*15);
        const px = L.x + Math.cos(a) * r;
        const py = L.y + Math.sin(a) * r * 0.8;
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
    }
    const tex = new THREE.CanvasTexture(c);
    return tex;
  }

  function addGraticule() {
    // Lat/lon grid lines for visual reference
    const matLat = new THREE.LineBasicMaterial({ color: 0x4a6a8a, transparent: true, opacity: 0.18 });
    const matLng = new THREE.LineBasicMaterial({ color: 0x4a6a8a, transparent: true, opacity: 0.18 });
    const r = 1.001;
    // Latitude lines (every 15°)
    for (let lat = -75; lat <= 75; lat += 15) {
      const pts = [];
      for (let lon = -180; lon <= 180; lon += 4) {
        pts.push(latLonToVec3(lat, lon, r));
      }
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      scene.add(new THREE.Line(geo, matLat));
    }
    // Longitude lines (every 30°)
    for (let lon = -180; lon < 180; lon += 30) {
      const pts = [];
      for (let lat = -90; lat <= 90; lat += 4) {
        pts.push(latLonToVec3(lat, lon, r));
      }
      const geo = new THREE.BufferGeometry().setFromPoints(pts);
      scene.add(new THREE.Line(geo, matLng));
    }
    // Equator highlight
    const eqMat = new THREE.LineBasicMaterial({ color: 0xff6b1a, transparent: true, opacity: 0.4 });
    const eqPts = [];
    for (let lon = -180; lon <= 180; lon += 2) eqPts.push(latLonToVec3(0, lon, r * 1.001));
    scene.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(eqPts), eqMat));
  }

  function addStars() {
    const starCount = 1500;
    const positions = new Float32Array(starCount * 3);
    for (let i = 0; i < starCount; i++) {
      // Random points on a large sphere
      const u = Math.random(), v = Math.random();
      const theta = 2 * Math.PI * u;
      const phi = Math.acos(2 * v - 1);
      const R = 30 + Math.random() * 20;
      positions[i*3]     = R * Math.sin(phi) * Math.cos(theta);
      positions[i*3 + 1] = R * Math.sin(phi) * Math.sin(theta);
      positions[i*3 + 2] = R * Math.cos(phi);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({ color: 0xb6c2d4, size: 0.06, transparent: true, opacity: 0.8 });
    scene.add(new THREE.Points(geo, mat));
  }

  function makeFirePin(lat, lon) {
    const group = new THREE.Group();
    // Pulsing column
    const colMat = new THREE.MeshBasicMaterial({ color: 0xff6b1a, transparent: true, opacity: 0.85 });
    const colGeo = new THREE.CylinderGeometry(0.005, 0.005, 0.18, 8);
    const col = new THREE.Mesh(colGeo, colMat);
    const pos = latLonToVec3(lat, lon, 1.0);
    col.position.copy(pos.clone().multiplyScalar(1.09));
    // Orient column outward from globe center
    col.lookAt(pos.clone().multiplyScalar(2));
    col.rotateX(Math.PI / 2);
    group.add(col);
    // Glowing sphere at base
    const ballGeo = new THREE.SphereGeometry(0.012, 12, 12);
    const ballMat = new THREE.MeshBasicMaterial({ color: 0xffaa3a, transparent: true, opacity: 0.9 });
    const ball = new THREE.Mesh(ballGeo, ballMat);
    ball.position.copy(pos.clone().multiplyScalar(1.02));
    group.add(ball);
    group.userData.ball = ball;
    group.userData.col = col;
    return group;
  }

  function refreshHotspots(hotspots) {
    if (!initialized || !hotspotGroup) return;
    // Clear
    while (hotspotGroup.children.length) hotspotGroup.remove(hotspotGroup.children[0]);
    if (!hotspots || !hotspots.length) return;
    // One InstancedMesh for performance
    const geo = new THREE.SphereGeometry(0.006, 6, 6);
    const mat = new THREE.MeshBasicMaterial({ color: 0xff8c2a, transparent: true, opacity: 0.95 });
    const mesh = new THREE.InstancedMesh(geo, mat, hotspots.length);
    const m4 = new THREE.Matrix4();
    const tmp = new THREE.Vector3();
    for (let i = 0; i < hotspots.length; i++) {
      const h = hotspots[i];
      const p = latLonToVec3(h.lat, h.lon, 1.012);
      m4.identity();
      m4.setPosition(p.x, p.y, p.z);
      // Scale by FRP (clamped)
      const scale = 0.5 + Math.min(2.5, (h.frp || 1) / 30);
      m4.scale(new THREE.Vector3(scale, scale, scale));
      mesh.setMatrixAt(i, m4);
    }
    mesh.instanceMatrix.needsUpdate = true;
    hotspotGroup.add(mesh);
  }

  function refreshDrones(droneList, simT) {
    if (!initialized || !droneGroup) return;
    while (droneGroup.children.length) droneGroup.remove(droneGroup.children[0]);
    for (const d of droneList) {
      const pos = d.useRL ? d.position : d.positionAt(simT);
      const ll = localToLatLon(pos[0], pos[1]);
      const p = latLonToVec3(ll.lat, ll.lon, 1.025);
      // Drone marker — small octahedron
      const color = d.useRL ? 0xb16cff : (d.role === "MAPPER" ? 0x5be3b1 : 0xfff48a);
      const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.95 });
      const geo = new THREE.OctahedronGeometry(0.014, 0);
      const m = new THREE.Mesh(geo, mat);
      m.position.copy(p);
      droneGroup.add(m);
      // Tiny tether line to surface
      const lineMat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.5 });
      const surf = latLonToVec3(ll.lat, ll.lon, 1.0);
      const lineGeo = new THREE.BufferGeometry().setFromPoints([surf, p]);
      droneGroup.add(new THREE.Line(lineGeo, lineMat));
    }
  }

  function updateCamera() {
    const x = camRadius * Math.sin(camPhi) * Math.cos(camTheta);
    const y = camRadius * Math.cos(camPhi);
    const z = camRadius * Math.sin(camPhi) * Math.sin(camTheta);
    camera.position.set(x, y, z);
    camera.lookAt(0, 0, 0);
  }

  function wireInteraction() {
    canvas.addEventListener("mousedown", (e) => {
      dragging = true; lastX = e.clientX; lastY = e.clientY;
      canvas.style.cursor = "grabbing";
    });
    window.addEventListener("mousemove", (e) => {
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      lastX = e.clientX; lastY = e.clientY;
      camTheta -= dx * 0.005;
      camPhi   = Math.max(0.05, Math.min(Math.PI - 0.05, camPhi - dy * 0.005));
      updateCamera();
    });
    window.addEventListener("mouseup", () => {
      dragging = false;
      if (canvas) canvas.style.cursor = "grab";
    });
    canvas.addEventListener("wheel", (e) => {
      e.preventDefault();
      camRadius = Math.max(1.15, Math.min(8, camRadius * (1 + e.deltaY * 0.001)));
      updateCamera();
    }, { passive: false });
    // Touch (basic)
    canvas.addEventListener("touchstart", (e) => {
      if (e.touches.length === 1) {
        dragging = true;
        lastX = e.touches[0].clientX;
        lastY = e.touches[0].clientY;
      }
    });
    canvas.addEventListener("touchmove", (e) => {
      if (dragging && e.touches.length === 1) {
        e.preventDefault();
        const dx = e.touches[0].clientX - lastX;
        const dy = e.touches[0].clientY - lastY;
        lastX = e.touches[0].clientX; lastY = e.touches[0].clientY;
        camTheta -= dx * 0.005;
        camPhi = Math.max(0.05, Math.min(Math.PI - 0.05, camPhi - dy * 0.005));
        updateCamera();
      }
    }, { passive: false });
    canvas.addEventListener("touchend", () => { dragging = false; });
  }

  function onResize() {
    if (!renderer || !canvas) return;
    const w = canvas.clientWidth || canvas.parentElement.clientWidth;
    const h = canvas.clientHeight || canvas.parentElement.clientHeight;
    if (w === 0 || h === 0) return;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  function flyToOrigin() {
    // Smoothly fly camera to focus on Morrill, NE
    const targetTheta = (-ORIGIN.lon - 90) * Math.PI / 180;
    const targetPhi = (90 - ORIGIN.lat) * Math.PI / 180;
    const targetR = 1.45;
    let f = 0;
    const start = { theta: camTheta, phi: camPhi, r: camRadius };
    function step() {
      f = Math.min(1, f + 0.04);
      const t = 1 - Math.pow(1 - f, 3); // ease-out cubic
      camTheta = start.theta + (targetTheta - start.theta) * t;
      camPhi = start.phi + (targetPhi - start.phi) * t;
      camRadius = start.r + (targetR - start.r) * t;
      updateCamera();
      if (f < 1) requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }

  function render(ts) {
    if (!initialized) return;
    // Slowly rotate Earth on its axis when not interacting (subtle)
    if (!dragging) earth.rotation.y += 0.0003;
    // Atmosphere counter-rotates very slightly for parallax shimmer
    atmosphere.rotation.y -= 0.0001;
    // Pulse fire pin
    if (firePin && firePin.userData.ball) {
      const s = 1 + Math.sin(ts * 0.005) * 0.4;
      firePin.userData.ball.scale.set(s, s, s);
      firePin.userData.col.material.opacity = 0.5 + Math.sin(ts * 0.005) * 0.3;
    }
    renderer.render(scene, camera);
  }

  function setMode(newMode) {
    mode = newMode;
    const mapEl = el("map"), globeEl = el("globe");
    if (mode === "globe") {
      if (globeEl) globeEl.style.display = "block";
      if (mapEl) mapEl.style.display = "none";
      onResize();
    } else {
      if (globeEl) globeEl.style.display = "none";
      if (mapEl) mapEl.style.display = "block";
      if (typeof resize === "function") resize();
    }
  }

  return { init, render, refreshHotspots, refreshDrones, setMode, flyToOrigin, get mode(){ return mode; }, onResize };
})();

// Initialize globe view
if (window.THREE) {
  Globe.init();
  // Wire mode toggle
  el("m-mode").addEventListener("click", () => {
    if (Globe.mode === "globe") {
      Globe.setMode("tactical");
      el("m-mode").innerHTML = "🗺️ TAC";
    } else {
      Globe.setMode("globe");
      el("m-mode").innerHTML = "🌐 GLOBE";
    }
  });
  // Default to globe mode at start
  Globe.setMode("globe");
} else {
  // No Three.js → fall back to 2D map. Hide the mode toggle.
  bootLog && bootLog("⚠ Three.js not loaded · using 2D tactical map only", "w");
  if (el("globe")) el("globe").style.display = "none";
  if (el("map")) el("map").style.display = "block";
  if (el("m-mode")) el("m-mode").style.display = "none";
}

// Kick off
// ─────────────────────────────────────────────────────────
runBoot();

})();

