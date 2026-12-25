//go:build !windows

package main

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"slices"
	"syscall"
)

// dropCallerEnv starts the program again without the variables that cleanEnv refuses. The Go
// runtime reads GODEBUG before main, so only a new process image drops it.
func dropCallerEnv() error {
	kept := cleanEnv(os.Environ())
	if len(kept) == len(os.Environ()) {
		return nil
	}
	if slices.Contains(kept, cleanedMark) {
		return errors.New("could not clean the environment")
	}
	self, err := os.Executable()
	if err != nil {
		return err
	}
	return syscall.Exec(self, os.Args, append(kept, cleanedMark))
}

func openAudit(path string) (file *os.File, err error) {
	err = asCaller(func() (err error) {
		file, err = os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
		return err
	})
	return file, err
}

// listenForCaller opens a socket that only the user who started the helper can reach.
func listenForCaller() (listener net.Listener, socket string, cleanup func(), err error) {
	dir := ""
	err = asCaller(func() (err error) {
		// MkdirTemp creates the folder with mode 0700.
		if dir, err = os.MkdirTemp("", "xum-broker-"); err != nil {
			return err
		}
		socket = filepath.Join(dir, "s")
		listener, err = net.Listen("unix", socket)
		return err
	})
	return listener, socket, func() { asCaller(func() error { return os.RemoveAll(dir) }) }, err
}
