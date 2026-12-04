---
name: react-effects
description: When to use or avoid useEffect in React components - derived state, resets on prop change, event logic, external stores, fetch races. Read before adding a useEffect.
---

# React effects

Before adding `useEffect`, ask in order:

1. Can render compute it? Derive it; do not store and sync it.
2. Does it reset state when a prop changes? Give the component a `key` instead.
3. Does a user event cause it? Do it in the event handler.
4. Does it sync with an external system (DOM focus, scroll or measurement, a non-React widget, a
   browser observer, a global listener, a fetch)? Then an effect is right.

```tsx
// ❌ derived state, a reset, and event logic in effects
useEffect(() => setFullName(first + " " + last), [first, last]);
useEffect(() => setComment(""), [userId]);
useEffect(() => {
  if (isOpen) doSomething();
}, [isOpen]);

// ✅
const fullName = first + " " + last;
<Profile userId={userId} key={userId} />;
const handleOpen = () => {
  setIsOpen(true);
  doSomething();
};
```

Read an external store (an app store, `navigator.onLine`) with
`useSyncExternalStore(subscribe, getSnapshot)`, not with state that an effect's listener sets.

A fetch in an effect ignores a stale result:

```tsx
useEffect(() => {
  let ignore = false;
  fetchData(query).then((result) => {
    if (!ignore) setData(result);
  });
  return () => {
    ignore = true;
  };
}, [query]);
```
