/**
 * The closed list of codes for reason texts that are stored, returned or signed
 * (#537).
 *
 * A stored reason is the fixed text of one code, then the code in parentheses.
 * It holds no model output, no provider text and no runtime error text. Detail
 * goes to the log as codes only, or to the retry prompt, which is not stored.
 */

export const REASON_TEXT = {
  // Reasoning response (§7.2.3).
  response_incomplete: 'The reasoning response was incomplete and was not retried',
  response_refusal: 'The model refused the reasoning request, and it was not retried',
  response_max_tokens: 'The reasoning response reached the token limit and was not retried',
  response_not_json: 'The reasoning response was not a JSON object',
  // Format validation (§7.2.2).
  claims_not_array: 'output.claims is not an array',
  alternatives_not_array: 'output.alternative_explanations is not an array',
  alternative_claim_index_out_of_range: 'An alternative explanation names a claim that does not exist',
  alternative_citations_not_array: 'The citations of an alternative explanation are not an array',
  claim_without_alternative: 'A claim above insufficient has no alternative explanation',
  declined_pairs_not_array: 'output.declined_pairs is not an array',
  methodology_missing: 'output.methodology_metadata is missing',
  methodology_field_empty: 'A required methodology_metadata field is empty',
  confidence_band_invalid: 'A claim has an unknown confidence band',
  claim_subject_invalid: 'A claim subject is not a pair or a cluster',
  claim_reasoning_empty: 'A claim has no reasoning text',
  claim_citations_not_array: 'The citations of a claim are not an array',
  claim_without_citations: 'A claim above insufficient has no citation',
  signal_id_not_string: 'A citation signal_id is not a string',
  signal_id_malformed: 'A citation signal_id is not in the expected format',
  signal_id_not_presented: 'A citation names a signal that was not presented (fabricated identifier)',
  cluster_too_few_claims: 'A cluster claim is composed from fewer than 2 pair claims',
  cluster_index_invalid: 'A cluster claim names a claim that it cannot be composed from',
  cluster_member_not_pair: 'A cluster claim is composed from a claim that is not a pair claim',
  cluster_band_inconsistent: 'A cluster band does not agree with its pair claims',
  // Content validation (§7.2.2).
  claim_categories_too_few: 'A claim cites too few signal categories for its band',
  claim_required_category_missing: 'A strongly consistent claim cites no stylometric or network signal',
  claim_confidence_too_low: 'A strongly consistent claim does not cite mostly sufficient signals',
  citation_high_distance: 'A cited distance value weighs against coordination',
  citation_low_similarity: 'A cited similarity value weighs against coordination',
  // Model transport (§7.2.3).
  model_http_error: 'The model request returned an HTTP error',
  model_request_timeout: 'The model request timed out',
  model_request_failed: 'The model request failed',
  model_response_not_json: 'The model response was not JSON',
  model_response_invalid: 'The model response did not have the expected shape',
  // Signature verification (§8.1.3).
  unsupported_algorithm: 'Unsupported algorithm',
  manifest_hash_mismatch: 'Manifest hash mismatch: the signature is for a different manifest',
  packet_hash_mismatch: 'Packet hash mismatch: the signature is for a different packet',
  signature_invalid: 'Signature does not verify against the embedded payload',
  verification_error: 'Cryptographic verification could not run',
} as const;

export type ReasonCode = keyof typeof REASON_TEXT;

export function storedReason(code: ReasonCode): string {
  return `${REASON_TEXT[code]} (${code})`;
}
