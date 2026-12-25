//go:build linux || windows

package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
)

// fileStore keeps one file for each credential, in a folder that only the helper's own user reads.
type fileStore struct{ dir string }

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
