import { createContext, runInContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import worker from '../../web/worker.js';

/**
 * Hosted maintenance is a web-worker flag. The public page must not offer
 * Create, and a Worker GET / 200 must not read as a healthy backend.
 * Self-host leaves the flag unset.
 */

async function readAsset(path: string, env: Record<string, unknown>): Promise<string> {
  const response = await worker.fetch(new Request(new URL(path, 'http://localhost')), env);
  return response.text();
}

function runApp(js: string, options: { backendUrl?: string; storedBackendUrl?: string; health?: object } = {}): {
  calls: string[];
  checkHealth: () => Promise<void>;
  createInvestigation: () => Promise<void>;
  badge: { textContent: string };
  alert: { textContent: string };
} {
  const calls: string[] = [];
  const elements = new Map<string, {
    value: string;
    textContent: string;
    className: string;
    disabled: boolean;
    checked: boolean;
    classList: { add: () => void; remove: () => void; toggle: () => void };
    addEventListener: () => void;
  }>();
  function el(id: string) {
    let found = elements.get(id);
    if (!found) {
      found = {
        value: '',
        textContent: '',
        className: '',
        disabled: false,
        checked: false,
        classList: { add() {}, remove() {}, toggle() {} },
        addEventListener() {},
      };
      elements.set(id, found);
    }
    return found;
  }
  el('inv-id').value = 'probe-id';
  el('inv-name').value = 'Probe';
  el('inv-description').value = '';
  el('backend-url').value = options.backendUrl ?? '';
  const context = {
    console,
    Headers,
    URLSearchParams,
    setTimeout,
    fetch(url: string) {
      calls.push(String(url));
      return Promise.resolve({
        ok: true,
        headers: { get: () => 'application/json' },
        json: async () => options.health ?? { status: 'ok', name: 'common-thread', version: '0' },
        text: async () => '',
      });
    },
    window: {} as { onload?: () => void },
    localStorage: {
      getItem: () => JSON.stringify({ backendUrl: options.storedBackendUrl }),
      setItem() {},
    },
    document: {
      getElementById: (id: string) => el(id),
      querySelectorAll: () => [],
      body: { addEventListener() {} },
    },
  };
  createContext(context);
  runInContext(js, context, { filename: 'app.js' });
  runInContext('loadSettingsFromStorage()', context);
  const api = context as unknown as {
    checkHealth: () => Promise<void>;
    createInvestigation: () => Promise<void>;
  };
  return {
    calls,
    checkHealth: api.checkHealth,
    createInvestigation: api.createInvestigation,
    badge: el('health-badge'),
    alert: el('alert'),
  };
}

describe('hosted maintenance', () => {
  it('hides the banner and leaves Create enabled when the flag is unset', async () => {
    const html = await readAsset('/', {});
    const js = await readAsset('/app.js', {});
    expect(html).toContain('id="hosted-maintenance-banner" class="hidden mx-6');
    expect(html).toContain('data-action="createInvestigation"  class=');
    expect(html).not.toContain('__CREATE_DISABLED__');
    expect(html).not.toContain('__MAINTENANCE_BANNER_CLASS__');
    expect(js).toContain('var HOSTED_MAINTENANCE = false');
    expect(js).toContain('var PUBLIC_BYOK_ONLY = false');
    expect(js).not.toContain('__HOSTED_MAINTENANCE__');
  });

  it('shows the banner and disables Create when the flag is 1', async () => {
    const html = await readAsset('/', { HOSTED_MAINTENANCE: '1' });
    const js = await readAsset('/app.js', { HOSTED_MAINTENANCE: '1', PUBLIC_BYOK_ONLY: '1' });
    expect(html).toContain('New hosted investigations are temporarily unavailable.');
    expect(html).toContain('id="hosted-maintenance-banner" class=" mx-6');
    expect(html).not.toContain('id="hosted-maintenance-banner" class="hidden');
    expect(html).toContain('data-action="createInvestigation" disabled class=');
    expect(js).toContain('var HOSTED_MAINTENANCE = true');
    expect(js).toContain('var PUBLIC_BYOK_ONLY = true');
  });

  it.each([undefined, '', 'off', '2', 'false'])(
    'closes Create in production when the flag is %j (#398)',
    async (flag) => {
      const env = { ENVIRONMENT: 'production', HOSTED_MAINTENANCE: flag };
      const html = await readAsset('/', env);
      const js = await readAsset('/app.js', env);
      expect(html).toContain('data-action="createInvestigation" disabled class=');
      expect(js).toContain('var HOSTED_MAINTENANCE = true');
    }
  );

  it('opens Create in production only on an explicit 0 (#398)', async () => {
    const env = { ENVIRONMENT: 'production', HOSTED_MAINTENANCE: '0' };
    expect(await readAsset('/', env)).toContain('data-action="createInvestigation"  class=');
    expect(await readAsset('/app.js', env)).toContain('var HOSTED_MAINTENANCE = false');
  });

  it('keeps self-host Create open outside production (#398)', async () => {
    const env = { ENVIRONMENT: 'development', HOSTED_MAINTENANCE: 'off' };
    expect(await readAsset('/app.js', env)).toContain('var HOSTED_MAINTENANCE = false');
  });

  it('does not call the API for health or create while suspended', async () => {
    const app = runApp(await readAsset('/app.js', { HOSTED_MAINTENANCE: 'true' }));
    await app.checkHealth();
    expect(app.badge.textContent).toBe('Hosted creation paused');
    expect(app.calls).toEqual([]);
    await app.createInvestigation();
    expect(app.calls).toEqual([]);
    expect(app.alert.textContent).toMatch(/New hosted investigations are temporarily unavailable/);
  });

  it('calls the API in active hosted mode and keeps BYOK enabled', async () => {
    const js = await readAsset('/app.js', { HOSTED_MAINTENANCE: '0', PUBLIC_BYOK_ONLY: '1' });
    expect(js).toContain('var PUBLIC_BYOK_ONLY = true');
    const app = runApp(js);
    await app.checkHealth();
    expect(app.badge.textContent).toBe('Backend OK');
    expect(app.calls).toEqual(['/api/proxy/']);
    await app.createInvestigation();
    expect(app.calls.some((url) => url.startsWith('/api/proxy/investigations'))).toBe(true);
  });
});

describe('backend connection', () => {
  it('uses the service binding even when an old browser setting contains an override', async () => {
    const backend = { fetch: () => Promise.resolve(new Response()) };
    const env = { BACKEND: backend };
    const app = runApp(await readAsset('/app.js', env), {
      backendUrl: 'http://localhost:9999',
      storedBackendUrl: 'http://localhost:9999',
    });
    await app.checkHealth();
    await app.createInvestigation();
    expect(app.calls).toEqual(['/api/proxy/', '/api/proxy/investigations']);
    expect(await readAsset('/', env)).toContain('space-y-2 hidden');
  });

  it('tests the entered URL and reports an invalid health response', async () => {
    const app = runApp(await readAsset('/app.js', {}), {
      backendUrl: 'http://localhost:9999',
      health: { status: 'ok', name: 'another-api' },
    });
    await app.checkHealth();
    expect(app.calls).toEqual(['/api/proxy/?backend=http%3A%2F%2Flocalhost%3A9999']);
    expect(app.badge.textContent).toBe('Backend offline');
    expect(app.alert.textContent).toContain('Common Thread health response');
  });
});
