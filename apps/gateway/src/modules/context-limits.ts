/** Character budget shared by persisted Run history snapshots and model prompt construction. */
export const DEFAULT_MODEL_CONTEXT_CHARACTER_LIMIT = 80_000;

/** Also cap the number of turns inspected, so old history cannot make Claim cost grow without bound. */
export const MAX_CONTEXT_HISTORY_RUNS = 512;
