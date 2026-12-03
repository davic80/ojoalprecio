/**
 * Amazon's delivery-location popover, plus the diagnostics saved when setting the postal code fails.
 * Only type imports from Playwright, so unit tests can drive it with a fake page.
 */
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import type { Page } from 'playwright';

export type LocationStep = 'open_menu' | 'wait_input' | 'fill_zip' | 'apply_zip' | 'verify' | 'amazon_error';

export type LocationResult = { ok: true } | { ok: false; step: LocationStep; error: string };

export interface LocationOptions {
  zip: string;
  /** Scales a UI wait (SCRAPER_UI_TIMEOUT_SCALE). */
  ui: (ms: number) => number;
  pause: (minMs: number, maxMs: number) => Promise<void>;
}

/** Type the postal code in Amazon's popover. On failure says which step broke; 'verify' is the caller's. */
export async function setSpanishLocation(page: Page, { zip, ui, pause }: LocationOptions): Promise<LocationResult> {
  let step: LocationStep = 'open_menu';
  try {
    await page.locator('#sp-cc-rejectall-link, #sp-cc-accept').first().click({ timeout: ui(1500) }).catch(() => {});
    try {
      // noWaitAfter: the click opens a popover, not a page; waiting for a navigation that never comes timed the click out
      // (Pi 5, 6 times in 2 days) although the menu was already open.
      await page.locator('#nav-global-location-popover-link, #glow-ingress-block').first().click({ timeout: ui(5000), noWaitAfter: true });
    } catch (e) {
      // Even so, if the postal-code box is there the click worked: carry on instead of retrying the whole thing.
      if (!(await page.locator('#GLUXZipUpdateInput').count().catch(() => 0))) throw e;
    }
    step = 'wait_input';
    await page.waitForSelector('#GLUXZipUpdateInput', { timeout: ui(8000) });
    step = 'fill_zip';
    await page.fill('#GLUXZipUpdateInput', zip);
    step = 'apply_zip';
    await page.locator('#GLUXZipUpdate input, #GLUXZipUpdate').first().click({ timeout: ui(4000) });
    await pause(2000, 3000);
    await page.locator('#GLUXConfirmClose, .a-popover-footer .a-button-primary input, [name="glowDoneButton"]').first().click({ timeout: ui(3000) }).catch(() => {});
    await pause(1000, 1500);
    return { ok: true };
  } catch (e) {
    return { ok: false, step, error: (e as Error).message };
  }
}

/**
 * Amazon's "haz clic en el botón de abajo para seguir comprando" interstitial can show on any load of the home page.
 * Clicks through it; true if it was there. Without this a retry that reloads the home page finds no menu (seen live).
 */
export async function passInterstitial(page: Page, pause: LocationOptions['pause']): Promise<boolean> {
  const body = ((await page.textContent('body').catch(() => '')) ?? '').slice(0, 300);
  if (!body.includes('botón de abajo')) return false;
  await page.locator('input[type="submit"], button[type="submit"], a.a-button-text').first().click({ timeout: 3000 }).catch(() => {});
  await pause(1500, 2500);
  return true;
}

/** What was on the page: tells a changed layout, an overlay and a block page apart. */
const PROBES: Record<string, string> = {
  locationLink: '#nav-global-location-popover-link, #glow-ingress-block',
  zipInput: '#GLUXZipUpdateInput',
  popover: '.a-popover',
  cookieBanner: '#sp-cc',
  captchaForm: 'form[action*="validateCaptcha"]',
  navBar: '#navbar, #nav-belt',
};

/**
 * Runs in the browser (a string: this project compiles without DOM types). Whether the page had finished loading and
 * what sits on top of the location link: Playwright's error does not always name it.
 */
const PAGE_STATE = `(() => {
  const link = document.querySelector('#nav-global-location-popover-link, #glow-ingress-block');
  let coveredBy = null;
  if (link) {
    const r = link.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    if (top && !link.contains(top)) coveredBy = top.outerHTML.slice(0, 300);
  }
  return { readyState: document.readyState, coveredBy };
})()`;

export const DIAG_KEEP = 10;
const DIAG_PREFIX = 'location-';

export function locationDiagDir(): string {
  return process.env.SCRAPER_DIAG_DIR || path.join(os.tmpdir(), 'ojoalprecio-diag');
}

/** `p`, or `fallback` if it fails or takes longer than `ms`: a wedged page must not delay the scraper. */
function bounded<T>(p: () => Promise<T>, fallback: T, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout>;
  const timer = new Promise<T>((resolve) => { t = setTimeout(() => resolve(fallback), ms); });
  return Promise.race([Promise.resolve().then(p).catch(() => fallback), timer]).finally(() => clearTimeout(t));
}

/** Delete the oldest reports (a .json and maybe a .jpg each) so at most `keep` remain. */
async function pruneDiagnostics(dir: string, keep: number): Promise<void> {
  const files = (await fs.readdir(dir)).filter((f) => f.startsWith(DIAG_PREFIX));
  const reports = [...new Set(files.map((f) => f.replace(/\.(json|jpg)$/, '')))].sort();
  const old = new Set(reports.slice(0, Math.max(0, reports.length - keep)));
  await Promise.all(files.filter((f) => old.has(f.replace(/\.(json|jpg)$/, ''))).map((f) => fs.rm(path.join(dir, f), { force: true })));
}

export interface LocationFailure {
  zip: string;
  attempt: number;
  step: LocationStep;
  error: string;
}

/**
 * Save what the page showed when the postal code failed: <dir>/location-<time>-<attempt>-<step>.json + .jpg.
 * Never throws; returns the .json path, or null if nothing could be written.
 */
export async function saveLocationDiagnostic(
  page: Page, failure: LocationFailure,
  { dir = locationDiagDir(), keep = DIAG_KEEP, now = new Date(), stepTimeoutMs = 3000, screenshotTimeoutMs = 10_000 } = {},
): Promise<string | null> {
  try {
    await fs.mkdir(dir, { recursive: true });
    const base = path.join(dir, `${DIAG_PREFIX}${now.toISOString().replace(/[:.]/g, '-')}-${failure.attempt}-${failure.step}`);

    let screenshotError: string | null = null;
    const shoot = async (): Promise<Buffer | null> => {
      try { return await page.screenshot({ type: 'jpeg', quality: 60, timeout: screenshotTimeoutMs }); }
      catch (e) { screenshotError = (e as Error).message.slice(0, 600); return null; }
    };

    const [title, locationLabel, bodyText, elements, image, state] = await Promise.all([
      bounded<string | null>(() => page.title(), null, stepTimeoutMs),
      bounded<string | null>(() => page.locator('#glow-ingress-block').first().textContent({ timeout: stepTimeoutMs }), null, stepTimeoutMs),
      bounded<string | null>(() => page.locator('body').innerText({ timeout: stepTimeoutMs }), null, stepTimeoutMs),
      Promise.all(Object.entries(PROBES).map(async ([name, sel]) =>
        [name, await bounded<number | null>(() => page.locator(sel).count(), null, stepTimeoutMs)] as const)),
      bounded<Buffer | null>(shoot, null, screenshotTimeoutMs + 500),
      // null when the page was too busy to run even this.
      bounded<{ readyState: string; coveredBy: string | null } | null>(() => page.evaluate(PAGE_STATE), null, stepTimeoutMs),
    ]);

    if (image) await fs.writeFile(`${base}.jpg`, image);
    await fs.writeFile(`${base}.json`, JSON.stringify({
      at: now.toISOString(),
      ...failure,
      // Playwright's call log, at the end of the message, says why a click never happened (e.g. what covered it).
      error: failure.error.slice(0, 4000),
      url: await bounded<string | null>(async () => page.url(), null, stepTimeoutMs),
      title,
      locationLabel: locationLabel?.replace(/\s+/g, ' ').trim() ?? null,
      elements: Object.fromEntries(elements),
      pageState: state,
      bodyStart: bodyText?.replace(/\s+/g, ' ').trim().slice(0, 1500) ?? null,
      screenshot: image ? `${path.basename(base)}.jpg` : null,
      screenshotError: image ? null : screenshotError ?? 'sin respuesta a tiempo',
    }, null, 2));

    await pruneDiagnostics(dir, keep).catch(() => {});
    return `${base}.json`;
  } catch (e) {
    console.warn(`[scraper] no se pudo guardar el diagnóstico de ubicación: ${(e as Error).message.slice(0, 120)}`);
    return null;
  }
}
