/**
 * What the run state of an input row says about the value computed from it
 * (#546, paper sections 3.4 and 6.4.1).
 *
 * One rule, used by the pair runners (write time), the reasoner and the feature
 * API (read time). An input is clean only when its extractor run ended as
 * `completed` with no error message. Everything else is not clean: `running`,
 * `failed`, `partial`, a row with no run id and a run that is not found.
 *
 * Every value here is a word from a closed list. No text from the run row
 * leaves this file.
 */

export type RunState =
  | 'completed'
  | 'completed_with_errors'
  | 'partial'
  | 'failed'
  | 'running'
  | 'unknown';

export function toRunState(
  status: string | null | undefined,
  errorMessage: string | null | undefined
): RunState {
  if (status === 'completed') return errorMessage ? 'completed_with_errors' : 'completed';
  if (status === 'partial' || status === 'failed' || status === 'running') return status;
  return 'unknown';
}

export function isCleanRun(
  status: string | null | undefined,
  errorMessage: string | null | undefined
): boolean {
  return toRunState(status, errorMessage) === 'completed';
}

/**
 * The record a pair row carries (`pair_features.input_state`, migration 0028).
 * A NULL column is "no record" and is never read as clean.
 */
export type PairInputState = 'clean' | 'input_not_clean' | 'context_not_clean';

/** When an input row and a context row are both not clean, the input wins. */
export function pairInputState(inputsClean: boolean, contextClean: boolean): PairInputState {
  if (!inputsClean) return 'input_not_clean';
  return contextClean ? 'clean' : 'context_not_clean';
}
