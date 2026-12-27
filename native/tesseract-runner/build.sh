#!/usr/bin/env bash
# Builds tesseract-runner. Needs only a C compiler and libc/libdl: libtesseract is opened via dlopen
# at runtime, so no libtesseract-dev headers are required and nothing of Tesseract is linked in.
#
# Usage: build.sh <output-binary>
#   Debian/Ubuntu: apt-get install gcc libc6-dev
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
output="${1:?output binary path}"

os_name="$(uname -s)"
if [[ "$os_name" == "Linux" ]]; then
  "${CC:-cc}" -std=gnu11 -O2 -D_FORTIFY_SOURCE=2 -fstack-protector-strong \
    -fPIE -pie -Wl,-z,relro,-z,now -Wall -Wextra -Werror \
    -o "$output" "$here/tesseract-runner.c" -ldl
else
  "${CC:-cc}" -std=gnu11 -O2 -D_FORTIFY_SOURCE=2 -fstack-protector-strong \
    -Wall -Wextra -Werror \
    -o "$output" "$here/tesseract-runner.c" -ldl
fi
