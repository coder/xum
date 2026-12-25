package main

// closedStore answers every use with the reason why this build or computer has no protected store.
type closedStore struct{ err error }

func (c closedStore) Get(string) (Record, error) { return Record{}, c.err }
func (c closedStore) Put(string, Record) error   { return c.err }
func (c closedStore) Delete(string) error        { return c.err }
func (c closedStore) List() ([]string, error)    { return nil, c.err }
