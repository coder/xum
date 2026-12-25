//go:build !darwin

package main

import (
	"errors"
	"runtime"
)

func openStore(string) (Store, error) {
	return nil, errors.New("no isolated credential store on " + runtime.GOOS)
}

func isolationGap() string { return "no isolated credential store on " + runtime.GOOS }
