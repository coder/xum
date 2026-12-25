//go:build !darwin && !linux && !windows

package main

const notConfirmed = "this computer cannot confirm the request"

func confirmUser(string) bool { return false }
