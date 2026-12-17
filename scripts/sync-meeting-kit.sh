#!/usr/bin/env bash
# Re-copy the morning meeting kit (skills/morning-meeting/kit) into backend/meeting_kit/kit from a skills checkout, at one commit:
#   scripts/sync-meeting-kit.sh <skills-dir> <ref>
# It reads the commit with git show, so the checkout's own branch is left alone. SOURCE records the commit,
# which the guide (meeting_guide) also pins its tool downloads to, so push that commit before shipping.
# simplification: vendored copy; upgrade path: fetch at build time
set -euo pipefail
skills=$(cd "$1" && pwd)
commit=$(git -C "$skills" rev-parse --verify "$2^{commit}")
cd "$(dirname "${BASH_SOURCE[0]}")/.."

rm -rf backend/meeting_kit/kit
mkdir -p backend/meeting_kit/kit
git -C "$skills" ls-tree --name-only "$commit" skills/morning-meeting/kit/ |
  while read -r path; do
    git -C "$skills" show "$commit:$path" >"backend/meeting_kit/kit/${path##*/}"
  done
echo "$commit" >backend/meeting_kit/SOURCE
ls backend/meeting_kit/kit
