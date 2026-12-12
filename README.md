# VanFlow — OpenStreetMap campsites (method)

The VanFlow app shows campsites, motorhome areas and mountain passes from **OpenStreetMap** (© OpenStreetMap contributors, https://www.openstreetmap.org/copyright). For the countries it covers, it reads them from a local copy on its servers: a **derived database** of OpenStreetMap under the [Open Database License (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/).

As **article 4.6** of the ODbL requires, this repository offers the method that rebuilds that database from OpenStreetMap's data (§4.6 b). The rebuilt database **remains under the ODbL**; the code here is under the MIT licence (see `LICENSE`).

## Contents

| File | Role |
|---|---|
| `export.sh` | Downloads each country's extract, filters it once with `osmium`, writes the campsites `<CC>.ndjson` and its manifest `<CC>.json`, and the mountain passes `passes/<CC>.geojson` and its manifest `passes/<CC>.json` |
| `to-ndjson.mjs` | Turns the filtered extract (GeoJSON sequence) into one campsite per line, keeping only the listed keys |
| `to-passes.mjs` | Turns the same filtered extract into the named mountain passes (GeoJSON), cleaning the altitude and dropping duplicates; `--merge` joins the countries into the one file the map draws |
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

## Mountain passes (the map's names and altitudes)

The same extract is filtered once for both: `osmium tags-filter nwr/tourism=camp_site nwr/tourism=caravan_site n/mountain_pass=yes`. From it `to-passes.mjs` writes, per country, `passes/<CC>.geojson` (a GeoJSON FeatureCollection of points, sorted by position) and its manifest, and `to-passes.mjs --merge` joins the countries into one file that the map draws as a name with its altitude (two lines, "Col du Galibier" then "2 642 m" in French, "2,642 m" in English). Every difference with OpenStreetMap:

1. **Objects kept**: nodes tagged `mountain_pass=yes`, and no other (a `natural=saddle` alone is a dip in the relief, not a pass; ways and relations are not kept).
2. **Name**: the `name` tag, else `name:en`, else `name:fr`; trimmed, runs of spaces and control characters collapsed to one space, cut at 100 characters. A pass with no name is left out. `name:fr` and `name:en` are kept when they exist and differ from the name.
3. **Altitude**: the `ele` tag is read as a number of meters and rounded to a whole meter: `2642`, `2642.4`, `2642,4`, `2 642` (groups of three digits), `2'642`, `2642 m`, `2642 metres` and a value in feet (`8000 ft`, converted) are understood; in a list (`2642;2650`) the first value that reads is taken. A value that cannot be read with certainty (`2.642` and `2,642`, where a thousands separator and a decimal one cannot be told apart, `80 90`, a range, text, a value outside -500 to 9,000 m) gives **no altitude**: the pass is kept without one, never with a guess.
4. **Position**: the node's own, rounded to 6 decimals; a pass at exactly 0,0 or outside the latitude and longitude bounds is left out.
5. **Duplicates**: two passes with the same name (case, accents and every space ignored: `Col A`, `Col  A`, `ColA` and `Côl A` are one name) less than 100 m apart are one pass: the one with an altitude is kept, else the first. The same rule joins the countries (a pass on a border is in two extracts). Two different names at one place are both kept.
6. **Keys kept**: `name`, `name:fr`, `name:en` and `ele` (as a whole number of meters) only. Any other key is left out; nothing is added.

## About this repository

This repository is **published automatically** from VanFlow's own (private) repository, where these scripts are run and tested against the backend that imports their files: every change there is copied here, and nothing is edited here by hand. Issues are welcome; pull requests cannot be merged here.

## Attribution

Data © OpenStreetMap contributors, available under the Open Database License: https://www.openstreetmap.org/copyright.
