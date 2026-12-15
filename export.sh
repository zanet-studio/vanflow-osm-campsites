#!/usr/bin/env bash
# Builds the OpenStreetMap campsite files the backend imports (#384), from the Geofabrik extracts.
# Runs on a separate machine, not on the API server (25 to 30 GB downloaded for all the countries,
# one at a time, each extract deleted once filtered: ~5 GB of disk at the peak for France).
#
#   export.sh <OUT_DIR> [CC ...]      e.g.  export.sh /srv/osm FR BE   (no country: all of geofabrik-extracts.txt)
#
# Per country it writes OUT_DIR/<CC>.ndjson then OUT_DIR/<CC>.json (the manifest: size, SHA-256, count, date),
# both atomically; a failed country leaves its previous files untouched. The same pass over the extract also writes the
# named mountain passes (#683, `n/mountain_pass=yes`): OUT_DIR/passes/<CC>.geojson and its manifest <CC>.json, merged for the
# map by scripts/tiles-passes.sh (a country with no named pass writes nothing there). Publish OUT_DIR to the place the
# backend's OSM_IMPORT_SOURCE points at (rsync / scp to a directory, or upload to a bucket served over https):
# leave the hidden .work / .lock out and put the manifests last, e.g. `rsync -a --exclude='.*' --delay-updates OUT_DIR/ host:/srv/osm/`
# (a manifest read before its data is refused by the checksum and the next 6-hourly run picks it up anyway).
# Needs: bash, curl, osmium-tool, node >= 20, flock. Reads only public OpenStreetMap data.
#
# Environment: WORK_DIR (scratch space, default OUT_DIR/.work: on a real disk, NOT a tmpfs such as /tmp on many systems,
# which is RAM and fills up with the France extract, 4.8 GB), GEOFABRIK_BASE (default https://download.geofabrik.de),
# PAUSE_SECONDS (between two downloads, default 30: Geofabrik asks to be used gently), KEEP_PBF=1 (keep the extracts),
# DOWNLOAD_ATTEMPTS (default 5) and DOWNLOAD_RETRY_DELAY (seconds, default 30): a download cut halfway (curl 56, unexpected
# EOF, seen after 33 minutes on Austria) is resumed from the same file, not started again.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="${1:?usage: export.sh <OUT_DIR> [CC ...]}"
shift || true
base="${GEOFABRIK_BASE:-https://download.geofabrik.de}"
pause="${PAUSE_SECONDS:-30}"
work="${WORK_DIR:-$out/.work}"
attempts="${DOWNLOAD_ATTEMPTS:-5}"
retry_delay="${DOWNLOAD_RETRY_DELAY:-30}"
[[ "$attempts" =~ ^[1-9][0-9]*$ ]] || { echo "DOWNLOAD_ATTEMPTS must be a positive whole number" >&2; exit 1; }
[[ "$retry_delay" =~ ^[0-9]+$ ]] || { echo "DOWNLOAD_RETRY_DELAY must be a number of seconds" >&2; exit 1; }

for tool in curl osmium node flock; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 1; }
done

mkdir -p "$out" "$work"
# osmium, curl and node write their temporary files to TMPDIR: keep them on the work disk, never the /tmp tmpfs (3 GB, RAM)
export TMPDIR="$work"

# an interrupted run leaves no half-downloaded file behind (the published files are only ever replaced atomically)
trap 'rm -f "$work"/*.part' EXIT

# one run at a time on the same output
exec 9>"$out/.lock"
flock -n 9 || { echo "another export is running on $out" >&2; exit 1; }

extract_of() { awk -v cc="$1" '$1 == cc { print $2 }' "$here/geofabrik-extracts.txt"; }

if [ "$#" -gt 0 ]; then countries=("$@"); else mapfile -t countries < <(awk '!/^#/ && NF { print $1 }' "$here/geofabrik-extracts.txt"); fi

# Downloads one extract to $2, resuming a cut transfer (-C -: Geofabrik serves byte ranges) up to $attempts times. curl's own
# --retry is not used: it restarts the file from zero. A leftover of another run is another version of the extract, never
# resumed: it is removed first. A "latest" file replaced while we resume does not match the bytes already written, and
# osmium refuses it: the country fails, loudly, and keeps its previous files.
download() {
  local url="$1" dest="$2" attempt
  rm -f "$dest"
  for ((attempt = 1; attempt <= attempts; attempt++)); do
    curl -fsSL -C - -o "$dest" "$url" && return 0
    if [ "$attempt" -lt "$attempts" ]; then
      echo "${cc:-?}: download interrupted, attempt $attempt of $attempts, resuming in ${retry_delay}s" >&2
      sleep "$retry_delay"
    fi
  done
  return 1
}

failed=()
passes_failed=()
first=1
for cc in "${countries[@]}"; do
  if ! [[ "$cc" =~ ^[A-Z]{2}$ ]]; then echo "invalid country code: $cc" >&2; failed+=("$cc"); continue; fi
  path="$(extract_of "$cc")"
  if [ -z "$path" ]; then echo "$cc: no Geofabrik extract listed in geofabrik-extracts.txt" >&2; failed+=("$cc"); continue; fi
  [ "$first" = 1 ] || sleep "$pause"
  first=0

  pbf="$work/$cc.osm.pbf"; filtered="$work/$cc.camp.osm.pbf"; seq="$work/$cc.geojsonseq"
  echo "$cc: downloading $path"
  if download "$base/$path-latest.osm.pbf" "$pbf.part" \
    && mv "$pbf.part" "$pbf" \
    && osmium tags-filter --overwrite -o "$filtered" "$pbf" nwr/tourism=camp_site nwr/tourism=caravan_site n/mountain_pass=yes \
    && osmium export --overwrite -f geojsonseq --add-unique-id=type_id -o "$seq" "$filtered" \
    && node "$here/to-ndjson.mjs" "$cc" "$out" < "$seq"; then
    # the passes are a side product of the same extract: their failure never undoes nor hides the campsites just written
    if ! node "$here/to-passes.mjs" "$cc" "$out" < "$seq"; then
      echo "$cc: passes failed, campsites written (the previous passes files are kept)" >&2
      passes_failed+=("$cc")
    fi
  else
    echo "$cc: export failed, previous files kept" >&2
    failed+=("$cc")
  fi
  rm -f "$pbf.part" "$filtered" "$seq"
  [ "${KEEP_PBF:-0}" = 1 ] || rm -f "$pbf"
done

if [ "${#passes_failed[@]}" -gt 0 ]; then echo "passes failed (campsites written): ${passes_failed[*]}" >&2; fi
if [ "${#failed[@]}" -gt 0 ]; then echo "failed: ${failed[*]}" >&2; fi
if [ "${#failed[@]}" -gt 0 ] || [ "${#passes_failed[@]}" -gt 0 ]; then exit 1; fi
