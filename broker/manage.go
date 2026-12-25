package main

import (
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"
)

// A credential stays this long after the first cleanup that found no reference to it: a cancelled
// sign-in, a restored config file or one that was unreadable for a moment can still refer to it.
const unusedFor = 30 * 24 * time.Hour

// How long the values can leave after the user allowed it.
const revealWithin = time.Minute

// allowReveal asks the user in a system dialog, once for all the credentials. The values leave with
// the reveal that follows: a token can be refreshed while the dialog is open, and the caller must
// stop refreshes until it has saved the values, which it cannot do for as long as a user takes.
func (b *Broker) allowReveal(w http.ResponseWriter, r *http.Request) {
	var input struct{ IDs []string }
	if err := readJSON(w, r, &input); err != nil {
		fail(w, err)
		return
	}
	if _, err := b.valuesOf(input.IDs); err != nil {
		fail(w, err)
		return
	}
	reason := fmt.Sprintf("move %d Xum credentials out of the keychain, into files that every program you run can read", len(input.IDs))
	if !b.confirm(reason) {
		fail(w, &refusal{http.StatusForbidden, "not_confirmed", notConfirmed})
		return
	}
	b.mu.Lock()
	b.allowed, b.allowedUntil = input.IDs, b.now().Add(revealWithin)
	b.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

// reveal is the only way out for a value, for a user who goes back to an older Xum. Each one needs
// an allowReveal before it.
func (b *Broker) reveal(w http.ResponseWriter, r *http.Request) {
	var input struct{ IDs []string }
	if err := readJSON(w, r, &input); err != nil {
		fail(w, err)
		return
	}
	b.mu.Lock()
	allowed, until := b.allowed, b.allowedUntil
	b.allowed = nil
	b.mu.Unlock()
	for _, id := range input.IDs {
		if !slices.Contains(allowed, id) || b.now().After(until) {
			fail(w, &refusal{http.StatusForbidden, "not_confirmed", notConfirmed})
			return
		}
	}
	values, err := b.valuesOf(input.IDs)
	if err != nil {
		fail(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"values": values})
}

func (b *Broker) valuesOf(ids []string) (map[string]string, error) {
	values := map[string]string{}
	for _, id := range ids {
		record, err := b.store.Get(id)
		if errors.Is(err, errNotFound) {
			return nil, &refusal{http.StatusConflict, "credential_missing", "a credential is not in the broker's store"}
		}
		if err != nil {
			return nil, unavailable(err)
		}
		values[id] = record.Value
	}
	return values, nil
}

// prune deletes the credentials of one Xum home that it has not referred to for a while.
func (b *Broker) prune(w http.ResponseWriter, r *http.Request) {
	var input struct {
		Owner string
		Keep  []string
	}
	if err := readJSON(w, r, &input); err != nil {
		fail(w, err)
		return
	}
	ids, err := b.store.List()
	if err != nil {
		fail(w, unavailable(err))
		return
	}
	removed := 0
	for _, id := range ids {
		if b.pruneOne(id, input.Owner, slices.Contains(input.Keep, id)) {
			removed++
		}
	}
	writeJSON(w, http.StatusOK, map[string]int{"removed": removed})
}

func (b *Broker) pruneOne(id, owner string, used bool) (removed bool) {
	// A refresh must not put a new token between the read and the write.
	b.mu.Lock()
	defer b.mu.Unlock()
	record, err := b.store.Get(id)
	if err != nil || record.Owner != owner || used && record.UnusedSince.IsZero() {
		return false
	}
	switch {
	case used:
		record.UnusedSince = time.Time{}
	case record.UnusedSince.IsZero():
		record.UnusedSince = b.now().UTC()
	case b.now().Sub(record.UnusedSince) < unusedFor:
		return false
	default:
		return b.store.Delete(id) == nil
	}
	b.store.Put(id, record)
	return false
}
