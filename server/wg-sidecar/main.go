// Command bg-wg is BuilderGate's WireGuard sidecar: a userspace WireGuard
// device (wireguard-go on a gVisor netstack) that pipes TCP connections made to
// the tunnel address to the local BuilderGate HTTPS port. It is driven by the
// Node server over newline-delimited JSON on stdin/stdout and logs to stderr.
package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"sync"
)

// version is set at build time with -ldflags "-X main.version=...".
var version = "dev"

type request struct {
	ID        int64  `json:"id"`
	Op        string `json:"op"`
	PublicKey string `json:"publicKey"`
	AllowedIP string `json:"allowedIp"`
	startParams
}

type response struct {
	ID    int64        `json:"id"`
	OK    bool         `json:"ok"`
	Error string       `json:"error,omitempty"`
	Peers []PeerStatus `json:"peers,omitzero"`
}

func main() {
	os.Exit(run(os.Args[1:], os.Stdin, os.Stdout, os.Stderr))
}

func run(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	for _, a := range args {
		if a == "--version" || a == "-version" {
			fmt.Fprintf(stdout, "bg-wg %s\n", version)
			return 0
		}
	}
	if len(args) > 0 {
		fmt.Fprintf(stderr, "bg-wg: unknown arguments %v\n", args)
		return 2
	}
	if err := serve(stdin, stdout, stderr); err != nil {
		fmt.Fprintf(stderr, "bg-wg: %v\n", err)
		return 1
	}
	return 0
}

// serve handles requests until stdin reaches EOF, then closes the device.
func serve(in io.Reader, out, logOut io.Writer) error {
	logger := log.New(logOut, "bg-wg: ", log.LstdFlags)
	var mu sync.Mutex
	enc := json.NewEncoder(out)
	write := func(v any) {
		mu.Lock()
		defer mu.Unlock()
		if err := enc.Encode(v); err != nil {
			logger.Printf("write stdout: %v", err)
		}
	}

	var tun *tunnel
	defer func() {
		if tun != nil {
			tun.close()
		}
	}()

	reader := bufio.NewReader(in)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 {
			write(handle(line, &tun, logger, write))
		}
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
	}
}

func handle(line []byte, tun **tunnel, logger *log.Logger, write func(any)) response {
	var req request
	if err := json.Unmarshal(line, &req); err != nil {
		return response{ID: req.ID, Error: "invalid request: " + err.Error()}
	}
	fail := func(err error) response { return response{ID: req.ID, Error: err.Error()} }
	if req.Op != "start" && *tun == nil {
		switch req.Op {
		case "addPeer", "removePeer", "status":
			return fail(errors.New("not started"))
		}
	}
	switch req.Op {
	case "start":
		if *tun != nil {
			return fail(errors.New("already started"))
		}
		t, err := startTunnel(req.startParams, logger.Printf, func(err error) {
			if err != nil {
				write(map[string]string{"event": "error", "message": "proxy stopped: " + err.Error()})
			}
		})
		if err != nil {
			return fail(err)
		}
		*tun = t
	case "addPeer":
		text, err := peerConfig(req.PublicKey, req.AllowedIP)
		if err == nil {
			err = (*tun).dev.IpcSet(text)
		}
		if err != nil {
			return fail(err)
		}
	case "removePeer":
		text, err := removePeerConfig(req.PublicKey)
		if err == nil {
			err = (*tun).dev.IpcSet(text)
		}
		if err != nil {
			return fail(err)
		}
	case "status":
		ipc, err := (*tun).dev.IpcGet()
		if err != nil {
			return fail(err)
		}
		peers, err := parseStatus(ipc)
		if err != nil {
			return fail(err)
		}
		return response{ID: req.ID, OK: true, Peers: peers}
	default:
		return fail(fmt.Errorf("unknown op %q", req.Op))
	}
	return response{ID: req.ID, OK: true}
}
