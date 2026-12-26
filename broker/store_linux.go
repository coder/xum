package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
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

type fileStore struct{ dir string }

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

func (s fileStore) path(id string) (string, error) {
	if placeholderPattern.FindString(id) != id {
		return "", errNotFound
	}
	return filepath.Join(s.dir, id), nil
}

func (s fileStore) Get(id string) (Record, error) {
	var record Record
	path, err := s.path(id)
	if err != nil {
		return record, err
	}
	raw, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return record, errNotFound
	}
	if err != nil {
		return record, err
	}
	return record, json.Unmarshal(raw, &record)
}

func (s fileStore) Put(id string, record Record) error {
	path, err := s.path(id)
	if err != nil {
		return err
	}
	raw, err := json.Marshal(record)
	if err != nil {
		return err
	}
	// CreateTemp uses mode 0600. The rename keeps the old value or the new one after a crash.
	file, err := os.CreateTemp(s.dir, "new-")
	if err != nil {
		return err
	}
	defer os.Remove(file.Name())
	_, err = file.Write(raw)
	if err == nil {
		err = file.Sync()
	}
	if closed := file.Close(); err == nil {
		err = closed
	}
	if err != nil {
		return err
	}
	return os.Rename(file.Name(), path)
}

func (s fileStore) Delete(id string) error {
	path, err := s.path(id)
	if err != nil {
		return err
	}
	if err := os.Remove(path); errors.Is(err, os.ErrNotExist) {
		return errNotFound
	} else {
		return err
	}
}

func (s fileStore) List() ([]string, error) {
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return nil, err
	}
	var ids []string
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "xumcred_") {
			ids = append(ids, entry.Name())
		}
	}
	return ids, nil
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
