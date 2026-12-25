package main

import (
	"errors"
	"fmt"
	"net/http"
	"slices"
	"time"
)

// An unused credential stays this long: a cancelled sign-in or a restored config file can still
// refer to it.
const unusedFor = 30 * 24 * time.Hour

// reveal is the only way out for a value, for a user who goes back to an older Xum. The user
// confirms it in a system dialog, once for all the credentials.
func (b *Broker) reveal(w http.ResponseWriter, r *http.Request) {
	var input struct{ IDs []string }
	if err := readJSON(w, r, &input); err != nil {
		fail(w, err)
		return
	}
	values := map[string]string{}
	for _, id := range input.IDs {
		record, err := b.store.Get(id)
		if errors.Is(err, errNotFound) {
			fail(w, &refusal{http.StatusConflict, "credential_missing", "a credential is not in the broker's store"})
			return
		}
		if err != nil {
			fail(w, unavailable(err))
			return
		}
		values[id] = record.Value
	}
	reason := fmt.Sprintf("move %d Xum credentials out of the keychain, into files that every program you run can read", len(values))
	if len(values) > 0 && !b.confirm(reason) {
		fail(w, &refusal{http.StatusForbidden, "not_confirmed", "the request was not confirmed on this Mac"})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"values": values})
}

// prune deletes the credentials of one Xum home that it no longer refers to.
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
		record, err := b.store.Get(id)
		if err != nil || record.Owner != input.Owner || slices.Contains(input.Keep, id) || b.now().Sub(record.Created) < unusedFor {
			continue
		}
		if b.store.Delete(id) == nil {
			removed++
		}
	}
	writeJSON(w, http.StatusOK, map[string]int{"removed": removed})
}
