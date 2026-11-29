#!/usr/bin/env node
// Turns `osmium export -f geojsonseq --add-unique-id=type_id` of a filtered extract (stdin) into the
// files the backend imports (#384): <CC>.ndjson (one campsite per line) and its manifest <CC>.json
// (written last, both atomically: a reader never sees half a file). No dependency, Node >= 20.
//
//   node to-ndjson.mjs <CC> <outDir> < campsites.geojsonseq
//   node to-ndjson.mjs --print-tag-keys
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export const MANIFEST_VERSION = 1
// The OSM tags the backend reads (STORED_TAG_KEYS of apps/backend/src/accommodations/osm-campsite.ts):
// a test fails when the two lists differ. Anything else stays on this machine.
export const KEEP_TAG_KEYS = [
  'tourism', 'name', 'fee', 'charge', 'stars', 'website', 'contact:website', 'image', 'wikimedia_commons',
  'phone', 'contact:phone', 'email', 'contact:email', 'maxheight', 'maxlength', 'maxweight', 'motorhome',
  'power_supply', 'sanitary_dump_station', 'capacity',
]
// the sites kept: campsites for tents and sites for motorhomes (#391)
export const SITE_KINDS = ['camp_site', 'caravan_site']

/**
 * The OSM object a feature id (`osmium export --add-unique-id=type_id`) stands for: `n123` / `w123` / `r123`
 * are the node, way and relation, and an area is `a<N>` with N = 2 × way id (from a closed way) or
 * 2 × relation id + 1 (from a multipolygon relation) — checked on a real extract, where each closed
 * way comes out twice, as `w<id>` (a line) and `a<2 × id>` (an area), and a relation only as an area.
 * 15 digits at most for the OSM id: past Number.MAX_SAFE_INTEGER the backend would round it.
 */
export function osmIdOf(featureId) {
  const match = /^([nwra])(\d{1,16})$/.exec(String(featureId ?? ''))
  if (!match) return undefined
  const [, kind, digits] = match
  const value = BigInt(digits)
  let type, id
  if (kind === 'a') {
    type = value % 2n === 0n ? 'way' : 'relation'
    id = value / 2n
  } else {
    type = { n: 'node', w: 'way', r: 'relation' }[kind]
    id = value
  }
  return id >= 1n && id.toString().length <= 15 ? `${type}/${id}` : undefined
}

function coordinates(value, out = []) {
  if (Array.isArray(value) && typeof value[0] === 'number' && typeof value[1] === 'number') out.push(value)
  else if (Array.isArray(value)) for (const item of value) coordinates(item, out)
  return out
}

/** The campsite a feature describes: a point is kept as is, a way or relation by the center of its bounding box (what Overpass `out center` gives). */
export function toCampsite(feature) {
  const tags = feature?.properties
  if (!tags || !SITE_KINDS.includes(tags.tourism)) return undefined
  const osmId = osmIdOf(feature.id ?? tags['@id'])
  const points = coordinates(feature.geometry?.coordinates)
  if (!osmId || points.length === 0) return undefined
  // a loop, not Math.min(...array): a huge area would overflow the call stack
  let south = Infinity, north = -Infinity, west = Infinity, east = -Infinity
  for (const [pointLng, pointLat] of points) {
    south = Math.min(south, pointLat); north = Math.max(north, pointLat)
    west = Math.min(west, pointLng); east = Math.max(east, pointLng)
  }
  const lat = (south + north) / 2
  const lng = (west + east) / 2
  if (![lat, lng].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return undefined
  const kept = {}
  for (const key of KEEP_TAG_KEYS) if (typeof tags[key] === 'string' && tags[key] !== '') kept[key] = tags[key]
  return { osmId, lat: Number(lat.toFixed(7)), lng: Number(lng.toFixed(7)), tags: kept }
}

/** The lines of a GeoJSON sequence (RFC 8142: records may start with the 0x1e separator). */
export function parseSequence(text) {
  const features = []
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\x1e/g, '').trim()
    if (line === '') continue
    try {
      features.push(JSON.parse(line))
    } catch {
      // a broken line is skipped; the backend refuses an export that lost too much
    }
  }
  return features
}

/**
 * The NDJSON file (campsites sorted by id, a node/way/relation seen twice kept once), its manifest and
 * what was kept by type / discarded (a camp_site feature with no usable id or geometry): the counts tell
 * a wrong osmium option (e.g. unexpected ids for areas) from a quiet country.
 */
export function build(country, text, now = new Date()) {
  const byId = new Map()
  let discarded = 0
  for (const feature of parseSequence(text)) {
    const campsite = toCampsite(feature)
    if (!campsite) {
      if (SITE_KINDS.includes(feature?.properties?.tourism)) discarded++
    } else if (!byId.has(campsite.osmId)) byId.set(campsite.osmId, campsite)
  }
  const byType = { node: 0, way: 0, relation: 0 }
  for (const id of byId.keys()) byType[id.split('/')[0]]++
  const lines = [...byId.values()].sort((a, b) => a.osmId.localeCompare(b.osmId, 'en', { numeric: true })).map((c) => JSON.stringify(c))
  const data = Buffer.from(lines.length ? lines.join('\n') + '\n' : '')
  const manifest = {
    version: MANIFEST_VERSION, country, generatedAt: now.toISOString(), count: lines.length, bytes: data.length,
    sha256: createHash('sha256').update(data).digest('hex'), source: 'geofabrik',
  }
  return { data, manifest, byType, discarded }
}

async function atomicWrite(path, content) {
  await writeFile(`${path}.part`, content)
  await rename(`${path}.part`, path)
}

async function main() {
  if (process.argv[2] === '--print-tag-keys') return console.log(JSON.stringify(KEEP_TAG_KEYS))
  const [country, outDir] = process.argv.slice(2)
  if (!/^[A-Z]{2}$/.test(country ?? '') || !outDir) {
    console.error('usage: to-ndjson.mjs <CC> <outDir> < campsites.geojsonseq')
    process.exit(2)
  }
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const { data, manifest, byType, discarded } = build(country, Buffer.concat(chunks).toString('utf8'))
  console.error(`${country}: kept node: ${byType.node}, way: ${byType.way}, relation: ${byType.relation}; ${discarded} camp_site / caravan_site feature(s) discarded (no usable id or geometry)`)
  if (manifest.count === 0) {
    console.error(`${country}: no campsite found, nothing written (the previous files are kept)`)
    process.exit(3)
  }
  await mkdir(outDir, { recursive: true })
  // the data first, the manifest last: the backend only looks at a country once its manifest exists
  await atomicWrite(join(outDir, `${country}.ndjson`), data)
  await atomicWrite(join(outDir, `${country}.json`), JSON.stringify(manifest))
  console.log(`${country}: ${manifest.count} campsites, ${manifest.bytes} bytes`)
}

// run as a script (argv[1] may be a symbolic link or hold characters a file:// URL escapes), not when imported
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main()
