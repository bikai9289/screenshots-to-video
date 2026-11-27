import { Route } from '@/routes/api/config/public';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  appendResponseHeader,
  applySecurityHeaders,
} from '@/lib/scanner-probe';

const mocks = vi.hoisted(() => ({ configs: vi.fn() }));
vi.mock('@/modules/config/service', () => ({
  getAllConfigs: mocks.configs,
  filterPublicConfigs: (config: Record<string, string>, keys: string[]) =>
    Object.fromEntries(
      Object.entries(config).filter(([key]) => keys.includes(key))
    ),
}));
vi.mock('@/server/screenshots', () => ({ screenshotServiceReady: () => true }));

afterEach(() => {
  vi.unstubAllGlobals();
  mocks.configs.mockReset();
});
const request = () =>
  (Route.options.server!.handlers as any).GET({
    request: new Request('https://example.test/api/config/public', {
      headers: { Cookie: 'private-session=do-not-cache' },
    }),
  });
describe('public configuration edge caching', () => {
  it('caches only filtered public configuration for 60 seconds', async () => {
    let stored: Response | undefined;
    const put = vi.fn(async (_key: Request, response: Response) => {
      stored = response;
    });
    vi.stubGlobal('caches', {
      default: { match: async () => stored?.clone(), put },
    });
    mocks.configs.mockResolvedValue({
      app_name: 'Test',
      stripe_secret_key: 'test-only-private-value',
      stripe_enabled: 'true',
    });
    const first = await request();
    expect(first.headers.get('cache-control')).toContain('s-maxage=60');
    expect(first.headers.has('set-cookie')).toBe(false);
    expect(await first.text()).not.toContain('test-only-private-value');
    expect((await request()).status).toBe(200);
    expect(mocks.configs).toHaveBeenCalledTimes(1);
    expect(mocks.configs).toHaveBeenCalledWith({ throwOnError: true });
    expect(put).toHaveBeenCalledOnce();
  });
  it('returns a mutable response when Workers edge cache returns immutable headers', async () => {
    let stored: Response | undefined;
    const freezeResponseHeaders = (res: Response) => {
      const cloned = res.clone();
      const immutableHeaders = new Proxy(cloned.headers, {
        get(target, prop, receiver) {
          if (prop === 'set' || prop === 'append' || prop === 'delete') {
            return () => {
              throw new TypeError("Can't modify immutable headers.");
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      Object.defineProperty(cloned, 'headers', { value: immutableHeaders });
      return cloned;
    };
    const put = vi.fn(async (_key: Request, response: Response) => {
      stored = response;
    });
    vi.stubGlobal('caches', {
      default: {
        match: async () => (stored ? freezeResponseHeaders(stored) : undefined),
        put,
      },
    });
    mocks.configs.mockResolvedValue({
      app_name: 'Test',
      stripe_secret_key: 'test-only-private-value',
      stripe_enabled: 'true',
    });

    const miss = applySecurityHeaders(await request());
    expect(miss.status).toBe(200);
    expect(miss.headers.get('X-Content-Type-Options')).toBe('nosniff');

    const hit = applySecurityHeaders(
      appendResponseHeader(await request(), 'Set-Cookie', 'utm_source=test')
    );
    expect(hit.status).toBe(200);
    expect(hit.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(hit.headers.get('Set-Cookie')).toContain('utm_source=test');
    expect(await hit.json()).toMatchObject({
      code: 0,
      data: { app_name: 'Test', screenshots_purchase_available: 'true' },
    });
    expect(mocks.configs).toHaveBeenCalledTimes(1);
  });

  it('safely attaches security and cookie headers to immutable responses such as redirects', () => {
    const redirect = Response.redirect('https://example.test/studio', 302);
    const withCookie = appendResponseHeader(
      redirect,
      'Set-Cookie',
      'utm_source=demo; Path=/'
    );
    const secured = applySecurityHeaders(withCookie);
    expect(secured.status).toBe(302);
    expect(secured.headers.get('location')).toBe('https://example.test/studio');
    expect(secured.headers.get('set-cookie')).toContain('utm_source=demo');
    expect(secured.headers.get('x-content-type-options')).toBe('nosniff');
  });

  it('does not turn a database error into a cached unavailable or available decision', async () => {
    const put = vi.fn();
    vi.stubGlobal('caches', { default: { match: async () => undefined, put } });
    mocks.configs.mockRejectedValue(new Error('private database diagnostic'));
    const response = await request();
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).not.toContain('private database diagnostic');
    expect(put).not.toHaveBeenCalled();
  });
});
