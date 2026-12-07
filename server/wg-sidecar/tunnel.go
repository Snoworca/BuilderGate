package main

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"strings"
	"sync/atomic"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

const (
	defaultAddress   = "10.77.0.1"
	defaultProxyPort = 443
	tunnelMTU        = 1420
)

type startParams struct {
	PrivateKey  string     `json:"privateKey"`
	ListenPort  int        `json:"listenPort"`
	Address     string     `json:"address"`
	ProxyPort   int        `json:"proxyPort"`
	ProxyTarget string     `json:"proxyTarget"`
	Peers       []peerSpec `json:"peers"`
}

// tunnel is one running WireGuard device on a userspace netstack plus its TCP proxy.
type tunnel struct {
	dev      *device.Device
	listener net.Listener
	closed   atomic.Bool
}

func startTunnel(p startParams, logf func(string, ...any), onProxyExit func(error)) (*tunnel, error) {
	if p.Address == "" {
		p.Address = defaultAddress
	}
	if p.ProxyPort == 0 {
		p.ProxyPort = defaultProxyPort
	}
	addr, err := netip.ParseAddr(p.Address)
	if err != nil {
		return nil, fmt.Errorf("invalid address: %w", err)
	}
	if p.ListenPort < 0 || p.ListenPort > 65535 || p.ProxyPort < 1 || p.ProxyPort > 65535 {
		return nil, errors.New("invalid port")
	}
	if _, _, err := net.SplitHostPort(p.ProxyTarget); err != nil {
		return nil, fmt.Errorf("invalid proxyTarget: %w", err)
	}
	priv, err := keyToHex(p.PrivateKey)
	if err != nil {
		return nil, fmt.Errorf("privateKey: %w", err)
	}
	var cfg strings.Builder
	fmt.Fprintf(&cfg, "private_key=%s\nlisten_port=%d\nreplace_peers=true\n", priv, p.ListenPort)
	for _, peer := range p.Peers {
		text, err := peerConfig(peer.PublicKey, peer.AllowedIP)
		if err != nil {
			return nil, fmt.Errorf("peer: %w", err)
		}
		cfg.WriteString(text)
	}

	tunDev, tnet, err := netstack.CreateNetTUN([]netip.Addr{addr}, nil, tunnelMTU)
	if err != nil {
		return nil, fmt.Errorf("netstack: %w", err)
	}
	// device.NewLogger writes to stdout, which is the protocol channel; log to stderr instead.
	dev := device.NewDevice(tunDev, conn.NewDefaultBind(), &device.Logger{
		Verbosef: device.DiscardLogf,
		Errorf:   func(format string, args ...any) { logf("wireguard: "+format, args...) },
	})
	if err := dev.IpcSet(cfg.String()); err != nil {
		dev.Close()
		return nil, fmt.Errorf("configure: %w", err)
	}
	if err := dev.Up(); err != nil {
		dev.Close()
		return nil, fmt.Errorf("bind UDP port %d: %w", p.ListenPort, err)
	}
	ln, err := tnet.ListenTCPAddrPort(netip.AddrPortFrom(addr, uint16(p.ProxyPort)))
	if err != nil {
		dev.Close()
		return nil, fmt.Errorf("listen %s:%d: %w", addr, p.ProxyPort, err)
	}
	t := &tunnel{dev: dev, listener: ln}
	go func() {
		err := proxy(ln, p.ProxyTarget, logf)
		// The netstack listener does not report net.ErrClosed after Close, so a
		// deliberate shutdown is told apart by the flag instead.
		if !t.closed.Load() {
			onProxyExit(err)
		}
	}()
	return t, nil
}

func (t *tunnel) close() {
	t.closed.Store(true)
	t.listener.Close()
	t.dev.Close()
}
