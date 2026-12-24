#!/usr/bin/env node
/**
 * Bake building tiles into this repository so the game can load them from GitHub Pages
 * (same site as the page: no third-party server, no CORS, no rate limits).
 *
 * Source : OpenFreeMap vector tiles (OpenStreetMap data, ODbL - credit "OpenStreetMap contributors")
 * Output : data/buildings/14/<x>/<y>.pbf   (gzip-compressed vector tiles, zoom 14)
 *          data/buildings/index.json       (which tiles exist / are empty, read by the game)
 *
 * Usage
 *   node tools/bake-buildings.mjs                              the game's airports (JFK LHR HND DXB SFO CDG), 5x5 tiles each
 *   node tools/bake-buildings.mjs --at 48.8566,2.3522          add a place  (several: --at "lat,lon;lat,lon")
 *   node tools/bake-buildings.mjs --at 35.68,139.76 --radius 3 radius in tiles around the place (default 2 -> 5x5 tiles, ~9 km square)
 *   node tools/bake-buildings.mjs --only-extra --at ...        skip the built-in airports
 *   node tools/bake-buildings.mjs --refresh                    re-download tiles that already exist
 *   node tools/bake-buildings.mjs --out some/dir               output folder (default data/buildings)
 *
 * Environment (used by the GitHub Action): PLACES="lat,lon;lat,lon"  RADIUS=2  TILEJSON_URL=...
 * Needs Node 18+ (built-in fetch). No npm packages.
 */
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';

const Z = 14;
const TILEJSON_URL = process.env.TILEJSON_URL || 'https://tiles.openfreemap.org/planet';
// Everest (EVR) is left out on purpose: the game does not build cities above 20,000 ft and there are no buildings there.
const GAME_PLACES = {
  JFK: [40.6413, -73.7781], LHR: [51.4700, -0.4543], HND: [35.5494, 139.7798],
  DXB: [25.2532, 55.3657], SFO: [37.6213, -122.3790], CDG: [49.0097, 2.5479]
};

function parseArgs(argv) {
  const a = { at: process.env.PLACES || '', radius: (process.env.RADIUS !== undefined && process.env.RADIUS !== '') ? Number(process.env.RADIUS) : 2, out: 'data/buildings', onlyExtra: false, refresh: false };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--at') a.at = (a.at ? a.at + ';' : '') + argv[++i];
    else if (k === '--radius') a.radius = Number(argv[++i]);
    else if (k === '--out') a.out = argv[++i];
    else if (k === '--only-extra') a.onlyExtra = true;
    else if (k === '--refresh') a.refresh = true;
    else { console.error('Unknown option', k); process.exit(2); }
  }
  if (!(a.radius >= 0 && a.radius <= 6)) { console.error('--radius must be between 0 and 6'); process.exit(2); }
  return a;
}

const n = 2 ** Z;
function tileOf(lat, lon) {
  const x = Math.floor((lon + 180) / 360 * n);
  const r = lat * Math.PI / 180;
  const y = Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n);
  return [x, y];
}
const wrapX = (x) => ((x % n) + n) % n;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function getBytes(url) {
  let lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
      if (res.status === 204 || res.status === 404) return null;               // no data for this tile
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return Buffer.from(await res.arrayBuffer());
    } catch (e) { lastErr = e; await sleep(800 * attempt); }
  }
  throw lastErr;
}

const args = parseArgs(process.argv.slice(2));
const places = [];
if (!args.onlyExtra) for (const [name, [lat, lon]] of Object.entries(GAME_PLACES)) places.push({ name, lat, lon });
for (const part of args.at.split(';').map(s => s.trim()).filter(Boolean)) {
  const [lat, lon] = part.split(',').map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 85) { console.error('Bad place "' + part + '" (use lat,lon)'); process.exit(2); }
  places.push({ name: part, lat, lon });
}
if (places.length === 0) { console.error('Nothing to do: no places given.'); process.exit(2); }

const wanted = new Map();
for (const p of places) {
  const [cx, cy] = tileOf(p.lat, p.lon);
  for (let dx = -args.radius; dx <= args.radius; dx++) for (let dy = -args.radius; dy <= args.radius; dy++) {
    const y = cy + dy; if (y < 0 || y >= n) continue;
    wanted.set(`${wrapX(cx + dx)}/${y}`, [wrapX(cx + dx), y]);
  }
}

const indexPath = join(args.out, 'index.json');
let index = { z: Z, tiles: [], empty: [] };
try { const old = JSON.parse(await readFile(indexPath, 'utf8')); if (old.z === Z) index = { z: Z, tiles: old.tiles || [], empty: old.empty || [] }; } catch { /* first run */ }
const have = new Set([...index.tiles, ...index.empty]);
const todo = [...wanted.entries()].filter(([key]) => args.refresh || !have.has(key));

console.log(`${places.length} place(s) -> ${wanted.size} tiles wanted, ${todo.length} to download (${wanted.size - todo.length} already baked)`);
if (todo.length === 0) { console.log('Up to date.'); process.exit(0); }

const tj = await (await fetch(TILEJSON_URL, { signal: AbortSignal.timeout(20000) })).json();
const template = tj.tiles && tj.tiles[0];
if (!template) { console.error('TileJSON has no tile URL'); process.exit(1); }
if (tj.maxzoom && tj.maxzoom < Z) { console.error('The tile source does not reach zoom ' + Z); process.exit(1); }

const tiles = new Set(index.tiles), empty = new Set(index.empty);
let bytesTotal = 0, failed = 0, done = 0;
async function bake([key, [x, y]]) {
  try {
    const raw = await getBytes(template.replace('{z}', Z).replace('{x}', x).replace('{y}', y));
    let gz = null;
    if (raw) {
      const isGz = raw.length > 2 && raw[0] === 0x1f && raw[1] === 0x8b;
      const plain = isGz ? gunzipSync(raw) : raw;
      if (plain.includes('building')) gz = isGz ? raw : gzipSync(plain, { level: 9 });   // only keep tiles that really have a building layer
    }
    if (!gz) { empty.add(key); tiles.delete(key); }
    else {
      const file = join(args.out, String(Z), String(x), y + '.pbf');
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, gz);
      tiles.add(key); empty.delete(key); bytesTotal += gz.length;
    }
  } catch (e) { failed++; console.error(`  ! ${key}: ${e.message}`); }
  if (++done % 10 === 0 || done === todo.length) console.log(`  ${done}/${todo.length} tiles`);
}
const queue = todo.slice();
await Promise.all(Array.from({ length: 4 }, async () => { while (queue.length) await bake(queue.shift()); }));

const byXY = (a, b) => { const [ax, ay] = a.split('/').map(Number), [bx, by] = b.split('/').map(Number); return ax - bx || ay - by; };
index = { z: Z, generated: new Date().toISOString(), source: 'OpenFreeMap vector tiles - (c) OpenStreetMap contributors (ODbL)', tiles: [...tiles].sort(byXY), empty: [...empty].sort(byXY) };
await mkdir(args.out, { recursive: true });
await writeFile(indexPath, JSON.stringify(index));
console.log(`Done: ${index.tiles.length} tiles with buildings, ${index.empty.length} empty, ${(bytesTotal / 1048576).toFixed(1)} MB written this run${failed ? `, ${failed} FAILED (run again)` : ''}.`);
process.exit(failed ? 1 : 0);
