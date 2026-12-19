#!/bin/bash
# Builds dist/immich-scanly-<version>.xpi, plus a "-custom" version if custom/sites.js exists.
# Each package is also left unpacked (dist/public, dist/custom) for Chrome's "Load unpacked".
set -euo pipefail
cd "$(dirname "$0")"
FILES=(manifest.json background.js lib.js sites.js tags.js options.js results.js tags.html options.html results.html style.css icons/icon16.png icons/icon32.png icons/icon48.png icons/icon128.png)
VERSION=$(node -p "require('./manifest.json').version")

if [ -f custom/blocked-words.txt ]; then
  if find . -type f -not -path './custom/*' -not -path './dist/*' -not -path './.git/*' -print0 | xargs -0 grep -niEf custom/blocked-words.txt; then
    echo "Stopped: the public files above contain blocked words." >&2; exit 1
  fi
fi

pack() { # name, package suffix
  local out="dist/$1"
  rm -rf "$out"
  mkdir -p "$out/icons"
  for f in "${FILES[@]}"; do cp "$f" "$out/$f"; done
  if [ "$1" = custom ]; then
    cp custom/sites.js "$out/sites.js"
    node -e "const f='$out/manifest.json',m=JSON.parse(fs.readFileSync(f));m.name+=' (custom)';fs.writeFileSync(f,JSON.stringify(m,null,2)+'\n')"
  fi
  for f in "$out"/*.js; do node --check --input-type=module < "$f"; done
  (cd "$out" && zip -q -X "../immich-scanly-$VERSION$2.xpi" "${FILES[@]}")
  echo "dist/immich-scanly-$VERSION$2.xpi"
}

rm -f dist/immich-scanly-*.xpi
pack public ""
if [ -f custom/sites.js ]; then pack custom "-custom"; fi
