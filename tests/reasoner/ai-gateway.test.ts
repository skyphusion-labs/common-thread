/**
 * Tests for reasoner/ai-gateway.ts.
 *
 * Two test groups:
 *
 *   1. extractJSONObject: pure-function tests covering the prompt-
 *      conformant path, code-fence stripping, brace-extraction
 *      fallback, and failure modes. These tests run synchronously
 *      and do not touch the Workers runtime; they catch regressions
 *      in the JSON robustness layer fastest.
 *
 *   2. callLLM: one end-to-end HTTP test using fetchMock to confirm
 *      the request shape (URL, headers, body) and response parsing
 *      (text extraction, model field, usage). Also exercises the
 *      non-200 error path.
 */

import { beforeAll, afterEach, describe, it, expect } from 'vitest';
import { fetchMock } from '../helpers/undici-mock';

import { callLLM, extractJSONObject, LlmTransportError } from '../../implementation/reasoner/ai-gateway';

beforeAll(() => {
  fetchMock.activate();
  fetchMock.disableNetConnect();
});

afterEach(() => {
  fetchMock.assertNoPendingInterceptors();
});

// ---------------------------------------------------------------------------
// extractJSONObject
// ---------------------------------------------------------------------------

describe('extractJSONObject', () => {
  it('parses a clean JSON object (prompt-conformant path)', () => {
    expect(extractJSONObject('{"verdict": "obviously_not_coordinated"}')).toEqual({
      verdict: 'obviously_not_coordinated',
    });
  });

  it('handles leading and trailing whitespace', () => {
    expect(extractJSONObject('   \n\n{"foo": 1}\n  ')).toEqual({ foo: 1 });
  });

  it('strips fenced code blocks with json language tag', () => {
    const text = '```json\n{"verdict": "warrants_further_analysis"}\n```';
    expect(extractJSONObject(text)).toEqual({
      verdict: 'warrants_further_analysis',
    });
  });

  it('strips fenced code blocks without language tag', () => {
    const text = '```\n{"foo": 1}\n```';
    expect(extractJSONObject(text)).toEqual({ foo: 1 });
  });

  it('extracts JSON when prose surrounds the object (brace fallback)', () => {
    const text = "Here is the verdict you asked for:\n{\"verdict\": \"obviously_not_coordinated\", \"reason\": \"low signal overlap\"}\nLet me know if you need anything else.";
    expect(extractJSONObject(text)).toEqual({
      verdict: 'obviously_not_coordinated',
      reason: 'low signal overlap',
    });
  });

  it('handles nested objects via brace fallback', () => {
    const text = "ok here:\n{\"a\": {\"b\": {\"c\": 3}}, \"d\": [1, 2, 3]}\nthanks";
    expect(extractJSONObject(text)).toEqual({
      a: { b: { c: 3 } },
      d: [1, 2, 3],
    });
  });

  it('throws when no JSON object is present', () => {
    expect(() => extractJSONObject('I cannot help with that')).toThrow(/No JSON object found/);
  });

  it('throws when the extracted slice is still malformed', () => {
    // Has braces, but the content is not valid JSON
    expect(() => extractJSONObject('{ this is not: valid json }')).toThrow();
  });

  it('returns the OUTER object when prose contains a smaller object too', () => {
    // The fallback finds the OUTERMOST {...}, so an embedded {"x":1}
    // prose snippet inside the larger object is not separately extracted.
    const text = 'Note: example like {"x":1} appears here.\n{"real": "object", "list": [1, 2]}';
    expect(extractJSONObject(text)).toEqual({
      real: 'object',
      list: [1, 2],
    });
  });
});

// ---------------------------------------------------------------------------
// callLLM
// ---------------------------------------------------------------------------

describe('callLLM', () => {
  it('posts an Anthropic /v1/messages request and parses the response', async () => {
    fetchMock
      .get('https://gateway.test')
      .intercept({
        path: '/anthropic/v1/messages',
        method: 'POST',
      })
      .reply(
        200,
        {
          id: 'msg_test_001',
          type: 'message',
          role: 'assistant',
          content: [
            { type: 'text', text: 'hello world' },
            // Mixed-block defensive: non-text blocks should be ignored.
            { type: 'tool_use', id: 'tu_1', name: 'fake_tool', input: {} },
          ],
          model: 'claude-haiku-4-5-20260101',
          stop_reason: 'end_turn',
          usage: { input_tokens: 42, output_tokens: 7 },
        },
        { headers: { 'content-type': 'application/json' } }
      );

    const result = await callLLM({
      apiKey: 'sk-test',
      gatewayUrl: 'https://gateway.test/anthropic',
      model: 'claude-haiku-4-5',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      maxTokens: 256,
    });

    expect(result.text).toBe('hello world');
    expect(result.modelVersion).toBe('claude-haiku-4-5-20260101');
    expect(result.stopReason).toBe('end_turn');
    expect(result.usage).toEqual({ inputTokens: 42, outputTokens: 7 });
  });

  it('throws on non-200 responses with the status and body excerpt', async () => {
    fetchMock
      .get('https://gateway.test')
      .intercept({
        path: '/anthropic/v1/messages',
        method: 'POST',
      })
      .reply(500, 'gateway is sad today');

    await expect(
      callLLM({
        apiKey: 'sk-test',
        gatewayUrl: 'https://gateway.test/anthropic',
        model: 'claude-haiku-4-5',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        maxTokens: 256,
      })
    ).rejects.toThrow(LlmTransportError);
  });

  it('does not retry non-retryable HTTP 400 (single interceptor is enough)', async () => {
    // Regression for #96 isolation flake: LlmTransportError from a 4xx used to
    // re-enter the outer retry loop (sleep + extra fetch), exhausting queued
    // interceptors and hanging the per-pair isolation test under coverage.
    fetchMock
      .get('https://gateway.test')
      .intercept({ path: '/anthropic/v1/messages', method: 'POST' })
      .reply(400, 'simulated non-retryable gateway failure')
      .times(1);

    await expect(
      callLLM({
        apiKey: 'sk-test',
        gatewayUrl: 'https://gateway.test/anthropic',
        model: 'claude-haiku-4-5',
        systemPrompt: 'sys',
        userPrompt: 'usr',
        maxTokens: 256,
        maxRetries: 3,
      })
    ).rejects.toThrow(/HTTP 400/);

    // afterEach assertNoPendingInterceptors: if we had retried, times(1) would
    // leave nothing and a second fetch would fail as MockNotMatchedError.
  });

  it('retries once on HTTP 429 then succeeds', async () => {
    fetchMock
      .get('https://gateway.test')
      .intercept({ path: '/anthropic/v1/messages', method: 'POST' })
      .reply(429, 'rate limited')
      .times(1);

    fetchMock
      .get('https://gateway.test')
      .intercept({ path: '/anthropic/v1/messages', method: 'POST' })
      .reply(
        200,
        {
          id: 'msg_retry',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: '{"verdict":"obviously_not_coordinated"}' }],
          model: 'claude-haiku-4-5-20260101',
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        },
        { headers: { 'content-type': 'application/json' } }
      );

    const result = await callLLM({
      apiKey: 'sk-test',
      gatewayUrl: 'https://gateway.test/anthropic',
      model: 'claude-haiku-4-5',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      maxTokens: 256,
      maxRetries: 2,
    });

    expect(result.text).toContain('obviously_not_coordinated');
  });

  it('appends /v1/messages when the gateway URL already has a trailing slash', async () => {
    // Same path matcher; the joinGatewayPath helper should normalize.
    fetchMock
      .get('https://gateway.test')
      .intercept({
        path: '/anthropic/v1/messages',
        method: 'POST',
      })
      .reply(
        200,
        {
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          content: [{ type: 'text', text: 'ok' }],
          model: 'claude-haiku-4-5-20260101',
          stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        },
        { headers: { 'content-type': 'application/json' } }
      );

    const result = await callLLM({
      apiKey: 'sk-test',
      gatewayUrl: 'https://gateway.test/anthropic/',
      model: 'claude-haiku-4-5',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      maxTokens: 256,
    });
    expect(result.text).toBe('ok');
  });
});

describe('Claude gateway payload logging', () => {
  it('asks the gateway not to log payloads', async () => {
    fetchMock.get('https://gateway.test').intercept({
      method: 'POST', path: '/anthropic/v1/messages', headers: { 'cf-aig-collect-log-payload': 'false' },
    }).reply(200, { content: [{ type: 'text', text: 'ok' }], model: 'm', stop_reason: 'end_turn' });
    await expect(callLLM({
      apiKey: 'sk-test', gatewayUrl: 'https://gateway.test/anthropic', model: 'm',
      systemPrompt: 's', userPrompt: 'u', maxTokens: 8,
    })).resolves.toMatchObject({ text: 'ok' });
  });
});

describe('OpenAI Responses transport', () => {
  it.each([
    ['omit', false],
    ['low', true],
  ] as const)('reasoning effort %s sends the field: %s', async (effort, present) => {
    fetchMock.get('https://api.openai.com').intercept({
      method: 'POST', path: '/v1/responses',
      body: (raw) => ('reasoning' in JSON.parse(String(raw))) === present
        && (!present || JSON.parse(String(raw)).reasoning.effort === effort),
    }).reply(200, { status: 'completed', output: [] });
    await expect(callLLM({
      provider: 'openai', apiKey: 'fixture', gatewayUrl: 'https://api.openai.com', model: 'custom',
      systemPrompt: 's', userPrompt: 'u', maxTokens: 8, reasoningEffort: effort,
    })).resolves.toMatchObject({ text: '' });
  });

  const options = {
    provider: 'openai' as const, apiKey: 'fixture', model: 'gpt-6.2-sol',
    systemPrompt: 'Find JSON evidence.', userPrompt: 'Compare these signals.', maxTokens: 8192,
  };

  it('sends the provider key and Cloudflare token separately and skips Gateway prompt storage', async () => {
    fetchMock.get('https://gateway.ai.cloudflare.com').intercept({
      method: 'POST', path: '/v1/account/reasoning/openai/responses',
      headers: {
        authorization: 'Bearer fixture', 'cf-aig-authorization': 'Bearer gateway-fixture',
        'cf-aig-collect-log-payload': 'false', 'cf-aig-skip-cache': 'true',
      },
    }).reply(200, {
      status: 'completed', model: 'gpt-6.2-sol-fixture', usage: { input_tokens: 29, output_tokens: 7 },
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{}' }] }],
    });
    await expect(callLLM({
      ...options, gatewayUrl: 'https://gateway.ai.cloudflare.com/v1/account/reasoning/openai',
      cfAigToken: 'gateway-fixture',
    })).resolves.toMatchObject({
      text: '{}', modelVersion: 'gpt-6.2-sol-fixture', usage: { inputTokens: 29, outputTokens: 7 },
    });
  });

  it.each([
    { status: 'incomplete', extra: [] },
    { status: 'completed', extra: [{ type: 'refusal', refusal: 'refused' }] },
  ])('discards text when the Responses result is %s or contains a refusal', ({ status, extra }) => {
    fetchMock.get('https://api.openai.com').intercept({ method: 'POST', path: '/v1/responses' }).reply(200, {
      status, output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '{}' }, ...extra] }],
    });
    return expect(callLLM({ ...options, gatewayUrl: 'https://api.openai.com' })).resolves.toMatchObject({ text: '' });
  });

  it('redacts an upstream error body before the error can be saved in a run', async () => {
    fetchMock.get('https://api.openai.com').intercept({ method: 'POST', path: '/v1/responses' })
      .reply(401, { error: 'The fixture key was rejected.' });
    const err = await callLLM({ ...options, gatewayUrl: 'https://api.openai.com' }).catch((error) => error);
    expect(err).toBeInstanceOf(LlmTransportError);
    expect(err.message).toContain('HTTP 401');
    expect(err.message).not.toContain('fixture key');
  });
});
