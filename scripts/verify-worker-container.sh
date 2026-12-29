#!/usr/bin/env bash
# Verifies the hardening of the built worker image from inside the running container.
#
# Run it as the image's own user with the runtime settings the worker uses, for example:
#   docker run --rm --read-only --cap-drop ALL --security-opt no-new-privileges:true \
#     --security-opt seccomp=docker/seccomp-worker.json --tmpfs /tmp:rw,noexec,nosuid,nodev,size=1g,uid=10001,gid=10001,mode=0750 \
#     -v "$PWD/scripts/verify-worker-container.sh:/verify.sh:ro" --entrypoint /bin/bash <image> /verify.sh
#
# Checks (each prints PASS or FAIL; the exit status is 1 when any fails):
#   1. a write to the read-only root filesystem fails with EROFS
#   2. executing a file from /tmp fails with EACCES (noexec)
#   3. the process holds no cap_sys_admin (kernel view; `capsh --print` too when it is installed)
#   4. a child in the sandbox's namespaces cannot connect to the Redis port while the parent can
#   5. one real conversion completes inside the sandbox (pdftotext; cad-convert for STEP; fluidsynth for MIDI; FontForge for a Type 1 font; calibre for a MOBI book; pandoc for a LaTeX file; LibreOffice with VERIFY_LIBREOFFICE=1)
#   6. libdeflate-gzip (the deflate encoder for ZIP and gzip payloads past 4 MiB) is installed and round-trips inside the sandbox
#   7. lbzip2 (the bzip2 encoder for tar.bz2 targets of up to two blocks) is installed and round-trips inside the sandbox
#   8. qpdf-runner (the qpdf jobs of the PDF operations) runs a job in a user and network namespace of its own under this container's seccomp profile
#  8a. tesseract-runner runs a confined self-test against /usr/share/tesseract-ocr/5/tessdata under this container's seccomp profile
#  8b. jbig2 encodes a minimal 1-bit PBM into a lossless generic-region JBIG2 PDF fragment inside the sandbox
#   9. xz (the .xz encoder and decoder of the archive conversions) is installed and round-trips inside the sandbox, also under the worker's own address-space caps
#  10. pid-init runs a program as PID 2 of a PID namespace of its own, under this container's seccomp profile, and the program cannot see or signal a sibling process
#      nor read its command line and status in /proc (the Landlock ruleset of pid-init)
#  11. the ONNX OCR helper (dist/ocr-onnx-child.js) loads its models and reads one real page (detector and recogniser) in a user, network and PID
#      namespace of its own, under the address-space and CPU limits the worker gives it and this container's seccomp profile
#  12. pid-init --confine --require runs a program that can read, write, truncate and remove files only below the directory of its job: it cannot read, overwrite, truncate,
#      remove or list the files of another job's directory or the stored files under /shared/storage, and it still runs the system's programs and reads their libraries
#
#  13. fontconfig reads the font caches of the image as the image user: `fc-list` with an empty home writes no cache file there (a cache whose
#      directory time differs from the one it records is refused, and every office conversion then rebuilds 26 caches in its own new home)
#  14. website capture (`/usr/local/lib/easyconvert/capture-website.py`) runs inside a relay-only network namespace (`unshare -r -n`) and Landlock
#      confinement (`pid-init --confine --require`): direct host-loopback and link-local TCP sockets fail in the netns while an `http://` page (with
#      a refused `169.254.169.254` subresource) renders to PDF, PNG and JPEG over the `AF_UNIX` gate relay on Debian Qt WebEngine
#  15. sharp (worker custom libvips PNG->WebP), FFmpeg + ffprobe (WAV->MP3), and LibRaw (dcraw_emu and dcraw_emu_he) execute inside the sandbox
#
# The sandbox is entered with the same `unshare -r -n` and `prlimit --as` the worker uses
# (src/lib/security/process-sandbox.ts); this script does not load the worker's own code.
#
# Environment:
#   VERIFY_REDIS_HOST        host of the Redis the worker uses (default 127.0.0.1)
#   VERIFY_REDIS_PORT        its port (default 6379)
#   VERIFY_APP_DIR           read-only application directory (default /app)
#   VERIFY_LIBREOFFICE=1     also convert a text file to PDF with LibreOffice inside the sandbox, and name its version in the line that says so
set -u

REDIS_HOST="${VERIFY_REDIS_HOST:-127.0.0.1}"
REDIS_PORT="${VERIFY_REDIS_PORT:-6379}"
APP_DIR="${VERIFY_APP_DIR:-/app}"
ADDRESS_SPACE_LIMIT_BYTES=$((4 * 1024 * 1024 * 1024))
XZ_COMPRESS_ADDRESS_SPACE_BYTES=$((1024 * 1024 * 1024))
XZ_DECODE_ADDRESS_SPACE_BYTES=$((512 * 1024 * 1024))
XZ_DECODE_MEMLIMIT=256MiB
CAP_SYS_ADMIN_BIT=21
CONNECT_TIMEOUT_MS=3000
LISTENER_WAIT_TRIES=50
LISTENER_WAIT_SECONDS=0.1
CONVERSION_TIMEOUT_SECONDS=120
EXEC_DENIED_STATUS=126
MARKER_TEXT="FileFairyContainerCheck"
STL_ONE_TRIANGLE_BYTES=134
WAV_HEADER_BYTES=44

failures=0
work_dir=""
listener_pid=""
capture_gate_pid=""

pass() { printf 'PASS  %s\n' "$1"; }
fail() { printf 'FAIL  %s\n' "$1"; failures=$((failures + 1)); }
note() { printf '      %s\n' "$1"; }

cleanup() {
  if [ -n "$capture_gate_pid" ]; then kill "$capture_gate_pid" 2>/dev/null; fi
  if [ -n "$listener_pid" ]; then kill "$listener_pid" 2>/dev/null; fi
  if [ -n "$work_dir" ]; then rm -rf "$work_dir"; fi
}
trap cleanup EXIT

if ! work_dir="$(mktemp -d /tmp/verify-worker.XXXXXX)"; then
  fail "a scratch directory could not be created under /tmp (is /tmp a writable tmpfs?)"
  exit 1
fi

# Runs a command the way the worker runs a native child: user and network namespaces, address-space limit.
sandboxed() {
  sandboxed_as "$ADDRESS_SPACE_LIMIT_BYTES" "$@"
}

sandboxed_as() {
  local address_space_bytes="$1"
  shift
  unshare -r -n -- prlimit --as="$address_space_bytes" -- "$@"
}

CONNECT_SCRIPT='
const net = require("node:net");
const socket = net.connect({ host: process.argv[1], port: Number(process.argv[2]) });
const timer = setTimeout(() => { console.log("timeout"); process.exit(0); }, Number(process.argv[3]));
socket.on("connect", () => { console.log("connected"); clearTimeout(timer); socket.destroy(); });
socket.on("error", (err) => { console.log("error:" + err.code); clearTimeout(timer); });
'

LISTEN_SCRIPT='
const net = require("node:net");
net.createServer((socket) => socket.end()).listen(Number(process.argv[2]), process.argv[1]);
'

# --- 1. Read-only root filesystem ---------------------------------------------------------------
write_output="$(touch "$APP_DIR/.verify-write" 2>&1)"
write_status=$?
if [ "$write_status" -ne 0 ] && printf '%s' "$write_output" | grep -q "Read-only file system"; then
  pass "write to $APP_DIR fails with EROFS"
else
  fail "write to $APP_DIR did not fail with EROFS (status $write_status): $write_output"
  rm -f "$APP_DIR/.verify-write" 2>/dev/null
fi

# --- 2. noexec /tmp -------------------------------------------------------------------------------
probe="$work_dir/probe-exec"
if cp /usr/bin/true "$probe" && chmod 0755 "$probe"; then
  exec_output="$("$probe" 2>&1)"
  exec_status=$?
  if [ "$exec_status" -eq "$EXEC_DENIED_STATUS" ] && printf '%s' "$exec_output" | grep -q "Permission denied"; then
    pass "executing a file from /tmp fails with EACCES"
  else
    fail "executing a file from /tmp was not denied (status $exec_status): $exec_output"
  fi
else
  fail "a file could not be staged in /tmp to test noexec"
fi

# --- 3. No cap_sys_admin ---------------------------------------------------------------------------
cap_failed=0
for field in CapEff CapPrm CapBnd; do
  value="$(awk -v key="$field:" '$1 == key { print $2 }' /proc/self/status)"
  if [ -z "$value" ]; then
    fail "$field could not be read from /proc/self/status"
    cap_failed=1
  elif [ $(( 0x$value & (1 << CAP_SYS_ADMIN_BIT) )) -ne 0 ]; then
    fail "$field holds cap_sys_admin (0x$value)"
    cap_failed=1
  fi
done
if command -v capsh >/dev/null 2>&1; then
  # Only the capability-set lines count: the IAB line lists excluded capabilities as `!cap_sys_admin`.
  if capsh --print | grep -E '^(Current:|Bounding set)' | grep -qi "cap_sys_admin"; then
    fail "capsh --print lists cap_sys_admin"
    cap_failed=1
  fi
else
  note "capsh is not installed in this image; the /proc/self/status view above is the check"
fi
if [ "$cap_failed" -eq 0 ]; then pass "no cap_sys_admin in the effective, permitted or bounding set"; fi

# --- 4. Network isolation of the sandboxed child ---------------------------------------------------
if ! sandboxed true 2>/dev/null; then
  fail "the sandbox cannot be created (unshare -r -n failed): is docker/seccomp-worker.json applied?"
else
  parent_result="$(node -e "$CONNECT_SCRIPT" "$REDIS_HOST" "$REDIS_PORT" "$CONNECT_TIMEOUT_MS")"
  if [ "$parent_result" != "connected" ] && [ "$REDIS_HOST" = "127.0.0.1" ]; then
    # No Redis in this container: a throwaway listener on the same address stands in for it.
    node -e "$LISTEN_SCRIPT" "$REDIS_HOST" "$REDIS_PORT" &
    listener_pid=$!
    for _ in $(seq "$LISTENER_WAIT_TRIES"); do
      parent_result="$(node -e "$CONNECT_SCRIPT" "$REDIS_HOST" "$REDIS_PORT" "$CONNECT_TIMEOUT_MS")"
      [ "$parent_result" = "connected" ] && break
      sleep "$LISTENER_WAIT_SECONDS"
    done
    note "nothing listened on $REDIS_HOST:$REDIS_PORT; a stand-in listener was used"
  fi
  child_result="$(sandboxed node -e "$CONNECT_SCRIPT" "$REDIS_HOST" "$REDIS_PORT" "$CONNECT_TIMEOUT_MS" 2>&1)"
  if [ "$parent_result" != "connected" ]; then
    fail "the parent cannot connect to $REDIS_HOST:$REDIS_PORT ($parent_result), so the child check proves nothing"
  elif [ "$child_result" = "connected" ] || [ "$child_result" = "timeout" ]; then
    fail "the sandboxed child reached $REDIS_HOST:$REDIS_PORT ($child_result)"
  else
    pass "parent connects to $REDIS_HOST:$REDIS_PORT; the sandboxed child does not ($child_result)"
  fi
fi

# --- 5. One real conversion inside the sandbox -----------------------------------------------------
# A one-page PDF with a correct cross-reference table, written by Node; Poppler extracts its text.
node -e '
const fs = require("node:fs");
const [target, marker] = process.argv.slice(1);
const stream = "BT /F1 18 Tf 72 720 Td (" + marker + ") Tj ET";
const objects = [
  "<< /Type /Catalog /Pages 2 0 R >>",
  "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
  "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
  "<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream",
  "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
];
let body = "%PDF-1.4\n";
const offsets = [];
objects.forEach((object, index) => { offsets.push(body.length); body += (index + 1) + " 0 obj\n" + object + "\nendobj\n"; });
const xref = body.length;
body += "xref\n0 " + (objects.length + 1) + "\n0000000000 65535 f \n";
offsets.forEach((offset) => { body += String(offset).padStart(10, "0") + " 00000 n \n"; });
body += "trailer\n<< /Size " + (objects.length + 1) + " /Root 1 0 R >>\nstartxref\n" + xref + "\n%%EOF\n";
fs.writeFileSync(target, body, "latin1");
' "$work_dir/input.pdf" "$MARKER_TEXT"

if sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" pdftotext "$work_dir/input.pdf" "$work_dir/output.txt" 2>"$work_dir/pdftotext.err" \
  && grep -q "$MARKER_TEXT" "$work_dir/output.txt"; then
  pass "pdftotext converted a PDF inside the sandbox (found '$MARKER_TEXT' in the output)"
else
  fail "pdftotext did not convert the PDF inside the sandbox: $(head -c 300 "$work_dir/pdftotext.err" 2>/dev/null)"
fi

# A STEP file with one triangular face (10 mm legs), as the kernel reads it; cad-convert meshes it to a binary STL of one triangle:
# an 80-byte header, the count, and 50 bytes for the facet. It runs without any Open CASCADE resource files or environment.
cat > "$work_dir/input.step" << 'STEP'
ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('FileFairy CAD STEP AP214 B-Rep Model'), '2;1');
FILE_NAME('cube.step', '2026-10-17T12:37:12', ('FileFairy Core'), ('FileFairy Engine'), 'Processor 2.0', 'FileFairy', 'Authorization');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));
ENDSEC;
DATA;
#1 = APPLICATION_CONTEXT('core data for automotive mechanical design processes');
#2 = APPLICATION_PROTOCOL_DEFINITION('international standard', 'automotive_design', 1994, #1);
#3 = PRODUCT_CONTEXT('', #1, 'mechanical');
#4 = PRODUCT('cube', 'cube', '', (#3));
#5 = PRODUCT_DEFINITION_FORMATION('', '', #4);
#6 = PRODUCT_DEFINITION_CONTEXT('part definition', #1, 'design');
#7 = PRODUCT_DEFINITION('design', '', #5, #6);
#8 = PRODUCT_DEFINITION_SHAPE('', '', #7);
#9 = SHAPE_DEFINITION_REPRESENTATION(#8, #10);
#11 = ( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI., .METRE.) );
#12 = ( NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($, .RADIAN.) );
#13 = ( NAMED_UNIT(*) SI_UNIT($, .STERADIAN.) SOLID_ANGLE_UNIT() );
#14 = UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-07), #11, 'distance_accuracy_value', 'confusion accuracy');
#15 = ( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#14)) GLOBAL_UNIT_ASSIGNED_CONTEXT((#11, #12, #13)) REPRESENTATION_CONTEXT('Context #1', '3D Context with UNIT and UNCERTAINTY') );
#16 = CARTESIAN_POINT('ORIGIN', (0.0, 0.0, 0.0));
#17 = DIRECTION('DIR_Z', (0.0, 0.0, 1.0));
#18 = DIRECTION('DIR_X', (1.0, 0.0, 0.0));
#19 = AXIS2_PLACEMENT_3D('AXIS', #16, #17, #18);
#20 = CARTESIAN_POINT('', (0.0, 0.0, 0.0));
#21 = CARTESIAN_POINT('', (10.0, 0.0, 0.0));
#22 = CARTESIAN_POINT('', (10.0, 10.0, 0.0));
#28 = POLY_LOOP('', (#20, #22, #21));
#29 = FACE_OUTER_BOUND('', #28, .T.);
#30 = DIRECTION('', (0.0, 0.0, -1.0));
#31 = DIRECTION('', (1.0, 0.0, 0.0));
#32 = AXIS2_PLACEMENT_3D('', #20, #30, #31);
#33 = PLANE('', #32);
#34 = FACE_SURFACE('', (#29), #33, .T.);
#112 = CLOSED_SHELL('', (#34));
#113 = FACETED_BREP('tri', #112);
#10 = FACETED_BREP_SHAPE_REPRESENTATION('tri', (#113, #19), #15);
ENDSEC;
END-ISO-10303-21;
STEP
if sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" cad-convert --from step --to stl "$work_dir/input.step" "$work_dir/output.stl" 2>"$work_dir/cad-convert.err" \
  && [ "$(wc -c < "$work_dir/output.stl")" -eq "$STL_ONE_TRIANGLE_BYTES" ]; then
  pass "cad-convert meshed a STEP face to a one-triangle STL inside the sandbox"
else
  fail "cad-convert did not convert the STEP file inside the sandbox: $(head -c 300 "$work_dir/cad-convert.err" 2>/dev/null)"
fi

# A Standard MIDI File of one note (middle C for a quarter note at 120 beats a minute): FluidSynth renders it to a WAV with the General MIDI
# SoundFont that the Debian alternatives link default-GM.sf2 names, as the worker runs it (no audio driver, no shell, file output).
printf 'MThd\0\0\0\6\0\0\0\1\1\340MTrk\0\0\0\24\0\377\121\3\7\241\40\0\220\74\144\203\140\200\74\0\0\377\57\0' > "$work_dir/input.mid"
if sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" fluidsynth -ni -q -r 44100 -T wav -F "$work_dir/output.wav" /usr/share/sounds/sf2/default-GM.sf2 "$work_dir/input.mid" 2>"$work_dir/fluidsynth.err" \
  && [ "$(head -c 4 "$work_dir/output.wav")" = "RIFF" ] \
  && [ "$(wc -c < "$work_dir/output.wav")" -gt "$WAV_HEADER_BYTES" ]; then
  pass "fluidsynth rendered a MIDI note to a WAV inside the sandbox"
else
  fail "fluidsynth did not render the MIDI file inside the sandbox: $(head -c 300 "$work_dir/fluidsynth.err" 2>/dev/null)"
fi

# FontForge reads PostScript Type 1 fonts: it writes a one-glyph Type 1 font (a PFB) itself, then reads that file and writes an OpenType font
# with CFF outlines, the way the worker converts a PFB, and the result must carry the OpenType CFF signature 'OTTO'. Its home is the scratch directory.
if HOME="$work_dir" sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" fontforge -lang=ff -c 'New(); Select(65); SetWidth(500); Generate($1)' "$work_dir/check.pfb" >/dev/null 2>"$work_dir/fontforge.err" \
  && HOME="$work_dir" sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" fontforge -lang=ff -c 'Open($1); Generate($2)' "$work_dir/check.pfb" "$work_dir/check.otf" >/dev/null 2>>"$work_dir/fontforge.err" \
  && [ "$(head -c 4 "$work_dir/check.otf")" = "OTTO" ]; then
  pass "fontforge converted a Type 1 font to an OpenType font inside the sandbox"
else
  fail "fontforge did not convert a Type 1 font inside the sandbox: $(tail -c 300 "$work_dir/fontforge.err" 2>/dev/null)"
fi

# calibre writes MOBI, AZW3, PDB, LRF and OEB books: it converts a text file to each of the five started as the worker starts it (Qt without a
# display, its configuration, cache and temporary directories in the scratch directory, the options of the worker's route), and each result must
# carry the signature of its format: the Palm database type and creator `BOOKMOBI` (MOBI) or `TEXtREAd` (PDB) at bytes 60 to 67, the MOBI header
# version 8 (AZW3, 36 bytes into record 0), the LRF magic, or an OPF package in the OEB folder.
mkdir -p "$work_dir/calibre-config" "$work_dir/calibre-cache" "$work_dir/calibre-tmp"
printf '%s\n' "$MARKER_TEXT" > "$work_dir/book.txt"

calibre_options() {
  case "$1" in
    mobi) echo "--mobi-file-type old --no-inline-toc" ;;
    azw3) echo "--no-inline-toc" ;;
    pdb) echo "--format doc --pdb-output-encoding cp1252" ;;
  esac
}

# Prints what is wrong with the book calibre wrote for the target, or nothing when its signature is the format's.
calibre_book_problem() {
  local target="$1" book="$work_dir/book.$1" record0
  case "$target" in
    mobi) [ "$(dd if="$book" bs=1 skip=60 count=8 2>/dev/null)" = "BOOKMOBI" ] || echo "no BOOKMOBI type and creator" ;;
    pdb) [ "$(dd if="$book" bs=1 skip=60 count=8 2>/dev/null)" = "TEXtREAd" ] || echo "no TEXtREAd type and creator" ;;
    azw3)
      record0="$(od -An -tu4 --endian=big -j78 -N4 "$book" | tr -d ' ')"
      [ "$(dd if="$book" bs=1 skip=60 count=8 2>/dev/null)" = "BOOKMOBI" ] \
        && [ "$(od -An -tu4 --endian=big -j$((record0 + 36)) -N4 "$book" | tr -d ' ')" = "8" ] || echo "not a MOBI version 8 book" ;;
    lrf) [ "$(od -An -tx1 -N8 "$book" | tr -d ' \n')" = "4c00520046000000" ] || echo "no LRF magic" ;;
    oeb) find "$book" -name '*.opf' 2>/dev/null | grep -q . || echo "no OPF package in the folder" ;;
  esac
}

calibre_failure=""
for calibre_target in mobi azw3 pdb lrf oeb; do
  # The options of the target are separate words on purpose.
  # shellcheck disable=SC2046
  if ! sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" env HOME="$work_dir" QT_QPA_PLATFORM=offscreen CALIBRE_CONFIG_DIRECTORY="$work_dir/calibre-config" \
      CALIBRE_CACHE_DIRECTORY="$work_dir/calibre-cache" CALIBRE_TEMP_DIR="$work_dir/calibre-tmp" PYTHONDONTWRITEBYTECODE=1 \
      ebook-convert "$work_dir/book.txt" "$work_dir/book.$calibre_target" $(calibre_options "$calibre_target") >"$work_dir/calibre.out" 2>&1; then
    calibre_failure="the .$calibre_target run failed: $(tail -c 300 "$work_dir/calibre.out" 2>/dev/null)"
    break
  fi
  calibre_problem="$(calibre_book_problem "$calibre_target")"
  if [ -n "$calibre_problem" ]; then
    calibre_failure="the .$calibre_target book fails its check ($calibre_problem)"
    break
  fi
done
if [ -z "$calibre_failure" ]; then
  pass "calibre converted a text file to MOBI, AZW3, PDB, LRF and OEB books inside the sandbox"
else
  fail "calibre did not convert a text file to the five e-book targets inside the sandbox: $calibre_failure"
fi

# calibre also reads the Psion TCR books (and the Microsoft Reader and Compiled HTML Help books, which the image has no way to write) and writes EPUB,
# PDF, RTF and text from them: it writes a TCR book from the text file, reads it back to each of the four targets as the worker starts it, and each
# result must carry its format's signature (the ZIP entry `mimetypeapplication/epub+zip` at byte 30 for EPUB, `%PDF-`, `{\rtf1`) and the marker text.
# The PDF writer draws with Chromium, which needs the wide address space of the website capture and no shared memory in /dev/shm.
PDF_ADDRESS_SPACE_BYTES=$((2048 * 1024 * 1024 * 1024))
calibre_reader_failure=""
if ! sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" env HOME="$work_dir" QT_QPA_PLATFORM=offscreen CALIBRE_CONFIG_DIRECTORY="$work_dir/calibre-config" \
    CALIBRE_CACHE_DIRECTORY="$work_dir/calibre-cache" CALIBRE_TEMP_DIR="$work_dir/calibre-tmp" PYTHONDONTWRITEBYTECODE=1 \
    ebook-convert "$work_dir/book.txt" "$work_dir/book.tcr" >"$work_dir/calibre.out" 2>&1; then
  calibre_reader_failure="the TCR book was not written: $(tail -c 300 "$work_dir/calibre.out" 2>/dev/null)"
fi
for calibre_target in epub pdf rtf txt; do
  [ -n "$calibre_reader_failure" ] && break
  if ! sandboxed_as "$([ "$calibre_target" = pdf ] && echo "$PDF_ADDRESS_SPACE_BYTES" || echo "$ADDRESS_SPACE_LIMIT_BYTES")" timeout "$CONVERSION_TIMEOUT_SECONDS" \
      env HOME="$work_dir" QT_QPA_PLATFORM=offscreen QTWEBENGINE_DISABLE_SANDBOX=1 QTWEBENGINE_CHROMIUM_FLAGS="--no-sandbox --disable-gpu --disable-dev-shm-usage" DBUS_SESSION_BUS_ADDRESS=disabled: \
      CALIBRE_CONFIG_DIRECTORY="$work_dir/calibre-config" CALIBRE_CACHE_DIRECTORY="$work_dir/calibre-cache" CALIBRE_TEMP_DIR="$work_dir/calibre-tmp" PYTHONDONTWRITEBYTECODE=1 \
      ebook-convert "$work_dir/book.tcr" "$work_dir/from-tcr.$calibre_target" >"$work_dir/calibre.out" 2>&1; then
    calibre_reader_failure="the TCR book was not written as .$calibre_target: $(tail -c 300 "$work_dir/calibre.out" 2>/dev/null)"
    break
  fi
  case "$calibre_target" in
    epub) [ "$(dd if="$work_dir/from-tcr.epub" bs=1 skip=30 count=28 2>/dev/null)" = "mimetypeapplication/epub+zip" ] || calibre_reader_failure="no EPUB media type entry" ;;
    pdf) [ "$(head -c 5 "$work_dir/from-tcr.pdf")" = '%PDF-' ] || calibre_reader_failure="no PDF header" ;;
    rtf) [ "$(head -c 6 "$work_dir/from-tcr.rtf")" = '{\rtf1' ] || calibre_reader_failure="no RTF header" ;;
    txt) grep -q "$MARKER_TEXT" "$work_dir/from-tcr.txt" || calibre_reader_failure="the marker text is not in the text book" ;;
  esac
done
if [ -z "$calibre_reader_failure" ]; then
  pass "calibre read a TCR book and wrote EPUB, PDF, RTF and text from it inside the sandbox"
else
  fail "calibre did not read a TCR book inside the sandbox: $calibre_reader_failure"
fi

# calibre also reads the Bambook SNB books once the image build has applied upstream's fix for the entry names to the installed reader (scripts/calibre-patches,
# entry 465; calibre 8.5.0 reads none and writes an empty text book): it writes an SNB book from the text file (`SNBP000B` at byte 0), reads it back to EPUB and
# text as the worker starts it, and the EPUB must carry its media type entry and the text the marker text.
calibre_snb_failure=""
if ! sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" env HOME="$work_dir" QT_QPA_PLATFORM=offscreen CALIBRE_CONFIG_DIRECTORY="$work_dir/calibre-config" \
    CALIBRE_CACHE_DIRECTORY="$work_dir/calibre-cache" CALIBRE_TEMP_DIR="$work_dir/calibre-tmp" PYTHONDONTWRITEBYTECODE=1 \
    ebook-convert "$work_dir/book.txt" "$work_dir/book.snb" >"$work_dir/calibre.out" 2>&1; then
  calibre_snb_failure="the SNB book was not written: $(tail -c 300 "$work_dir/calibre.out" 2>/dev/null)"
elif [ "$(head -c 8 "$work_dir/book.snb")" != 'SNBP000B' ]; then
  calibre_snb_failure="the SNB book does not start with its signature"
fi
for calibre_target in epub txt; do
  [ -n "$calibre_snb_failure" ] && break
  if ! sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" env HOME="$work_dir" QT_QPA_PLATFORM=offscreen CALIBRE_CONFIG_DIRECTORY="$work_dir/calibre-config" \
      CALIBRE_CACHE_DIRECTORY="$work_dir/calibre-cache" CALIBRE_TEMP_DIR="$work_dir/calibre-tmp" PYTHONDONTWRITEBYTECODE=1 \
      ebook-convert "$work_dir/book.snb" "$work_dir/from-snb.$calibre_target" >"$work_dir/calibre.out" 2>&1; then
    calibre_snb_failure="the SNB book was not written as .$calibre_target: $(tail -c 300 "$work_dir/calibre.out" 2>/dev/null)"
    break
  fi
  case "$calibre_target" in
    epub) [ "$(dd if="$work_dir/from-snb.epub" bs=1 skip=30 count=28 2>/dev/null)" = "mimetypeapplication/epub+zip" ] || calibre_snb_failure="no EPUB media type entry" ;;
    txt) grep -q "$MARKER_TEXT" "$work_dir/from-snb.txt" || calibre_snb_failure="the marker text is not in the text book (the reader finds no entry of the book)" ;;
  esac
done
if [ -z "$calibre_snb_failure" ]; then
  pass "calibre read an SNB book and wrote EPUB and text from it inside the sandbox"
else
  fail "calibre did not read an SNB book inside the sandbox: $calibre_snb_failure"
fi

# pandoc writes LaTeX from Markdown and reStructuredText from Markdown: it converts a Markdown file to each started as the worker starts it
# (`--sandbox`, the job's home and temporary directories in the scratch directory), under the address space limit of the other programs; the
# LaTeX must open with the section command pandoc writes for the heading, and the reStructuredText with the heading and its underline.
printf '# %s\n\nA *line*.\n' "$MARKER_TEXT" > "$work_dir/book.md"
if sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" env HOME="$work_dir" TMPDIR="$work_dir" LANG=C.UTF-8 pandoc --sandbox --from markdown --to latex --output "$work_dir/book.tex" "$work_dir/book.md" >"$work_dir/pandoc.out" 2>&1 \
  && sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" env HOME="$work_dir" TMPDIR="$work_dir" LANG=C.UTF-8 pandoc --sandbox --from markdown --to rst --output "$work_dir/book.rst" "$work_dir/book.md" >>"$work_dir/pandoc.out" 2>&1 \
  && [ "$(head -n 1 "$work_dir/book.tex")" = "\\section{$MARKER_TEXT}\\label{$(printf '%s' "$MARKER_TEXT" | tr 'A-Z' 'a-z')}" ] \
  && [ "$(head -n 1 "$work_dir/book.rst")" = "$MARKER_TEXT" ] && grep -q '^====' "$work_dir/book.rst"; then
  pass "pandoc converted a Markdown file to LaTeX and reStructuredText inside the sandbox"
else
  fail "pandoc did not convert a Markdown file inside the sandbox: $(tail -c 300 "$work_dir/pandoc.out" 2>/dev/null)"
fi

if [ "${VERIFY_LIBREOFFICE:-0}" = "1" ]; then
  printf '%s\n' "$MARKER_TEXT" > "$work_dir/document.txt"
  lo_work="$work_dir/lo-work"
  mkdir -p "$lo_work"
  if [ -s /usr/lib/libeasyconvert-osl-pipe.so ] \
    && unshare -r -n -- pid-init --confine --require --write "$lo_work" --read "$work_dir/document.txt" --read /usr/lib/libeasyconvert-osl-pipe.so \
      -- prlimit --as="$ADDRESS_SPACE_LIMIT_BYTES" -- timeout "$CONVERSION_TIMEOUT_SECONDS" \
      env HOME="$lo_work" TMPDIR="$lo_work" LD_PRELOAD=/usr/lib/libeasyconvert-osl-pipe.so \
      soffice --headless --norestore --nofirststartwizard --nologo \
      "-env:UserInstallation=file://$lo_work/lo-profile" --convert-to pdf --outdir "$lo_work" "$work_dir/document.txt" \
      >"$work_dir/soffice.out" 2>&1 \
    && head -c 5 "$lo_work/document.pdf" | grep -q '%PDF-' \
    && [ -z "$(find /tmp -maxdepth 1 -name 'OSL_PIPE_*' -print -quit 2>/dev/null)" ]; then
    pass "LibreOffice $(soffice --version 2>/dev/null | head -n 1) converted a text file to PDF inside the confined sandbox without /tmp sockets"
  else
    fail "LibreOffice did not convert inside the confined sandbox: $(head -c 300 "$work_dir/soffice.out" 2>/dev/null)"
  fi
fi

# --- 6. libdeflate-gzip -----------------------------------------------------------------------------
# The archive conversions run it as `libdeflate-gzip -N` with the data on stdin; without it they fall back to 7-Zip, slower.
if ! command -v libdeflate-gzip >/dev/null 2>&1; then
  fail "libdeflate-gzip is not installed (package libdeflate-tools): ZIP and gzip payloads past 4 MiB fall back to the slower 7-Zip route"
else
  deflate_input="$(head -c 4096 /dev/zero | tr '\0' 'x')"
  deflate_output="$(printf '%s' "$deflate_input" | sandboxed libdeflate-gzip -6 2>"$work_dir/libdeflate.err" | sandboxed libdeflate-gzip -d 2>>"$work_dir/libdeflate.err")"
  if [ "$deflate_output" = "$deflate_input" ]; then
    pass "libdeflate-gzip compressed and decompressed 4096 bytes inside the sandbox"
  else
    fail "libdeflate-gzip did not round-trip inside the sandbox: $(head -c 300 "$work_dir/libdeflate.err" 2>/dev/null)"
  fi
fi

# --- 7. lbzip2 -----------------------------------------------------------------------------------------
# The archive conversions run it as `lbzip2 -c -N -n T` with the tar on stdin; without it they fall back to 7-Zip, slower on small tarballs.
if ! command -v lbzip2 >/dev/null 2>&1; then
  fail "lbzip2 is not installed (package lbzip2): tar.bz2 targets of up to two blocks fall back to the slower 7-Zip route"
else
  bzip2_input="$(head -c 4096 /dev/zero | tr '\0' 'x')"
  bzip2_output="$(printf '%s' "$bzip2_input" | sandboxed lbzip2 -c -9 -n 2 2>"$work_dir/lbzip2.err" | sandboxed lbzip2 -d -c 2>>"$work_dir/lbzip2.err")"
  if [ "$bzip2_output" = "$bzip2_input" ]; then
    pass "lbzip2 compressed and decompressed 4096 bytes inside the sandbox"
  else
    fail "lbzip2 did not round-trip inside the sandbox: $(head -c 300 "$work_dir/lbzip2.err" 2>/dev/null)"
  fi
fi

# --- 8. qpdf-runner ------------------------------------------------------------------------------------
# The PDF operations start qpdf jobs in children of qpdf-runner, each in the namespaces `unshare -r -n` makes; --self-test runs one real job the same
# way (fork, unshare, the maps, the limits, libqpdf). When it cannot, the worker runs every job with the qpdf program instead, slower but the same.
if ! command -v qpdf-runner >/dev/null 2>&1; then
  fail "qpdf-runner is not installed: the PDF operations start the qpdf program for every job"
else
  runner_output="$(qpdf-runner --self-test 2>&1)"
  if [ "$runner_output" = "self-test ok" ]; then
    pass "qpdf-runner ran a job in a user and network namespace of its own"
  else
    fail "qpdf-runner could not run an isolated job: $(printf '%s' "$runner_output" | head -c 300)"
  fi
fi

# --- 8a. tesseract-runner ------------------------------------------------------------------------------
if ! command -v tesseract-runner >/dev/null 2>&1; then
  fail "tesseract-runner is not installed: native OCR falls back to WebAssembly or the tesseract CLI"
else
  tess_runner_output="$(tesseract-runner --self-test --confine --require --tessdata-dir /usr/share/tesseract-ocr/5/tessdata 2>&1)"
  if [ "$tess_runner_output" = "self-test ok" ]; then
    pass "tesseract-runner passed confined self-test against /usr/share/tesseract-ocr/5/tessdata"
  else
    fail "tesseract-runner failed confined self-test: $(printf '%s' "$tess_runner_output" | head -c 300)"
  fi
fi

# --- 8b. jbig2 (lossless bitonal PDF encoder) ----------------------------------------------------------
if ! command -v jbig2 >/dev/null 2>&1; then
  fail "jbig2 is not installed (package jbig2): bitonal searchable PDFs stay on CCITT G4"
else
  printf 'P4\n8 8\n\000\000\074\074\074\074\000\000' > "$work_dir/jbig2-in.pbm"
  if sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" jbig2 -p "$work_dir/jbig2-in.pbm" > "$work_dir/jbig2-out.jb2" 2>"$work_dir/jbig2.err" \
    && [ -s "$work_dir/jbig2-out.jb2" ]; then
    pass "jbig2 -p encoded a 1-bit PBM to a lossless generic-region JBIG2 stream inside the sandbox"
  else
    fail "jbig2 -p failed inside the sandbox: $(head -c 300 "$work_dir/jbig2.err" 2>/dev/null)"
  fi
fi

# --- 9. xz ---------------------------------------------------------------------------------------------
# The archive conversions run `xz -T1 -<level> -c -q` under a 1 GiB address space to write a .xz file and `xz -d -T1 -c --memlimit-decompress=256MiB` under
# 512 MiB to read one, with the data on stdin; without it every .xz file is read by the in-process decoder on the event loop and written by the pure encoder,
# and none of the sandbox limits applies. The two limited runs below use the worker's own caps (src/lib/conversions/xz-native.ts), not the 4 GiB of the others.
if ! command -v xz >/dev/null 2>&1; then
  fail "xz is not installed (package xz-utils): .xz files are decoded in the event loop and encoded by the pure encoder"
else
  xz_input="$(head -c 4096 /dev/zero | tr '\0' 'x')"
  xz_output="$(printf '%s' "$xz_input" | sandboxed xz -T1 -6 -c -q 2>"$work_dir/xz.err" | sandboxed xz -d -T1 -c 2>>"$work_dir/xz.err")"
  if [ "$xz_output" = "$xz_input" ]; then
    pass "xz compressed and decompressed 4096 bytes inside the sandbox"
  else
    fail "xz did not round-trip inside the sandbox: $(head -c 300 "$work_dir/xz.err" 2>/dev/null)"
  fi
  xz_capped_output="$(printf '%s' "$xz_input" | sandboxed_as "$XZ_COMPRESS_ADDRESS_SPACE_BYTES" xz -T1 -9 -c -q 2>"$work_dir/xz-capped.err" \
    | sandboxed_as "$XZ_DECODE_ADDRESS_SPACE_BYTES" xz -d -T1 -c "--memlimit-decompress=$XZ_DECODE_MEMLIMIT" 2>>"$work_dir/xz-capped.err")"
  if [ "$xz_capped_output" = "$xz_input" ]; then
    pass "xz -9 compressed under a 1 GiB address space and decompressed under 512 MiB with a 256 MiB decoder limit"
  else
    fail "xz did not round-trip under the worker's address-space caps: $(head -c 300 "$work_dir/xz-capped.err" 2>/dev/null)"
  fi
fi

# The application refuses every ImageMagick conversion (503) when its policy cannot be read by the user it runs as. The build checks it
# too, on the layer of that step; this checks the image as shipped, as that user.
magick_bin="$(command -v magick || command -v magick-im7.q16 || true)"
if [ ! -r /etc/easyconvert/imagemagick/policy.xml ]; then
  fail "the ImageMagick policy /etc/easyconvert/imagemagick/policy.xml is not readable by $(id -un): every ImageMagick conversion answers 503"
elif [ -z "$magick_bin" ]; then
  fail "ImageMagick is not installed"
elif TMPDIR="$work_dir" verify-imagemagick-policy "$magick_bin" /etc/easyconvert/imagemagick >"$work_dir/magick-policy.out" 2>&1; then
  pass "ImageMagick lists only the repository policy for $(id -un)"
else
  fail "the ImageMagick policy does not verify for $(id -un): $(head -c 300 "$work_dir/magick-policy.out")"
fi

# --- 9a. dwg2dxf and dxf2dwg -----------------------------------------------------------------------------
# DWG input is read by `dwg2dxf` and DWG output is written by `dxf2dwg`, both statically linked LibreDWG programs that the worker runs as separate
# sandboxed processes. One line is written as a DWG and read back the way the worker does; a program that starts but writes nothing, or a file that
# does not start with the AutoCAD 2000 release code, fails here and not on the first customer's drawing.
if ! command -v dxf2dwg >/dev/null 2>&1 || ! command -v dwg2dxf >/dev/null 2>&1; then
  fail "dwg2dxf or dxf2dwg is not installed (the libredwg stage): DWG files cannot be read or written"
else
  printf '%s\n' 0 SECTION 2 HEADER 9 '$ACADVER' 1 AC1015 0 ENDSEC \
    0 SECTION 2 TABLES 0 TABLE 2 LAYER 70 1 0 LAYER 2 0 70 0 62 7 6 CONTINUOUS 0 ENDTAB \
    0 TABLE 2 BLOCK_RECORD 70 2 0 BLOCK_RECORD 2 '*Model_Space' 0 BLOCK_RECORD 2 '*Paper_Space' 0 ENDTAB 0 ENDSEC \
    0 SECTION 2 BLOCKS 0 BLOCK 8 0 2 '*Model_Space' 70 0 10 0 20 0 30 0 3 '*Model_Space' 0 ENDBLK 8 0 \
    0 BLOCK 8 0 2 '*Paper_Space' 70 0 10 0 20 0 30 0 3 '*Paper_Space' 0 ENDBLK 8 0 0 ENDSEC \
    0 SECTION 2 ENTITIES 0 LINE 8 0 10 0 20 0 30 0 11 10 21 10 31 0 0 ENDSEC 0 EOF > "$work_dir/dwg-check.dxf"
  if sandboxed dxf2dwg -y --as r2000 -o "$work_dir/dwg-check.dwg" "$work_dir/dwg-check.dxf" >"$work_dir/dxf2dwg.out" 2>&1 \
    && [ "$(head -c 6 "$work_dir/dwg-check.dwg" 2>/dev/null)" = "AC1015" ] \
    && sandboxed dwg2dxf -y -o "$work_dir/dwg-back.dxf" "$work_dir/dwg-check.dwg" >"$work_dir/dwg2dxf.out" 2>&1 \
    && grep -q '^LINE' "$work_dir/dwg-back.dxf"; then
    pass "dxf2dwg wrote an AutoCAD 2000 DWG and dwg2dxf read its LINE back inside the sandbox"
  else
    fail "the DWG programs did not round-trip a line inside the sandbox: $(head -c 300 "$work_dir/dxf2dwg.out" "$work_dir/dwg2dxf.out" 2>/dev/null)"
  fi
fi

# --- 9b. cadkit -----------------------------------------------------------------------------------------
# DGN input is read by `cadkit`, built from its pinned commit in the cadkit stage and run as a separate sandboxed process. The
# program must start under the sandbox's address-space limit and report its version; a missing or broken program fails here.
if ! command -v cadkit >/dev/null 2>&1; then
  fail "cadkit is not installed (the cadkit stage): DGN files cannot be read"
elif ! cadkit_version="$(sandboxed cadkit --version 2>&1)" || [ -z "$cadkit_version" ]; then
  fail "cadkit did not start inside the sandbox: $(printf '%s' "${cadkit_version:-}" | head -c 300)"
else
  pass "cadkit starts inside the sandbox ($(printf '%s' "$cadkit_version" | head -n 1))"
fi

# --- 10. pid-init --------------------------------------------------------------------------------------
# Every sandboxed program is started as `unshare -r -n -- pid-init -- <program>`, which puts it in a PID namespace of its own (PID 2, with pid-init's
# init as PID 1), so it can neither see nor signal the other runs of the worker. Without pid-init, or where the profile does not let `clone` make a PID
# namespace, the worker still runs programs in the user and network namespaces, and one run can signal another. The sibling here is a process of this
# script, which the program can signal from outside a PID namespace (the control) and cannot from inside one.
if ! command -v pid-init >/dev/null 2>&1; then
  fail "pid-init is not installed: sandboxed programs share the PID space of the worker"
else
  sleep 30 &
  sibling_pid=$!
  if ! kill -0 "$sibling_pid" 2>/dev/null; then
    fail "the sibling process of the pid-init check did not start"
  else
    pid_output="$(unshare -r -n -- pid-init -- sh -c "echo \"\$\$ \$PPID\"; kill -0 $sibling_pid 2>/dev/null && echo sibling-visible || echo sibling-hidden" 2>&1)"
    if [ "$pid_output" = "$(printf '2 1\nsibling-hidden')" ]; then
      pass "pid-init ran a program as PID 2 of a PID namespace that does not hold its siblings"
    else
      fail "pid-init did not give the program a PID namespace of its own: $(printf '%s' "$pid_output" | tr '\n' ' ' | head -c 300)"
    fi
    # The worker starts programs with pid-init making the user and network namespaces and setting the limits itself (`--userns-net`, `--rlimit`), where it can:
    # one unshare(2) and the writes of /proc/self/{setgroups,uid_map,gid_map} and setrlimit(2) under this container's seccomp profile. The program must be root
    # of an empty network namespace (the loopback only) with the address-space limit set. A pid-init that predates the options makes the worker keep the
    # chain above, so only an image that has them is held to this.
    if pid-init --userns-net --rlimit core=0:0 -- true >/dev/null 2>&1; then
      folded_output="$(pid-init --userns-net --rlimit as="$ADDRESS_SPACE_LIMIT_BYTES":"$ADDRESS_SPACE_LIMIT_BYTES" -- sh -c 'echo "$(id -u) $$"; exec grep "Max address space" /proc/self/limits' 2>&1 | head -c 400)"
      folded_net="$(pid-init --userns-net -- sh -c 'exec cat /proc/net/dev' 2>&1 | sed -n '3,$p' | cut -d: -f1 | tr -d ' ' | tr '\n' ' ')"
      if [ "$(printf '%s' "$folded_output" | head -n 1)" = "0 2" ] && printf '%s' "$folded_output" | grep -q "Max address space *$ADDRESS_SPACE_LIMIT_BYTES *$ADDRESS_SPACE_LIMIT_BYTES" && [ "$folded_net" = "lo " ]; then
        pass "pid-init made the user and network namespaces and set the address-space limit itself (root, PID 2, only lo) under the container's seccomp profile"
      else
        fail "pid-init --userns-net --rlimit did not give the program root, PID 2, only lo and the address-space limit: $(printf '%s | %s' "$folded_output" "$folded_net" | tr '\n' ' ' | head -c 300)"
      fi
    fi
    # The namespace hides nothing in /proc (it cannot be mounted again here), so the program is also started under a Landlock ruleset that refuses
    # the files of every process but its own. The program reads the command line of the sibling (the control, with --keep-proc) and then fails to.
    kept_output="$(unshare -r -n -- pid-init --keep-proc -- sh -c "( : < /proc/$sibling_pid/cmdline ) 2>/dev/null && echo cmdline-readable || echo cmdline-hidden" 2>&1)"
    hidden_output="$(unshare -r -n -- pid-init -- sh -c "( : < /proc/$sibling_pid/cmdline ) 2>/dev/null && echo cmdline-readable || echo cmdline-hidden; read -r own < /proc/self/status && echo own-readable" 2>&1)"
    if [ "$kept_output" != "cmdline-readable" ]; then
      fail "the control of the /proc check did not read the command line of the sibling: $(printf '%s' "$kept_output" | tr '\n' ' ' | head -c 300)"
    elif [ "$hidden_output" = "$(printf 'cmdline-hidden\nown-readable')" ]; then
      pass "pid-init hid the command line of the sibling in /proc from the program and left it its own entries"
      # A ruleset that did not handle moves between directories would refuse every link and rename between two directories with EXDEV.
      link_dir="$(mktemp -d)"
      if unshare -r -n -- pid-init -- sh -c "mkdir \"$link_dir/a\" \"$link_dir/b\" && : > \"$link_dir/a/f\" && ln \"$link_dir/a/f\" \"$link_dir/b/f\"" >/dev/null 2>&1; then
        pass "pid-init left the program the links between directories"
      else
        fail "the program could not link a file between directories under the pid-init ruleset (EXDEV)"
      fi
      rm -rf "$link_dir"
    else
      fail "pid-init did not hide /proc from the program (Landlock is off in the kernel, or the seccomp profile denies landlock_create_ruleset): $(printf '%s' "$hidden_output" | tr '\n' ' ' | head -c 300)"
    fi
  fi
  kill "$sibling_pid" 2>/dev/null

  # --- 12. the files of a program ----------------------------------------------------------------------
  # Every program of the worker runs as the one user 10001, so without a ruleset it could read and overwrite the stored files of every tenant under
  # /shared/storage and the directories of the other jobs in /tmp. `pid-init --confine` allows the system read-only, /dev and its own /proc entries,
  # and everything only below the directories named with --write. The control is the same program started without --confine, which sees the other
  # job's files; a host whose kernel has no Landlock version 3 (Linux 6.2), or whose seccomp profile denies the landlock calls, cannot confine and fails here.
  confine_dir="$(mktemp -d)"
  mkdir "$confine_dir/own" "$confine_dir/other"
  printf 'another job document' > "$confine_dir/other/secret"
  printf 'another job output' > "$confine_dir/other/victim"
  confine_attempts='
    read_other="refused"; if ( : < "$OTHER/secret" ) 2>/dev/null; then read_other="read"; fi
    write_other="refused"; if ( echo overwritten > "$OTHER/victim" ) 2>/dev/null; then write_other="written"; fi
    truncate_other="refused"; if truncate -s 0 "$OTHER/victim" 2>/dev/null; then truncate_other="truncated"; fi
    remove_other="refused"; if rm "$OTHER/victim" 2>/dev/null; then remove_other="removed"; fi
    list_other="refused"; if ls "$OTHER" >/dev/null 2>&1; then list_other="listed"; fi
    list_storage="refused"; if [ -d /shared/storage ] && ls /shared/storage >/dev/null 2>&1; then list_storage="listed"; fi
    write_own="refused"; if ( echo mine > "$OWN/out" ) 2>/dev/null && truncate -s 1 "$OWN/out" && rm "$OWN/out"; then write_own="worked"; fi
    system="refused"; if cat /etc/passwd >/dev/null 2>&1 && ls /usr/bin >/dev/null 2>&1; then system="worked"; fi
    echo "$read_other $write_other $truncate_other $remove_other $list_other $list_storage $write_own $system"'
  # The stored files of the tenants are mounted at /shared/storage in production; the image has the directory, so the control lists it.
  storage_control=refused
  if [ -d /shared/storage ] && ls /shared/storage >/dev/null 2>&1; then storage_control=listed; fi
  control_output="$(unshare -r -n -- pid-init -- env OTHER="$confine_dir/other" OWN="$confine_dir/own" sh -c "$confine_attempts" 2>&1)"
  printf 'another job document' > "$confine_dir/other/secret"
  printf 'another job output' > "$confine_dir/other/victim"
  confined_output="$(unshare -r -n -- pid-init --confine --require --write "$confine_dir/own" -- env OTHER="$confine_dir/other" OWN="$confine_dir/own" sh -c "$confine_attempts" 2>&1)"
  if [ "$control_output" != "read written truncated removed listed $storage_control worked worked" ]; then
    fail "the control of the file check (pid-init without --confine) did not reach the other job's files: $(printf '%s' "$control_output" | tr '\n' ' ' | head -c 300)"
  elif [ "$confined_output" = "refused refused refused refused refused refused worked worked" ]; then
    pass "pid-init --confine refused the program the files, the listing and the removals of another job and of /shared/storage, and left it its own directory and the system"
  else
    fail "pid-init --confine did not confine the files of the program (Landlock version 3 is off in the kernel, or the seccomp profile denies the landlock calls): $(printf '%s' "$confined_output" | tr '\n' ' ' | head -c 300)"
  fi
  if [ "$(cat "$confine_dir/other/secret" 2>/dev/null)" != "another job document" ]; then
    fail "the confined program changed the file of another job"
  fi
  rm -rf "$confine_dir"
fi

# --- 11. ONNX OCR helper ------------------------------------------------------------------------------
# The helper (src/lib/conversions/ocr-onnx-helper.ts starts it) loads the two models of /opt/ocr-onnx, says it is ready, and reads a page of raw pixels
# from its standard input. It is started as the worker starts it (unshare -r -n, pid-init, prlimit, node), and this check sends it one real page: a blank
# 200 x 60 image, which the detector reads and the recogniser then reads whole (an image of up to 100 pixels with no box is one line). The check passes
# when a result frame comes back, so session creation AND an inference of both models ran under this container's seccomp profile; a refused system call
# of the runtime shows in the first bytes of the helper's standard error, which are printed on failure.
onnx_missing=""
for onnx_file in det.onnx cls.onnx rec.onnx dict.txt rec-eng.onnx dict-eng.txt rec-cjk.onnx dict-cjk.txt rec-latin.onnx dict-latin.txt rec-arabic.onnx dict-arabic.txt rec-eslav.onnx dict-eslav.txt rec-htr.onnx dict-htr.json; do
  if [ ! -s "/opt/ocr-onnx/$onnx_file" ]; then
    onnx_missing="${onnx_missing:+${onnx_missing}, }${onnx_file}"
  fi
done
if [ -n "$onnx_missing" ] || [ ! -f "$APP_DIR/dist/ocr-onnx-child.js" ]; then
  fail "the ONNX OCR models (/opt/ocr-onnx missing: ${onnx_missing:-none}) or the helper ($APP_DIR/dist/ocr-onnx-child.js) are missing: ONNX script routes fall back to Tesseract"
else
  cat > "$work_dir/onnx-probe.js" <<'PROBE'
const { spawn } = require('node:child_process');
const command = process.argv.slice(2);
const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'pipe', 'pipe'], detached: true });
let out = Buffer.alloc(0);
let err = '';
let sent = false;
const finish = (line) => {
  process.stdout.write(line + '\n');
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  process.exit(0);
};
const frame = (header, payload) => {
  const json = Buffer.from(JSON.stringify(header));
  const prefix = Buffer.alloc(8);
  prefix.writeUInt32BE(json.length, 0);
  prefix.writeUInt32BE(payload ? payload.length : 0, 4);
  return Buffer.concat(payload ? [prefix, json, payload] : [prefix, json]);
};
const timer = setTimeout(() => finish('ONNX-FAIL timeout ' + err.slice(0, 300)), 90000);
child.stderr.on('data', (c) => { if (err.length < 2048) err += c.toString('utf8'); });
child.on('exit', (code) => finish('ONNX-FAIL helper exited with ' + code + ' ' + err.replace(/\s+/g, ' ').slice(0, 300)));
child.stdout.on('data', (chunk) => {
  out = Buffer.concat([out, chunk]);
  while (out.length >= 8) {
    const headerBytes = out.readUInt32BE(0);
    const payloadBytes = out.readUInt32BE(4);
    if (out.length < 8 + headerBytes + payloadBytes) return;
    const header = JSON.parse(out.toString('utf8', 8, 8 + headerBytes));
    out = out.subarray(8 + headerBytes + payloadBytes);
    if (header.type === 'ready' && !sent) {
      sent = true;
      child.stdin.write(frame({ type: 'run', id: 1, width: 200, height: 60, detector: { width: 320, height: 96 }, language: 'kor', recognizer: 'kor', recoverSpaces: true }, Buffer.alloc(3 * (200 * 60 + 320 * 96), 255)));
    } else if (header.type === 'result') {
      clearTimeout(timer);
      finish(Array.isArray(header.result && header.result.lineBlocks) ? 'ONNX-OK' : 'ONNX-FAIL a result without lines');
    } else {
      finish('ONNX-FAIL ' + JSON.stringify(header).slice(0, 300));
    }
  }
});
PROBE
  onnx_scratch="$work_dir/onnx-scratch"
  mkdir -p "$onnx_scratch"
  onnx_reads=(--read /opt/ocr-onnx --read "$(readlink -f "$APP_DIR/dist/ocr-onnx-child.js")")
  onnx_node_path=""
  if [ -e "$APP_DIR/node_modules" ]; then
    onnx_real_nm="$(readlink -f "$APP_DIR/node_modules")"
    onnx_reads+=(--read "$onnx_real_nm")
    onnx_node_path="$onnx_real_nm"
  fi
  if [ -e "$APP_DIR/package.json" ]; then
    onnx_reads+=(--read "$(readlink -f "$APP_DIR/package.json")")
  fi
  onnx_output="$(timeout 120 node "$work_dir/onnx-probe.js" unshare -r -n -- pid-init --confine --require --write "$onnx_scratch" "${onnx_reads[@]}" -- prlimit --as=$((10 * 1024 * 1024 * 1024)) --cpu=300 -- env HOME="$onnx_scratch" TMPDIR="$onnx_scratch" ${onnx_node_path:+NODE_PATH="$onnx_node_path"} node "$APP_DIR/dist/ocr-onnx-child.js" --models=/opt/ocr-onnx --threads=1 2>&1 | head -c 600)"
  if [ "$onnx_output" = "ONNX-OK" ]; then
    pass "the ONNX OCR helper loaded its models and read a page (detector and recogniser) in a sandbox of its own under this container's seccomp profile"
  else
    fail "the ONNX OCR helper did not read a page in a sandbox: $(printf '%s' "$onnx_output" | tr '\n' ' ' | head -c 500)"
  fi
fi

# --- 13. font caches ----------------------------------------------------------------------------------
# The caches of /var/cache/fontconfig record the time of their directory to the nanosecond, and a layer of an image keeps whole seconds: caches
# built before the export are refused by every process that is not root, which then writes its own into the home (26 files, 0.12 s for each
# office conversion). Dockerfile.worker sets the directories to whole seconds before it writes them.
font_home="$work_dir/font-home"
mkdir -p "$font_home"
if HOME="$font_home" fc-list >"$work_dir/fc-list.out" 2>&1 && [ -s "$work_dir/fc-list.out" ] && [ -z "$(ls -A "$font_home/.cache/fontconfig" 2>/dev/null)" ]; then
  pass "the font caches of the image are read by the image user: fc-list wrote no cache file into an empty home"
else
  # The directory a cache belongs to is the first path written in the file, which names the directories whose caches are stale.
  stale_dirs="$(for cache in "$font_home"/.cache/fontconfig/*.cache-*; do [ -f "$cache" ] && grep -ao '/usr/[[:graph:]]*' "$cache" | head -n 1; done 2>/dev/null | tr '\n' ' ')"
  fail "fc-list wrote font caches into an empty home ($(ls "$font_home/.cache/fontconfig" 2>/dev/null | wc -l) files): the caches of the image are stale for the image user (${stale_dirs:-no directory named})"
fi

# --- 14. website capture in relay-only network namespace and file confinement ---------------------------
CAPTURE_DRIVER_SCRIPT="/usr/local/lib/easyconvert/capture-website.py"
CAPTURE_AS_BYTES=$((2048 * 1024 * 1024 * 1024))
if [ ! -r "$CAPTURE_DRIVER_SCRIPT" ] || ! command -v python3 >/dev/null 2>&1 || ! command -v pid-init >/dev/null 2>&1; then
  fail "website capture prerequisites are missing ($CAPTURE_DRIVER_SCRIPT, python3, or pid-init)"
else
  capture_gate_dir="$work_dir/cg"
  capture_work="$work_dir/cw"
  mkdir -p "$capture_gate_dir" "$capture_work/home" "$capture_work/config" "$capture_work/cache" "$capture_work/runtime"
  chmod 0700 "$capture_gate_dir" "$capture_work"
  capture_sock="$capture_gate_dir/g.sock"
  capture_info="$work_dir/capture-gate-info.json"
  capture_stats="$work_dir/capture-gate-stats.json"
  cat > "$work_dir/capture-gate-probe.js" <<'CGATE'
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');

const [socketPath, infoPath, statsPath] = process.argv.slice(2);
const stats = { allowed: 0, blocked: 0, blockedMeta: 0, connectBlocked: 0 };
const writeStats = () => fs.writeFileSync(statsPath, JSON.stringify(stats));
writeStats();

const hostTcp = net.createServer((sock) => sock.end('HOST-LOOPBACK\n'));
const unixGate = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === 'http://capture-check.example/') {
    stats.allowed += 1;
    writeStats();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' });
    res.end('<!doctype html><html><head><title>NetNS Probe</title></head><body><h1>Relay Capture OK</h1><img src="http://169.254.169.254/latest"></body></html>');
    return;
  }
  stats.blocked += 1;
  if (typeof req.url === 'string' && req.url.includes('169.254.169.254')) stats.blockedMeta += 1;
  writeStats();
  res.writeHead(403, { 'content-length': '0', connection: 'close', 'x-capture-gate': 'blocked' });
  res.end();
});
unixGate.on('connect', (_req, clientSocket) => {
  stats.blocked += 1;
  stats.connectBlocked += 1;
  writeStats();
  clientSocket.end('HTTP/1.1 403 Refused\r\nx-capture-gate: blocked\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
});

hostTcp.listen(0, '127.0.0.1', () => {
  const { port: hostPort } = hostTcp.address();
  unixGate.listen(socketPath, () => {
    fs.chmodSync(socketPath, 0o600);
    fs.writeFileSync(infoPath, JSON.stringify({ hostPort, socketPath }));
  });
});

const shutdown = () => {
  try { fs.rmSync(socketPath, { force: true }); } catch {}
  hostTcp.close();
  unixGate.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
CGATE
  node "$work_dir/capture-gate-probe.js" "$capture_sock" "$capture_info" "$capture_stats" &
  capture_gate_pid=$!
  i=0
  while [ "$i" -lt "$LISTENER_WAIT_TRIES" ] && { [ ! -s "$capture_info" ] || [ ! -S "$capture_sock" ]; }; do
    if ! kill -0 "$capture_gate_pid" 2>/dev/null; then break; fi
    sleep "$LISTENER_WAIT_SECONDS"
    i=$((i + 1))
  done
  if [ ! -s "$capture_info" ] || [ ! -S "$capture_sock" ]; then
    fail "the capture gate probe did not bind $capture_sock"
  else
    host_loopback_port="$(node -e "console.log(JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8')).hostPort)" "$capture_info")"
    netns_probe="$(unshare -r -n -- pid-init --confine --require --write "$capture_work" --read "$CAPTURE_DRIVER_SCRIPT" -- python3 -c "
import os, socket, sys
host_port, sock_path, gate_dir = int(sys.argv[1]), sys.argv[2], sys.argv[3]
s1 = socket.socket(socket.AF_INET, socket.SOCK_STREAM); s1.settimeout(1.0)
try:
    s1.connect(('127.0.0.1', host_port)); host_res = 'connected'
except OSError:
    host_res = 'refused'
finally:
    s1.close()
s2 = socket.socket(socket.AF_INET, socket.SOCK_STREAM); s2.settimeout(1.0)
try:
    s2.connect(('169.254.169.254', 80)); meta_res = 'connected'
except OSError:
    meta_res = 'refused'
finally:
    s2.close()
try:
    os.listdir(gate_dir); dir_res = 'listed'
except OSError:
    dir_res = 'denied'
try:
    os.unlink(sock_path); unlink_res = 'unlinked'
except OSError:
    unlink_res = 'denied'
u = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); u.settimeout(2.0)
try:
    u.connect(sock_path)
    u.sendall(b'CONNECT 169.254.169.254:80 HTTP/1.1\r\nHost: 169.254.169.254:80\r\n\r\n')
    unix_res = u.recv(200).split(b'\r\n')[0].decode('latin1')
finally:
    u.close()
print(host_res, meta_res, dir_res, unlink_res, unix_res)
" "$host_loopback_port" "$capture_sock" "$capture_gate_dir" 2>&1)"
    if [ "$netns_probe" != "refused refused denied denied HTTP/1.1 403 Refused" ]; then
      fail "the capture sandbox did not block direct routes/gate dir or reach AF_UNIX gate: $(printf '%s' "$netns_probe" | head -c 300)"
    else
      capture_ok=1
      for fmt in pdf png jpg; do
        printf '{"url":"http://capture-check.example/","format":"%s","proxySocket":"%s","timeoutMs":60000,"output":"out.%s"}\n' "$fmt" "$capture_sock" "$fmt" > "$capture_work/request.json"
        cap_out="$(timeout 120 unshare -r -n -- pid-init --keep-network --confine --require --write "$capture_work" --read "$CAPTURE_DRIVER_SCRIPT" -- prlimit --as="$CAPTURE_AS_BYTES" --core=1 -- env PATH="$PATH" HOME="$capture_work/home" XDG_CONFIG_HOME="$capture_work/config" XDG_CACHE_HOME="$capture_work/cache" XDG_DATA_HOME="$capture_work/home" XDG_RUNTIME_DIR="$capture_work/runtime" TMPDIR="$capture_work" TEMP="$capture_work" TMP="$capture_work" DBUS_SESSION_BUS_ADDRESS=disabled: QT_QPA_PLATFORM=offscreen PYTHONDONTWRITEBYTECODE=1 PYTHONNOUSERSITE=1 python3 -I "$CAPTURE_DRIVER_SCRIPT" "$capture_work/request.json" 2>"$work_dir/capture-${fmt}.err")"
        cap_rc=$?
        if [ "$cap_rc" -ne 0 ] || ! printf '%s' "$cap_out" | grep -q '"ok": true' || ! printf '%s' "$cap_out" | grep -q '"title": "NetNS Probe"'; then
          fail "confined website capture ($fmt) failed (rc=$cap_rc): $(printf '%s %s' "$cap_out" "$(tail -c 250 "$work_dir/capture-${fmt}.err" 2>/dev/null)" | tr '\n' ' ')"
          capture_ok=0
          break
        fi
      done
      if [ "$capture_ok" -eq 1 ]; then
        if [ "$(head -c 5 "$capture_work/out.pdf" 2>/dev/null)" = "%PDF-" ] \
          && [ "$(od -An -tx1 -N4 "$capture_work/out.png" 2>/dev/null | tr -d ' \n')" = "89504e47" ] \
          && [ "$(od -An -tx1 -N3 "$capture_work/out.jpg" 2>/dev/null | tr -d ' \n')" = "ffd8ff" ] \
          && node -e "const s=JSON.parse(require('node:fs').readFileSync(process.argv[1],'utf8')); if (s.allowed < 3 || s.blockedMeta < 3 || s.connectBlocked < 1) process.exit(1);" "$capture_stats"; then
          pass "website capture drew PDF, PNG and JPEG over the AF_UNIX gate relay inside unshare -r -n and pid-init --confine --require with direct network and gate dir denied"
        else
          fail "website capture outputs or gate relay counters did not verify ($(cat "$capture_stats" 2>/dev/null))"
        fi
      fi
    fi
  fi
  kill "$capture_gate_pid" 2>/dev/null
  wait "$capture_gate_pid" 2>/dev/null
  capture_gate_pid=""
fi

# --- 15. sharp (worker libvips), FFmpeg, and LibRaw inside the sandbox --------------------------------
if [ ! -d "$APP_DIR/node_modules/sharp" ]; then
  fail "sharp is not installed under $APP_DIR/node_modules/sharp"
else
  sharp_out="$(sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" \
    env HOME="$work_dir" TMPDIR="$work_dir" NODE_PATH="$APP_DIR/node_modules" MALLOC_ARENA_MAX=2 VIPS_CONCURRENCY=1 \
    node -e '
      const fs = require("node:fs");
      const sharp = require("sharp");
      (async () => {
        const png = await sharp({ create: { width: 16, height: 16, channels: 3, background: { r: 24, g: 112, b: 200 } } }).png().toBuffer();
        const webp = await sharp(png).webp({ quality: 80 }).toBuffer();
        if (webp.subarray(0, 4).toString("ascii") !== "RIFF" || webp.subarray(8, 12).toString("ascii") !== "WEBP") {
          throw new Error("unexpected WebP header");
        }
        fs.writeFileSync(process.argv[1], webp);
        process.stdout.write(String((sharp.versions && sharp.versions.vips) || "unknown"));
      })().catch((err) => { console.error(err); process.exit(1); });
    ' "$work_dir/sharp-check.webp" 2>"$work_dir/sharp.err")"
  sharp_rc=$?
  if [ "$sharp_rc" -eq 0 ] && [ -s "$work_dir/sharp-check.webp" ]; then
    pass "sharp (libvips $sharp_out) converted PNG to WebP inside the sandbox"
  else
    fail "sharp did not convert PNG to WebP inside the sandbox: $(head -c 300 "$work_dir/sharp.err" 2>/dev/null)"
  fi
fi

if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v ffprobe >/dev/null 2>&1; then
  fail "ffmpeg or ffprobe is not installed"
else
  node -e '
    const fs = require("node:fs");
    const samples = 800;
    const pcmBytes = samples * 2;
    const wav = Buffer.alloc(44 + pcmBytes);
    wav.write("RIFF", 0, "ascii");
    wav.writeUInt32LE(36 + pcmBytes, 4);
    wav.write("WAVEfmt ", 8, "ascii");
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(8000, 24);
    wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36, "ascii");
    wav.writeUInt32LE(pcmBytes, 40);
    fs.writeFileSync(process.argv[1], wav);
  ' "$work_dir/ffmpeg-in.wav"
  if sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" ffmpeg -nostdin -hide_banner -loglevel error -y -threads 1 -f wav -i "$work_dir/ffmpeg-in.wav" -codec:a libmp3lame -b:a 128k "$work_dir/ffmpeg-out.mp3" 2>"$work_dir/ffmpeg.err" \
    && sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" ffprobe -v error -show_entries format=format_name -of default=nw=1:nk=1 "$work_dir/ffmpeg-out.mp3" 2>>"$work_dir/ffmpeg.err" | grep -q 'mp3'; then
    pass "ffmpeg encoded WAV to MP3 and ffprobe verified it inside the sandbox"
  else
    fail "ffmpeg did not encode WAV to MP3 inside the sandbox: $(head -c 300 "$work_dir/ffmpeg.err" 2>/dev/null)"
  fi
fi

for raw_tool in dcraw_emu dcraw_emu_he; do
  if ! command -v "$raw_tool" >/dev/null 2>&1; then
    fail "$raw_tool is not installed"
  else
    raw_out="$(sandboxed timeout "$CONVERSION_TIMEOUT_SECONDS" "$raw_tool" 2>&1 || true)"
    if printf '%s' "$raw_out" | grep -q 'almost complete dcraw emulator'; then
      pass "$raw_tool started and linked cleanly inside the sandbox"
    else
      fail "$raw_tool failed inside the sandbox: $(printf '%s' "$raw_out" | tr '\n' ' ' | head -c 300)"
    fi
  fi
done

if [ "$failures" -eq 0 ]; then
  printf 'All worker container checks passed.\n'
  exit 0
fi
printf '%s worker container check(s) failed.\n' "$failures"
exit 1
