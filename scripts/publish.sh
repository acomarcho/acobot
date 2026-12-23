#!/usr/bin/env bash
# Publishes the acobot npm package, built from this checkout. Bump "version" in package.json first.
#   pnpm release            check, build, publish, then tag the commit as v<version>
#   pnpm release --dry-run  check and build, then list what would be published, from any branch
set -euo pipefail
cd "$(dirname "$0")/.."
dry=
[ "${1:-}" = --dry-run ] && dry=--dry-run
fail() {
  echo "$1" >&2
  exit 1
}
version=$(node -p "require('./package.json').version")

if [ -z "$dry" ]; then
  [ "$(git branch --show-current)" = main ] || fail 'Publish from main.'
  [ -z "$(git status --porcelain)" ] || fail 'Commit your changes first.'
  git fetch -q origin main
  [ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] || fail 'Pull or push main first, so it matches origin/main.'
  npm whoami >/dev/null 2>&1 || fail 'Run npm login first.'
fi
# npm never takes the same version twice.
npm view "acobot@$version" version >/dev/null 2>&1 && fail "acobot $version is already on npm. Bump the version in package.json."

pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm package
npm publish ./dist/acobot --access public $dry
if [ -z "$dry" ]; then
  git tag "v$version"
  git push origin "v$version"
  echo "Published acobot $version. Install with: npx acobot@latest install"
fi
