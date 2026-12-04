import fs from 'fs';
import os from 'os';
import path from 'path';
import puppeteer, { type Browser, type Page } from 'puppeteer';

// A browser for synthetic local documents only. It cannot reach any host: name
// resolution is switched off, and every request is answered from the test or
// aborted. The origin below is under a top-level domain reserved to never exist.
export const FIXTURE_ORIGIN = 'https://mizrahi-fixture.invalid';

function executablePath(): string {
  const candidates = [process.env.CHROMIUM_PATH];
  try {
    candidates.push(puppeteer.executablePath());
  } catch {
    /* no browser downloaded for this puppeteer */
  }
  candidates.push(
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  );
  const found = candidates.find(candidate => !!candidate && fs.existsSync(candidate));
  if (!found) throw new Error('No Chrome found for the fixture tests. Set CHROMIUM_PATH to a Chrome executable.');
  return found;
}

// The browser's profile is a temporary directory of the test's own, so that
// removing it is the test's business and not the browser's. On Windows the
// files of a profile can stay held after Chrome has exited, and a profile
// that cannot be removed must not fail a suite whose tests all passed.
const profiles = new WeakMap<Browser, string>();
export async function launchFixtureBrowser(): Promise<Browser> {
  const userDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mizrahi-fixture-chrome-'));
  const browser = await puppeteer.launch({
    headless: true,
    executablePath: executablePath(),
    userDataDir,
    args: ['--disable-gpu', '--host-resolver-rules=MAP * ~NOTFOUND', ...(process.env.CI ? ['--no-sandbox'] : [])],
  });
  profiles.set(browser, userDataDir);
  return browser;
}
export async function closeFixtureBrowser(browser: Browser | undefined): Promise<void> {
  if (!browser) return;
  const userDataDir = profiles.get(browser);
  await browser.close();
  // A few quick tries, then the directory is left to the system's own cleanup.
  if (userDataDir)
    await fs.promises
      .rm(userDataDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      .catch(() => undefined);
}

// A string is a page. HANG leaves the request unanswered. Null aborts it.
// `delayMs` holds an answer back, as a slow server would.
export type FixtureResponse = string | { status: number; body?: string; location?: string; delayMs?: number } | null;
export const HANG = { status: 0 };
export interface FixtureSite {
  // Requests answered so far, as "METHOD path?query".
  requests: string[];
}

// Answers every request of the page from `route`. Anything `route` does not
// know, and anything for another origin, is aborted before it leaves Chrome.
export async function serveFixtures(
  page: Page,
  route: (url: URL, method: string) => FixtureResponse,
): Promise<FixtureSite> {
  const site: FixtureSite = { requests: [] };
  await page.setRequestInterception(true);
  page.on('request', request => {
    const url = new URL(request.url());
    const answer = url.origin === FIXTURE_ORIGIN ? route(url, request.method()) : null;
    if (answer === null) {
      void request.abort();
      return;
    }
    site.requests.push(`${request.method()} ${url.pathname}${url.search}`);
    if (answer === HANG) return;
    if (typeof answer === 'string') {
      void request.respond({ status: 200, contentType: 'text/html; charset=utf-8', body: answer });
      return;
    }
    const respond = () =>
      void request
        .respond({
          status: answer.status,
          contentType: 'text/html; charset=utf-8',
          headers: answer.location ? { location: answer.location } : {},
          body: answer.body ?? '',
        })
        // The page may be gone by the time a held-back answer is due.
        .catch(() => undefined);
    if (answer.delayMs) setTimeout(respond, answer.delayMs);
    else respond();
  });
  return site;
}
