#!/bin/bash
SRC=$1; OUT=$2; shift 2
sed -e "s#from '\.\./messenger/#from '$SRC/services/messenger/#; s#from '\./peerLink#from '$SRC/services/peer/peerLink#" \
  -e "s#^  network.set(address, server);#  network.set(address, server); NETWORKS.set(server, network);#" \
  $SRC/services/peer/peerLinkManager.test.ts > $OUT
echo 'const NETWORKS = new Map<any, Map<string, any>>();' >> $OUT
cat "$@" >> $OUT
