//go:build !windows

package main

import "net"

func dialHelper(socket string) (net.Conn, error) { return net.Dial("unix", socket) }
