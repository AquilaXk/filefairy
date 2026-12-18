#!/usr/bin/env bash
# Builds the DGN reader (`cadkit`, the command-line program of the cadkit project) from one pinned commit and installs it as a
# separate program. cadkit is MIT OR Apache-2.0; this repository uses the MIT option. The worker runs it for DGN input as a
# separate sandboxed process (src/lib/conversions/cad-dgn.ts) and nothing links it into the application.
#
# Everything that decides the bytes of the program is pinned: the commit by its full hash, the workspace version in its
# Cargo.toml is checked, the Rust toolchain by version with the SHA-256 of each component archive for both architectures
# (checked before anything in them runs), and every crate by the checksum in Cargo.lock (`cargo build --locked` refuses a
# lockfile that has to change). The source is fetched by commit and exported without a checkout, and the build runs in a
# copy with its own CARGO_HOME. The one profile change is LTO, which is already the upstream workspace profile.
#
# Bump CADKIT_COMMIT and CADKIT_VERSION together (the project's release that the commit is), and run
# tests/cad-dgn-reader.test.ts and tests/worker-cadkit-packaging.test.ts with the new program before moving the pin.
#
# Usage: install-cadkit.sh [install-dir]   (default /opt/cadkit; linux x86_64 or aarch64; needs gcc, git, curl, tar, xz and
# sha256sum)
# Installs <install-dir>/bin/cadkit with the licence texts at <install-dir>/share/doc/cadkit/ (copyright, LICENSE-APACHE,
# NOTICE, PROVENANCE.md and the SOURCE note) and links the program into /usr/local/bin when it is run as root and the
# directory is not /usr/local.
set -euo pipefail

RUST_VERSION="1.98.1"
RUSTC_SHA256_AARCH64="89fb83041993b48816514815606f53a5264729b8b449671a6b291e6f0ae74f40"
CARGO_SHA256_AARCH64="c09425a7f300af148c0bdfded0e7d5f1fe7c075b2b9674e8935afa769297b2f6"
RUST_STD_SHA256_AARCH64="9bf796a6ec5b004813ebd0b650775a7c6a4f3aae97ad362ae294798dca4f3b23"
RUSTC_SHA256_X86_64="e974f036b28565f37c0f3bd92ddefa809bee16c04f9dcf07b9ed96e05aaaf7c4"
CARGO_SHA256_X86_64="ea1de9f9e23107d97ee2b41a72c552f34064a593da503789218387aee59f3ba4"
RUST_STD_SHA256_X86_64="fa3ff450172a16c026944030230c5069947af93c728d9179971d44e5e0cfb561"
CADKIT_VERSION="0.5.9"
CADKIT_COMMIT="8440252a9672669ac7a1555f9867b4c773c4ab81"
CADKIT_URL="https://github.com/TNYCL/cadkit.git"
# The largest component archive is about 80 MB. curl refuses a download whose announced size is larger, and fetch stops reading at the
# bound plus one byte whatever the server announces, so that nothing larger than the bound is written before its digest is checked.
MAX_DOWNLOAD_BYTES=$((128 * 1024 * 1024))
INSTALL_DIR="${1:-/opt/cadkit}"

if [ "$(uname -s)" != "Linux" ]; then
  echo "install-cadkit.sh: the pinned toolchain is for Linux, not $(uname -s)" >&2
  exit 1
fi
case "$(uname -m)" in
  aarch64 | arm64)
    host="aarch64-unknown-linux-gnu"
    rustc_digest="$RUSTC_SHA256_AARCH64"
    cargo_digest="$CARGO_SHA256_AARCH64"
    rust_std_digest="$RUST_STD_SHA256_AARCH64"
    ;;
  x86_64 | amd64)
    host="x86_64-unknown-linux-gnu"
    rustc_digest="$RUSTC_SHA256_X86_64"
    cargo_digest="$CARGO_SHA256_X86_64"
    rust_std_digest="$RUST_STD_SHA256_X86_64"
    ;;
  *)
    echo "install-cadkit.sh: no pinned toolchain for $(uname -m)" >&2
    exit 1
    ;;
esac
for tool in cc git curl tar xz sha256sum; do
  command -v "$tool" > /dev/null || { echo "install-cadkit.sh: $tool is needed" >&2; exit 1; }
done

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

fetch() {
  local status=0
  curl --proto '=https' --proto-redir '=https' --tlsv1.2 --max-filesize "$MAX_DOWNLOAD_BYTES" --fail --silent --show-error --location --retry 3 -o - "$2" \
    | head -c "$((MAX_DOWNLOAD_BYTES + 1))" > "$1" || status=$?
  if [ "$(wc -c < "$1")" -gt "$MAX_DOWNLOAD_BYTES" ]; then
    echo "install-cadkit.sh: $2 is larger than $MAX_DOWNLOAD_BYTES bytes" >&2
    exit 1
  fi
  if [ "$status" -ne 0 ]; then
    echo "install-cadkit.sh: the download of $2 failed (status $status)" >&2
    exit 1
  fi
}

# The source of the pinned commit, fetched by hash and checked before anything in it runs.
source_dir="$work/cadkit"
git init --quiet "$source_dir"
git -C "$source_dir" fetch --quiet --depth 1 "$CADKIT_URL" "$CADKIT_COMMIT"
fetched="$(git -C "$source_dir" rev-parse FETCH_HEAD)"
if [ "$fetched" != "$CADKIT_COMMIT" ]; then
  echo "cadkit: fetched commit $fetched, expected $CADKIT_COMMIT" >&2
  exit 1
fi
git -C "$source_dir" archive --format=tar "$CADKIT_COMMIT" | tar -x -C "$work/" --one-top-level=cadkit-src
src="$work/cadkit-src"
test -f "$src/Cargo.lock"
test -f "$src/crates/cadkit-cli/Cargo.toml"
grep -q "^version = \"$CADKIT_VERSION\"$" "$src/Cargo.toml" || { echo "cadkit: the pinned commit is not version $CADKIT_VERSION" >&2; exit 1; }

# One component of the toolchain for the host: its archive checked against the pinned digest, then installed into a directory
# next to the build and removed with it.
toolchain="$work/toolchain"
install_component() {
  local name="$1" digest="$2" system="$3"
  local archive="$name-$RUST_VERSION-$system"
  fetch "$work/$archive.tar.xz" "https://static.rust-lang.org/dist/$archive.tar.xz"
  echo "${digest}  $work/$archive.tar.xz" | sha256sum --check --strict -
  tar -xJf "$work/$archive.tar.xz" -C "$work"
  "$work/$archive/install.sh" --prefix="$toolchain" --disable-ldconfig > /dev/null
  rm -rf "${work:?}/$archive" "${work:?}/$archive.tar.xz"
}
install_component rustc "$rustc_digest" "$host"
install_component cargo "$cargo_digest" "$host"
install_component rust-std "$rust_std_digest" "$host"
test "$("$toolchain/bin/rustc" --version | cut -d' ' -f2)" = "$RUST_VERSION"

build_home="$work/cargo"
mkdir -p "$build_home"
export CARGO_HOME="$build_home"
# The paths the compiler records do not depend on where the checkout and the temporary directory are.
export RUSTFLAGS="--remap-path-prefix=$work=/build"
export SOURCE_DATE_EPOCH=0
export PATH="$toolchain/bin:$PATH"
(cd "$src" && cargo build --release --locked -p cadkit-cli --bin cadkit --target-dir "$work/target" --quiet) > "$work/build.log" 2>&1 \
  || { tail -n 60 "$work/build.log" >&2; exit 1; }
program="$work/target/release/cadkit"
test -x "$program"
"$program" --version > /dev/null
digest="$(sha256sum "$program" | cut -d' ' -f1)"

install -d "$INSTALL_DIR/bin" "$INSTALL_DIR/share/doc/cadkit"
install -m 0755 "$program" "$INSTALL_DIR/bin/cadkit"
# The Debian-style name, so the image collects the licence into /licenses with the system notices.
install -m 0644 "$src/LICENSE-MIT" "$INSTALL_DIR/share/doc/cadkit/copyright"
install -m 0644 "$src/LICENSE-APACHE" "$INSTALL_DIR/share/doc/cadkit/LICENSE-APACHE"
install -m 0644 "$src/NOTICE" "$INSTALL_DIR/share/doc/cadkit/NOTICE"
install -m 0644 "$src/docs/PROVENANCE.md" "$INSTALL_DIR/share/doc/cadkit/PROVENANCE.md"
printf 'cadkit %s, unmodified commit %s of %s, built here with Rust %s for %s, cargo build --release --locked -p cadkit-cli --bin cadkit\nSHA-256 %s\nLicence: MIT (the project is MIT OR Apache-2.0 and this build uses the MIT option); the crates of Cargo.lock at the pinned commit are linked into the program.\n' \
  "$CADKIT_VERSION" "$CADKIT_COMMIT" "$CADKIT_URL" "$RUST_VERSION" "$host" "$digest" > "$INSTALL_DIR/share/doc/cadkit/SOURCE"
chmod 0644 "$INSTALL_DIR/share/doc/cadkit/SOURCE"

if [ "$(id -u)" -eq 0 ] && [ "$INSTALL_DIR" != "/usr/local" ]; then
  ln -sf "$INSTALL_DIR/bin/cadkit" /usr/local/bin/cadkit
fi
echo "cadkit $digest"
