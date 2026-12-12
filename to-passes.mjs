#!/usr/bin/env node
// The mountain passes of the VanFlow map (#683), from the same filtered extract as the campsites. No dependency, Node >= 20.
//
//   node to-passes.mjs <CC> <outDir> < filtered.geojsonseq     writes <outDir>/passes/<CC>.geojson and <CC>.json (manifest)
//   node to-passes.mjs --merge <outFile> <osmDir>              merges <osmDir>/passes/*.geojson into one GeoJSON file
//
// Kept: the nodes tagged `mountain_pass=yes` that have a name. Written: a name (with `name:fr` / `name:en` when they
// exist), an altitude in whole meters when `ele` can be read, and the position. Everything else stays on this machine.
import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const MANIFEST_VERSION = 1
/** two passes with the same name closer than this are one pass (meters) */
export const DUPLICATE_RADIUS_M = 100
export const NAME_MAX_LENGTH = 100
/** a country whose pass count falls by more than this share is refused, its previous file kept (a broken export) */
export const MAX_DROP = 0.5
export const COUNTRIES_FILE = join(dirname(fileURLToPath(import.meta.url)), 'geofabrik-extracts.txt')
/** an altitude outside these bounds (meters) is a typing mistake, not an altitude */
export const ELE_BOUNDS = [-500, 9000]

export function cleanName(value) {
  if (typeof value !== 'string') return undefined
  // control characters and line breaks out, runs of spaces collapsed, cut at 100 characters
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim()
  return text === '' ? undefined : Array.from(text).slice(0, NAME_MAX_LENGTH).join('').trim()
}

/**
 * The altitude in whole meters of an OSM `ele` value, or undefined when it cannot be read with certainty:
 * `2642`, `2642.5`, `2642,5`, `2 642` (groups of three digits), `2'642`, `2642 m`, `2642m`, `8000 ft` and a list (`2642;2650`:
 * the first value that reads) are understood. Not understood, so no altitude: `2.642` and `2,642` (a thousands separator or a
 * decimal one? any 1 to 3 digits, one separator and exactly three digits is ambiguous), `0,500`, `80 90`, a range, text and an
 * altitude outside -500..9000 m. A value that cannot be read is no altitude, never an error.
 */
export function cleanEle(value) {
  if (typeof value !== 'string') return undefined
  for (const part of value.split(';')) {
    const parsed = readEle(part)
    if (parsed !== undefined) return parsed
  }
  return undefined
}

// every pattern below is anchored and has no overlapping quantifiers: linear on any input
const UNIT = /(ft|feet|m|meters?|metres?)\.?$/i
const SPACE_GROUPS = /^\d{1,3}(?:[   ]\d{3})+$/
const APOSTROPHE_GROUPS = /^\d{1,3}(?:'\d{3})+$/
const DECIMAL = /^\d+[.,]\d+$/
const AMBIGUOUS = /^\d{1,3}[.,]\d{3}$/

function readEle(part) {
  let text = part.trim()
  const unit = UNIT.exec(text)
  if (unit) text = text.slice(0, unit.index).trimEnd()
  const negative = text.startsWith('-')
  if (negative) text = text.slice(1)
  let number
  if (/^\d+$/.test(text)) number = Number(text)
  else if (SPACE_GROUPS.test(text)) number = Number(text.replace(/\D/g, ''))
  else if (APOSTROPHE_GROUPS.test(text)) number = Number(text.replace(/'/g, ''))
  else if (DECIMAL.test(text) && !AMBIGUOUS.test(text)) number = Number(text.replace(',', '.'))
  else return undefined
  if (/^(ft|feet)$/i.test(unit?.[1] ?? '')) number *= 0.3048
  const meters = Math.round(negative ? -number : number)
  return meters >= ELE_BOUNDS[0] && meters <= ELE_BOUNDS[1] ? meters : undefined
}

/** The pass a feature describes: `{ name, 'name:fr'?, 'name:en'?, ele?, lat, lng }`, or undefined (not a named mountain_pass=yes node). */
export function toPass(feature) {
  const tags = feature?.properties
  if (!tags || tags.mountain_pass !== 'yes') return undefined
  const geometry = feature.geometry
  if (geometry?.type !== 'Point' || !Array.isArray(geometry.coordinates)) return undefined
  const [lng, lat] = geometry.coordinates
  if (![lat, lng].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) return undefined
  const fr = cleanName(tags['name:fr'])
  const en = cleanName(tags['name:en'])
  const name = cleanName(tags.name) ?? en ?? fr
  if (!name) return undefined
  const pass = { name }
  if (fr && fr !== name) pass['name:fr'] = fr
  if (en && en !== name) pass['name:en'] = en
  const ele = cleanEle(tags.ele)
  if (ele !== undefined) pass.ele = ele
  return { ...pass, lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) }
}

// case, accents and every space ignored: "Col A", "Col  A", "ColA" and "Côl A" are one name
const nameKey = (name) => name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s+/g, '')

function meters(a, b) {
  const rad = Math.PI / 180
  const dLat = (b.lat - a.lat) * 111_195
  const dLng = (b.lng - a.lng) * 111_195 * Math.cos(((a.lat + b.lat) / 2) * rad)
  return Math.hypot(dLat, dLng)
}

/** One pass per name and place: of two with the same name within 100 m the one with an altitude (else the first) stays. */
export function dedupe(passes) {
  const byName = new Map()
  // in a canonical order, so that a chain of passes (A near B near C, A and C further apart) gives the same result whatever the order of the input
  const ordered = [...passes].sort((a, b) => a.lat - b.lat || a.lng - b.lng || a.name.localeCompare(b.name, 'en') || (a.ele ?? -1e9) - (b.ele ?? -1e9))
  for (const pass of ordered) {
    const key = nameKey(pass.name)
    const same = byName.get(key) ?? []
    const twin = same.findIndex((other) => meters(other, pass) <= DUPLICATE_RADIUS_M)
    if (twin === -1) {
      same.push(pass)
      byName.set(key, same)
    } else if (same[twin].ele === undefined && pass.ele !== undefined) {
      same[twin] = pass
    }
  }
  const kept = []
  for (const list of byName.values()) kept.push(...list)
  return kept.sort((a, b) => a.lat - b.lat || a.lng - b.lng || a.name.localeCompare(b.name, 'en'))
}

export function toFeature({ lat, lng, ...properties }) {
  return { type: 'Feature', geometry: { type: 'Point', coordinates: [lng, lat] }, properties }
}

export function parseSequence(text) {
  const features = []
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\x1e/g, '').trim()
    if (line === '') continue
    try {
      features.push(JSON.parse(line))
    } catch {
      // a broken line is skipped
    }
  }
  return features
}

/** The GeoJSON file of a country and its manifest. */
export function build(country, text, now = new Date()) {
  const passes = dedupe(parseSequence(text).map(toPass).filter(Boolean))
  const data = Buffer.from(JSON.stringify({ type: 'FeatureCollection', features: passes.map(toFeature) }))
  const manifest = {
    version: MANIFEST_VERSION, country, generatedAt: now.toISOString(), count: passes.length, bytes: data.length,
    sha256: createHash('sha256').update(data).digest('hex'), source: 'geofabrik',
  }
  return { data, manifest, withEle: passes.filter((p) => p.ele !== undefined).length }
}

/** The country codes of geofabrik-extracts.txt: the only ones a merge reads. */
export async function listedCountries(file = COUNTRIES_FILE) {
  const text = await readFile(file, 'utf8')
  return new Set(text.split('\n').filter((line) => line.trim() !== '' && !line.startsWith('#')).map((line) => line.trim().split(/\s+/)[0]))
}

/**
 * The files of <osmDir>/passes merged into one FeatureCollection (the same name within 100 m, across the borders, once). Only the
 * countries of the list (a country removed from it, or left over, is not read). A country whose file is missing, whose manifest
 * is missing, of another version or country, or does not match (size, SHA-256: a truncated upload) is left out with a warning,
 * the others go on; nothing readable at all is an error.
 */
export async function merge(osmDir, countries) {
  const listed = countries ?? (await listedCountries())
  const dir = join(osmDir, 'passes')
  const files = (await readdir(dir).catch(() => [])).filter((f) => /^[A-Z]{2}\.geojson$/.test(f) && listed.has(f.slice(0, 2))).sort()
  const passes = []
  const warnings = []
  let used = 0
  for (const file of files) {
    const country = file.slice(0, 2)
    try {
      const data = await readFile(join(dir, file))
      const manifest = JSON.parse(await readFile(join(dir, `${country}.json`), 'utf8'))
      if (manifest.version !== MANIFEST_VERSION || manifest.country !== country) throw new Error('manifest of another version or country')
      if (manifest.bytes !== data.length || manifest.sha256 !== createHash('sha256').update(data).digest('hex')) throw new Error('does not match its manifest')
      const features = JSON.parse(data.toString('utf8')).features
      for (const feature of features) {
        const [lng, lat] = feature.geometry.coordinates
        passes.push({ ...feature.properties, lat, lng })
      }
      used += 1
    } catch (error) {
      warnings.push(`${country}: left out (${error.code === 'ENOENT' ? 'manifest missing' : error.message})`)
    }
  }
  if (used === 0 || passes.length === 0) throw new Error(`no readable pass file in ${dir}${warnings.length ? ` (${warnings.join('; ')})` : ''}`)
  const unique = dedupe(passes)
  return { json: JSON.stringify({ type: 'FeatureCollection', features: unique.map(toFeature) }), count: unique.length, files: used, warnings }
}

async function atomicWrite(path, content) {
  await writeFile(`${path}.part`, content)
  await rename(`${path}.part`, path)
}

async function main() {
  if (process.argv[2] === '--merge') {
    const [outFile, osmDir] = process.argv.slice(3)
    if (!outFile || !osmDir) {
      console.error('usage: to-passes.mjs --merge <outFile> <osmDir>')
      process.exit(2)
    }
    try {
      const { json, count, files, warnings } = await merge(osmDir)
      for (const warning of warnings) console.error(`warning: ${warning}`)
      await atomicWrite(outFile, json)
      console.log(`${count} passes from ${files} countries, ${Buffer.byteLength(json)} bytes`)
    } catch (error) {
      console.error(error.message)
      process.exit(1)
    }
    return
  }
  const [country, outDir] = process.argv.slice(2)
  if (!/^[A-Z]{2}$/.test(country ?? '') || !outDir) {
    console.error('usage: to-passes.mjs <CC> <outDir> < filtered.geojsonseq')
    process.exit(2)
  }
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const { data, manifest, withEle } = build(country, Buffer.concat(chunks).toString('utf8'))
  if (manifest.count === 0) {
    console.error(`${country}: no named mountain pass found, nothing written (the previous files are kept)`)
    return
  }
  const dir = join(outDir, 'passes')
  // a count that fell by more than half is a broken export (a wrong filter, a truncated extract): the previous file stays
  const previous = await readFile(join(dir, `${country}.json`), 'utf8').then((text) => JSON.parse(text).count, () => undefined)
  if (Number.isFinite(previous) && manifest.count < previous * (1 - MAX_DROP)) {
    console.error(`${country}: ${manifest.count} passes against ${previous} before (a drop of more than ${MAX_DROP * 100}%), refused, the previous files are kept`)
    process.exit(4)
  }
  await mkdir(dir, { recursive: true })
  // the data first, the manifest last
  await atomicWrite(join(dir, `${country}.geojson`), data)
  await atomicWrite(join(dir, `${country}.json`), JSON.stringify(manifest))
  console.log(`${country}: ${manifest.count} mountain passes (${withEle} with an altitude), ${manifest.bytes} bytes`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) await main()
