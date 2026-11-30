package main

import (
	"fmt"
	"net/netip"
	"strconv"
	"strings"
)

// PeerStatus is one peer in a status response.
type PeerStatus struct {
	PublicKey         string `json:"publicKey"`
	LastHandshakeUnix int64  `json:"lastHandshakeUnix"`
	RxBytes           uint64 `json:"rxBytes"`
	TxBytes           uint64 `json:"txBytes"`
}

type peerSpec struct {
	PublicKey string `json:"publicKey"`
	AllowedIP string `json:"allowedIp"`
}

// peerConfig is the UAPI text that adds a peer (or replaces its allowed IP).
func peerConfig(publicKey, allowedIP string) (string, error) {
	pub, err := keyToHex(publicKey)
	if err != nil {
		return "", err
	}
	prefix, err := netip.ParsePrefix(allowedIP)
	if err != nil {
		return "", fmt.Errorf("invalid allowedIp: %w", err)
	}
	return "public_key=" + pub + "\nreplace_allowed_ips=true\nallowed_ip=" + prefix.String() + "\n", nil
}

// removePeerConfig is the UAPI text that removes a peer immediately.
func removePeerConfig(publicKey string) (string, error) {
	pub, err := keyToHex(publicKey)
	if err != nil {
		return "", err
	}
	return "public_key=" + pub + "\nremove=true\n", nil
}

// parseStatus reads the peers out of Device.IpcGet output.
func parseStatus(ipc string) ([]PeerStatus, error) {
	peers := []PeerStatus{}
	var cur *PeerStatus
	for _, line := range strings.Split(ipc, "\n") {
		key, value, ok := strings.Cut(line, "=")
		if !ok {
			continue
		}
		if key == "public_key" {
			pub, err := hexToKey(value)
			if err != nil {
				return nil, err
			}
			peers = append(peers, PeerStatus{PublicKey: pub})
			cur = &peers[len(peers)-1]
			continue
		}
		if cur == nil {
			continue
		}
		var err error
		switch key {
		case "last_handshake_time_sec":
			cur.LastHandshakeUnix, err = strconv.ParseInt(value, 10, 64)
		case "rx_bytes":
			cur.RxBytes, err = strconv.ParseUint(value, 10, 64)
		case "tx_bytes":
			cur.TxBytes, err = strconv.ParseUint(value, 10, 64)
		}
		if err != nil {
			return nil, fmt.Errorf("status %s: %w", key, err)
		}
	}
	return peers, nil
}
