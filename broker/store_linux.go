package main

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"syscall"
	"time"
)

// On Linux the helper protects credentials only as a program that `install` made setuid: it runs as
// a system user of its own, so the user's other programs cannot read its files or its memory.
const (
	systemUser    = "xum-credential-broker"
	installedPath = "/usr/local/libexec/xum-credential-broker"
	storeRoot     = "/var/lib/xum-credential-broker"
	exportWindow  = 5 * time.Minute
)

func openStore(string) (Store, error) {
	if gap := isolationGap(); gap != "" {
		// The caller learns the reason from the hello line; every use of the store fails.
		return closedStore{errors.New(gap)}, nil
	}
	dir := filepath.Join(storeRoot, strconv.Itoa(os.Getuid()))
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	return fileStore{dir}, nil
}

func isolationGap() string {
	self, _ := os.Executable()
	switch {
	case os.Geteuid() == os.Getuid() && self == installedPath:
		return "the credential helper cannot change its user here (a container or service with no-new-privileges, or a nosuid file system)"
	case os.Geteuid() == os.Getuid():
		return "the credential helper is not set up on this computer (run: xum credentials setup)"
	case os.Geteuid() == 0:
		return "the credential helper must not run as root (run: xum credentials setup)"
	}
	return ""
}

// asCaller runs f with the rights of the user who started the helper, for paths that this user
// picks: with its own rights the helper could be told to overwrite its own files.
func asCaller(f func() error) error {
	own := os.Geteuid()
	if own == os.Getuid() {
		return f()
	}
	if err := syscall.Seteuid(os.Getuid()); err != nil {
		return err
	}
	err := f()
	if back := syscall.Seteuid(own); back != nil {
		return back
	}
	return err
}

// hideMemory keeps /proc/<pid>/mem and ptrace closed to the user's other programs.
func hideMemory() error {
	const prSetDumpable = 4
	if _, _, errno := syscall.RawSyscall(syscall.SYS_PRCTL, prSetDumpable, 0, 0); errno != 0 {
		return errno
	}
	return nil
}

func exportMarker(uid int) string {
	return filepath.Join(storeRoot, fmt.Sprintf("allow-export-%d", uid))
}

const notConfirmed = "an administrator must allow this first (run: sudo " + installedPath + " allow-export)"

// confirmUser has no dialog to show on a server, so an administrator confirms with `allow-export`.
func confirmUser(string) bool {
	marker := exportMarker(os.Getuid())
	info, err := os.Lstat(marker)
	if err != nil {
		return false
	}
	owner, ok := info.Sys().(*syscall.Stat_t)
	defer os.Remove(marker)
	return ok && owner.Uid == 0 && info.Mode().IsRegular() && time.Since(info.ModTime()) < exportWindow
}
