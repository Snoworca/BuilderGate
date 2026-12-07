package main

import (
	"bytes"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestFRWG001_AC4_KeyBase64ToHex(t *testing.T) {
	// 32 bytes 0x00..0x1f
	b64 := "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="
	got, err := keyToHex(b64)
	if err != nil {
		t.Fatal(err)
	}
	want := "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
	if got != want {
		t.Fatalf("keyToHex = %q, want %q", got, want)
	}
	back, err := hexToKey(want)
	if err != nil || back != b64 {
		t.Fatalf("hexToKey = %q, %v; want %q", back, err, b64)
	}
}

func TestFRWG001_AC4_KeyRejectsWrongLengthAndGarbage(t *testing.T) {
	for _, bad := range []string{"", "not base64!!", "AAEC", strings.Repeat("A", 60)} {
		if _, err := keyToHex(bad); err == nil {
			t.Errorf("keyToHex(%q) accepted", bad)
		}
	}
	if _, err := hexToKey("abcd"); err == nil {
		t.Error("hexToKey accepted a short key")
	}
}

func TestFRWG001_AC1_StatusParsesIpcGet(t *testing.T) {
	k1 := strings.Repeat("11", 32)
	k2 := strings.Repeat("22", 32)
	ipc := "private_key=" + strings.Repeat("aa", 32) + "\n" +
		"listen_port=51820\n" +
		"public_key=" + k1 + "\n" +
		"preshared_key=" + strings.Repeat("00", 32) + "\n" +
		"protocol_version=1\n" +
		"endpoint=203.0.113.5:4500\n" +
		"last_handshake_time_sec=1764500000\n" +
		"last_handshake_time_nsec=123\n" +
		"tx_bytes=4096\n" +
		"rx_bytes=1024\n" +
		"persistent_keepalive_interval=0\n" +
		"allowed_ip=10.77.0.2/32\n" +
		"public_key=" + k2 + "\n" +
		"last_handshake_time_sec=0\n" +
		"last_handshake_time_nsec=0\n" +
		"tx_bytes=0\n" +
		"rx_bytes=0\n" +
		"allowed_ip=10.77.0.3/32\n" +
		"errno=0\n"
	peers, err := parseStatus(ipc)
	if err != nil {
		t.Fatal(err)
	}
	if len(peers) != 2 {
		t.Fatalf("got %d peers, want 2: %+v", len(peers), peers)
	}
	pk1, _ := hexToKey(k1)
	if peers[0] != (PeerStatus{PublicKey: pk1, LastHandshakeUnix: 1764500000, RxBytes: 1024, TxBytes: 4096}) {
		t.Fatalf("peer 0 = %+v", peers[0])
	}
	pk2, _ := hexToKey(k2)
	if peers[1] != (PeerStatus{PublicKey: pk2}) {
		t.Fatalf("peer 1 = %+v", peers[1])
	}
}

func TestFRWG001_AC1_StatusEmptyDeviceHasNoPeers(t *testing.T) {
	peers, err := parseStatus("private_key=" + strings.Repeat("aa", 32) + "\nlisten_port=51820\nerrno=0\n")
	if err != nil {
		t.Fatal(err)
	}
	if peers == nil || len(peers) != 0 {
		t.Fatalf("want an empty, non-nil list, got %#v", peers)
	}
}

func TestFRWG001_AC1_PeerUAPIText(t *testing.T) {
	b64 := "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="
	hex := "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
	add, err := peerConfig(b64, "10.77.0.3/32")
	if err != nil {
		t.Fatal(err)
	}
	if add != "public_key="+hex+"\nreplace_allowed_ips=true\nallowed_ip=10.77.0.3/32\n" {
		t.Fatalf("peerConfig = %q", add)
	}
	if _, err := peerConfig(b64, "10.77.0.300/32"); err == nil {
		t.Fatal("peerConfig accepted a bad allowedIp")
	}
	if _, err := peerConfig(b64, "10.77.0.3/32\nlisten_port=1"); err == nil {
		t.Fatal("peerConfig accepted UAPI injection")
	}
	rm, err := removePeerConfig(b64)
	if err != nil {
		t.Fatal(err)
	}
	if rm != "public_key="+hex+"\nremove=true\n" {
		t.Fatalf("removePeerConfig = %q", rm)
	}
}

func TestFRWG001_AC1_VersionFlag(t *testing.T) {
	var out bytes.Buffer
	code := run([]string{"--version"}, strings.NewReader(""), &out, io.Discard)
	if code != 0 {
		t.Fatalf("exit code %d", code)
	}
	if !strings.HasPrefix(out.String(), "bg-wg ") || !strings.HasSuffix(out.String(), "\n") {
		t.Fatalf("version output %q", out.String())
	}
}

func TestFRWG001_AC2_StdinEOFExitsZero(t *testing.T) {
	var out bytes.Buffer
	code := run(nil, strings.NewReader(""), &out, io.Discard)
	if code != 0 || out.Len() != 0 {
		t.Fatalf("exit %d, stdout %q", code, out.String())
	}
}

func TestFRWG001_AC1_ProtocolErrorsEchoIdAndKeepRunning(t *testing.T) {
	s := startSidecar(t)
	expectErr(t, s.sendRaw(`{"id":7,"op":"frobnicate"}`), 7)
	expectErr(t, s.sendRaw(`{"id":8,"op":"status"}`), 8)                       // not started
	expectErr(t, s.sendRaw(`{"id":9,"op":"addPeer","publicKey":"x"}`), 9)      // not started
	expectErr(t, s.sendRaw(`{"id":10,"op":"removePeer","publicKey":"x"}`), 10) // not started
	expectErr(t, s.sendRaw(`this is not json`), 0)
	expectErr(t, s.sendRaw(`{"id":11,"op":"start","privateKey":"bad","listenPort":0,"proxyTarget":"127.0.0.1:1"}`), 11)
	// Still alive after all of that.
	expectErr(t, s.sendRaw(`{"id":12,"op":"status"}`), 12)
	if err := s.close(); err != nil {
		t.Fatalf("serve returned %v on EOF", err)
	}
}

func TestFRWG001_AC1_StartTwiceAndStatus(t *testing.T) {
	s := startSidecar(t)
	priv, _ := keyPair(t)
	_, peerPub := keyPair(t)
	start := map[string]any{"id": 1, "op": "start", "privateKey": priv, "listenPort": freeUDPPort(t),
		"address": "10.77.0.1", "proxyPort": 443, "proxyTarget": "127.0.0.1:9",
		"peers": []map[string]any{{"publicKey": peerPub, "allowedIp": "10.77.0.2/32"}}}
	expectOK(t, s.send(start), 1)
	start["id"] = 2
	expectErr(t, s.send(start), 2)
	st := s.send(map[string]any{"id": 3, "op": "status"})
	expectOK(t, st, 3)
	peers, _ := st["peers"].([]any)
	if len(peers) != 1 || peers[0].(map[string]any)["publicKey"] != peerPub {
		t.Fatalf("status peers = %v", st["peers"])
	}
	_, other := keyPair(t)
	expectOK(t, s.send(map[string]any{"id": 4, "op": "addPeer", "publicKey": other, "allowedIp": "10.77.0.3/32"}), 4)
	expectOK(t, s.send(map[string]any{"id": 5, "op": "removePeer", "publicKey": peerPub}), 5)
	st = s.send(map[string]any{"id": 6, "op": "status"})
	peers, _ = st["peers"].([]any)
	if len(peers) != 1 || peers[0].(map[string]any)["publicKey"] != other {
		t.Fatalf("status peers after add/remove = %v", st["peers"])
	}
}

func TestFRWG001_AC1_StartFailsWhenUDPPortInUse(t *testing.T) {
	busy, err := net.ListenUDP("udp4", &net.UDPAddr{})
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()
	port := busy.LocalAddr().(*net.UDPAddr).Port
	s := startSidecar(t)
	priv, _ := keyPair(t)
	msg := expectErr(t, s.send(map[string]any{"id": 1, "op": "start", "privateKey": priv, "listenPort": port,
		"proxyTarget": "127.0.0.1:9"}), 1)
	t.Logf("port-in-use error: %s", msg)
	// A failed start leaves the sidecar able to start on a free port.
	expectOK(t, s.send(map[string]any{"id": 2, "op": "start", "privateKey": priv, "listenPort": freeUDPPort(t),
		"proxyTarget": "127.0.0.1:9"}), 2)
}

func TestFRWG001_AC1_StatusWithNoPeersReturnsEmptyArray(t *testing.T) {
	s := startSidecar(t)
	priv, _ := keyPair(t)
	expectOK(t, s.send(map[string]any{"id": 1, "op": "start", "privateKey": priv, "listenPort": freeUDPPort(t),
		"proxyTarget": "127.0.0.1:9"}), 1)
	st := s.send(map[string]any{"id": 2, "op": "status"})
	expectOK(t, st, 2)
	if peers, ok := st["peers"].([]any); !ok || len(peers) != 0 {
		t.Fatalf("status peers = %#v, want []", st["peers"])
	}
	ok := s.send(map[string]any{"id": 3, "op": "removePeer", "publicKey": priv})
	if _, has := ok["peers"]; has {
		t.Fatalf("non-status response carries peers: %v", ok)
	}
}

type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

func TestFRWG001_AC2_EOFShutdownIsQuietAndExitsZero(t *testing.T) {
	priv, _ := keyPair(t)
	start := fmt.Sprintf(`{"id":1,"op":"start","privateKey":%q,"listenPort":%d,"proxyTarget":"127.0.0.1:9"}`+"\n", priv, freeUDPPort(t))
	var out lockedBuffer
	if code := run(nil, strings.NewReader(start), &out, io.Discard); code != 0 {
		t.Fatalf("exit %d", code)
	}
	time.Sleep(300 * time.Millisecond) // let the proxy goroutine observe the close
	if got := out.String(); got != "{\"id\":1,\"ok\":true}\n" {
		t.Fatalf("stdout = %q, want only the start response", got)
	}
}
