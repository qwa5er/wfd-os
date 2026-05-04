# Contributing to WFD-OS

WFD-OS is intentionally a single-file demo. Contributions should preserve that property unless there's a strong reason not to.

## Development

The single-file `index.html` is generated from two sources:

- `src/wfd_os.shell.html` — HTML, CSS, DOM, layout, modals
- `src/engine.js` — simulation engine, globe module, all logic

Edit the source files, then run:

```bash
./build.sh
```

This produces `index.html`. Commit both the sources and the built output.

## Testing

There is no test framework. Validation is:

1. Open `index.html` in Chrome / Firefox / Safari.
2. Confirm: boot screen plays → FIRMS auto-connects → globe appears → drag rotates → press PLAY.
3. Open DevTools Console — there must be zero errors.
4. Press **🌐 GLOBE / 🗺️ TAC** to flip views — both must render without errors.

## Code style

- ES2020+ vanilla JS, no transpilation.
- One IIFE wraps all engine code.
- No dependencies except Three.js r128 (CDN-loaded).
- No imports from npm. The whole file must work offline once Three.js is cached.

## NASA FIRMS

If you change the API integration, test against the real endpoint:

```
https://firms.modaps.eosdis.nasa.gov/api/area/csv/{KEY}/VIIRS_NOAA20_NRT/-125,32,-103,49/2
```

The implementation tries 4 satellite sources (VIIRS NOAA-20, NOAA-21, S-NPP, MODIS) and merges results. Each query is one transaction against the 5000 / 10min limit.
