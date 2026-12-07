package main

import (
	"bufio"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"net"
	"testing"
	"time"

	"golang.org/x/crypto/curve25519"
)

// keyPair returns a fresh WireGuard key pair as standard base64 strings.
func keyPair(t *testing.T) (priv, pub string) {
	t.Helper()
	var sk [32]byte
	if _, err := rand.Read(sk[:]); err != nil {
		t.Fatal(err)
	}
	sk[0] &= 248
	sk[31] = (sk[31] & 127) | 64
	pk, err := curve25519.X25519(sk[:], curve25519.Basepoint)
	if err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(sk[:]), base64.StdEncoding.EncodeToString(pk)
}

// freeUDPPort finds a UDP port that is free right now.
func freeUDPPort(t *testing.T) int {
	t.Helper()
	c, err := net.ListenUDP("udp4", &net.UDPAddr{})
	if err != nil {
		t.Fatal(err)
	}
	port := c.LocalAddr().(*net.UDPAddr).Port
	c.Close()
	return port
}

// sidecar drives serve() over in-memory pipes, the way the Node parent drives the binary.
type sidecar struct {
	t     *testing.T
	in    *io.PipeWriter
	out   *bufio.Reader
	done  chan error
	stdin *io.PipeReader
}

func startSidecar(t *testing.T) *sidecar {
	t.Helper()
	inR, inW := io.Pipe()
	outR, outW := io.Pipe()
	s := &sidecar{t: t, in: inW, out: bufio.NewReader(outR), done: make(chan error, 1), stdin: inR}
	go func() {
		err := serve(inR, outW, io.Discard)
		outW.Close()
		s.done <- err
	}()
	t.Cleanup(func() { s.close() })
	return s
}

func (s *sidecar) close() error {
	s.in.Close()
	select {
	case err := <-s.done:
		s.done <- err
		return err
	case <-time.After(10 * time.Second):
		s.t.Error("sidecar did not exit after stdin EOF")
		return nil
	}
}

func (s *sidecar) sendRaw(line string) map[string]any {
	s.t.Helper()
	werr := make(chan error, 1)
	go func() {
		_, err := io.WriteString(s.in, line+"\n")
		werr <- err
	}()
	select {
	case err := <-werr:
		if err != nil {
			s.t.Fatalf("write: %v", err)
		}
	case <-time.After(5 * time.Second):
		s.t.Fatal("sidecar is not reading stdin")
	}
	return s.readResponse()
}

func (s *sidecar) send(req map[string]any) map[string]any {
	s.t.Helper()
	b, err := json.Marshal(req)
	if err != nil {
		s.t.Fatal(err)
	}
	return s.sendRaw(string(b))
}

// readResponse skips unsolicited event lines and returns the next response.
func (s *sidecar) readResponse() map[string]any {
	s.t.Helper()
	type result struct {
		line []byte
		err  error
	}
	for {
		ch := make(chan result, 1)
		go func() {
			line, err := s.out.ReadBytes('\n')
			ch <- result{line, err}
		}()
		var r result
		select {
		case r = <-ch:
		case <-time.After(15 * time.Second):
			s.t.Fatal("timed out waiting for a response line")
		}
		if r.err != nil {
			s.t.Fatalf("read: %v", r.err)
		}
		var m map[string]any
		if err := json.Unmarshal(r.line, &m); err != nil {
			s.t.Fatalf("stdout line is not JSON: %q: %v", r.line, err)
		}
		if _, isEvent := m["event"]; isEvent {
			continue
		}
		return m
	}
}

func expectOK(t *testing.T, resp map[string]any, id float64) {
	t.Helper()
	if resp["id"] != id {
		t.Fatalf("response id = %v, want %v (%v)", resp["id"], id, resp)
	}
	if resp["ok"] != true {
		t.Fatalf("response not ok: %v", resp)
	}
}

func expectErr(t *testing.T, resp map[string]any, id float64) string {
	t.Helper()
	if resp["id"] != id {
		t.Fatalf("response id = %v, want %v (%v)", resp["id"], id, resp)
	}
	if resp["ok"] != false {
		t.Fatalf("response unexpectedly ok: %v", resp)
	}
	msg, _ := resp["error"].(string)
	if msg == "" {
		t.Fatalf("error response without a message: %v", resp)
	}
	return msg
}
