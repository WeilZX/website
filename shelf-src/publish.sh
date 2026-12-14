#!/bin/sh
# Encrypt everything in shelf-src/content/ and put it on the website.
set -e
cd "$(dirname "$0")/.."
stop() { echo "Stopped: $1" >&2; exit 1; }

[ "$(git branch --show-current)" = master ] || stop "switch to the master branch first."
git pull -q --rebase --autostash origin master || {
  git rebase --abort 2>/dev/null || true
  stop "could not combine your changes with GitHub's. Nothing was published."
}

node shelf-src/build.mjs
git commit -q -m "Update" -- shelf
node shelf-src/build.mjs leaks
git push -q origin master
echo "Published. The site updates in a minute or two."
