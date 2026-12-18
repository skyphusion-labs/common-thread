import { describe, expect, it } from 'vitest';
import {
  resolveAttributionCredentials,
  validateAiGatewayUrl,
} from '../../implementation/reasoner/credentials';

const TEST_ALLOWED_HOSTS = ['gateway.example', 'api.anthropic.com'] as const;

const withAllowedHosts = (
  input: Parameters<typeof resolveAttributionCredentials>[0]
) => ({
  ...input,
  allowedGatewayHosts: TEST_ALLOWED_HOSTS,
});

describe('validateAiGatewayUrl', () => {
  it('accepts HTTPS URLs on the allowlist', () => {
    expect(
      validateAiGatewayUrl('https://gateway.ai.cloudflare.com/v1/acct/gw/anthropic')
    ).toEqual({
      url: 'https://gateway.ai.cloudflare.com/v1/acct/gw/anthropic',
    });
  });

  it('accepts the documented direct Anthropic host by default', () => {
    expect(validateAiGatewayUrl('https://api.anthropic.com')).toEqual({
      url: 'https://api.anthropic.com',
    });
  });

  it('rejects an arbitrary host against the default list', () => {
    expect(validateAiGatewayUrl('https://evil.example/anthropic')).toEqual({
      error:
        'AI Gateway URL host is not permitted. Allowed hosts: gateway.ai.cloudflare.com, api.anthropic.com, api.openai.com.',
    });
  });

  it('rejects non-HTTPS schemes', () => {
    expect(validateAiGatewayUrl('http://gateway.ai.cloudflare.com/anthropic')).toEqual({
      error: 'AI Gateway URL must use HTTPS.',
    });
  });

  it('rejects unparseable URLs', () => {
    expect(validateAiGatewayUrl('not a url')).toEqual({
      error: 'AI Gateway URL is not a valid URL.',
    });
  });

  it('rejects hosts outside the allowlist', () => {
    expect(
      validateAiGatewayUrl('https://evil.example/anthropic', ['gateway.ai.cloudflare.com'])
    ).toEqual({
      error:
        'AI Gateway URL host is not permitted. Allowed hosts: gateway.ai.cloudflare.com.',
    });
  });

  it('rejects loopback hosts', () => {
    expect(validateAiGatewayUrl('https://127.0.0.1/anthropic')).toEqual({
      error:
        'AI Gateway URL must not target private, link-local, or loopback hosts.',
    });
    expect(validateAiGatewayUrl('https://localhost/anthropic')).toEqual({
      error:
        'AI Gateway URL must not target private, link-local, or loopback hosts.',
    });
  });

  it('rejects private and link-local hosts', () => {
    expect(validateAiGatewayUrl('https://192.168.1.1/anthropic')).toEqual({
      error:
        'AI Gateway URL must not target private, link-local, or loopback hosts.',
    });
    expect(validateAiGatewayUrl('https://10.0.0.5/anthropic')).toEqual({
      error:
        'AI Gateway URL must not target private, link-local, or loopback hosts.',
    });
    expect(validateAiGatewayUrl('https://169.254.169.254/anthropic')).toEqual({
      error:
        'AI Gateway URL must not target private, link-local, or loopback hosts.',
    });
  });

  it('rejects embedded credentials', () => {
    expect(
      validateAiGatewayUrl('https://user:pass@gateway.ai.cloudflare.com/anthropic')
    ).toEqual({
      error: 'AI Gateway URL must not include credentials.',
    });
  });
});

describe('resolveAttributionCredentials', () => {
  it('uses environment secrets when request omits credentials', () => {
    const result = resolveAttributionCredentials(
      withAllowedHosts({
        envAiGatewayUrl: 'https://gateway.example/anthropic',
        envAnthropicApiKey: 'env-key',
        requestHeaders: new Headers(),
      })
    );

    expect(result).toEqual({
      aiGatewayUrl: 'https://gateway.example/anthropic',
      anthropicApiKey: 'env-key',
      source: 'environment',
    });
  });

  it('accepts a direct Anthropic URL on the default allowlist', () => {
    const result = resolveAttributionCredentials({
      requestHeaders: new Headers({
        'x-ai-gateway-url': 'https://api.anthropic.com',
        'x-anthropic-api-key': 'user-key',
      }),
    });

    expect(result).toEqual({
      aiGatewayUrl: 'https://api.anthropic.com',
      anthropicApiKey: 'user-key',
      source: 'request',
    });
  });

  it('prefers request headers over environment secrets', () => {
    const headers = new Headers({
      'x-ai-gateway-url': 'https://api.anthropic.com',
      'x-anthropic-api-key': 'user-key',
    });

    const result = resolveAttributionCredentials(
      withAllowedHosts({
        envAiGatewayUrl: 'https://gateway.example/anthropic',
        envAnthropicApiKey: 'env-key',
        requestHeaders: headers,
      })
    );

    expect(result).toEqual({
      aiGatewayUrl: 'https://api.anthropic.com',
      anthropicApiKey: 'user-key',
      source: 'request',
    });
  });

  it('accepts snake_case body fields', () => {
    const result = resolveAttributionCredentials(
      withAllowedHosts({
        requestHeaders: new Headers(),
        body: {
          ai_gateway_url: 'https://api.anthropic.com',
          anthropic_api_key: 'body-key',
        },
      })
    );

    expect(result).toEqual({
      aiGatewayUrl: 'https://api.anthropic.com',
      anthropicApiKey: 'body-key',
      source: 'request',
    });
  });

  it('returns an error when credentials are incomplete', () => {
    const result = resolveAttributionCredentials({
      requestHeaders: new Headers({ 'x-anthropic-api-key': 'only-key' }),
    });

    expect(result).toMatchObject({
      error: expect.stringContaining('same source'),
    });
  });

  it('rejects invalid AI Gateway URLs before returning credentials', () => {
    const result = resolveAttributionCredentials(
      withAllowedHosts({
        requestHeaders: new Headers({
          'x-ai-gateway-url': 'http://gateway.example/anthropic',
          'x-anthropic-api-key': 'user-key',
        }),
      })
    );

    expect(result).toEqual({
      error: 'AI Gateway URL must use HTTPS.',
    });
  });

  it('rejects SSRF targets supplied via request body', () => {
    const result = resolveAttributionCredentials(
      withAllowedHosts({
        requestHeaders: new Headers(),
        body: {
          aiGatewayUrl: 'https://127.0.0.1/anthropic',
          anthropicApiKey: 'body-key',
        },
      })
    );

    expect(result).toEqual({
      error:
        'AI Gateway URL must not target private, link-local, or loopback hosts.',
    });
  });

  // #187 non-negotiable: PUBLIC_BYOK_ONLY must code-enforce fail-closed so a
  // mistakenly-set server AI secret cannot be ridden by an anonymous caller.
  describe('PUBLIC_BYOK_ONLY (publicByokOnly)', () => {
    it('does NOT ride the server key: server creds present, no visitor creds -> byok_required', () => {
      const result = resolveAttributionCredentials(
        withAllowedHosts({
          // House credentials ARE set (the misconfiguration we defend against).
          envAiGatewayUrl: 'https://gateway.example/anthropic',
          envAnthropicApiKey: 'house-key',
          envCfAigToken: 'house-cf-aig-token',
          requestHeaders: new Headers(),
          publicByokOnly: true,
        })
      );

      // Fails closed with the stable machine-readable code, NOT a usable
      // credential set. The house key must appear nowhere in the result.
      expect(result).toEqual({
        error: expect.stringContaining('your own credentials'),
        code: 'byok_required',
      });
      expect(JSON.stringify(result)).not.toContain('house-key');
      expect(JSON.stringify(result)).not.toContain('house-cf-aig-token');
      expect('source' in result).toBe(false);
    });

    it('still honors genuine visitor BYOK under the flag', () => {
      const result = resolveAttributionCredentials(
        withAllowedHosts({
          envAiGatewayUrl: 'https://gateway.example/anthropic',
          envAnthropicApiKey: 'house-key',
          requestHeaders: new Headers({
            'x-ai-gateway-url': 'https://api.anthropic.com',
            'x-anthropic-api-key': 'visitor-key',
          }),
          publicByokOnly: true,
        })
      );

      expect(result).toEqual({
        aiGatewayUrl: 'https://api.anthropic.com',
        anthropicApiKey: 'visitor-key',
        source: 'request',
      });
    });

    it('honors visitor keyless BYOK (gateway + CF_AIG_TOKEN) under the flag', () => {
      const result = resolveAttributionCredentials(
        withAllowedHosts({
          envAiGatewayUrl: 'https://gateway.example/anthropic',
          envCfAigToken: 'house-cf-aig-token',
          requestHeaders: new Headers({
            'x-ai-gateway-url': 'https://gateway.example/anthropic',
            'x-cf-aig-token': 'visitor-cf-aig-token',
          }),
          publicByokOnly: true,
        })
      );

      expect(result).toEqual({
        aiGatewayUrl: 'https://gateway.example/anthropic',
        anthropicApiKey: '',
        cfAigToken: 'visitor-cf-aig-token',
        source: 'request',
      });
      expect(JSON.stringify(result)).not.toContain('house-cf-aig-token');
    });

    it('CONTROL: without the flag, server creds are used (env source)', () => {
      const result = resolveAttributionCredentials(
        withAllowedHosts({
          envAiGatewayUrl: 'https://gateway.example/anthropic',
          envAnthropicApiKey: 'house-key',
          requestHeaders: new Headers(),
        })
      );

      expect(result).toEqual({
        aiGatewayUrl: 'https://gateway.example/anthropic',
        anthropicApiKey: 'house-key',
        source: 'environment',
      });
    });
  });

  // #187 confused-deputy hardening: a server-held x-api-key must never be sent
  // to a request-supplied (caller-controlled, allowlisted) gateway. Same-source
  // BYOK: if the request supplies any credential, both must come from the
  // request; env creds are never backfilled into a request-driven call.
  describe('same-source BYOK (no env backfill)', () => {
    it('does NOT ride the env key when the request supplies only a gateway', () => {
      const result = resolveAttributionCredentials(
        withAllowedHosts({
          // Server key IS set; the request supplies its own gateway but no key.
          envAnthropicApiKey: 'house-key',
          requestHeaders: new Headers({
            'x-ai-gateway-url': 'https://api.anthropic.com',
          }),
        })
      );

      // Must refuse (both required from the request), and the house key must
      // never appear in the result -- it is NOT sent to the caller gateway.
      expect(result).toMatchObject({
        error: expect.stringContaining('same source'),
      });
      expect(JSON.stringify(result)).not.toContain('house-key');
    });

    it('does NOT pair a request key with the env gateway', () => {
      const result = resolveAttributionCredentials(
        withAllowedHosts({
          envAiGatewayUrl: 'https://gateway.example/anthropic',
          requestHeaders: new Headers({ 'x-anthropic-api-key': 'visitor-key' }),
        })
      );

      // Request supplied a key but no gateway: refuse rather than backfill the
      // env gateway. (Existing "incomplete credentials" invariant, restated.)
      expect(result).toMatchObject({
        error: expect.stringContaining('same source'),
      });
    });

    it('keeps the keyless Unified Billing (env cf-aig) path green', () => {
      const result = resolveAttributionCredentials(
        withAllowedHosts({
          // House keyless: no request creds -> env gateway + env cf-aig token.
          envAiGatewayUrl: 'https://gateway.example/anthropic',
          envCfAigToken: 'house-cf-aig-token',
          requestHeaders: new Headers(),
        })
      );

      expect(result).toEqual({
        aiGatewayUrl: 'https://gateway.example/anthropic',
        anthropicApiKey: '',
        cfAigToken: 'house-cf-aig-token',
        source: 'environment',
      });
    });
  });
});

describe('explicit provider credentials', () => {
  it('treats a provider field alone as a selection and keeps server credentials', () => {
    expect(resolveAttributionCredentials({
      requestHeaders: new Headers(), body: { provider: 'anthropic' },
      envAiGatewayUrl: 'https://gateway.ai.cloudflare.com/v1/a/g/anthropic', envCfAigToken: 'server-token',
    })).toMatchObject({ provider: 'anthropic', cfAigToken: 'server-token', source: 'environment' });
    expect(resolveAttributionCredentials({
      requestHeaders: new Headers(), body: { provider: 'anthropic' }, publicByokOnly: true,
      envCfAigToken: 'server-token', envAiGatewayUrl: 'https://gateway.ai.cloudflare.com/v1/a/g/anthropic',
    })).toMatchObject({ code: 'invalid_provider_credentials' });
  });

  it('refuses a Claude key paired with an OpenAI gateway URL', () => {
    expect(resolveAttributionCredentials({
      requestHeaders: new Headers({
        'x-anthropic-api-key': 'fixture',
        'x-ai-gateway-url': 'https://gateway.ai.cloudflare.com/v1/a/g/openai',
      }),
      body: {},
    })).toMatchObject({ code: 'invalid_provider_credentials' });
  });

  it.each([
    ['anthropic', 'x-anthropic-api-key', 'https://api.anthropic.com'],
    ['openai', 'x-openai-api-key', 'https://api.openai.com'],
  ])('uses the %s direct endpoint when only a request key is supplied', (provider, header, url) => {
    expect(resolveAttributionCredentials({
      requestHeaders: new Headers({ [header]: 'fixture' }), body: { provider }, publicByokOnly: true,
    })).toMatchObject({ provider, aiGatewayUrl: url, source: 'request' });
  });

  it.each([
    { provider: 'grok', openaiApiKey: 'fixture' },
    { provider: 'openai', anthropicApiKey: 'fixture' },
    { provider: 'anthropic', openaiApiKey: 'fixture' },
    { provider: 'openai', openaiApiKey: 'fixture', aiGatewayUrl: 'https://api.anthropic.com' },
    { provider: 'openai', openaiApiKey: 'fixture', aiGatewayUrl: 'https://gateway.ai.cloudflare.com/v1/acct/gw/anthropic' },
    { provider: 'openai', openaiApiKey: 'fixture', cfAigToken: 'gateway-token' },
    { provider: 'openai', cfAigToken: 'gateway-token', aiGatewayUrl: 'https://gateway.ai.cloudflare.com/v1/acct/gw/openai' },
  ])('refuses an unsupported provider, mismatched credentials, or incomplete gateway selection', (body) => {
    expect(resolveAttributionCredentials({
      body, requestHeaders: new Headers(), envCfAigToken: 'house-token', envAnthropicApiKey: 'house-key',
    })).toMatchObject({ code: 'invalid_provider_credentials' });
  });

  it('uses the supplied OpenAI provider key with the OpenAI gateway and never backfills a Gateway token', () => {
    expect(resolveAttributionCredentials({
      body: { provider: 'openai', aiGatewayUrl: 'https://gateway.ai.cloudflare.com/v1/acct/gw/openai/' },
      requestHeaders: new Headers({ 'x-openai-api-key': 'fixture' }),
      envCfAigToken: 'house-token',
    })).toMatchObject({
      provider: 'openai', source: 'request', openaiApiKey: 'fixture', cfAigToken: undefined,
      aiGatewayUrl: 'https://gateway.ai.cloudflare.com/v1/acct/gw/openai',
    });
  });
});
