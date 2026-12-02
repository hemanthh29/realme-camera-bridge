#!/usr/bin/env bash
set -euo pipefail

project_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
dist_root="$project_root/dist"
artifact="$dist_root/realme-camera-tv.wgt"

if command -v tizen >/dev/null 2>&1 && [[ -n "${TIZEN_PROFILE:-}" ]]; then
  tizen build-web -- "$project_root/tv-app"
  tizen package -t wgt -s "$TIZEN_PROFILE" -- "$project_root/tv-app/.buildResult"
  signed_artifact="$project_root/tv-app/.buildResult/Realme Camera Bridge.wgt"
  if [[ ! -f "$signed_artifact" ]]; then
    signed_artifact=$(find "$project_root/tv-app/.buildResult" -maxdepth 1 -type f -name '*.wgt' ! -name 'realme-camera-tv.wgt' -printf '%T@ %p\n' | sort -nr | head -n 1 | cut -d' ' -f2-)
  fi
  if [[ -z "$signed_artifact" ]]; then
    echo "Tizen CLI completed but did not create a WGT package." >&2
    exit 1
  fi
  mkdir -p "$dist_root"
  install_artifact="$project_root/tv-app/.buildResult/realme-camera-tv.wgt"
  cp "$signed_artifact" "$install_artifact"
  cp "$install_artifact" "$artifact"
  echo "Created signed Tizen package: $artifact"
  echo "Install with: tizen install -n realme-camera-tv.wgt -t <TV target> -- $project_root/tv-app/.buildResult"
  exit 0
fi

if ! command -v zip >/dev/null 2>&1; then
  echo "zip is required to package the Tizen Web app." >&2
  exit 1
fi

mkdir -p "$dist_root"
rm -f "$artifact"
(cd "$project_root/tv-app" && zip -X -q "$artifact" config.xml index.html app.js hevc-mse.js styles.css realme-camera-tv-icon.png icon.svg)
echo "Created unsigned Tizen package: $artifact"
echo "Install Tizen Studio and the TV extension, create a certificate profile, then rerun with TIZEN_PROFILE=<profile-name> to build and sign."
