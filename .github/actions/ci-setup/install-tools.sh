#!/usr/bin/env bash
# Sets up the test tools of one CI job. The parts do not depend on each other, so they run at once and the step
# lasts as long as the slowest one (the package install) instead of the sum of all of them:
#   apt      conversion and oracle CLIs, from the cached .deb files when the cache was restored, and cad-convert (the STEP and IGES
#            program, native/cad-convert) built against the Open CASCADE development packages of the same list
#   pip      the Python format oracles
#   verapdf  the PDF/A validator, from the cached install when the cache was restored
#   epubcheck the EPUB validator, from its release archive checked against a pinned SHA-256
#   calibre   the ebook converter the ebook benchmark compares against and the writer of the MOBI, AZW3, PDB, LRF and OEB tests, from its release archive kept in $RELEASE_DOWNLOADS (cached by the action) and checked against a pinned SHA-256 on every use
#   libredwg the DWG reader and writer (dwg2dxf, dxf2dwg), built from its release archive kept in $LIBREDWG_DOWNLOADS (cached by the action) and checked against a pinned SHA-256 on every use, or the cached build
#   cadkit   the DGN reader, built from the commit pinned in scripts/install-cadkit.sh with the pinned Rust toolchain, or the cached build
#   libraw   the Nikon High Efficiency NEF decoder (a separate dcraw_emu), built from the LibRaw commit pinned in scripts/install-libraw-he.sh, or the cached build
#   ghostxps the XPS renderer (gxps), built from the GhostPDL release archive checked against a pinned SHA-256, or the cached build when its digest still matches
#   vtracer  the raster to SVG tracers: the project's release program checked against a pinned SHA-256 (scripts/install-vtracer.sh), and the
#            front-end for raw pixels built from the pinned source with the pinned Rust toolchain (scripts/install-vtracer-pixels.sh)
#   oxipng   the lossless PNG optimiser, the release program checked against a pinned SHA-256 (scripts/install-oxipng.sh)
#   pandoc   the converter of Markdown, plain text and HTML to LaTeX and of Markdown to reStructuredText, the release program checked against a pinned SHA-256 (scripts/install-pandoc.sh)
#   vmaf     the VMAF scorer of the video quality benchmark, the project's release program checked against a pinned SHA-256 (scripts/install-vmaf.sh)
#   quantizr the palette quantiser of the compress page, built from the pinned source with the pinned Rust toolchain (scripts/install-quantizr-pixels.sh)
#   avifenc  the AVIF encoder, built from the pinned libavif and libaom sources (scripts/install-avifenc.sh), or the cached build when its digest still matches
#   cjpegli  the JPEG encoder of jpegli, built from the pinned sources (scripts/install-cjpegli.sh), or the cached build when its digest still matches
#   onnxocr  the models of the ONNX Korean OCR engine (scripts/install-onnx-ocr-models.sh), each file checked against a pinned SHA-256
#   libreoffice the office suite the worker image ships (LibreOffice 26.8.3.1, entry 383), from the project's release archive checked against a pinned
#            SHA-256, only for a job that asks for it (LIBREOFFICE_SUITE=true); the runner's own 24.2 stays for every other job
#   raw      the RAW sample files
#   s3       the S3 test server and its bucket, only for a job that runs the real-server storage tests
# One part needs what another installs and runs once they are all done:
#   djvulibre the patched DjVu renderer (scripts/install-djvulibre.sh), built against the libjpeg and libtiff of the apt task and
#            checked against its ddjvu, or the cached build
# Every part runs under `timeout` with its own limit, so a part that hangs fails the step by name once its limit has
# passed, long before the job timeout. Each part logs to its own file; the logs are printed in groups afterwards, a
# failed or stopped part is printed in full outside a group, and a cancelled job prints them as well.
#
# Environment: ACTION_PATH, APT_DEBS, PIP_WHEELS (the directory of the cached wheels), APT_CACHE_HIT, VERAPDF_CACHE_HIT, LIBREDWG_CACHE_HIT, CADKIT_CACHE_HIT, LIBRAW_HE_CACHE_HIT, GHOSTXPS_CACHE_HIT, AVIFENC_CACHE_HIT, CJPEGLI_CACHE_HIT, DJVULIBRE_CACHE_HIT, LIBREOFFICE_SUITE and LIBREOFFICE_CACHE_HIT (true or false), LIBREDWG_DOWNLOADS and S3_TEST_SERVER (true or false). With
# S3_TEST_SERVER=true also S3_IMAGE_CACHE_DIR and the STORAGE_TEST_S3_* variables of the job.
#
# Sourcing the file defines the functions and runs nothing, which is how the tests exercise the limits.
set -uo pipefail

# Limits and pins. Exported so that the tasks, which run in a `timeout bash -c` of their own, see them.
set -a
# Seconds `timeout` waits after the termination signal before it kills a task that is still running.
KILL_GRACE_SECONDS=10
# The S3 test server: a pull is retried a few times, because anonymous registry pulls are rate limited, and every
# wait is counted, so the worst case of the task is the sum of these and fits its limit. Both `docker load`/`save`
# and `docker run` share the runner's root disk with the parallel apt/calibre/Rust setup tasks, so their timeouts
# must absorb peak I/O contention instead of cutting off a slow daemon response.
S3_PULL_ATTEMPTS=3
S3_PULL_TIMEOUT_SECONDS=45
S3_PULL_BACKOFF_SECONDS=10
S3_LOAD_TIMEOUT_SECONDS=60
S3_SAVE_TIMEOUT_SECONDS=60
S3_RUN_TIMEOUT_SECONDS=120
S3_HEALTH_ATTEMPTS=20
S3_HEALTH_INTERVAL_SECONDS=2
S3_HEALTH_CURL_TIMEOUT_SECONDS=3
S3_SIGV4_CURL_TIMEOUT_SECONDS=10
# The image is tagged locally after the pull, because `docker save` of an image that was pulled by digest keeps no name.
S3_LOCAL_IMAGE_TAG=easyconvert-s3-test-server:pinned
EPUBCHECK_VERSION=5.2.1
EPUBCHECK_SHA256=0532f6291faa2bb729dd253f958868a2a57dbd2c32f881a97c7c980c5940309e
CALIBRE_VERSION=9.21.0
CALIBRE_SHA256=170e9d92f522a9fa0f9d4f66598d0431ebf5fed81c4874131117d132f2d470de
# The calibre archive is about 250 MB (249,736,356 bytes at 9.21.0). The upstream release asset on GitHub is served by its CDN,
# where it arrives in seconds; download.calibre-ebook.com is one slow origin (about 0.2 MB/s on the runners, so a cold fetch
# timed out at roughly 60 MB of the 195 MB archive of 9.15.0), which is why the pinned archive moved to the release asset.
# A cold fetch still gets a bounded budget below its 420 s limit so a stalled connection is retried; a restored archive is verified and skips the fetch.
CALIBRE_URL="https://github.com/kovidgoyal/calibre/releases/download/v$CALIBRE_VERSION/calibre-$CALIBRE_VERSION-x86_64.txz"
CALIBRE_MAX_DOWNLOAD_BYTES=$((256 * 1024 * 1024))
CALIBRE_FETCH_BUDGET_SECONDS=300
CALIBRE_ATTEMPT_MAX_TIME_SECONDS=150
CALIBRE_FETCH_ATTEMPTS=3
CALIBRE_RETRY_BACKOFF_SECONDS=10
# LIBREOFFICE_VERSION, LIBREOFFICE_URL and LIBREOFFICE_SHA256: the pin of the office suite, in a file of its own because it is also the key of the cache of the install.
# shellcheck source=libreoffice-suite.env
source "$(dirname "${BASH_SOURCE[0]}")/libreoffice-suite.env"
set +a

# Seconds each task may run. The whole step of a job took 119 s at most over the last 64 successful runs, with the
# package install the slowest part; a limit is two to three times what a part can need, and the longest one, s3,
# covers its counted worst case (525 s: 60 load, 165 pull, 60 save, 120 start, 100 wait, 20 signature checks, plus
# 45 s reserve for checksum verification and tagging). The DjVu renderer builds
# only when its cache misses, after the other parts: its cold task took 120 to 157 s on the x64 runners, so 300 s is about
# twice the slowest. calibre shares apt's 420 s: a cold fetch may spend up to 300 s on the 250 MB archive and then extract it;
# with the cached archive the fetch is skipped and only verification and unpacking remain. libredwg shares cadkit's 480 s:
# the pinned release compiles slowly under the parallel setup load on a cache miss, so it runs after the parallel tasks
# (run_dependent_tasks) without the other builds competing for the runner's cores; the restored archive keeps the
# download out of the build budget. The integration job timeout is
# 20 minutes, so even a cold s3 setup plus dependent builds leaves ample margin.
declare -A task_limit_seconds=(
  [apt]=420
  [djvulibre]=300
  [pip]=180
  [verapdf]=240
  [epubcheck]=120
  [calibre]=420
  [libredwg]=480
  [cadkit]=480
  [libraw]=300
  [ghostxps]=300
  [vtracer]=300
  [oxipng]=120
  [pandoc]=120
  [vmaf]=120
  [quantizr]=300
  [avifenc]=360
  [cjpegli]=240
  [onnxocr]=120
  [libreoffice]=240
  [raw]=240
  [s3]=570
)

# Reads the settings of the job. A switch that is not exactly true or false, or a missing setting of a job that starts
# the S3 test server, stops the step before any task starts.
configure() {
  export action_path="${ACTION_PATH:?ACTION_PATH}"
  export apt_debs="${APT_DEBS:?APT_DEBS}"
  export apt_cache_hit="${APT_CACHE_HIT:-false}"
  export RELEASE_DOWNLOADS="${RELEASE_DOWNLOADS:-$(mktemp -d)}"
  export verapdf_cache_hit="${VERAPDF_CACHE_HIT:-false}"
  export verapdf_dir=/opt/verapdf
  export libredwg_cache_hit="${LIBREDWG_CACHE_HIT:-false}"
  export libredwg_dir=/opt/libredwg
  export cadkit_cache_hit="${CADKIT_CACHE_HIT:-false}"
  export cadkit_dir=/opt/cadkit
  export libraw_he_cache_hit="${LIBRAW_HE_CACHE_HIT:-false}"
  export libraw_he_dir=/opt/libraw-he
  export ghostxps_cache_hit="${GHOSTXPS_CACHE_HIT:-false}"
  export ghostxps_dir=/opt/ghostxps
  export avifenc_cache_hit="${AVIFENC_CACHE_HIT:-false}"
  export avifenc_dir=/opt/avifenc
  export cjpegli_cache_hit="${CJPEGLI_CACHE_HIT:-false}"
  export cjpegli_dir=/opt/cjpegli
  export djvulibre_cache_hit="${DJVULIBRE_CACHE_HIT:-false}"
  export djvulibre_dir=/opt/djvulibre
  export libreoffice_cache_hit="${LIBREOFFICE_CACHE_HIT:-false}"
  export libreoffice_dir=/opt/libreoffice26.8
  export pip_wheels="${PIP_WHEELS:?PIP_WHEELS}"
  libreoffice_suite="${LIBREOFFICE_SUITE-false}"
  case "$libreoffice_suite" in
    true | false) ;;
    *)
      echo "LIBREOFFICE_SUITE must be true or false, got '$libreoffice_suite'" >&2
      exit 1
      ;;
  esac
  s3_test_server="${S3_TEST_SERVER-}"
  case "$s3_test_server" in
    false) ;;
    true)
      : "${STORAGE_TEST_S3_ENDPOINT:?STORAGE_TEST_S3_ENDPOINT}"
      : "${STORAGE_TEST_S3_ACCESS_KEY_ID:?STORAGE_TEST_S3_ACCESS_KEY_ID}"
      : "${STORAGE_TEST_S3_SECRET_ACCESS_KEY:?STORAGE_TEST_S3_SECRET_ACCESS_KEY}"
      : "${STORAGE_TEST_S3_BUCKET:?STORAGE_TEST_S3_BUCKET}"
      export S3_IMAGE_CACHE_DIR="${S3_IMAGE_CACHE_DIR:?S3_IMAGE_CACHE_DIR}"
      # The pin lives in one file, which is also the key of the image cache. It must name the image by digest.
      S3_TEST_SERVER_IMAGE="$(tr -d '[:space:]' < "$action_path/s3-test-server-image.txt")"
      if [[ ! "$S3_TEST_SERVER_IMAGE" =~ ^[a-z0-9./_-]+:[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$ ]]; then
        echo "$action_path/s3-test-server-image.txt must hold one image reference pinned by digest, got '$S3_TEST_SERVER_IMAGE'" >&2
        exit 1
      fi
      export S3_TEST_SERVER_IMAGE
      ;;
    *)
      echo "S3_TEST_SERVER must be true or false, got '$s3_test_server'" >&2
      exit 1
      ;;
  esac
}

# The tasks of this job; the S3 test server only when the job runs tests that read it.
select_tasks() {
  tasks=(apt pip verapdf epubcheck calibre cadkit libraw ghostxps vtracer oxipng pandoc vmaf quantizr avifenc onnxocr raw)
  if [ "$libreoffice_suite" = true ]; then
    tasks+=(libreoffice)
  fi
  if [ "$s3_test_server" = true ]; then
    tasks+=(s3)
  fi
}

# Python format oracles (columnar readers, PDF text extraction, Word, Excel, EPUB, OLE2 and DXF readers, mesh measurement), pinned in
# pip-packages.txt, which is also the key of the wheel cache. The tests run python3 -I, which ignores user site-packages, so the
# pinned packages go to the system interpreter.
# --ignore-installed: the image ships an older distro PyMuPDF that pip cannot uninstall. Test-only; nothing ships.
task_pip() {
  local -a pins
  mapfile -t pins < <(grep -v -e '^[[:space:]]*#' -e '^[[:space:]]*$' "$action_path/pip-packages.txt") || return 1
  # The wheels are fetched as the runner user, so the directory stays savable by the cache action; with a restored cache this
  # only reads the index metadata. The install then never touches the network.
  python3 -m pip download --only-binary=:all: --dest "$pip_wheels" "${pins[@]}" || return 1
  sudo python3 -m pip install --no-index --find-links "$pip_wheels" --break-system-packages --ignore-installed "${pins[@]}"
}

task_apt() {
  "$action_path/install-apt-tools.sh" "$apt_debs" "$action_path/apt-packages.txt" "$apt_cache_hit" || return 1
  # Pre-stage Tesseract traineddata assets for offline inference
  find /usr/share/tesseract-ocr /usr/share/tessdata -name "*.traineddata" -exec cp -u {} ./ \; 2>/dev/null || true
  # STEP and IGES input is read by our own program, linked to the Open CASCADE libraries of the runner image. It builds in seconds, so it
  # needs no cache, and it follows the packages, which is why it is part of this task and not a task of its own.
  sudo "$action_path/../../../native/cad-convert/build.sh" /usr/local/bin/cad-convert || return 1
  # Run without arguments the program prints its usage and exits 2; that line is the sign that it starts.
  local usage
  usage="$(cad-convert 2>&1 || true)"
  [[ "$usage" == *'usage: cad-convert'* ]] || { echo "cad-convert does not start" >&2; return 1; }
  # The qpdf job runner (native/qpdf-runner) opens the libqpdf of the packages above; it builds with the C compiler of the runner image.
  # --check loads the library and prints its version, which is the sign that the runner can serve the PDF operations.
  sudo "$action_path/../../../native/qpdf-runner/build.sh" /usr/local/bin/qpdf-runner || return 1
  qpdf-runner --check | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' || { echo "qpdf-runner does not load libqpdf" >&2; return 1; }
  # The tesseract job runner (native/tesseract-runner) opens libtesseract.so.5 from tesseract-ocr above via dlopen; it builds with cc and libdl.
  # --check loads the library and prints its version, confirming persistent native OCR and OSD workers can start.
  sudo "$action_path/../../../native/tesseract-runner/build.sh" /usr/local/bin/tesseract-runner || return 1
  tesseract-runner --check | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+' || { echo "tesseract-runner does not load libtesseract" >&2; return 1; }
  # pid-init (native/pid-init) starts every sandboxed program in a PID namespace of its own; run without arguments it prints its usage.
  sudo "$action_path/../../../native/pid-init/build.sh" /usr/local/bin/pid-init || return 1
  { pid-init 2>&1 || true; } | grep -q '^usage: pid-init' || { echo "pid-init does not start" >&2; return 1; }
  # The preload library that makes tmpfile() use TMPDIR (native/tmpfile-redirect), which FontForge needs under the file confinement of pid-init.
  sudo "$action_path/../../../native/tmpfile-redirect/build.sh" /usr/local/lib/libeasyconvert-tmpfile.so || return 1
  # The preload library that redirects LibreOffice OSL_PIPE sockets into TMPDIR (native/osl-pipe-redirect), avoiding /tmp socket rules under pid-init --confine.
  sudo "$action_path/../../../native/osl-pipe-redirect/build.sh" /usr/lib/libeasyconvert-osl-pipe.so || return 1
}

# DjVu input is drawn by djvulibre built from the Debian source of 3.5.28 with two patches (scripts/install-djvulibre.sh), against the
# libjpeg and libtiff development packages of the apt task, so it follows the packages as cad-convert does. The distribution's ddjvu of
# the same version, which that task also installs for the oracle tools, is the reference the build is checked against. The build is
# cached by the runner image and the hash of the script and its patches; a restored build is used only when its programs still have
# the digests the build recorded beside them, which the worker checks too. The programs are linked into /usr/local/bin, which comes
# before /usr/bin for the worker and the oracles.
task_djvulibre() {
  if [ "$djvulibre_cache_hit" = true ] \
    && (cd "$djvulibre_dir/bin" && sha256sum --check --strict --status ../share/doc/djvulibre/programs.sha256 2> /dev/null); then
    sudo ln -sf "$djvulibre_dir/bin/ddjvu" /usr/local/bin/ddjvu
    sudo ln -sf "$djvulibre_dir/bin/djvused" /usr/local/bin/djvused
    return
  fi
  if [ "$djvulibre_cache_hit" = true ]; then echo "the cached djvulibre does not match its recorded digests; building it again"; fi
  sudo env DJVULIBRE_REFERENCE_DDJVU=/usr/bin/ddjvu "$action_path/../../../scripts/install-djvulibre.sh" "$djvulibre_dir"
}

# PDF/A results are refused unless veraPDF validates them.
task_verapdf() {
  if [ "$verapdf_cache_hit" = true ] && [ -x "$verapdf_dir/verapdf" ]; then
    sudo ln -sf "$verapdf_dir/verapdf" /usr/local/bin/verapdf
    verapdf --version
  else
    sudo scripts/install-verapdf.sh "$verapdf_dir"
  fi
}

# EPUB outputs are checked by the EPUB validator; the archive is checked before anything in it runs.
task_epubcheck() {
  local archive dir dl_dir
  dir=/opt/epubcheck
  dl_dir="${EPUBCHECK_DOWNLOADS:-$RELEASE_DOWNLOADS}"
  mkdir -p "$dl_dir"
  archive="$dl_dir/epubcheck-$EPUBCHECK_VERSION.zip"
  if ! echo "$EPUBCHECK_SHA256  $archive" | sha256sum -c --status - 2>/dev/null; then
    curl -fsSL --proto =https --proto-redir =https --retry 6 --retry-delay 10 -o "$archive" "https://github.com/w3c/epubcheck/releases/download/v$EPUBCHECK_VERSION/epubcheck-$EPUBCHECK_VERSION.zip" || { rm -f "$archive"; return 1; }
  fi
  echo "$EPUBCHECK_SHA256  $archive" | sha256sum -c - || { rm -f "$archive"; return 1; }
  sudo rm -rf "$dir" && sudo mkdir -p "$dir" && sudo unzip -q "$archive" -d "$dir" || return 1
  printf '#!/bin/sh\nexec java -Djava.awt.headless=true -jar %s/epubcheck-%s/epubcheck.jar "$@"\n' "$dir" "$EPUBCHECK_VERSION" | sudo tee /usr/local/bin/epubcheck > /dev/null
  sudo chmod 755 /usr/local/bin/epubcheck
  epubcheck --version
}

# Ebook conversions are compared with calibre's `ebook-convert` (GPL-3.0, run as a separate process), which also writes the MOBI, AZW3, PDB, LRF and OEB books that tests/ebook-calibre-writers.test.ts reads back. The release archive carries
# its own Python and Qt, so the system Python packages that the oracles install cannot shadow its libraries; it is checked
# before anything in it runs.
task_calibre() {
  local archive dir dl_dir attempt status started remaining attempt_max
  dir=/opt/calibre
  dl_dir="${CALIBRE_DOWNLOADS:-$RELEASE_DOWNLOADS}"
  mkdir -p "$dl_dir"
  archive="$dl_dir/calibre-$CALIBRE_VERSION-x86_64.txz"
  if ! echo "$CALIBRE_SHA256  $archive" | sha256sum -c --status - 2> /dev/null; then
    rm -f "$archive"
    started=$SECONDS
    status=1
    for ((attempt = 1; attempt <= CALIBRE_FETCH_ATTEMPTS; attempt++)); do
      remaining=$((CALIBRE_FETCH_BUDGET_SECONDS - (SECONDS - started)))
      if [ "$remaining" -le 0 ]; then
        echo "task calibre: fetch budget of ${CALIBRE_FETCH_BUDGET_SECONDS}s exhausted before attempt $attempt" >&2
        break
      fi
      attempt_max=$CALIBRE_ATTEMPT_MAX_TIME_SECONDS
      if [ "$remaining" -lt "$attempt_max" ]; then
        attempt_max=$remaining
      fi
      rm -f "$archive.partial"
      status=0
      curl -fsSL --proto =https --proto-redir =https --tlsv1.2 \
        --max-filesize "$CALIBRE_MAX_DOWNLOAD_BYTES" --connect-timeout 15 --max-time "$attempt_max" \
        --speed-limit 10240 --speed-time 20 \
        -o "$archive.partial" "$CALIBRE_URL" || status=$?
      if [ "$status" -eq 0 ]; then
        mv "$archive.partial" "$archive"
        break
      fi
      rm -f "$archive.partial"
      if [ "$status" -eq 63 ]; then
        echo "task calibre: calibre-$CALIBRE_VERSION-x86_64.txz exceeds $CALIBRE_MAX_DOWNLOAD_BYTES bytes (curl status 63)" >&2
        return 1
      fi
      if [ "$attempt" -lt "$CALIBRE_FETCH_ATTEMPTS" ]; then
        sleep "$CALIBRE_RETRY_BACKOFF_SECONDS"
      fi
    done
    if [ "$status" -ne 0 ]; then
      echo "task calibre: failed to download calibre-$CALIBRE_VERSION-x86_64.txz after $CALIBRE_FETCH_ATTEMPTS attempts (status $status)" >&2
      return 1
    fi
  fi
  echo "$CALIBRE_SHA256  $archive" | sha256sum -c - || { rm -f "$archive"; return 1; }
  sudo rm -rf "$dir" && sudo mkdir -p "$dir" && sudo tar -xJf "$archive" -C "$dir" || return 1
  sudo ln -sf "$dir/ebook-convert" /usr/local/bin/ebook-convert
  ebook-convert --version
}

# The office suite of the worker image is LibreOffice 26.8 from Debian trixie-backports, which the runner (Ubuntu 24.04, 24.2) cannot install: its
# packages need the libraries of Debian 13. The project's own release of the same version (the archive of the release, same build number) installs
# under /opt and runs on the runner's libraries. Only the packages of the applications the worker uses are unpacked (no Base, Math, scripting or desktop
# integration), as the image installs only Writer, Calc, Impress and Draw; `dpkg-deb -x` unpacks them without running their maintainer scripts. A restored
# install is used only when it still reports the pinned version. Which jobs meet it is the action's business (it links `soffice` and sets SOFFICE_PATH).
task_libreoffice() {
  local archive staging deb package
  local -a wanted=(libreoffice26.8 libreoffice26.8-ure libreoffice26.8-en-us libobasis26.8-core libobasis26.8-images libobasis26.8-ooofonts
    libobasis26.8-ooolinguistic libobasis26.8-en-us libobasis26.8-graphicfilter libobasis26.8-xsltfilter libobasis26.8-ogltrans
    libobasis26.8-extension-pdf-import libobasis26.8-writer libobasis26.8-calc libobasis26.8-impress libobasis26.8-draw)
  if [ "$libreoffice_cache_hit" = true ] && [[ "$("$libreoffice_dir/program/soffice" --headless --version 2> /dev/null)" == "LibreOffice $LIBREOFFICE_VERSION "* ]]; then
    echo "using the cached LibreOffice install"
  else
    archive="$(mktemp)"
    staging="$(mktemp -d)"
    # The archive sends a release that is still on the mirrors to one of them, and a mirror whose certificate chain the runner cannot
    # verify fails with a TLS error, which plain --retry does not repeat: every try starts again at the archive, and the digest below
    # checks whatever mirror answered.
    curl -fsSL --proto =https --proto-redir =https --retry 6 --retry-delay 10 --retry-all-errors -o "$archive" "$LIBREOFFICE_URL" || return 1
    echo "$LIBREOFFICE_SHA256  $archive" | sha256sum -c - || return 1
    tar -xzf "$archive" -C "$staging" --strip-components=2 || return 1
    rm -f "$archive"
    sudo rm -rf "$libreoffice_dir" || return 1
    for package in "${wanted[@]}"; do
      deb="$(compgen -G "$staging/${package}_${LIBREOFFICE_VERSION}-*_*.deb")" || { echo "the archive has no package $package" >&2; return 1; }
      sudo dpkg-deb -x "$deb" / || return 1
    done
    rm -rf "$staging"
  fi
  [[ "$("$libreoffice_dir/program/soffice" --headless --version)" == "LibreOffice $LIBREOFFICE_VERSION "* ]] || { echo "$libreoffice_dir/program/soffice is not LibreOffice $LIBREOFFICE_VERSION" >&2; return 1; }
  "$libreoffice_dir/program/soffice" --headless --version
}

task_raw() {
  npm run fixtures:raw
}

# DWG input is read by LibreDWG's `dwg2dxf` and DWG output is written by its `dxf2dwg` (GPL-3.0-or-later, unmodified separate programs), built from the pinned release
# archive in scripts/install-libredwg.sh, which checks the SHA-256 before anything in it runs. The build is cached by the hash of that script.
task_libredwg() {
  if [ "$libredwg_cache_hit" = true ] && [ -x "$libredwg_dir/bin/dwg2dxf" ] && [ -x "$libredwg_dir/bin/dxf2dwg" ]; then
    sudo ln -sf "$libredwg_dir/bin/dwg2dxf" /usr/local/bin/dwg2dxf
    sudo ln -sf "$libredwg_dir/bin/dxf2dwg" /usr/local/bin/dxf2dwg
    dwg2dxf --version
    dxf2dwg --version
  else
    local dl_dir="${LIBREDWG_DOWNLOADS:-$RELEASE_DOWNLOADS}"
    mkdir -p "$dl_dir" || return 1
    sudo LIBREDWG_DOWNLOADS="$dl_dir" scripts/install-libredwg.sh "$libredwg_dir"
  fi
}

# DGN input is read by `cadkit` (MIT OR Apache-2.0, this repository uses the MIT option, a separate program), built from the commit pinned in
# scripts/install-cadkit.sh with the pinned Rust toolchain and the crate checksums of its Cargo.lock. The build is cached by the hash of that script.
task_cadkit() {
  if [ "$cadkit_cache_hit" = true ] && [ -x "$cadkit_dir/bin/cadkit" ]; then
    sudo ln -sf "$cadkit_dir/bin/cadkit" /usr/local/bin/cadkit
    cadkit --version
  else
    sudo bash "$action_path/../../../scripts/install-cadkit.sh" "$cadkit_dir"
  fi
}

# Nikon NEF files with High Efficiency compression are developed by the `dcraw_emu` of a pinned LibRaw development snapshot (LGPL-2.1 or
# CDDL-1.0, an unmodified separate program), built from the commit in scripts/install-libraw-he.sh, which checks the commit hash before
# anything in it is built. It is installed as `dcraw_emu_he` beside the distribution's `dcraw_emu`, which every other file keeps. The build is
# cached by the hash of that script.
task_libraw() {
  if [ "$libraw_he_cache_hit" = true ] && [ -x "$libraw_he_dir/bin/dcraw_emu" ]; then
    sudo ln -sf "$libraw_he_dir/bin/dcraw_emu" /usr/local/bin/dcraw_emu_he
  else
    sudo scripts/install-libraw-he.sh "$libraw_he_dir"
  fi
}

# XPS input is drawn by GhostXPS's `gxps` (GhostPDL, AGPL-3.0-or-later, an unmodified separate program), built from the pinned release
# archive in scripts/install-ghostxps.sh, which checks the SHA-256 before anything in it runs. The build is cached by the hash of that
# script, with the SHA-256 of the program beside it: a restored program is used only when it still has the digest written at the build,
# and is built again otherwise (a cache entry that does not match what was built is not run).
task_ghostxps() {
  local digest_file="$ghostxps_dir/gxps.sha256"
  if [ "$ghostxps_cache_hit" = true ] && [ -x "$ghostxps_dir/bin/gxps" ] && sha256sum --check --strict --status "$digest_file" 2> /dev/null; then
    sudo ln -sf "$ghostxps_dir/bin/gxps" /usr/local/bin/gxps
    gxps -v
    return
  fi
  if [ "$ghostxps_cache_hit" = true ]; then echo "the cached gxps does not match its recorded digest; building it again"; fi
  sudo scripts/install-ghostxps.sh "$ghostxps_dir"
  sha256sum "$ghostxps_dir/bin/gxps" | sudo tee "$digest_file" > /dev/null
}

# Raster to SVG pairs are traced by vtracer (MIT OR Apache-2.0, a separate program): the front-end for raw pixels that the worker uses,
# built by scripts/install-vtracer-pixels.sh from the source in scripts/vtracer-pixels with the pinned Rust toolchain (about 160 MB of
# archives, each checked against a pinned SHA-256, and a build of about 20 s), and the release program pinned with its licence text in
# scripts/install-vtracer.sh, which checks both digests before the program runs and is the fallback. The release archive and licence text are kept in
# $RELEASE_DOWNLOADS (cached by the action) and checked again on every use; the front-end build is not cached.
task_vtracer() {
  local dl_dir="${VTRACER_DOWNLOADS:-$RELEASE_DOWNLOADS}"
  mkdir -p "$dl_dir"
  sudo VTRACER_DOWNLOADS="$dl_dir" scripts/install-vtracer.sh /opt/vtracer || return 1
  sudo scripts/install-vtracer-pixels.sh /opt/vtracer-pixels
}

# PNG to PNG conversions are optimised by oxipng (MIT, a separate program): the release program pinned by SHA-256 with its licence text
# in scripts/install-oxipng.sh, which checks both digests before the program runs. The archive is kept in $OXIPNG_DOWNLOADS (or $RELEASE_DOWNLOADS)
# and checked again on every use.
task_oxipng() {
  local dl_dir="${OXIPNG_DOWNLOADS:-$RELEASE_DOWNLOADS}"
  mkdir -p "$dl_dir"
  sudo OXIPNG_DOWNLOADS="$dl_dir" scripts/install-oxipng.sh /opt/oxipng
}

# Markdown, plain text and HTML to LaTeX and Markdown to reStructuredText are written by pandoc (GPL-2.0-or-later, a separate program): the
# release program pinned by SHA-256 with its licence files in scripts/install-pandoc.sh, which checks every digest before the program runs. The
# archive (39 MB) is kept in $PANDOC_DOWNLOADS (or $RELEASE_DOWNLOADS) and checked again on every use.
task_pandoc() {
  local dl_dir="${PANDOC_DOWNLOADS:-$RELEASE_DOWNLOADS}"
  mkdir -p "$dl_dir"
  sudo PANDOC_DOWNLOADS="$dl_dir" scripts/install-pandoc.sh /opt/pandoc
}

# The video benchmark scores VMAF with the release program of libvmaf (BSD-2-Clause-Patent, a separate program, used for measuring only and
# not part of the product image): pinned by SHA-256 with its licence text in scripts/install-vmaf.sh, which checks both digests before the
# program runs. The archive is kept in $VMAF_DOWNLOADS (or $RELEASE_DOWNLOADS) and checked again on every use.
task_vmaf() {
  local dl_dir="${VMAF_DOWNLOADS:-$RELEASE_DOWNLOADS}"
  mkdir -p "$dl_dir"
  sudo VMAF_DOWNLOADS="$dl_dir" scripts/install-vmaf.sh /opt/vmaf
}

# The palette of an indexed PNG is chosen by quantizr (MIT, a separate program of ours around the crate): built by scripts/install-quantizr-pixels.sh
# from the source in scripts/quantizr-pixels with the pinned Rust toolchain (about 160 MB of archives, each checked against a pinned SHA-256, and a
# build of a few seconds). The build is not cached.
task_quantizr() {
  sudo scripts/install-quantizr-pixels.sh /opt/quantizr-pixels
}

# AVIF is written by avifenc (libavif and libaom, BSD-2-Clause, a separate program) built by scripts/install-avifenc.sh from archives pinned by
# SHA-256, which checks every digest before anything in the archive runs. The program is linked into /usr/local/bin as avifenc-pinned, where the
# product looks for it first and the quality benchmark's reference side runs (bench/tools.ts); the apt package stays at /usr/bin/avifenc as the fallback. The build
# is cached by the hash of the script and its note, with the SHA-256 of the program beside it: a restored program is used only when it still has the
# digest written at the build, and is built again otherwise.
task_avifenc() {
  local digest_file="$avifenc_dir/avifenc.sha256"
  if [ "$avifenc_cache_hit" = true ] && [ -x "$avifenc_dir/bin/avifenc" ] && sha256sum --check --strict --status "$digest_file" 2> /dev/null; then
    sudo ln -sf "$avifenc_dir/bin/avifenc" /usr/local/bin/avifenc-pinned
    avifenc-pinned --version
    return
  fi
  if [ "$avifenc_cache_hit" = true ]; then echo "the cached avifenc does not match its recorded digest; building it again"; fi
  sudo scripts/install-avifenc.sh "$avifenc_dir"
  sha256sum "$avifenc_dir/bin/avifenc" | sudo tee "$digest_file" > /dev/null
}

# JPEG photographs are written by cjpegli (the encoder of jpegli, BSD-3-Clause, a separate program) built by scripts/install-cjpegli.sh from archives
# pinned by SHA-256, which checks every digest before anything in the archive runs. The program is linked into /usr/local/bin as cjpegli-pinned, where
# the product looks for it (and nowhere else). The build is cached by the hash of the script and its note, with the SHA-256 of the program beside it: a
# restored program is used only when it still has the digest written at the build, and is built again otherwise.
task_cjpegli() {
  local digest_file="$cjpegli_dir/cjpegli.sha256"
  if [ "$cjpegli_cache_hit" = true ] && [ -x "$cjpegli_dir/bin/cjpegli" ] && sha256sum --check --strict --status "$digest_file" 2> /dev/null; then
    sudo ln -sf "$cjpegli_dir/bin/cjpegli" /usr/local/bin/cjpegli-pinned
    cjpegli-pinned -h > /dev/null
    return
  fi
  if [ "$cjpegli_cache_hit" = true ]; then echo "the cached cjpegli does not match its recorded digest; building it again"; fi
  sudo scripts/install-cjpegli.sh "$cjpegli_dir"
  sha256sum "$cjpegli_dir/bin/cjpegli" | sudo tee "$digest_file" > /dev/null
}

# The ONNX Korean OCR engine reads its models (PP-OCRv5 detector and Korean recognizer, 18 MB) from /opt/ocr-onnx, where the worker image keeps them.
# scripts/install-onnx-ocr-models.sh checks each file against its pinned SHA-256 before it is copied; the downloads are kept in $RELEASE_DOWNLOADS (cached
# by the action) and checked again on every use, so an outage of the model host does not stop a job that ran before. The suites of the engine fail,
# and do not skip, when the models are missing under ORACLE_STRICT_MODE=1.
task_onnxocr() {
  local dl_dir="${ONNX_OCR_DOWNLOADS:-$RELEASE_DOWNLOADS}"
  mkdir -p "$dl_dir"
  sudo ONNX_OCR_DOWNLOADS="$dl_dir" scripts/install-onnx-ocr-models.sh /opt/ocr-onnx
}

# Pulls the pinned image, trying a bounded number of times: anonymous registry pulls are rate limited.
s3_pull_image() {
  local attempt status
  for ((attempt = 1; attempt <= S3_PULL_ATTEMPTS; attempt++)); do
    status=0
    timeout --kill-after="${KILL_GRACE_SECONDS}s" "${S3_PULL_TIMEOUT_SECONDS}s" docker pull "$S3_TEST_SERVER_IMAGE" || status=$?
    if [ "$status" -eq 0 ]; then
      return 0
    fi
    echo "docker pull attempt $attempt/$S3_PULL_ATTEMPTS for $S3_TEST_SERVER_IMAGE failed (status $status)" >&2
    if [ "$attempt" -lt "$S3_PULL_ATTEMPTS" ]; then
      sleep $((attempt * S3_PULL_BACKOFF_SECONDS))
    fi
  done
  echo "could not pull $S3_TEST_SERVER_IMAGE after $S3_PULL_ATTEMPTS attempts" >&2
  return 1
}

# Leaves the pinned image available under the local tag. The cache directory is keyed on the pinned digest, so a
# tarball in it is that image; its checksum guards against a truncated file, and an unusable or stalled tarball
# load is replaced by a fresh pull. The cache action saves the directory only after a job that had to pull, and
# only when the job succeeds.
s3_obtain_image() {
  local tarball="$S3_IMAGE_CACHE_DIR/image.tar" checksum=image.tar.sha256 started="$SECONDS" status
  if [ -f "$tarball" ] && [ -f "$S3_IMAGE_CACHE_DIR/$checksum" ]; then
    if (cd "$S3_IMAGE_CACHE_DIR" && sha256sum --check --strict "$checksum"); then
      status=0
      timeout --kill-after="${KILL_GRACE_SECONDS}s" "${S3_LOAD_TIMEOUT_SECONDS}s" docker load -i "$tarball" || status=$?
      if [ "$status" -eq 0 ] && docker image inspect "$S3_LOCAL_IMAGE_TAG" > /dev/null; then
        echo "loaded $S3_TEST_SERVER_IMAGE from the cached image in $((SECONDS - started))s"
        return 0
      fi
      if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
        echo "docker load for cached S3 image timed out after ${S3_LOAD_TIMEOUT_SECONDS}s (status $status)" >&2
      elif [ "$status" -ne 0 ]; then
        echo "docker load for cached S3 image failed with status $status" >&2
      else
        echo "cached S3 image did not provide local tag $S3_LOCAL_IMAGE_TAG" >&2
      fi
    fi
    echo "the cached image is unusable; pulling it again"
  fi
  rm -rf "$S3_IMAGE_CACHE_DIR" && mkdir -p "$S3_IMAGE_CACHE_DIR" || return 1
  s3_pull_image || return 1
  docker tag "$S3_TEST_SERVER_IMAGE" "$S3_LOCAL_IMAGE_TAG" || return 1
  status=0
  timeout --kill-after="${KILL_GRACE_SECONDS}s" "${S3_SAVE_TIMEOUT_SECONDS}s" docker save -o "$tarball.partial" "$S3_LOCAL_IMAGE_TAG" || status=$?
  if [ "$status" -ne 0 ]; then
    rm -f "$tarball.partial"
    if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
      echo "docker save for $S3_LOCAL_IMAGE_TAG timed out after ${S3_SAVE_TIMEOUT_SECONDS}s (status $status)" >&2
    else
      echo "docker save for $S3_LOCAL_IMAGE_TAG failed with status $status" >&2
    fi
    return 1
  fi
  mv "$tarball.partial" "$tarball" && (cd "$S3_IMAGE_CACHE_DIR" && sha256sum image.tar > "$checksum")
}

# Starts the pinned local image without ever touching a remote registry, under a bounded timeout.
# If `timeout` stops the CLI before dockerd replies, inspect and clean up any leftover container
# so the failure log names the exact cause and state without misreporting the outer task timeout.
s3_start_container() {
  local started="$SECONDS" status=0
  timeout --kill-after="${KILL_GRACE_SECONDS}s" "${S3_RUN_TIMEOUT_SECONDS}s" \
    docker run -d --pull=never --name s3-test-server -p 127.0.0.1:9000:9000 \
      -e MINIO_ROOT_USER="$STORAGE_TEST_S3_ACCESS_KEY_ID" \
      -e MINIO_ROOT_PASSWORD="$STORAGE_TEST_S3_SECRET_ACCESS_KEY" \
      "$S3_LOCAL_IMAGE_TAG" || status=$?
  if [ "$status" -eq 0 ]; then
    echo "started s3-test-server in $((SECONDS - started))s"
    return 0
  fi
  if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
    echo "docker run for s3-test-server timed out after ${S3_RUN_TIMEOUT_SECONDS}s (status $status)" >&2
  else
    echo "docker run for s3-test-server failed with status $status after $((SECONDS - started))s" >&2
  fi
  timeout --kill-after="${KILL_GRACE_SECONDS}s" 10s docker ps -a --filter 'name=^/s3-test-server$' >&2 || true
  timeout --kill-after="${KILL_GRACE_SECONDS}s" 10s docker logs s3-test-server >&2 || true
  timeout --kill-after="${KILL_GRACE_SECONDS}s" 10s docker rm -f s3-test-server > /dev/null 2>&1 || true
  return 1
}

s3_wait_live() {
  local attempt
  for ((attempt = 1; attempt <= S3_HEALTH_ATTEMPTS; attempt++)); do
    if curl -fsS --max-time "$S3_HEALTH_CURL_TIMEOUT_SECONDS" "$STORAGE_TEST_S3_ENDPOINT/minio/health/live" > /dev/null; then
      return 0
    fi
    sleep "$S3_HEALTH_INTERVAL_SECONDS"
  done
  echo "S3 test server did not become live after $S3_HEALTH_ATTEMPTS attempts" >&2
  timeout --kill-after="${KILL_GRACE_SECONDS}s" 10s docker logs s3-test-server >&2 || true
  return 1
}

# curl signs both requests with its own SigV4 implementation. The wrong secret must be refused, otherwise the
# server would not enforce signatures and the client tests could not catch a signing bug.
s3_sign() {
  local empty_sha256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
  curl -sS --max-time "$S3_SIGV4_CURL_TIMEOUT_SECONDS" -o /dev/null -w '%{http_code}' -X PUT \
    --user "$STORAGE_TEST_S3_ACCESS_KEY_ID:$1" --aws-sigv4 "aws:amz:us-east-1:s3" \
    -H "x-amz-content-sha256: $empty_sha256" "$STORAGE_TEST_S3_ENDPOINT/$2"
}

s3_check_signatures() {
  local refused created
  refused=$(s3_sign "wrong-$STORAGE_TEST_S3_SECRET_ACCESS_KEY" signature-check)
  if [ "$refused" != 403 ]; then
    echo "expected 403 for a request signed with a wrong secret, got $refused" >&2
    return 1
  fi
  created=$(s3_sign "$STORAGE_TEST_S3_SECRET_ACCESS_KEY" "$STORAGE_TEST_S3_BUCKET")
  if [ "$created" != 200 ]; then
    echo "expected 200 creating $STORAGE_TEST_S3_BUCKET, got $created" >&2
    timeout --kill-after="${KILL_GRACE_SECONDS}s" 10s docker logs s3-test-server >&2 || true
    return 1
  fi
}

# Real-server leg of the S3 storage tests, which read STORAGE_TEST_S3_*: a server this repository did not write,
# which verifies SigV4 itself. It is started with `docker run` because a service container cannot pass
# `server /data`. The image is pinned by digest in s3-test-server-image.txt; move the pin if that image repository
# is removed.
task_s3() {
  s3_obtain_image || return 1
  s3_start_container || return 1
  s3_wait_live || return 1
  s3_check_signatures
}

# Each task runs in a `bash -c` of its own under `timeout`, which signals the whole process group of the task when
# the limit passes and kills what is left after the grace period. The task functions are exported for that shell.
export -f task_pip task_apt task_djvulibre task_verapdf task_epubcheck task_calibre task_libredwg task_cadkit task_libraw task_ghostxps task_vtracer task_oxipng task_pandoc task_vmaf task_quantizr task_avifenc task_cjpegli task_onnxocr task_libreoffice task_raw task_s3 s3_pull_image s3_obtain_image s3_start_container s3_wait_live s3_sign s3_check_signatures

# Runs one task and ends its log with what happened to it and how long it took.
run_bounded() {
  local task="$1" started="$SECONDS" status
  timeout --kill-after="${KILL_GRACE_SECONDS}s" "${task_limit_seconds[$task]}s" bash -uo pipefail -c "task_$task"
  status=$?
  if [ "$status" -eq 124 ] || [ "$status" -eq 137 ]; then
    echo "task $task exceeded its limit of ${task_limit_seconds[$task]}s and was stopped"
  elif [ "$status" -ne 0 ]; then
    echo "task $task failed with status $status"
  fi
  echo "task $task finished with status $status after $((SECONDS - started))s"
  return "$status"
}

# A cancelled job (the job timeout, a newer push) sends a termination signal to the step: show what every task had
# logged so far, which is otherwise lost with the runner, then stop what is still running.
on_interrupt() {
  trap - INT TERM
  echo "::error::tool setup interrupted before it finished; the logs so far follow"
  local task pid
  for task in "${running_tasks[@]}"; do
    echo "::group::$task (interrupted)"
    cat "$task_logs/$task.log"
    echo "::endgroup::"
  done
  for task in "${running_tasks[@]}"; do
    pid="${task_pids[$task]:-}"
    if [ -n "$pid" ]; then
      pkill -TERM -P "$pid" 2> /dev/null || true
    fi
  done
  exit 143
}

# Starts the tasks named in its arguments at once, waits for all of them and prints their logs. Returns 1 when any failed.
run_tasks() {
  local task
  local -a failed=()
  local -a running_tasks=("$@")
  for task in "${running_tasks[@]}"; do
    if [ -z "${task_limit_seconds[$task]:-}" ]; then
      echo "::error::no time limit for task $task"
      return 1
    fi
  done

  task_logs="$(mktemp -d)"
  declare -gA task_pids=()
  trap on_interrupt INT TERM
  for task in "${running_tasks[@]}"; do
    run_bounded "$task" > "$task_logs/$task.log" 2>&1 &
    task_pids[$task]=$!
  done

  for task in "${running_tasks[@]}"; do
    if wait "${task_pids[$task]}"; then
      echo "::group::$task (ok)"
      cat "$task_logs/$task.log"
      echo "::endgroup::"
    else
      failed+=("$task")
      echo "::error::task $task failed; its log follows"
      cat "$task_logs/$task.log"
    fi
  done
  trap - INT TERM
  rm -rf "$task_logs"

  if [ "${#failed[@]}" -gt 0 ]; then
    echo "::error::tool setup failed: ${failed[*]}"
    return 1
  fi
}

# The two tools the STEP and IGES tests cannot run without, checked the way the tests look for them (the first of each on the PATH), once all
# parts are done: a missing one fails the step with its own name here, not as a collection error of every CAD suite later.
verify_cad_tools() {
  local usage python_problem
  if ! command -v cad-convert > /dev/null; then
    echo "::error::cad-convert is not on the PATH ($PATH); the apt task builds it into /usr/local/bin"
    return 1
  fi
  usage="$(cad-convert 2>&1 || true)"
  if [[ "$usage" != *'usage: cad-convert'* ]]; then
    echo "::error::$(command -v cad-convert) does not start: $usage"
    return 1
  fi
  if ! python_problem="$(python3 -I -c 'import trimesh' 2>&1)"; then
    echo "::error::$(command -v python3) -I cannot import trimesh: $python_problem"
    return 1
  fi
  echo "cad-convert: $(command -v cad-convert); python3 with trimesh: $(command -v python3)"
}

# DuckDB imports pytz when it hands a TIMESTAMPTZ value to Python without declaring it as a dependency, so pip-packages.txt pins it. This confirms
# the pinned module imports under python3 -I, because a missing one would fail only in the benchmark step.
verify_bench_python_modules() {
  local python_problem
  if ! python_problem="$(python3 -I -c 'import pytz' 2>&1)"; then
    echo "::error::$(command -v python3) -I cannot import pytz: $python_problem"
    return 1
  fi
  echo "python3 with pytz: $(command -v python3)"
}

# Runs the tasks that need what the others installed, under the same limits: the jpegli build runs CMake's pkg_check_modules, which
# needs the pkg-config that the apt task installs (built beside it, it failed on a runner image without one). libredwg's cold
# compile is large generated C: run it after those, alone, so the parallel setup builds do not starve it past its limit.
run_dependent_tasks() {
  run_tasks djvulibre cjpegli || return 1
  run_tasks libredwg
}

main() {
  configure
  select_tasks
  run_tasks "${tasks[@]}" || return 1
  run_dependent_tasks || return 1
  verify_cad_tools || return 1
  verify_bench_python_modules
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
