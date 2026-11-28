#!/bin/bash
# usage: count.sh <range...> -- files
R="$1"; shift
for p in "$@"; do
 n=$(git diff -U0 $R -- "$p" | awk '
  function done() { if (!inh) return; raw++; if (h == "") blank++; else if (!(h in seen)) { seen[h] = 1; distinct++ } }
  { sub(/\r$/, "") }
  /^@@/ { done(); inh = 1; h = ""; next }
  !inh { next }
  /^[+-]/ { s = substr($0, 2); gsub(/^[ \t]+|[ \t]+$/, "", s); if (s != "") h = h substr($0, 1, 1) s "\037" }
  END { done(); print distinct + 0, raw + 0, blank + 0 }')
 echo "$p $n"
done
