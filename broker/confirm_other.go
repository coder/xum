//go:build !darwin

package main

func confirmUser(string) bool { return false }
