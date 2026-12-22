#!/usr/bin/env bash
# Builds the pinned LibreDWG release and installs its `dwg2dxf` program (the DWG reader of the DWG to DXF step) and its
# `dxf2dwg` program (the DWG writer of the DXF to DWG and DWG to DWG steps).
# LibreDWG is GPL-3.0-or-later. The programs are built from the unmodified release archive, linked statically (so they
# need nothing but the C library at run time) and used only as separate programs: they are never linked into the
# application. The archive is verified against a fixed SHA-256 before anything in it runs.
#
# The pin is the 0.15.1 development snapshot 0.15.9622 of 2026-12-11, after the 0.15 release of 2026-11-28. The release
# fixes the heap overflow in the R2004 section decompressor (GHSA-qg2f-8389-w95j) completely and writes every DWG version;
# the snapshot includes the fixes that followed (including the writer's R2004 and R2010 output of an entity-only drawing).
# Bump LIBREDWG_VERSION and LIBREDWG_SHA256 together (the digest is the `tar.xz` line of the release notes) and run
# tests/cad-dwg-reader.test.ts, tests/cad-dwg-writer.test.ts and the fuzz suite before moving the pin.
#
# Usage: install-libredwg.sh [install-dir]   (default /opt/libredwg; needs a C compiler, make, curl and xz)
# With LIBREDWG_DOWNLOADS set (CI), a download kept there from an earlier run is used when its digest still matches, and a fresh
# one is kept there for the next run. The digest is checked on every use either way.
# Installs <install-dir>/bin/dwg2dxf and <install-dir>/bin/dxf2dwg and the licence text at
# <install-dir>/share/doc/libredwg/copyright, and links the programs into /usr/local/bin when it is run as root and the
# directory is not /usr/local.
set -euo pipefail

LIBREDWG_VERSION="0.15.9622"
LIBREDWG_SHA256="f0c30ee09ab512675afed15bd0e01b544ecc668ab1ce693a175bdca905340534"
LIBREDWG_URL="https://github.com/LibreDWG/libredwg/releases/download/${LIBREDWG_VERSION}/libredwg-${LIBREDWG_VERSION}.tar.xz"
# The archive is about 14 MB. curl refuses a download whose announced size is larger, and fetch stops reading at the bound
# plus one byte whatever the server announces, so that nothing larger than the bound is written before its digest is checked.
MAX_DOWNLOAD_BYTES=$((32 * 1024 * 1024))
# A stalled or reset connection is retried a bounded number of times for transient network failures only, within this
# budget, so a temporary outage does not hold the setup to its task limit.
FETCH_BUDGET_SECONDS=120
ATTEMPT_MAX_TIME_SECONDS=60
FETCH_ATTEMPTS=3
RETRY_BACKOFF_SECONDS=10
INSTALL_DIR="${1:-/opt/libredwg}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fetch() {
  local dest="$1" url="$2" attempt status started remaining attempt_max
  started=$SECONDS
  status=1
  for ((attempt = 1; attempt <= FETCH_ATTEMPTS; attempt++)); do
    remaining=$((FETCH_BUDGET_SECONDS - (SECONDS - started)))
    if [ "$remaining" -le 0 ]; then
      echo "install-libredwg.sh: fetch budget of ${FETCH_BUDGET_SECONDS}s exhausted before attempt $attempt" >&2
      return 1
    fi
    attempt_max=$ATTEMPT_MAX_TIME_SECONDS
    if [ "$remaining" -lt "$attempt_max" ]; then
      attempt_max=$remaining
    fi
    rm -f "$dest.partial"
    status=0
    curl --proto '=https' --proto-redir '=https' --tlsv1.2 \
      --max-filesize "$MAX_DOWNLOAD_BYTES" --fail --silent --show-error --location \
      --connect-timeout 15 --max-time "$attempt_max" --speed-limit 10240 --speed-time 20 \
      -o - "$url" | head -c "$((MAX_DOWNLOAD_BYTES + 1))" > "$dest.partial" || status=$?
    if [ "$(wc -c < "$dest.partial")" -gt "$MAX_DOWNLOAD_BYTES" ]; then
      rm -f "$dest.partial"
      echo "install-libredwg.sh: $url is larger than $MAX_DOWNLOAD_BYTES bytes" >&2
      return 1
    fi
    if [ "$status" -eq 0 ]; then
      mv "$dest.partial" "$dest"
      return 0
    fi
    rm -f "$dest.partial"
    if [ "$status" -eq 63 ]; then
      echo "install-libredwg.sh: $url exceeds $MAX_DOWNLOAD_BYTES bytes (curl status 63)" >&2
      return 1
    fi
    case "$status" in
      5 | 6 | 7 | 16 | 18 | 28 | 35 | 52 | 55 | 56 | 92) ;;
      *)
        echo "install-libredwg.sh: the download of $url failed with non-transient status $status" >&2
        return 1
        ;;
    esac
    if [ "$attempt" -lt "$FETCH_ATTEMPTS" ]; then
      remaining=$((FETCH_BUDGET_SECONDS - (SECONDS - started)))
      if [ "$remaining" -le "$RETRY_BACKOFF_SECONDS" ]; then
        echo "install-libredwg.sh: fetch budget of ${FETCH_BUDGET_SECONDS}s exhausted after attempt $attempt (status $status)" >&2
        return 1
      fi
      sleep "$RETRY_BACKOFF_SECONDS"
    fi
  done
  echo "install-libredwg.sh: failed to download $url after $FETCH_ATTEMPTS attempts (status $status)" >&2
  return 1
}

# With LIBREDWG_DOWNLOADS set (CI), a download kept there from an earlier run is used when its digest still matches, and a fresh
# one is kept there for the next run. The digest is checked on every use either way.
cached_fetch() {
  local name="$1" url="$2" sum="$3"
  if [ -n "${LIBREDWG_DOWNLOADS:-}" ] && echo "${sum}  ${LIBREDWG_DOWNLOADS}/${name}" | sha256sum --check --strict --status - 2> /dev/null; then
    cp "${LIBREDWG_DOWNLOADS}/${name}" "$work/${name}"
  else
    fetch "$work/${name}" "$url"
  fi
  echo "${sum}  $work/${name}" | sha256sum --check --strict -
  if [ -n "${LIBREDWG_DOWNLOADS:-}" ]; then
    mkdir -p "$LIBREDWG_DOWNLOADS"
    cp "$work/${name}" "${LIBREDWG_DOWNLOADS}/${name}"
  fi
}

archive="libredwg-${LIBREDWG_VERSION}.tar.xz"
cached_fetch "$archive" "$LIBREDWG_URL" "$LIBREDWG_SHA256"
tar -xJf "$work/$archive" -C "$work"
source_dir="$work/libredwg-${LIBREDWG_VERSION}"

# The archive has no .git directory, so configure builds it with the settings of an official release (no unstable objects,
# no unknown versions) without --enable-release, which since 0.15 also demands GNU plotutils for the `dwgplot` program.
# The writer stays enabled (the default): `dxf2dwg` needs it. Bindings, documentation and shared libraries are not needed
# for two command-line programs. JSON and GeoJSON in/out modules are not used by `dwg2dxf` or `dxf2dwg` and the two targets
# are built in one pass, so dependency tracking and libtool's lock are unnecessary. -O1 keeps the same hardening flags while
# cutting the cold build under the CI setup time limit; the cache misses once per pin and script change.
cd "$source_dir"
./configure \
  --prefix="$INSTALL_DIR" \
  --disable-bindings \
  --disable-docs \
  --disable-python \
  --disable-json \
  --disable-shared \
  --enable-static \
  --disable-dependency-tracking \
  --disable-libtool-lock \
  --without-libiconv-prefix \
  CFLAGS="-O1 -D_FORTIFY_SOURCE=2 -fstack-protector-strong" \
  > "$work/configure.log" 2>&1 || { tail -n 40 "$work/configure.log" >&2; exit 1; }
jobs="$(nproc 2> /dev/null || echo 2)"
{ make -j"$jobs" -C src && make -C programs dwg2dxf dxf2dwg; } > "$work/make.log" 2>&1 || { tail -n 40 "$work/make.log" >&2; exit 1; }

install -d "$INSTALL_DIR/bin" "$INSTALL_DIR/share/doc/libredwg"
install -m 0755 programs/dwg2dxf "$INSTALL_DIR/bin/dwg2dxf"
install -m 0755 programs/dxf2dwg "$INSTALL_DIR/bin/dxf2dwg"
# The Debian-style name, so the image collects it into /licenses with the system notices.
install -m 0644 COPYING "$INSTALL_DIR/share/doc/libredwg/copyright"
printf 'GNU LibreDWG %s, unmodified, built from %s\nSHA-256 %s\n' "$LIBREDWG_VERSION" "$LIBREDWG_URL" "$LIBREDWG_SHA256" > "$INSTALL_DIR/share/doc/libredwg/SOURCE"

if [ "$(id -u)" -eq 0 ] && [ "$INSTALL_DIR" != "/usr/local" ]; then
  ln -sf "$INSTALL_DIR/bin/dwg2dxf" /usr/local/bin/dwg2dxf
  ln -sf "$INSTALL_DIR/bin/dxf2dwg" /usr/local/bin/dxf2dwg
fi
"$INSTALL_DIR/bin/dwg2dxf" --version
"$INSTALL_DIR/bin/dxf2dwg" --version
