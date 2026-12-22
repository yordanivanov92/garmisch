#!/usr/bin/env bash
# Gives one worktree the released map data: public/data then holds NOTICE.md (tracked in git) and one link for each entry
# of the set in <data dir>, a real folder several worktrees share and none writes to. With --copy it holds real copies
# (a worktree an APK is built from).
#
#   bash tools/data-links.sh [--copy] <worktree> <data dir>
#
# The set is the one tools/bake/reports/release.json beside this script names; <data dir> must hold exactly its files, to
# the byte. Everything is checked before anything is touched. Removed from public/data: links (never what they lead to)
# and untracked map data. A tracked file, or anything that is not map data, stops it. Run it again whenever you like.
set -euo pipefail
# Set in a git hook, for one: they would have git answer for another checkout.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE

fail() { echo "REFUSED: $*" >&2; exit 1; }
usage() { echo "Usage: bash tools/data-links.sh [--copy] <worktree> <data dir>" >&2; exit 2; }

copy=0
if [[ "${1:-}" == --copy ]]; then copy=1; shift; fi
(( $# == 2 )) || usage
[[ "$1" != -* && "$2" != -* ]] || usage

release="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/bake/reports/release.json"
[[ -f "$release" ]] || fail "$release is missing"
command -v node >/dev/null || fail "node is not on the PATH"

# The worktree and its public/data, neither reached through a link.
tree="$(realpath -e -- "$1" 2>/dev/null)" || fail "$1 is no worktree"
[[ "$(git -C "$tree" rev-parse --show-toplevel 2>/dev/null)" == "$tree" ]] || fail "$1 is not the top of a git worktree"
dest="$tree/public/data"
for d in "$tree/public" "$dest"; do [[ ! -L "$d" ]] || fail "$d is a link"; done
left=""
[[ ! -d "$tree/public" ]] || left="$(find "$tree/public" -maxdepth 1 -name '.data-new.*' | paste -sd' ')"
[[ -z "$left" ]] || fail "a --copy was cut off, or is running now. If none is running, delete $left"
data="$(realpath -e -- "$2" 2>/dev/null)" && [[ -d "$data" ]] || fail "no folder $2"
[[ "$data/" != "$dest/"* && "$dest/" != "$data/"* ]] || fail "one of $data and $dest lies inside the other"

work="$(mktemp -d)"
new=""
trap 'rm -rf -- "$work" ${new:+"$new"}' EXIT

# The set: the files with their sums, and the entries at its top.
node -e '
  const files = Object.entries(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).sha256);
  if (files.length === 0) throw new Error("no files");
  for (const [f, sum] of files) {
    if (!/^[\w.-]+(\/[\w.-]+)*$/.test(f) || f.split("/").includes("..") || !/^[0-9a-f]{64}$/.test(sum)) throw new Error(`not a data file: ${f}`);
    console.log(`${sum}  ${f}`);
  }' "$release" > "$work/sums" 2> "$work/err" || fail "$release cannot be read: $(grep -m1 Error "$work/err")"
cut -c67- "$work/sums" | LC_ALL=C sort > "$work/files"
mapfile -t entries < <(cut -d/ -f1 "$work/files" | LC_ALL=C sort -u)
legacy=(height.bin meta.json)

# <data dir> holds that set: its own files, no more under its entries, each to the byte.
cd "$data"
for e in "${entries[@]}"; do [[ -e "$e" || -L "$e" ]] || fail "$e is missing in $data"; done
links="$(find "${entries[@]}" -type l)"
[[ -z "$links" ]] || fail "$data is not the set itself but holds links: $(head -n 3 <<<"$links" | paste -sd' ')"
find "${entries[@]}" -type f | LC_ALL=C sort > "$work/there"
diff "$work/files" "$work/there" > "$work/diff" || fail "$data is not the released set (< missing, > not in it): $(grep '^[<>]' "$work/diff" | head -n 5 | paste -sd' ')"
sha256sum --check --quiet --strict "$work/sums" > "$work/bad" 2>/dev/null || fail "$data is not the released set: $(head -n 5 "$work/bad" | paste -sd' ')"
others="$(find . -mindepth 1 -maxdepth 1 -printf '%f\n' | LC_ALL=C sort | grep -vxF -f <(printf '%s\n' "${entries[@]}") || true)"

# What is in the way in public/data.
is_data='^(map|meta|attribution|features)\.json$|^(landcover|mapTextures)\.zl$|^height\.bin$|^(terrain|buildings|trees)/index\.json$|^terrain/logic\.bin$'
is_data+='|^terrain/[0-9]+/[0-9]+_[0-9]+\.(bin|mask\.zl)$|^(buildings|trees)/[0-9]+_[0-9]+\.bin$'
is_data+='|^snow/(grid\.zl|start\.json|start/(current\.zl|rows\.json\.gz|frame\.bin|snap-[0-9a-f-]+\.zl))$'
remove=()
mkdir -p -- "$dest"
cd "$dest"
while IFS= read -r -d '' e; do
  tracked="$(git -C "$tree" ls-files -- ":(literal)public/data/$e")" || fail "git cannot say whether public/data/$e is tracked"
  if [[ -n "$tracked" ]]; then
    for name in "${entries[@]}"; do [[ "$name" != "$e" ]] || fail "public/data/$e holds tracked files"; done
    continue
  fi
  if [[ ! -L "$e" ]]; then
    [[ " ${entries[*]} ${legacy[*]} " == *" $e "* ]] || fail "public/data/$e is not map data: move it away first"
    # Under an entry's name, nothing but map data (of any bake) and links.
    strange="$(find "$e" ! -type d ! -type l | grep -vE "$is_data" | head -n 3 | paste -sd' ' || true)"
    [[ -z "$strange" ]] || fail "not map data in public/data: $strange"
  fi
  remove+=("$e")
done < <(find . -mindepth 1 -maxdepth 1 -printf '%f\0' | LC_ALL=C sort -z)

# Copies are made whole beside the old data, and checked, before that goes.
if (( copy )); then
  new="$(mktemp -d "$tree/public/.data-new.XXXXXX")"
  ( cd "$data" && cp -a -- "${entries[@]}" "$new/" )
  chmod -R u+w -- "$new"
  ( cd "$new" && sha256sum --check --quiet --strict "$work/sums" >/dev/null 2>&1 ) || fail "the copies differ from $data"
fi

echo "$dest"
for e in "${remove[@]}"; do
  if [[ -L "$e" ]]; then
    echo "  removed the link  $e -> $(readlink -- "$e")"
    rm -f -- "$e"
  else
    echo "  removed           $e"
    rm -rf -- "$e"
  fi
done
# -T: an entry back in the way (a second run) is never entered, only refused.
for e in "${entries[@]}"; do
  if (( copy )); then
    mv -T -- "$new/$e" "$e"
    echo "  copied            $e"
  else
    ln -sT -- "$data/$e" "$e"
    echo "  linked            $e -> $data/$e"
  fi
done
[[ -z "$others" ]] || echo "  not of the set, left where it is in $data: $(paste -sd' ' <<<"$others")"
cmp -s "$release" "$tree/tools/bake/reports/release.json" || echo "  note: this worktree's own tools/bake/reports/release.json is missing or another release's: its code and tests may expect other data"
echo "Done: $(wc -l < "$work/files") files of the release, $( (( copy )) && echo copied || echo "linked as ${#entries[@]} entries")."
