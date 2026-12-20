#!/bin/sh
DIR="$(cd "$(dirname "$0")/.." && pwd)"
exec "${NODE_BIN:-node}" "$DIR/scripts/install.mjs" "$@"
