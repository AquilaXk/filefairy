#!/usr/bin/env bash
# Installs the optional learned OCR layout model (`src/lib/conversions/ocr-layout-onnx.ts`):
# `docling-project/docling-layout-heron-onnx` (RT-DETR v2, Apache-2.0, pinned Hugging Face revision).
# The model is opt-in (`EASYCONVERT_OCR_LAYOUT_ONNX=off` by default) and is NOT baked into `Dockerfile.worker`.
# Every file is downloaded over TLS 1.2+ with a hard byte bound and checked against a pinned SHA-256 before installation.
#
# Usage: install-onnx-layout-model.sh [install-dir]   (default /opt/ocr-layout-onnx; needs curl and sha256sum or shasum)
# With ONNX_LAYOUT_DOWNLOADS set, verified downloads are cached there across runs; the SHA-256 is verified on every use.
set -euo pipefail

HF_REPO="docling-project/docling-layout-heron-onnx"
HF_REVISION="40bde044036bb181c130ddf6c51792187268748f"
HF_BASE="https://huggingface.co/${HF_REPO}/resolve/${HF_REVISION}"

MODEL_FILE="model.onnx"
MODEL_BYTES="171220471"
MODEL_SHA256="59c81a3a2923042d85034ffc487f8f47e4854117e879aef89b2b9f728fb4922a"

CONFIG_FILE="config.json"
CONFIG_SHA256="c6e67b6cdf64fa245779d0409bb994aa96e8c1790e15ec07a65843628e232180"

PREPROCESSOR_FILE="preprocessor_config.json"
PREPROCESSOR_SHA256="54d086cf0d7d371f7fac36e5d3a0dae31e211298affc816106cc376506799d58"

APACHE_LICENSE_URL="https://www.apache.org/licenses/LICENSE-2.0.txt"
APACHE_LICENSE_SHA256="cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"

# Hard ceiling (200 MiB) safely above the 171,220,471-byte model.onnx weight file.
MAX_DOWNLOAD_BYTES=$((200 * 1024 * 1024))
INSTALL_DIR="${1:-/opt/ocr-layout-onnx}"

work="$(mktemp -d)"
trap 'rm -rf "${work:?}"' EXIT

verify_sha256() {
  local expected="$1" file="$2" actual
  if command -v sha256sum >/dev/null 2>&1; then
    echo "${expected}  ${file}" | sha256sum --check --strict -
  else
    actual="$(shasum -a 256 "${file}" | awk '{print $1}')"
    if [ "${actual}" != "${expected}" ]; then
      echo "install-onnx-layout-model.sh: SHA-256 mismatch for ${file}: expected ${expected}, got ${actual}" >&2
      return 1
    fi
  fi
}

fetch() {
  local status=0
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 --max-filesize "${MAX_DOWNLOAD_BYTES}" \
    --fail --silent --show-error --location --retry 6 --retry-delay 10 -o - "$2" \
    | head -c "$((MAX_DOWNLOAD_BYTES + 1))" > "$1" || status=$?
  if [ "$(wc -c < "$1")" -gt "${MAX_DOWNLOAD_BYTES}" ]; then
    echo "install-onnx-layout-model.sh: $2 exceeds ${MAX_DOWNLOAD_BYTES} bytes" >&2
    exit 1
  fi
  if [ "${status}" -ne 0 ]; then
    echo "install-onnx-layout-model.sh: download of $2 failed (status ${status})" >&2
    exit 1
  fi
}

download_checked() {
  local url="$1" sum="$2" cached
  cached="${sum:0:16}-$(basename "${url}")"
  if [ -n "${ONNX_LAYOUT_DOWNLOADS:-}" ] && [ -f "${ONNX_LAYOUT_DOWNLOADS}/${cached}" ] && verify_sha256 "${sum}" "${ONNX_LAYOUT_DOWNLOADS}/${cached}" >/dev/null 2>&1; then
    cp "${ONNX_LAYOUT_DOWNLOADS}/${cached}" "${work}/${cached}"
  else
    fetch "${work}/${cached}" "${url}"
  fi
  verify_sha256 "${sum}" "${work}/${cached}"
  if [ -n "${ONNX_LAYOUT_DOWNLOADS:-}" ]; then
    mkdir -p "${ONNX_LAYOUT_DOWNLOADS}"
    cp "${work}/${cached}" "${ONNX_LAYOUT_DOWNLOADS}/${cached}"
  fi
  downloaded="${work}/${cached}"
}

place() {
  mkdir -p "$(dirname "${INSTALL_DIR}/$2")"
  install -m 0644 "$1" "${INSTALL_DIR}/$2"
}

install_from() {
  download_checked "$1" "$2"
  place "${downloaded}" "$3"
}

install_from "${HF_BASE}/${MODEL_FILE}" "${MODEL_SHA256}" "${MODEL_FILE}"
install_from "${HF_BASE}/${CONFIG_FILE}" "${CONFIG_SHA256}" "${CONFIG_FILE}"
install_from "${HF_BASE}/${PREPROCESSOR_FILE}" "${PREPROCESSOR_SHA256}" "${PREPROCESSOR_FILE}"
install_from "${APACHE_LICENSE_URL}" "${APACHE_LICENSE_SHA256}" "licenses/docling-layout-heron.LICENSE"

cat > "${INSTALL_DIR}/NOTICE" <<NOTICE
ONNX Learned Document Layout Model (Opt-In)

model.onnx                docling-layout-heron-onnx (RT-DETR v2, ${MODEL_BYTES} bytes)  sha256 ${MODEL_SHA256}
config.json               RT-DETR v2 id2label configuration (17 classes)                sha256 ${CONFIG_SHA256}
preprocessor_config.json  RTDetrImageProcessor config (640x640, do_rescale=false)       sha256 ${PREPROCESSOR_SHA256}

Source repository: https://huggingface.co/${HF_REPO}
Pinned revision:   ${HF_REVISION}
Model license:     Apache License 2.0 (licenses/docling-layout-heron.LICENSE, sha256 ${APACHE_LICENSE_SHA256})
Base model:        docling-project/docling-layout-heron (Apache License 2.0)

Training data provenance (Livathinos et al., arXiv:2509.11720):
  - canonical-DocLayNet  (CDLA-Permissive-1.0)
  - WordScape            (CC BY-SA 4.0)
  - DocLayNet-v2         (internal unpublished IBM dataset)

The ONNX file is read as data by onnxruntime-node (MIT) inside the sandboxed helper process
ocr-layout-onnx-child. No model weights are modified or redistributed inside the EasyConvert
repository or default worker image.
NOTICE

echo "installed the ONNX layout model in ${INSTALL_DIR}"
