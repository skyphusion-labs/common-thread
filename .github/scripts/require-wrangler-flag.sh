#!/usr/bin/env bash
#
# Fail closed unless a wrangler var is set TRUTHY in the exact environment
# scope that the deploy resolves.
#
# Usage: require-wrangler-flag.sh <toml-path> <env-name> <KEY> <secret-name> [<exact-value>]
#
# With the optional fifth argument the gate runs in EXACT mode instead: the var
# must be a quoted string under [env.<env-name>.vars] whose whole value equals
# <exact-value>, byte for byte. No trim, no lowercase, no truthiness: "Production",
# "production " and an unquoted production all FAIL. Same scope rules, same
# comment stripping, same fail-closed verdicts as the truthy mode. Used to
# require ENVIRONMENT = "production", which the hosted runtime matches exactly
# (web/worker.js), so a looser gate would accept a value the runtime rejects.
#
# WHY THIS IS A SCRIPT AND NOT A grep PIPELINE
#
# The gate this replaces was:
#
#   grep -E '^\s*KEY\s*=' f | grep -Eq '["'\'']?(1|true)["'\'']?'
#
# It failed OPEN in two independent ways.
#
# 1. The value match was UNANCHORED and every quote in it was optional, so the
#    pattern reduced to "the substring 1 or true appears anywhere on the line".
#    The repo's own documented comment style therefore satisfied it:
#
#      HOSTED_MAINTENANCE = "0"   # "1" or "true"
#
#    The gate matched the "1" in the trailing COMMENT and passed a config that
#    turns the flag OFF. web/wrangler.toml.example already writes
#    PUBLIC_BYOK_ONLY in exactly that style, so the most likely real config was
#    the one that defeated the gate.
#
# 2. The key match was scope-blind: '^\s*KEY\s*=' matches in ANY table. A flag
#    set only under [env.staging.vars], or only under top-level [vars], passed a
#    gate whose error message names [env.production.vars].
#
#    Measured with wrangler 4.149.0 (deploy --env production --dry-run):
#      - top-level [vars] with no [env.production.vars] -> "No bindings found."
#      - [env.production.vars] present but missing the key -> only the keys that
#        table declares are bound; there is NO per-key fallback to [vars].
#    So "set somewhere else in the file" means the production Worker runs with
#    the var UNSET, which is the exact fail-open state the gate exists to stop.
#
# SO: read the value out of [env.<env-name>.vars] only, strip the comment before
# looking at the value, and compare the whole value. No fallback to top-level
# [vars]: wrangler itself warns that the fallback does not happen, so a config
# that relies on it is misconfigured and must not pass.
#
# Truthiness mirrors isTruthyFlag() in web/worker.js exactly (trim, lowercase,
# then equal to "true" or "1"). If that function changes, change this together
# with it, or the gate starts accepting a value the runtime rejects.
#
# The resolved value is NEVER printed. These TOML files arrive from GitHub
# Actions secrets and this repo is public, so the verdict goes to the log and
# the value does not.
#
# Unsupported on purpose, and every one of them fails CLOSED: the inline-table
# form (vars = { KEY = "1" }), an escaped quote inside the value, ANY multi-line
# string (a triple quote anywhere in the RAW file, comments included, refuses
# the whole file, and any raw line inside the target table with a brace does
# too, which also covers a multi-line inline table; because
# the string body could hide a fake header or KEY line from this reader), and an
# array-of-tables header [[env.<env>.vars]] (wrangler binds that as an array
# entry, never as the vars table, so it can never be the target), a header line
# with a backslash (including in a trailing comment) or without a closing
# bracket, and a parent array-of-tables
# ([[env]] or [[env.<env>]]).

set -euo pipefail

if [ "$#" -ne 4 ] && [ "$#" -ne 5 ]; then
  echo "usage: $0 <toml-path> <env-name> <KEY> <secret-name> [<exact-value>]" >&2
  exit 2
fi

toml_path=$1
env_name=$2
key=$3
secret_name=$4
scope="env.${env_name}.vars"
# Exact mode only when a fifth argument was passed, even an empty one (which then
# can never match a quoted non-empty value and so fails closed).
if [ "$#" -eq 5 ]; then
  mode=exact
  export CT_EXPECT=$5
else
  mode=truthy
  export CT_EXPECT=
fi

if [ ! -f "$toml_path" ]; then
  echo "::error::${toml_path} does not exist; cannot check ${key}"
  exit 1
fi

verdict=$(awk -v target="$scope" -v envname="$env_name" -v want="$key" -v mode="$mode" '
  function trim(s) { sub(/^[ \t\r]+/, "", s); sub(/[ \t\r]+$/, "", s); return s }

  # Drop a trailing comment, but only a "#" that is OUTSIDE a quoted string.
  function strip_comment(s,    i, n, c, q, out) {
    n = length(s); q = ""; out = ""
    for (i = 1; i <= n; i++) {
      c = substr(s, i, 1)
      if (q == "") {
        if (c == "#") break
        if (c == "\"" || c == "'\''") q = c
      } else if (c == q) {
        q = ""
      }
      out = out c
    }
    return out
  }

  function is_quoted(s,    f, l) {
    if (length(s) < 2) return 0
    f = substr(s, 1, 1); l = substr(s, length(s), 1)
    return ((f == "\"" && l == "\"") || (f == "'\''" && l == "'\''"))
  }

  function unquote(s,    f, l) {
    if (length(s) >= 2) {
      f = substr(s, 1, 1); l = substr(s, length(s), 1)
      if ((f == "\"" && l == "\"") || (f == "'\''" && l == "'\''"))
        return substr(s, 2, length(s) - 2)
    }
    return s
  }

  {
    # Test the RAW line, before any stripping: strip_comment does not know
    # backslash escapes, so an escaped quote can desync it and hide the opener.
    # A multi-line string cannot exist without these three bytes in the file.
    if (index($0, dq3) > 0 || index($0, sq3) > 0) unsupported = 1

    line = trim(strip_comment($0))
    if (line == "") next


    # Table header: [name] or [[name]]. Tracks scope for the lines that follow.
    if (substr(line, 1, 1) == "[") {
      # A backslash on a header line can spell a name this reader cannot resolve.
      if (index($0, "\\") > 0) unsupported = 1
      if (substr(line, 1, 2) == "[[" && substr(line, length(line) - 1) == "]]") {
        # An array-of-tables header is NEVER the target: wrangler binds
        # [[env.production.vars]] as an array entry (env.0), not as the vars table.
        table = "[[array-of-tables]]"
        # A PARENT array-of-tables ([[env]] or [[env.<env>]]) turns the later
        # [env.<env>.vars] into a child of an array element, never the real table.
        name = substr(line, 3, length(line) - 4)
        gsub(/[ \t"'\'']/, "", name)
        if (name == "env" || name == "env." envname) unsupported = 1
      } else if (substr(line, length(line)) == "]") {
        table = trim(substr(line, 2, length(line) - 2))
      } else {
        # Header cut short (comment stripping ate the closing bracket): the old
        # table must never stay in force.
        table = "[[unparsed-header]]"
        unsupported = 1
      }
      next
    }

    if (table != target) next

    # Inside the target table, any RAW line with a brace refuses the file: a
    # multi-line inline table (A = { ... }) can hide KEY from this reader while
    # wrangler binds it under A. Documented false positive: braces in a string
    # or comment in this table also refuse.
    if (index($0, "{") > 0 || index($0, "}") > 0) unsupported = 1

    eq = index(line, "=")
    if (eq == 0) next
    k = unquote(trim(substr(line, 1, eq - 1)))
    if (k != want) next

    seen++
    rawval = trim(substr(line, eq + 1))
    quoted = is_quoted(rawval)
    value = tolower(unquote(rawval))
    exactval = unquote(rawval)
  }

  BEGIN { dq3 = sprintf("%c%c%c", 34, 34, 34); sq3 = sprintf("%c%c%c", 39, 39, 39) }

  END {
    if (unsupported) { print "UNSUPPORTED"; exit }
    if (seen > 1) { print "DUPLICATE"; exit }
    if (seen == 0) { print "MISSING"; exit }
    if (mode == "exact") {
      # ENVIRON, not -v: -v would interpret backslash escapes in the expected value.
      if (quoted && exactval == ENVIRON["CT_EXPECT"]) { print "EXACT"; exit }
      print "MISMATCH"; exit
    }
    if (value == "1" || value == "true") { print "TRUTHY"; exit }
    print "FALSY"
  }
' "$toml_path")

if [ "$mode" = exact ]; then
  case "$verdict" in
    EXACT)
      echo "${key} is set to the required value under [${scope}]"
      ;;
    MISSING)
      echo "::error::${secret_name} must set ${key} = \"${CT_EXPECT}\" under [${scope}]. It is not set in that table. wrangler does not inherit top-level [vars] into a named environment, so setting it anywhere else leaves it UNSET on this deploy."
      exit 1
      ;;
    MISMATCH)
      echo "::error::${secret_name} sets ${key} under [${scope}] to a value that is not exactly \"${CT_EXPECT}\" (a quoted string, case and whitespace exact). A trailing comment does not count as the value."
      exit 1
      ;;
    DUPLICATE)
      echo "::error::${secret_name} sets ${key} more than once under [${scope}]. Remove the stale line; the gate will not guess which one wins."
      exit 1
      ;;
    UNSUPPORTED)
      echo "::error::${secret_name} uses TOML this gate cannot read safely (a triple-quoted multi-line string, a line with a brace inside [${scope}], a malformed or backslash-escaped table header, or a parent array-of-tables such as [[env]] or [[env.${env_name}]]); the gate refuses the whole file. Rewrite it with plain single-line strings and ordinary headers."
      exit 1
      ;;
    *)
      echo "::error::${key} check could not resolve a verdict for [${scope}] in ${toml_path}"
      exit 1
      ;;
  esac
  exit 0
fi

case "$verdict" in
  TRUTHY)
    echo "${key} is set truthy under [${scope}]"
    ;;
  MISSING)
    echo "::error::${secret_name} must set ${key}=1 (or true) under [${scope}]. It is not set in that table. wrangler does not inherit top-level [vars] into a named environment, so setting it anywhere else leaves it UNSET on this deploy."
    exit 1
    ;;
  FALSY)
    echo "::error::${secret_name} sets ${key} under [${scope}] to a value that is not 1 or true. A trailing comment does not count as the value."
    exit 1
    ;;
  DUPLICATE)
    echo "::error::${secret_name} sets ${key} more than once under [${scope}]. Remove the stale line; the gate will not guess which one wins."
    exit 1
    ;;
  UNSUPPORTED)
    echo "::error::${secret_name} uses TOML this gate cannot read safely (a triple-quoted multi-line string, a line with a brace inside [${scope}], a malformed or backslash-escaped table header, or a parent array-of-tables such as [[env]] or [[env.${env_name}]]); the gate refuses the whole file. Rewrite it with plain single-line strings and ordinary headers."
    exit 1
    ;;
  *)
    echo "::error::${key} check could not resolve a verdict for [${scope}] in ${toml_path}"
    exit 1
    ;;
esac
