const WATCHER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$/;

export const WATCHER_NAME_RULE =
  "A durable watcher's name (display_name, or description in bash-only mode) must be an identifier: a letter or digit, then up to 47 letters, digits, '.', '_' or '-', with no spaces.";

export function isWatcherName(name: string): boolean {
  return WATCHER_NAME_PATTERN.test(name);
}
