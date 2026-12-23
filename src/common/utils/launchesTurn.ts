/**
 * The launch flag of a send (launchToolPolicy.ts), in a module with no imports so the message
 * queue and compaction requests can carry it without loading the node services graph.
 */

/** `{ launchesTurn: true }` exactly when `launches` is true: a row or option never says false. */
export function launchesTurnFields(launches: unknown): { launchesTurn?: true } {
  return launches === true ? { launchesTurn: true } : {};
}

/** Whether a send's internal options mark it as a launch. */
export function launchesTurnOf(internal: { launchesTurn?: boolean } | undefined): boolean {
  return internal?.launchesTurn === true;
}

/** A user row's launchId field: its own id when its send launches its turn, else nothing. */
export function launchIdFields(launches: boolean, rowId: string): { launchId?: string } {
  return launches ? { launchId: rowId } : {};
}
