#!/usr/bin/env bash
# js/resolve.js is the single definition of what a job composes to.
# The extension cannot import across the package boundary, so it gets a copy.
set -e
cd "$(dirname "$0")/.."
cp js/resolve.js extension/shared/resolve.js
echo "synced js/resolve.js -> extension/shared/resolve.js"
