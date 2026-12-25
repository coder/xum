//go:build !linux && !windows

package main

func platformCommand([]string) (bool, error) { return false, nil }

func asCaller(f func() error) error { return f() }

func hideMemory() error { return nil }
