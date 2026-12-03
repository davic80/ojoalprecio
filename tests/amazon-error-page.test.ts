import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { isAmazonErrorPageTitle, Cooldown } from '../src/scraper/util';

describe('isAmazonErrorPageTitle', () => {
  it.each(['Lo sentimos.', 'Lo sentimos', '  Lo sentimos.  ', 'LO SENTIMOS.'])('flags %j', (t) => {
    expect(isAmazonErrorPageTitle(t)).toBe(true);
  });
  it.each(['', 'Amazon.es: compra online de electrónica, libros, deporte, hogar, moda y mucho más.',
    'Lo sentimos, no hay stock : Amazon.es: Hogar', 'Robot Check'])('does not flag %j', (t) => {
    expect(isAmazonErrorPageTitle(t)).toBe(false);
  });
});

describe('Cooldown', () => {
  it('counts down and reports its end once', () => {
    const c = new Cooldown();
    expect(c.remainingMs(0)).toBe(0);
    expect(c.justEnded(0)).toBe(false);
    c.start(1000, 100);
    expect(c.remainingMs(600)).toBe(500);
    expect(c.justEnded(600)).toBe(false);
    expect(c.remainingMs(1100)).toBe(0);
    expect(c.justEnded(1100)).toBe(true);
    expect(c.justEnded(1200)).toBe(false);
  });
});

// The scraper against a fake Chromium whose home page is Amazon's error page.
const state = vi.hoisted(() => ({ newContexts: 0, gotos: [] as string[], title: 'Lo sentimos.' }));

vi.mock('playwright', () => {
  const page = () => ({
    goto: async (url: string) => { state.gotos.push(url); if (url.includes('/dp/')) throw new Error('fin de la prueba'); },
    title: async () => state.title,
    textContent: async () => 'Lo sentimos. Se ha producido un error',
    locator: () => ({
      first: () => ({ click: async () => { throw new Error('no hay menú'); }, textContent: async () => '' }),
      count: async () => 0,
      innerText: async () => '',
    }),
    waitForSelector: async () => { throw new Error('no hay casilla'); },
    screenshot: async () => Buffer.from('jpg'),
    evaluate: async () => ({ readyState: 'complete', coveredBy: null }),
    url: () => 'https://www.amazon.es/',
    reload: async () => {},
    route: async () => {},
    close: async () => {},
  });
  const context = () => ({
    addInitScript: async () => {},
    newPage: async () => page(),
    storageState: async () => ({ cookies: [], origins: [] }),
    close: async () => {},
    setDefaultTimeout: () => {},
    once: () => {},
    on: () => {},
  });
  const browser = {
    isConnected: () => true,
    version: () => '124.0.6367.78',
    newContext: async () => { state.newContexts++; return context(); },
    close: async () => {},
  };
  return { chromium: { launch: async () => browser } };
});

describe('session setup when Amazon answers its error page', () => {
  beforeEach(() => { state.newContexts = 0; state.gotos = []; process.env.SCRAPER_DIAG_DIR = '/tmp/ojoalprecio-diag-test'; });
  afterEach(() => { vi.useRealTimers(); });

  it('stops retrying, then fails fast without knocking on Amazon until the rest is over', async () => {
    vi.resetModules();
    const { scrapeProduct, WrongLocationError } = await import('../src/scraper/amazon');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // 1st read: sets the session up. Only ONE home-page load (no 3 retries), then the product page itself fails.
    await expect(scrapeProduct('https://www.amazon.es/dp/B0DWDMKNK2', 15)).rejects.toThrow();
    expect(state.gotos.filter((u) => !u.includes('/dp/'))).toHaveLength(1);
    expect(warn.mock.calls.flat().join('\n')).toMatch(/Amazon devuelve su página de error/);
    const contextsAfterFirst = state.newContexts;

    // Next reads: rejected as a location problem (nothing is penalised) without opening a context or loading anything.
    const gotosBefore = state.gotos.length;
    await expect(scrapeProduct('https://www.amazon.es/dp/B0DWDSPKLS', 15)).rejects.toBeInstanceOf(WrongLocationError);
    await expect(scrapeProduct('https://www.amazon.es/dp/B0DWDSPKLS', 15)).rejects.toThrow(/página de error/);
    expect(state.newContexts).toBe(contextsAfterFirst);
    expect(state.gotos).toHaveLength(gotosBefore);

    // After the 3 minutes it tries again and, if Amazon recovered, sets the session up normally.
    state.title = 'Amazon.es: compra online';
    vi.useFakeTimers({ now: Date.now() + 3 * 60_000 + 1000, toFake: ['Date'] });
    await expect(scrapeProduct('https://www.amazon.es/dp/B0DWDSPKLS', 15)).rejects.toThrow('fin de la prueba');
    expect(state.gotos.filter((u) => !u.includes('/dp/')).length).toBeGreaterThan(1);
    warn.mockRestore();
  });
});
