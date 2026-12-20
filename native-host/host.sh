#!/bin/sh
DIR="$(cd "$(dirname "$0")" && pwd)"
if [ -f "$DIR/host.env" ]; then
  set -a
  . "$DIR/host.env"
  set +a
fi
exec "${NODE_BIN:-node}" "$DIR/host.js"
