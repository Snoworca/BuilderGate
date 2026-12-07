package main

import (
	"io"
	"net"
	"sync"
	"time"
)

type halfCloser interface {
	CloseWrite() error
}

// proxy accepts tunnel connections and pipes each one to target until ln is closed.
func proxy(ln net.Listener, target string, logf func(string, ...any)) error {
	for {
		c, err := ln.Accept()
		if err != nil {
			return err
		}
		go func() {
			up, err := net.DialTimeout("tcp", target, 10*time.Second)
			if err != nil {
				logf("proxy: dial %s: %v", target, err)
				c.Close()
				return
			}
			pipe(c, up)
		}()
	}
}

// pipe copies both ways, forwarding a half-close in each direction, and closes both when done.
func pipe(a, b net.Conn) {
	var wg sync.WaitGroup
	wg.Add(2)
	oneWay := func(dst, src net.Conn) {
		defer wg.Done()
		io.Copy(dst, src)
		if hc, ok := dst.(halfCloser); ok {
			hc.CloseWrite()
		} else {
			dst.Close()
		}
	}
	go oneWay(a, b)
	go oneWay(b, a)
	wg.Wait()
	a.Close()
	b.Close()
}
