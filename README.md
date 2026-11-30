# VanFlow — OpenStreetMap campsites (method)

The VanFlow app shows campsites and motorhome areas from **OpenStreetMap** (© OpenStreetMap contributors, https://www.openstreetmap.org/copyright). For the countries it covers, it reads them from a local copy on its servers: a **derived database** of OpenStreetMap under the [Open Database License (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/).

As **article 4.6** of the ODbL requires, this repository offers the method that rebuilds that database from OpenStreetMap's data (§4.6 b). The rebuilt database **remains under the ODbL**; the code here is under the MIT licence (see `LICENSE`).

## Contents

| File | Role |
|---|---|
| `export.sh` | Downloads each country's extract, filters it with `osmium`, writes `<CC>.ndjson` and its manifest `<CC>.json` |
| `to-ndjson.mjs` | Turns the filtered extract (GeoJSON sequence) into one campsite per line, keeping only the listed keys |
| `geofabrik-extracts.txt` | The countries covered and their Geofabrik extract |

```sh
# needs bash, curl, osmium-tool, node >= 20, flock; WORK_DIR on a real disk (the France extract is ~5 GB)
./export.sh /srv/osm FR BE        # no country: every line of geofabrik-extracts.txt
```

## Every difference with OpenStreetMap

1. **Source**: the per-country extracts of [Geofabrik](https://download.geofabrik.de) (`<path>-latest.osm.pbf`), about once a month.
2. **Objects kept**: nodes, ways and relations tagged `tourism=camp_site` or `tourism=caravan_site` (`osmium tags-filter nwr/tourism=camp_site nwr/tourism=caravan_site`), and no other.
3. **Position**: a node keeps its own; a way or a relation gets the center of its bounding box, rounded to 7 decimals (what Overpass `out center` gives). Ids are `node/<n>`, `way/<n>`, `relation/<n>`.
4. **Keys kept**: `tourism`, `name`, `fee`, `charge`, `stars`, `website`, `contact:website`, `image`, `wikimedia_commons`, `phone`, `contact:phone`, `email`, `contact:email`, `maxheight`, `maxlength`, `maxweight`, `motorhome`, `power_supply`, `sanitary_dump_station`, `capacity`. Any other key is left out; empty values too.
5. **Import on the VanFlow servers** (not in these scripts):
   - an object without a `name` (after trimming), or without a usable position (latitude outside ±90, longitude outside ±180, or exactly 0,0), is left out;
   - a tag value longer than 2,100 characters is left out;
   - an id seen twice is kept once; an id already imported from another country's extract stays with that country.
6. **Nothing is added or corrected**: the values kept are OpenStreetMap's, unchanged.

A `type=site` relation tagged `tourism=camp_site` is not exported by `osmium` as an area, so it is missing from the copy.

### Overpass fallback

Where the local copy has no campsite, and only when the fallback is switched on (off by default), the servers may ask a public Overpass instance:

```
[out:json][timeout:20];nwr["tourism"~"^(camp_site|caravan_site)$"](around:<radius>,<lat>,<lng>);out tags center;
```

around a position rounded to 2 decimals; the result goes through the same rules (5) and is cached for 24 hours at most.

## About this repository

This repository is **published automatically** from VanFlow's own (private) repository, where these scripts are run and tested against the backend that imports their files: every change there is copied here, and nothing is edited here by hand. Issues are welcome; pull requests cannot be merged here.

## Attribution

Data © OpenStreetMap contributors, available under the Open Database License: https://www.openstreetmap.org/copyright.
