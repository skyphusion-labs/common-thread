import type { LLMCallOptions, LLMCallResult } from './ai-gateway';

export const OPENAI_API_ORIGIN = 'https://api.openai.com';
export const OPENAI_TRIAGE_MODEL = 'gpt-6-luna';
export const OPENAI_REASONING_MODEL = 'gpt-6.2-sol';

/**
 * Reasoning effort sent to the Responses API. 'omit' leaves the field out, for
 * operator override models that reject `reasoning.effort`.
 */
export type OpenAiReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'omit';

const EFFORTS: readonly string[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'omit'];

/** Parse an operator env value; unset or unknown returns the fallback. */
export function parseOpenAiEffort(value: string | undefined, fallback: OpenAiReasoningEffort): OpenAiReasoningEffort {
  const v = value?.trim().toLowerCase();
  return v && EFFORTS.includes(v) ? v as OpenAiReasoningEffort : fallback;
}

/** Native Responses transport for the same two stages in paper §7.5.2. */
export function openAiRequest(opts: LLMCallOptions) {
  const direct = opts.gatewayUrl === OPENAI_API_ORIGIN;
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;
  if (!direct) {
    if (opts.cfAigToken) headers['cf-aig-authorization'] = `Bearer ${opts.cfAigToken}`;
    headers['cf-aig-collect-log-payload'] = 'false';
    headers['cf-aig-skip-cache'] = 'true';
  }
  return {
    url: opts.gatewayUrl + (direct ? '/v1/responses' : '/responses'),
    headers,
    body: {
      model: opts.model,
      instructions: opts.systemPrompt,
      input: opts.userPrompt,
      max_output_tokens: opts.maxTokens,
      store: false,
      ...(opts.reasoningEffort === 'omit' ? {} : { reasoning: { effort: opts.reasoningEffort ?? 'medium' } }),
    },
  };
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function parseOpenAiResponse(json: unknown, modelAlias: string): LLMCallResult {
  const response = record(json);
  const { status, output } = response;
  if (!Array.isArray(output) || (status !== 'completed' && status !== 'incomplete')) {
    throw new Error('OpenAI returned no completed or incomplete Responses result.');
  }

  const text: string[] = [];
  let refusal = false;
  for (const item of output) {
    const message = record(item);
    if (message.type !== 'message' || message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      const block = record(part);
      if (block.type === 'refusal') refusal = true;
      if (block.type === 'output_text' && typeof block.text === 'string') text.push(block.text);
    }
  }

  const usage = record(response.usage);
  // Never let a complete-looking fragment from a truncated or refused response
  // enter the evidence validator (§7.2). Empty text uses the existing escalation
  // and declination paths.
  return {
    text: status === 'completed' && !refusal ? text.join('') : '',
    modelVersion: typeof response.model === 'string' && response.model ? response.model : modelAlias,
    stopReason: refusal ? 'refusal' : status,
    usage: {
      inputTokens: typeof usage.input_tokens === 'number' ? usage.input_tokens : 0,
      outputTokens: typeof usage.output_tokens === 'number' ? usage.output_tokens : 0,
    },
  };
}
