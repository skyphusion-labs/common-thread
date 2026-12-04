#!/usr/bin/env bash
#
# Exit 0 only when the ref is a SemVer release tag: refs/tags/vMAJOR.MINOR.PATCH
# with an optional -prerelease. Exit 1 for everything else, with no output.
#
# Usage: is-release-tag.sh <github.ref>
#
# WHY THIS IS NOT startsWith(github.ref, 'refs/tags/v')
#
# The prod deploy steps used that expression. It matches ANY tag whose name
# starts with a "v", including verify-v0.1.0 (the npm-only tag that already
# bit this repo once, see deploy.yml header). The push trigger was narrowed to
# v[0-9]*, but a workflow_dispatch at ref verify-v0.1.0 is not filtered by the
# trigger, so it passed the step gate and deployed prod from the npm tag's
# commit. GitHub expressions have no regex, so the check is a script.
#
# The ref comes in as an argument (the workflow passes it through env:, never
# inline in run:), and is only ever compared, never evaluated.
set -u
ref="${1-}"
re='^refs/tags/v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$'
[[ "$ref" =~ $re ]]
