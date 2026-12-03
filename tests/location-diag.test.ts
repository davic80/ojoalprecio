import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import type { Page } from 'playwright';
import { setSpanishLocation, saveLocationDiagnostic, passInterstitial, type LocationStep } from '../src/scraper/location';

const OPTS = { zip: '28001', ui: (ms: number) => ms * 2, pause: async () => {} };
const MENU = '#nav-global-location-popover-link, #glow-ingress-block';
const APPLY = '#GLUXZipUpdate input, #GLUXZipUpdate';

/** Fake page whose action named `broken` rejects; records what was done and with which timeout. */
function fakeFlowPage(broken?: string, { inputPresent = false } = {}) {
  const calls: string[] = [];
  const act = async (what: string) => {
    calls.push(what);
    if (broken && what.startsWith(broken)) throw new Error(`boom ${broken}`);
  };
  const page = {
    locator: (sel: string) => ({
      count: async () => (sel === '#GLUXZipUpdateInput' && inputPresent ? 1 : 0),
      first: () => ({ click: (o: { timeout: number; noWaitAfter?: boolean }) => act(`click ${sel} ${o.timeout}${o.noWaitAfter ? ' nowait' : ''}`) }),
    }),
    waitForSelector: (sel: string) => act(`wait ${sel}`),
    fill: (sel: string, v: string) => act(`fill ${sel} ${v}`),
  } as unknown as Page;
  return { page, calls };
}

describe('setSpanishLocation', () => {
  it('types the postal code and applies it', async () => {
    const { page, calls } = fakeFlowPage();
    expect(await setSpanishLocation(page, OPTS)).toEqual({ ok: true });
    expect(calls).toContain('fill #GLUXZipUpdateInput 28001');
    expect(calls).toContain(`click ${MENU} 10000 nowait`);
    expect(calls).toContain(`click ${APPLY} 8000`);
  });

  it.each<[string, LocationStep]>([
    [`click ${MENU}`, 'open_menu'],
    ['wait ', 'wait_input'],
    ['fill ', 'fill_zip'],
    [`click ${APPLY}`, 'apply_zip'],
  ])('says which step broke (%s)', async (broken, step) => {
    const { page } = fakeFlowPage(broken);
    expect(await setSpanishLocation(page, OPTS)).toEqual({ ok: false, step, error: `boom ${broken}` });
  });

  it('carries on when the click times out but the postal-code box is already open (Pi 5 case)', async () => {
    const { page, calls } = fakeFlowPage(`click ${MENU}`, { inputPresent: true });
    expect(await setSpanishLocation(page, OPTS)).toEqual({ ok: true });
    expect(calls).toContain('fill #GLUXZipUpdateInput 28001');
  });

  it('still fails when the click times out and the box is not there', async () => {
    const { page } = fakeFlowPage(`click ${MENU}`, { inputPresent: false });
    expect(await setSpanishLocation(page, OPTS)).toMatchObject({ ok: false, step: 'open_menu' });
  });

  it('ignores a missing cookie banner and a missing confirm button', async () => {
    for (const optional of ['click #sp-cc-rejectall-link', 'click #GLUXConfirmClose']) {
      expect(await setSpanishLocation(fakeFlowPage(optional).page, OPTS)).toEqual({ ok: true });
    }
  });
});

describe('passInterstitial', () => {
  const pageWith = (body: string | Error) => {
    const clicks: string[] = [];
    const page = {
      textContent: async () => { if (body instanceof Error) throw body; return body; },
      locator: (sel: string) => ({ first: () => ({ click: async (o: { timeout: number }) => { clicks.push(`${sel} ${o.timeout}`); } }) }),
    } as unknown as Page;
    return { page, clicks };
  };

  it('clicks through the "seguir comprando" page', async () => {
    const { page, clicks } = pageWith('Haz clic en el botón de abajo para seguir comprando');
    expect(await passInterstitial(page, async () => {})).toBe(true);
    expect(clicks).toHaveLength(1);
  });

  it('does nothing on a normal page or when the body cannot be read', async () => {
    for (const body of ['Amazon.es: compra online', new Error('closed')]) {
      const { page, clicks } = pageWith(body);
      expect(await passInterstitial(page, async () => {})).toBe(false);
      expect(clicks).toHaveLength(0);
    }
  });
});

describe('saveLocationDiagnostic', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), 'diag-test-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const FAILURE = { zip: '28001', attempt: 1, step: 'open_menu' as const, error: 'Timeout 10000ms exceeded.\nCall log:\n - <div id="x"> intercepts pointer events' };

  function fakeDiagPage(over: Record<string, unknown> = {}) {
    return {
      title: async () => 'Amazon.es',
      url: () => 'https://www.amazon.es/',
      screenshot: async () => Buffer.from('jpg'),
      evaluate: async () => ({ readyState: 'complete', coveredBy: '<div id="x"></div>' }),
      locator: (sel: string) => ({
        count: async () => (sel === '.a-popover' ? 2 : 0),
        first: () => ({ textContent: async () => '  Enviar a\n  Alemania ' }),
        innerText: async () => `Hola\n${'x'.repeat(5000)}`,
      }),
      ...over,
    } as unknown as Page;
  }
  const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

  it('saves the step, the full error, what the page showed and a screenshot', async () => {
    const file = (await saveLocationDiagnostic(fakeDiagPage(), FAILURE, { dir, now: new Date('2026-12-01T03:47:45.000Z') }))!;
    expect(path.basename(file)).toBe('location-2026-12-01T03-47-45-000Z-1-open_menu.json');
    const report = read(file);
    expect(report).toMatchObject({
      zip: '28001', attempt: 1, step: 'open_menu', error: FAILURE.error, url: 'https://www.amazon.es/',
      title: 'Amazon.es', locationLabel: 'Enviar a Alemania',
      elements: { popover: 2, zipInput: 0, captchaForm: 0 },
      pageState: { readyState: 'complete', coveredBy: '<div id="x"></div>' },
      screenshot: 'location-2026-12-01T03-47-45-000Z-1-open_menu.jpg',
    });
    expect(report.bodyStart).toHaveLength(1500);
    expect(readFileSync(path.join(dir, report.screenshot), 'utf8')).toBe('jpg');
  });

  it('still writes the report when the page is broken or hangs', async () => {
    const hang = () => new Promise<never>(() => {});
    const dead = () => { throw new Error('Target page has been closed'); };
    const page = fakeDiagPage({ title: hang, screenshot: hang, evaluate: hang, url: dead, locator: dead });
    const report = read((await saveLocationDiagnostic(page, FAILURE, { dir, stepTimeoutMs: 20, screenshotTimeoutMs: 20 }))!);
    expect(report).toMatchObject({ step: 'open_menu', title: null, url: null, locationLabel: null, bodyStart: null, pageState: null, screenshot: null, screenshotError: 'sin respuesta a tiempo' });
    expect(readdirSync(dir)).toHaveLength(1);
  });

  it('says why there is no screenshot', async () => {
    const page = fakeDiagPage({ screenshot: async () => { throw new Error('screenshot: waiting for fonts to load'); } });
    const report = read((await saveLocationDiagnostic(page, FAILURE, { dir }))!);
    expect(report).toMatchObject({ screenshot: null, screenshotError: 'screenshot: waiting for fonts to load' });
  });

  it('keeps only the newest reports and leaves other files alone', async () => {
    writeFileSync(path.join(dir, 'other.txt'), 'keep me');
    for (let i = 0; i < 5; i++) {
      await saveLocationDiagnostic(fakeDiagPage(), FAILURE, { dir, keep: 3, now: new Date(Date.UTC(2026, 11, 1, 3, i)) });
    }
    const files = readdirSync(dir).sort();
    expect(files).toContain('other.txt');
    expect(files.filter((f) => f.endsWith('.json')).map((f) => f.slice(23, 25))).toEqual(['02', '03', '04']);
    expect(files.filter((f) => f.endsWith('.jpg'))).toHaveLength(3);
  });

  it('returns null instead of throwing when the folder cannot be written', async () => {
    const notADir = path.join(dir, 'file');
    writeFileSync(notADir, '');
    expect(await saveLocationDiagnostic(fakeDiagPage(), FAILURE, { dir: notADir })).toBeNull();
  });
});
