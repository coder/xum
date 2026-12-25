//go:build !darwin && !linux && !windows

package main

import (
	"errors"
	"runtime"
)

func openStore(string) (Store, error) {
	return closedStore{errors.New(isolationGap())}, nil
}

func isolationGap() string { return "no isolated credential store on " + runtime.GOOS }
