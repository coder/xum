/**
 * A durable watcher's name is an identifier. Security: the name prefixes the watcher's process and
 * task IDs, which its wakes' user-role text shows, and a reset wake gives that text the user's
 * authority, so it must never carry an instruction the agent wrote.
 */
const WATCHER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;

export const WATCHER_NAME_RULE =
  "A durable watcher's name (its display_name) must be an identifier: a letter or digit, then up to 47 letters, digits, '.', '_' or '-', with no spaces.";

export function isWatcherName(name: string): boolean {
  return WATCHER_NAME_PATTERN.test(name);
}
