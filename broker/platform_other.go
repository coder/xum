//go:build !linux

package main

func adminCommand([]string) (bool, error) { return false, nil }

func asCaller(f func() error) error { return f() }

func hideMemory() error { return nil }
