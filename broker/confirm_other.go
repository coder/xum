//go:build !darwin && !linux

package main

const notConfirmed = "this computer cannot confirm the request"

func confirmUser(string) bool { return false }
