#!/usr/bin/env bash
# Installs a pinned veraPDF release, the PDF/A validator the PDF/A post-process requires.
# The release archive is verified against a fixed SHA-256 before anything in it runs.
#
# Usage: install-verapdf.sh [install-dir]   (default /opt/verapdf; needs a Java 11+ runtime on PATH)
set -euo pipefail

VERAPDF_VERSION="1.30.4"
VERAPDF_URL="https://software.verapdf.org/rel/1.30/verapdf-greenfield-${VERAPDF_VERSION}-installer.zip"
VERAPDF_SHA256="04415ef3f149526a3048b9889723e81320ddf013bd891bcc7f0f297f3eadcc23"
# The release archive is about 33 MB. curl refuses a larger announced download, and head stops one byte past the limit.
MAX_DOWNLOAD_BYTES=$((64 * 1024 * 1024))
# Keep the fetch loop within 180 s so verification, unpack, and installation finish inside the 240 s CI setup budget.
FETCH_BUDGET_SECONDS=180
ATTEMPT_MAX_TIME_SECONDS=60
RETRY_BACKOFF_SECONDS=5
INSTALL_DIR="${1:-/opt/verapdf}"

work="$(mktemp -d)"
trap 'rm -rf "${work:?}"' EXIT

# Retry stalled or slow downloads inside the fetch budget instead of hanging silently.
fetch_verapdf() {
  local attempt status fetch_start remaining attempt_max
  fetch_start=$SECONDS
  status=1
  for attempt in 1 2 3 4; do
    remaining=$((FETCH_BUDGET_SECONDS - (SECONDS - fetch_start)))
    if [ "$remaining" -le 0 ]; then
      echo "install-verapdf.sh: fetch budget of ${FETCH_BUDGET_SECONDS}s exhausted before attempt $attempt" >&2
      return 1
    fi
    attempt_max=$ATTEMPT_MAX_TIME_SECONDS
    if [ "$remaining" -lt "$attempt_max" ]; then
      attempt_max=$remaining
    fi
    status=0
    rm -f "$work/verapdf.zip"
    curl --proto '=https' --proto-redir '=https' --tlsv1.2 \
      --max-filesize "$MAX_DOWNLOAD_BYTES" \
      --connect-timeout 15 --max-time "$attempt_max" --speed-limit 10240 --speed-time 15 \
      --fail --silent --show-error --location \
      -o - "$VERAPDF_URL" | head -c "$((MAX_DOWNLOAD_BYTES + 1))" > "$work/verapdf.zip" || status=$?
    if [ "$(wc -c < "$work/verapdf.zip")" -gt "$MAX_DOWNLOAD_BYTES" ]; then
      echo "install-verapdf.sh: $VERAPDF_URL is larger than $MAX_DOWNLOAD_BYTES bytes" >&2
      return 1
    fi
    if [ "$status" -eq 0 ]; then
      return 0
    fi
    if [ "$status" -eq 63 ]; then
      echo "install-verapdf.sh: $VERAPDF_URL exceeds $MAX_DOWNLOAD_BYTES bytes (curl status 63)" >&2
      return 1
    fi
    if [ "$attempt" -lt 4 ]; then
      remaining=$((FETCH_BUDGET_SECONDS - (SECONDS - fetch_start)))
      if [ "$remaining" -le "$RETRY_BACKOFF_SECONDS" ]; then
        echo "install-verapdf.sh: fetch budget of ${FETCH_BUDGET_SECONDS}s exhausted after attempt $attempt (status $status)" >&2
        return 1
      fi
      sleep "$RETRY_BACKOFF_SECONDS"
    fi
  done
  echo "install-verapdf.sh: failed to download $VERAPDF_URL after 4 attempts (status $status)" >&2
  return 1
}

fetch_verapdf
echo "${VERAPDF_SHA256}  $work/verapdf.zip" | sha256sum --check --strict -
unzip -q "$work/verapdf.zip" -d "$work"

# Unattended installer answers: command-line tools only (the GUI pack is required by the installer).
cat > "$work/auto.xml" <<XML
<?xml version="1.0" encoding="UTF-8" standalone="no"?>
<AutomatedInstallation langpack="eng">
<com.izforge.izpack.panels.htmlhello.HTMLHelloPanel id="welcome"/>
<com.izforge.izpack.panels.target.TargetPanel id="install_dir"><installpath>${INSTALL_DIR}</installpath></com.izforge.izpack.panels.target.TargetPanel>
<com.izforge.izpack.panels.packs.PacksPanel id="sdk_pack_select">
<pack index="0" name="veraPDF GUI" selected="true"/>
<pack index="1" name="veraPDF Batch files" selected="true"/>
<pack index="2" name="veraPDF Validation model" selected="false"/>
<pack index="3" name="veraPDF Documentation" selected="false"/>
<pack index="4" name="veraPDF Sample Plugins" selected="false"/>
</com.izforge.izpack.panels.packs.PacksPanel>
<com.izforge.izpack.panels.install.InstallPanel id="install"/>
<com.izforge.izpack.panels.finish.FinishPanel id="finish"/>
</AutomatedInstallation>
XML

java -jar "$work/verapdf-greenfield-${VERAPDF_VERSION}/verapdf-izpack-installer-${VERAPDF_VERSION}.jar" "$work/auto.xml"
# Remove unused GUI fat JAR, GUI wrapper, and IzPack uninstaller (the CLI wrapper uses bin/cli-*.jar only).
rm -rf "${INSTALL_DIR:?}/bin"/gui-*.jar "${INSTALL_DIR:?}/verapdf-gui" "${INSTALL_DIR:?}/Uninstaller" "${INSTALL_DIR:?}/.installationinformation"
ln -sf "${INSTALL_DIR}/verapdf" /usr/local/bin/verapdf
verapdf --version
