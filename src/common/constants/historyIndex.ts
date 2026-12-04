/**
 * Most bytes of live pages the project history index (`<rootDir>/index/history.sqlite`) keeps.
 * Past it, the index drops its oldest rows behind a forward-only time horizon
 * (historyIndexEviction.ts) and reports that horizon to the model as `coverage.indexed_since`.
 *
 * Why a cap: uncapped, the index grows with every transcript (about 0.19x of their bytes, so a
 * host with 15 GB of transcripts would hold a 3 GB index), and that unbounded growth was the one
 * real risk of the index. The newest history matters most for recall, so the oldest goes first,
 * and a bounded index keeps disk use predictable.
 */
export const HISTORY_INDEX_MAX_BYTES = 2 * 1024 * 1024 * 1024;
