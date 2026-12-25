//go:build !windows

package main

import "syscall"

// A core file would hold every credential that this process has read.
func disableCoreDumps() error { return syscall.Setrlimit(syscall.RLIMIT_CORE, &syscall.Rlimit{}) }
