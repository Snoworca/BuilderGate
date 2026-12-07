package main

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

// testClient is a second, independent wireguard-go netstack device playing the phone.
func testClient(t *testing.T, priv, serverPub string, serverPort int, addr string) *netstack.Net {
	t.Helper()
	tunDev, tnet, err := netstack.CreateNetTUN([]netip.Addr{netip.MustParseAddr(addr)}, nil, 1420)
	if err != nil {
		t.Fatal(err)
	}
	dev := device.NewDevice(tunDev, conn.NewDefaultBind(), &device.Logger{Verbosef: device.DiscardLogf, Errorf: t.Logf})
	t.Cleanup(dev.Close)
	privHex, _ := keyToHex(priv)
	pubHex, _ := keyToHex(serverPub)
	cfg := fmt.Sprintf("private_key=%s\nlisten_port=0\npublic_key=%s\nendpoint=127.0.0.1:%d\nallowed_ip=10.77.0.1/32\npersistent_keepalive_interval=1\n",
		privHex, pubHex, serverPort)
	if err := dev.IpcSet(cfg); err != nil {
		t.Fatal(err)
	}
	if err := dev.Up(); err != nil {
		t.Fatal(err)
	}
	return tnet
}

func httpGetVia(tnet *netstack.Net, url string, timeout time.Duration) (string, error) {
	client := &http.Client{
		Timeout:   timeout,
		Transport: &http.Transport{DialContext: tnet.DialContext, DisableKeepAlives: true},
	}
	resp, err := client.Get(url)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	return string(b), err
}

func TestFRWG001_AC1_TunnelProxiesTCPToLocalTarget(t *testing.T) {
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprintf(w, "hello %s from %s", r.URL.Path, r.RemoteAddr)
	}))
	defer backend.Close()

	serverPriv, serverPub := keyPair(t)
	clientPriv, clientPub := keyPair(t)
	port := freeUDPPort(t)

	s := startSidecar(t)
	expectOK(t, s.send(map[string]any{"id": 1, "op": "start", "privateKey": serverPriv, "listenPort": port,
		"address": "10.77.0.1", "proxyPort": 443, "proxyTarget": strings.TrimPrefix(backend.URL, "http://"),
		"peers": []map[string]any{{"publicKey": clientPub, "allowedIp": "10.77.0.2/32"}}}), 1)

	tnet := testClient(t, clientPriv, serverPub, port, "10.77.0.2")
	body, err := httpGetVia(tnet, "http://10.77.0.1:443/ping", 10*time.Second)
	if err != nil {
		t.Fatalf("request through the tunnel failed: %v", err)
	}
	if !strings.HasPrefix(body, "hello /ping from 127.0.0.1:") {
		t.Fatalf("unexpected body %q", body)
	}

	// The handshake shows up in status.
	st := s.send(map[string]any{"id": 2, "op": "status"})
	expectOK(t, st, 2)
	peer := st["peers"].([]any)[0].(map[string]any)
	if peer["publicKey"] != clientPub || peer["lastHandshakeUnix"].(float64) <= 0 || peer["rxBytes"].(float64) <= 0 {
		t.Fatalf("status after traffic = %v", peer)
	}

	// Revoking the device cuts it off immediately.
	expectOK(t, s.send(map[string]any{"id": 3, "op": "removePeer", "publicKey": clientPub}), 3)
	if body, err := httpGetVia(tnet, "http://10.77.0.1:443/again", 3*time.Second); err == nil {
		t.Fatalf("removed peer still reached the server: %q", body)
	}
}

func TestFRWG001_AC1_ProxyHalfCloseDeliversResponseAfterClientEOF(t *testing.T) {
	// An echo-until-EOF server: replies only after the client half-closes,
	// which only works if the proxy forwards the half-close and keeps the
	// other direction open.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				b, _ := io.ReadAll(c)
				c.Write([]byte("got:" + string(b)))
			}(c)
		}
	}()

	serverPriv, serverPub := keyPair(t)
	clientPriv, clientPub := keyPair(t)
	port := freeUDPPort(t)
	s := startSidecar(t)
	expectOK(t, s.send(map[string]any{"id": 1, "op": "start", "privateKey": serverPriv, "listenPort": port,
		"proxyTarget": ln.Addr().String(),
		"peers":       []map[string]any{{"publicKey": clientPub, "allowedIp": "10.77.0.2/32"}}}), 1)
	tnet := testClient(t, clientPriv, serverPub, port, "10.77.0.2")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	c, err := tnet.DialContext(ctx, "tcp", "10.77.0.1:443")
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.SetDeadline(time.Now().Add(10 * time.Second))
	if _, err := c.Write([]byte("abc")); err != nil {
		t.Fatal(err)
	}
	if err := c.(interface{ CloseWrite() error }).CloseWrite(); err != nil {
		t.Fatal(err)
	}
	b, err := io.ReadAll(c)
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != "got:abc" {
		t.Fatalf("got %q", b)
	}
}
