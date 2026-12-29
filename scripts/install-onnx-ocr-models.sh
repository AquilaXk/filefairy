#!/usr/bin/env bash
# Installs the models of the ONNX OCR engine (src/lib/conversions/ocr-onnx.ts): the PP-OCRv5 mobile text detector, the PP-OCRv5
# mobile textline 180-degree orientation classifier, the PP-OCRv5 Korean, English, CJK, Latin, Arabic, and East Slavic mobile line
# recognizers, each recognizer's character list, and the lazy-loaded Kraken PP-OCRv6 small HTR cursive recognizer with its codec.
# The PP-OCRv5 weights are PaddleOCR's (Apache-2.0), converted to ONNX and published by the RapidOCR project (Apache-2.0) at a tagged
# release; the HTR weights are Benjamin Kiessling's / Inria's Kraken PP-OCRv6 small model (Apache-2.0, Zenodo 21788405), exported to
# ONNX at a pinned commit; all are data read by onnxruntime, never code that runs. Each file is verified against a fixed SHA-256
# before it is copied, and all sixteen are written under the names the engine reads (det.onnx; cls.onnx for suspect-line 180-degree
# orientation classification; rec.onnx and dict.txt for Korean; rec-eng.onnx and dict-eng.txt for English; rec-cjk.onnx and
# dict-cjk.txt for CJK; rec-latin.onnx and dict-latin.txt for Latin; rec-arabic.onnx and dict-arabic.txt for Arabic; rec-eslav.onnx
# and dict-eslav.txt for East Slavic; rec-htr.onnx and dict-htr.json for selective English cursive HTR rescue) beside a NOTICE that
# says where they come from and under which licence.
#
# The licence texts that travel with the models and the runtime are installed beside them under <install-dir>/licenses, each checked against a
# fixed SHA-256. The MIT text of onnxruntime and its ThirdPartyNotices.txt (the notices of the libraries its native library is built from: protobuf,
# abseil, Eigen, onnx, re2, flatbuffers, cpuinfo and others; the npm package ships neither file) are read as data from the onnxruntime wheel of the
# same version on PyPI, which carries both, and the wheel is pinned by its published SHA-256. The Apache-2.0 texts of PaddleOCR (the weights),
# RapidOCR (the conversion), and Kraken (the HTR weights) are taken from a tagged commit, not a branch. None of those projects has a NOTICE file;
# the NOTICE written here says where the models come from. Dockerfile.worker copies them to /licenses.
#
# Bump ONNX_OCR_RELEASE and the fourteen PP-OCRv5 digests together (and HTR_HF_COMMIT / HTR_* digests together), and run
# tests/ocr-onnx-real.test.ts with the new files before moving the pin. Bump ORT_WHEEL_URL and the three ORT_ digests with the
# onnxruntime-node version in package.json (the wheel of the same version, from the PyPI JSON API of that release:
# https://pypi.org/pypi/onnxruntime/<version>/json), and check that both members still hash to the pinned digests.
#
# Usage: install-onnx-ocr-models.sh [install-dir]   (default /opt/ocr-onnx; needs curl, sha256sum and unzip)
# With ONNX_OCR_DOWNLOADS set (CI), a download kept there from an earlier run is used when its digest still matches, and a fresh one is
# kept there for the next run; the digest is checked on every use either way. The files are about 105 MB in all (the onnxruntime wheel is 24 MB).
set -euo pipefail

ONNX_OCR_RELEASE="v3.10.0"
ONNX_OCR_BASE="https://www.modelscope.cn/models/RapidAI/RapidOCR/resolve/${ONNX_OCR_RELEASE}"
DET_PATH="onnx/PP-OCRv5/det/ch_PP-OCRv5_det_mobile.onnx"
DET_SHA256="4d97c44a20d30a81aad087d6a396b08f786c4635742afc391f6621f5c6ae78ae"
CLS_PATH="onnx/PP-OCRv5/cls/ch_PP-LCNet_x0_25_textline_ori_cls_mobile.onnx"
CLS_SHA256="54379ae5174d026780215fc748a7f31910dee36818e63d49e17dc598ecc82df7"
REC_PATH="onnx/PP-OCRv5/rec/korean_PP-OCRv5_rec_mobile.onnx"
REC_SHA256="cd6e2ea50f6943ca7271eb8c56a877a5a90720b7047fe9c41a2e541a25773c9b"
DICT_PATH="paddle/PP-OCRv5/rec/korean_PP-OCRv5_rec_mobile/ppocrv5_korean_dict.txt"
DICT_SHA256="a88071c68c01707489baa79ebe0405b7beb5cca229f4fc94cc3ef992328802d7"
EN_REC_PATH="onnx/PP-OCRv5/rec/en_PP-OCRv5_rec_mobile.onnx"
EN_REC_SHA256="c3461add59bb4323ecba96a492ab75e06dda42467c9e3d0c18db5d1d21924be8"
EN_DICT_PATH="paddle/PP-OCRv5/rec/en_PP-OCRv5_rec_mobile/ppocrv5_en_dict.txt"
EN_DICT_SHA256="e025a66d31f327ba0c232e03f407ae8d105e1e709e7ccb3f408aa778c24e70d6"
CJK_REC_PATH="onnx/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile.onnx"
CJK_REC_SHA256="5825fc7ebf84ae7a412be049820b4d86d77620f204a041697b0494669b1742c5"
CJK_DICT_PATH="paddle/PP-OCRv5/rec/ch_PP-OCRv5_rec_mobile/ppocrv5_dict.txt"
CJK_DICT_SHA256="d1979e9f794c464c0d2e0b70a7fe14dd978e9dc644c0e71f14158cdf8342af1b"
LATIN_REC_PATH="onnx/PP-OCRv5/rec/latin_PP-OCRv5_rec_mobile.onnx"
LATIN_REC_SHA256="b20bd37c168a570f583afbc8cd7925603890efbcdc000a59e22c269d160b5f5a"
LATIN_DICT_PATH="paddle/PP-OCRv5/rec/latin_PP-OCRv5_rec_mobile/ppocrv5_latin_dict.txt"
LATIN_DICT_SHA256="3c0a8a79b612653c25f765271714f71281e4e955962c153e272b7b8c1d2b13ff"
ARABIC_REC_PATH="onnx/PP-OCRv5/rec/arabic_PP-OCRv5_rec_mobile.onnx"
ARABIC_REC_SHA256="c1192e632d0baa9146ae5b756a0e635e3dc63c1733737ebfd1629e87144e9295"
ARABIC_DICT_PATH="paddle/PP-OCRv5/rec/arabic_PP-OCRv5_rec_mobile/ppocrv5_arabic_dict.txt"
ARABIC_DICT_SHA256="7f92f7dbb9b75a4787a83bfb4f6d14a8ab515525130c9d40a9036f61cf6999e9"
ESLAV_REC_PATH="onnx/PP-OCRv5/rec/eslav_PP-OCRv5_rec_mobile.onnx"
ESLAV_REC_SHA256="08705d6721849b1347d26187f15a5e362c431963a2a62bfff4feac578c489aab"
ESLAV_DICT_PATH="paddle/PP-OCRv5/rec/eslav_PP-OCRv5_rec_mobile/ppocrv5_eslav_dict.txt"
ESLAV_DICT_SHA256="3e95f1581557162870cacdba5af91a4c6be2890710d395b0c3c7578e7ee5e6eb"
HTR_HF_COMMIT="a1407c6f95a480177421d289d9d17df4f2e44d18"
HTR_HF_BASE="https://huggingface.co/Magn1mf/pp-ocrv6-small-htr-onnx/resolve/${HTR_HF_COMMIT}"
HTR_REC_PATH="htr-small-fp32.onnx"
HTR_REC_SHA256="8a9442932438bd8b41506f863fd59e3d9708463472e403f8e1deef78e2b5c3a4"
HTR_DICT_PATH="codec.json"
HTR_DICT_SHA256="2e4a7f570276883c105eb9b12658e4ecf5fb094376d68080f56ee1e3684db39c"
ORT_VERSION="1.31.1"
ORT_WHEEL_URL="https://files.pythonhosted.org/packages/eb/27/c6a823bac55b2977bea2027c3ec9393a2c1002cb9a09eb40354563e02730/onnxruntime-1.31.1-cp312-cp312-manylinux_2_28_x86_64.whl"
ORT_WHEEL_SHA256="1f3dea47f2f0e5117c2404cea7d21fd253ae7836a3bf167a501cdfbb2600d536"
ORT_LICENSE_SHA256="2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c"
ORT_NOTICES_SHA256="143764b952fdb1a7c69ce653bfba74a7744d6a8a573bfb73e235fba356c83de3"
PADDLEOCR_TAG="v3.7.0"
PADDLEOCR_COMMIT="b03f46425e8ff4442b268ce449e3eef758146cd4"
PADDLEOCR_LICENSE_SHA256="3840c5c0c61c294264d2dd77b8777be6ddd90121ef4e0e64abcd22edea581d6e"
RAPIDOCR_COMMIT="bd941dae09da793e76c6ba15c7aaf40f8424232a"
RAPIDOCR_LICENSE_SHA256="3e0af25fdd06aa9586ae97adb00ea927ebe5a3805ac77d2d3a81ce5f55693333"
KRAKEN_TAG="7.3"
KRAKEN_COMMIT="fafc2c5a9af7dc5b3911fc2af62df475cc29969a"
KRAKEN_LICENSE_SHA256="a8ad31b1c3f40dca5a84119351b8fa8ddc868edd77fad8a8ebf6d8f2d16fa4ae"
# The largest file is the 23.8 MB onnxruntime wheel (the largest model is 16.6 MB, the ThirdPartyNotices.txt 0.34 MB). curl refuses a download announced as larger, and the read stops one byte past the bound.
MAX_DOWNLOAD_BYTES=$((32 * 1024 * 1024))
INSTALL_DIR="${1:-/opt/ocr-onnx}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fetch() {
  local status=0
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 --max-filesize "$MAX_DOWNLOAD_BYTES" --fail --silent --show-error --location --retry 6 --retry-delay 10 -o - "$2" \
    | head -c "$((MAX_DOWNLOAD_BYTES + 1))" > "$1" || status=$?
  if [ "$(wc -c < "$1")" -gt "$MAX_DOWNLOAD_BYTES" ]; then
    echo "install-onnx-ocr-models.sh: $2 is larger than $MAX_DOWNLOAD_BYTES bytes" >&2
    exit 1
  fi
  if [ "$status" -ne 0 ]; then
    echo "install-onnx-ocr-models.sh: the download of $2 failed (status $status)" >&2
    exit 1
  fi
}

# Downloads one file (or takes it from the download cache) into $work and checks its digest; the path is left in $downloaded.
# The cache keeps it under the digest's first sixteen characters and its own name, so two files called LICENSE do not meet there.
download_checked() {
  local url="$1" sum="$2" cached
  cached="${sum:0:16}-$(basename "$url")"
  if [ -n "${ONNX_OCR_DOWNLOADS:-}" ] && echo "${sum}  ${ONNX_OCR_DOWNLOADS}/${cached}" | sha256sum --check --strict --status - 2>/dev/null; then
    cp "${ONNX_OCR_DOWNLOADS}/${cached}" "$work/${cached}"
  else
    fetch "$work/${cached}" "$url"
  fi
  echo "${sum}  $work/${cached}" | sha256sum --check --strict -
  if [ -n "${ONNX_OCR_DOWNLOADS:-}" ]; then
    mkdir -p "$ONNX_OCR_DOWNLOADS"
    cp "$work/${cached}" "${ONNX_OCR_DOWNLOADS}/${cached}"
  fi
  downloaded="$work/${cached}"
}

# Copies a checked file to the install directory under `target`.
place() {
  mkdir -p "$(dirname "${INSTALL_DIR}/$2")"
  install -m 0644 "$1" "${INSTALL_DIR}/$2"
}

install_from() {
  download_checked "$1" "$2"
  place "$downloaded" "$3"
}

# Reads one member of the downloaded onnxruntime wheel as data (nothing is extracted to a path of its own), checks its digest and installs it.
install_from_wheel() {
  local member="$1" sum="$2" target="$3" file="$work/wheel-member-$(basename "$1")"
  unzip -p "$ort_wheel" "$member" | head -c "$((MAX_DOWNLOAD_BYTES + 1))" > "$file"
  echo "${sum}  ${file}" | sha256sum --check --strict -
  place "$file" "$target"
}

install_file() {
  install_from "${ONNX_OCR_BASE}/$1" "$2" "$3"
}

install_file "$DET_PATH" "$DET_SHA256" det.onnx
install_file "$CLS_PATH" "$CLS_SHA256" cls.onnx
install_file "$REC_PATH" "$REC_SHA256" rec.onnx
install_file "$DICT_PATH" "$DICT_SHA256" dict.txt
install_file "$EN_REC_PATH" "$EN_REC_SHA256" rec-eng.onnx
install_file "$EN_DICT_PATH" "$EN_DICT_SHA256" dict-eng.txt
install_file "$CJK_REC_PATH" "$CJK_REC_SHA256" rec-cjk.onnx
install_file "$CJK_DICT_PATH" "$CJK_DICT_SHA256" dict-cjk.txt
install_file "$LATIN_REC_PATH" "$LATIN_REC_SHA256" rec-latin.onnx
install_file "$LATIN_DICT_PATH" "$LATIN_DICT_SHA256" dict-latin.txt
install_file "$ARABIC_REC_PATH" "$ARABIC_REC_SHA256" rec-arabic.onnx
install_file "$ARABIC_DICT_PATH" "$ARABIC_DICT_SHA256" dict-arabic.txt
install_file "$ESLAV_REC_PATH" "$ESLAV_REC_SHA256" rec-eslav.onnx
install_file "$ESLAV_DICT_PATH" "$ESLAV_DICT_SHA256" dict-eslav.txt
install_from "${HTR_HF_BASE}/${HTR_REC_PATH}" "$HTR_REC_SHA256" rec-htr.onnx
install_from "${HTR_HF_BASE}/${HTR_DICT_PATH}" "$HTR_DICT_SHA256" dict-htr.json

download_checked "$ORT_WHEEL_URL" "$ORT_WHEEL_SHA256"
ort_wheel="$downloaded"
install_from_wheel onnxruntime/LICENSE "$ORT_LICENSE_SHA256" licenses/onnxruntime.LICENSE
install_from_wheel onnxruntime/ThirdPartyNotices.txt "$ORT_NOTICES_SHA256" licenses/onnxruntime.ThirdPartyNotices.txt
install_from "https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/${PADDLEOCR_COMMIT}/LICENSE" "$PADDLEOCR_LICENSE_SHA256" licenses/paddleocr.LICENSE
install_from "https://raw.githubusercontent.com/RapidAI/RapidOCR/${RAPIDOCR_COMMIT}/LICENSE" "$RAPIDOCR_LICENSE_SHA256" licenses/rapidocr.LICENSE
install_from "https://raw.githubusercontent.com/mittagessen/kraken/${KRAKEN_COMMIT}/LICENSE" "$KRAKEN_LICENSE_SHA256" licenses/kraken.LICENSE

cat > "${INSTALL_DIR}/NOTICE" <<NOTICE
ONNX OCR models

det.onnx        PP-OCRv5 mobile text detector (ch_PP-OCRv5_det_mobile)   sha256 ${DET_SHA256}
cls.onnx        PP-OCRv5 textline orientation classifier (PP-LCNet_x0_25) sha256 ${CLS_SHA256}
rec.onnx        PP-OCRv5 Korean mobile text recognizer                   sha256 ${REC_SHA256}
dict.txt        the Korean recognizer's character list                   sha256 ${DICT_SHA256}
rec-eng.onnx    PP-OCRv5 English mobile text recognizer                  sha256 ${EN_REC_SHA256}
dict-eng.txt    the English recognizer's character list                  sha256 ${EN_DICT_SHA256}
rec-cjk.onnx    PP-OCRv5 CJK mobile text recognizer                      sha256 ${CJK_REC_SHA256}
dict-cjk.txt    the CJK recognizer's character list                      sha256 ${CJK_DICT_SHA256}
rec-latin.onnx  PP-OCRv5 Latin mobile text recognizer                    sha256 ${LATIN_REC_SHA256}
dict-latin.txt  the Latin recognizer's character list                    sha256 ${LATIN_DICT_SHA256}
rec-arabic.onnx PP-OCRv5 Arabic mobile text recognizer                   sha256 ${ARABIC_REC_SHA256}
dict-arabic.txt the Arabic recognizer's character list                   sha256 ${ARABIC_DICT_SHA256}
rec-eslav.onnx  PP-OCRv5 East Slavic mobile text recognizer              sha256 ${ESLAV_REC_SHA256}
dict-eslav.txt  the East Slavic recognizer's character list              sha256 ${ESLAV_DICT_SHA256}
rec-htr.onnx    Kraken PP-OCRv6 small HTR cursive line recognizer        sha256 ${HTR_REC_SHA256}
dict-htr.json   the Kraken HTR recognizer's character codec              sha256 ${HTR_DICT_SHA256}

The PP-OCRv5 weights are PaddleOCR's (PaddlePaddle authors, Apache License 2.0). The ONNX files and the character lists are the conversion
published by the RapidOCR project (Apache License 2.0), release ${ONNX_OCR_RELEASE}:
  ${ONNX_OCR_BASE}/${DET_PATH}
  ${ONNX_OCR_BASE}/${CLS_PATH}
  ${ONNX_OCR_BASE}/${REC_PATH}
  ${ONNX_OCR_BASE}/${DICT_PATH}
  ${ONNX_OCR_BASE}/${EN_REC_PATH}
  ${ONNX_OCR_BASE}/${EN_DICT_PATH}
  ${ONNX_OCR_BASE}/${CJK_REC_PATH}
  ${ONNX_OCR_BASE}/${CJK_DICT_PATH}
  ${ONNX_OCR_BASE}/${LATIN_REC_PATH}
  ${ONNX_OCR_BASE}/${LATIN_DICT_PATH}
  ${ONNX_OCR_BASE}/${ARABIC_REC_PATH}
  ${ONNX_OCR_BASE}/${ARABIC_DICT_PATH}
  ${ONNX_OCR_BASE}/${ESLAV_REC_PATH}
  ${ONNX_OCR_BASE}/${ESLAV_DICT_PATH}

The HTR weights are Benjamin Kiessling's (ALMAnaCH / Inria Paris, mittagessen/kraken, Apache License 2.0,
"PP-OCRv6 (small) multilingual handwritten and printed text recognition model", Zenodo 21788405,
https://zenodo.org/records/21788405). The ONNX export and codec are taken from commit ${HTR_HF_COMMIT} of
Magn1mf/pp-ocrv6-small-htr-onnx (Apache License 2.0):
  ${HTR_HF_BASE}/${HTR_REC_PATH}
  ${HTR_HF_BASE}/${HTR_DICT_PATH}

They are read as data by onnxruntime ${ORT_VERSION} (MIT, Microsoft Corporation), whose native library is statically built from libraries that
have notices of their own.

Licence texts, in the directory licenses/ beside this file:
  paddleocr.LICENSE                  Apache License 2.0 of PaddleOCR (tag ${PADDLEOCR_TAG}, commit ${PADDLEOCR_COMMIT})
  rapidocr.LICENSE                   Apache License 2.0 of RapidOCR (release ${ONNX_OCR_RELEASE}, commit ${RAPIDOCR_COMMIT})
  kraken.LICENSE                     Apache License 2.0 of Kraken / Inria (tag ${KRAKEN_TAG}, commit ${KRAKEN_COMMIT})
  onnxruntime.LICENSE                MIT licence of onnxruntime (member onnxruntime/LICENSE of the PyPI wheel, wheel sha256 ${ORT_WHEEL_SHA256})
  onnxruntime.ThirdPartyNotices.txt  notices of the libraries built into the onnxruntime library (same wheel, same version ${ORT_VERSION})
None of PaddleOCR, RapidOCR, or Kraken publishes a NOTICE file, so there is none to carry. The worker image copies these files to /licenses with the
prefix onnx-ocr. .
NOTICE
echo "installed the ONNX OCR models in ${INSTALL_DIR}"
