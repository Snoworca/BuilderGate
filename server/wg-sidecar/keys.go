package main

import (
	"encoding/base64"
	"encoding/hex"
	"fmt"
)

const keyLen = 32

// keyToHex converts a WireGuard base64 key to the lowercase hex the UAPI expects.
func keyToHex(b64 string) (string, error) {
	raw, err := base64.StdEncoding.DecodeString(b64)
	if err != nil {
		return "", fmt.Errorf("invalid key: %w", err)
	}
	if len(raw) != keyLen {
		return "", fmt.Errorf("invalid key: %d bytes, want %d", len(raw), keyLen)
	}
	return hex.EncodeToString(raw), nil
}

// hexToKey converts a UAPI hex key back to WireGuard base64.
func hexToKey(h string) (string, error) {
	raw, err := hex.DecodeString(h)
	if err != nil {
		return "", fmt.Errorf("invalid hex key: %w", err)
	}
	if len(raw) != keyLen {
		return "", fmt.Errorf("invalid hex key: %d bytes, want %d", len(raw), keyLen)
	}
	return base64.StdEncoding.EncodeToString(raw), nil
}
