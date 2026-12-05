import { type Browser, type Page } from 'puppeteer';
import {
  FIXTURE_ORIGIN,
  HANG,
  type FixtureResponse,
  type FixtureSite,
  closeFixtureBrowser,
  launchFixtureBrowser,
  serveFixtures,
} from '../tests/fixture-browser';
import * as f from './fixtures/mizrahi-loans';
import {
  MIZRAHI_LOANS_SPEC,
  MIZRAHI_SCHEDULE_SPEC,
  type RawGridDocument,
  clickMizrahiGridNext,
  clickMizrahiScheduleLink,
  extractMizrahiGridDocument,
  parseMizrahiAgorot,
} from './mizrahi-loans';
import createDebug from 'debug';
import util from 'util';
import {
  type MizrahiLoansOptions,
  mizrahiLandedAddress,
  mizrahiLoansOptions,
  readMizrahiLoans,
} from './mizrahi-loans-reader';

// The navigation, against a synthetic copy of the portal's frames that the test
// serves itself. The browser cannot reach any host and every value is invented.
const { LOANS_PATH, SECTION_PATH, DEPOSITS_PATH, LEAVE_PATH } = f;
const MIDDLE_PATH = '/OnlineApp/ngOnline/index.html';
const FX_TITLE = "פירוט הלוואות במט''ח";
const SCHEDULE_PATH = '/Online/Loan/P512.aspx';
const A = f.LOAN_A.number;
const B = f.LOAN_B.number;
const timing: Partial<MizrahiLoansOptions> = {
  origin: FIXTURE_ORIGIN,
  budgetMs: 20000,
  stepMs: 1500,
  pollMs: 20,
  settleMs: 100,
  scanMs: 150,
};

interface Routes {
  // Every document of the application, by its path. The application changes
  // its route in place, so a document is asked for only when one is loaded.
  shell: (path: string) => FixtureResponse;
  // `visit` counts the requests for the same address, from 1.
  middle: (visit: number) => FixtureResponse;
  loans: (visit: number) => FixtureResponse;
  schedule: (loan: string, method: string) => FixtureResponse;
  other: (path: string) => FixtureResponse;
}
const rowsOne = f.SCHEDULE_A.slice(0, 50).map(f.paymentCells);
const rowsTwo = f.SCHEDULE_A.slice(50).map(f.paymentCells);
const pageOne: Partial<f.SchedulePage> = { rows: rowsOne, totals: f.SCHEDULE_A_TOTALS, pager: true };
const pageTwo: Partial<f.SchedulePage> = { ...pageOne, rows: rowsTwo, pagerText: '51 - 60' };
const swappingA = f.scheduleHtml({ ...pageOne, extra: f.swappingPagerScript([rowsOne, rowsTwo]) });
const defaults: Routes = {
  shell: () => f.appShellHtml(),
  middle: () => f.PORTAL_MIDDLE_HTML,
  loans: () => f.loansHtml(),
  schedule: loan => (loan === A ? swappingA : f.scheduleHtml()),
  other: () => null,
};

let browser: Browser;
let page: Page;
let site: FixtureSite;
// Every group of tests has a browser of its own, so no browser lives long.
function withBrowser(): void {
  beforeAll(async () => {
    browser = await launchFixtureBrowser();
  });
  afterAll(async () => {
    await closeFixtureBrowser(browser);
  });
}
afterEach(async () => {
  if (page && !page.isClosed()) await page.close();
});
async function open(overrides: Partial<Routes> = {}): Promise<void> {
  const routes = { ...defaults, ...overrides };
  const visits = new Map<string, number>();
  page = await browser.newPage();
  site = await serveFixtures(page, (url, method) => {
    const visit = (visits.get(url.pathname) ?? 0) + 1;
    visits.set(url.pathname, visit);
    if (url.pathname === MIDDLE_PATH) return routes.middle(visit);
    if (url.pathname.startsWith('/OnlineApp/')) return routes.shell(url.pathname);
    if (url.pathname === '/Online/Loan/P060.aspx') return routes.loans(visit);
    if (url.pathname === SCHEDULE_PATH) return routes.schedule(url.searchParams.get('misHalvaa') ?? '', method);
    return routes.other(url.pathname);
  });
  // Where the reads before the loans leave the session: the deposits page.
  await page.goto(`${FIXTURE_ORIGIN}${DEPOSITS_PATH}`);
}
// The application with some of its parts changed.
const shell = (overrides: Partial<f.AppShell>): Partial<Routes> => ({ shell: () => f.appShellHtml(overrides) });
// Every menu link clicked, as the path it leads to.
const menuClicks = () => page.evaluate(() => (window as unknown as { menuClicks: string[] }).menuClicks);
// For every menu link clicked, whether the route still showed a frame then.
const framesAtClick = () => page.evaluate(() => (window as unknown as { framesAtClick: boolean[] }).framesAtClick);
// The menu with one link taken out, or marked so that its click leads nowhere.
const without = (link: string) => f.MENU_HTML.replace(link, '');
const dead = (link: string) => f.MENU_HTML.replace(link, link.replace('<a ', '<a data-dead '));
// What the reader logs, while the body runs.
async function logged<T>(body: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const log = createDebug.log;
  const enabled = createDebug.disable();
  createDebug.log = (...args: unknown[]) => void lines.push(util.format(...args));
  createDebug.enable('israeli-bank-scrapers:mizrahi-loans');
  try {
    return { result: await body(), lines };
  } finally {
    createDebug.log = log;
    createDebug.disable();
    if (enabled) createDebug.enable(enabled);
  }
}
const read = (overrides: Partial<MizrahiLoansOptions> = {}) => readMizrahiLoans(page, { ...timing, ...overrides });
const requestsFor = (path: string) => site.requests.filter(request => request.split(' ')[1].startsWith(path));
const schedules = (result: Awaited<ReturnType<typeof read>>) =>
  result.status === 'reported'
    ? result.loans.map(loan => (loan.schedule.status === 'reported' ? 'reported' : loan.schedule.reason))
    : [result.reason];

const unavailable = (code: string) => ({ source: 'mizrahi-shekel-loans', status: 'unavailable', reason: code });
// The three sums of some payments, written as the bank writes its totals.
const ownTotals = (rows: f.FixturePayment[]) => {
  const sum = (key: 'principal' | 'interest' | 'total') =>
    f.money(rows.reduce((agorot, row) => agorot + (parseMizrahiAgorot(row[key]) ?? NaN), 0));
  return { principal: sum('principal'), interest: sum('interest'), payments: sum('total') };
};

// The real page, with seams on the calls the reader makes into it. A call into
// a frame can be let through, failed, left without an answer, or followed by
// something once it has answered.
interface Seam {
  evaluate?: (fn: unknown, argument: unknown) => 'fail' | 'hang' | ((answer: unknown) => void) | undefined;
  frameElement?: () => void;
  frames?: () => void;
  url?: () => void;
  // Every listener the reader puts on the page or takes off it.
  listen?: (action: 'on' | 'off', type: unknown, handler: unknown) => void;
  // Calls into the top document as the reader reaches it for the side menu.
  // Only for a read that ends at the menu: the top document it hands out is a
  // stand-in, which no other frame names as its parent.
  menu?: (argument: unknown) => 'fail' | 'hang' | undefined;
  // Any other call on the page.
  other?: (key: string) => void;
}
// Runs with a clock that the body can push an hour ahead, past any deadline.
async function withClock<T>(body: (jump: () => void) => Promise<T>): Promise<T> {
  let late = 0;
  const now = Date.now.bind(Date);
  const clock = jest.spyOn(Date, 'now').mockImplementation(() => now() + late);
  try {
    return await body(() => {
      late = 3600000;
    });
  } finally {
    clock.mockRestore();
  }
}
function seamed(seam: Seam): Page {
  const through = <T extends object>(target: T, override: (key: string | symbol) => unknown): T =>
    new Proxy(target, {
      get(inner, key) {
        const replaced = override(key);
        if (replaced) return replaced;
        const value: unknown = Reflect.get(inner, key);
        return typeof value === 'function' ? (value.bind(inner) as unknown) : value;
      },
    });
  const real = page;
  return through(real, key =>
    seam.menu && key === 'mainFrame'
      ? () =>
          through(real.mainFrame(), inner =>
            inner === 'evaluate'
              ? (fn: never, argument: never) => {
                  const verdict = seam.menu?.(argument);
                  if (verdict === 'fail') return Promise.reject(new Error('detached'));
                  if (verdict === 'hang') return new Promise(() => undefined);
                  return real.mainFrame().evaluate(fn, argument);
                }
              : null,
          )
      : typeof key === 'string' && !['on', 'off', 'url', 'frames'].includes(key) && seam.other
        ? (seam.other(key), null)
        : key === 'on' || key === 'off'
          ? (type: never, handler: never) => {
              seam.listen?.(key, type, handler);
              return real[key](type, handler);
            }
          : key === 'url'
            ? () => {
                seam.url?.();
                return real.url();
              }
            : key === 'frames'
              ? () => {
                  seam.frames?.();
                  return real.frames().map(frame =>
                    through(frame, inner => {
                      if (inner === 'frameElement')
                        return () => {
                          seam.frameElement?.();
                          return frame.frameElement();
                        };
                      if (inner !== 'evaluate') return null;
                      return (fn: never, argument: never) => {
                        const verdict = seam.evaluate?.(fn, argument);
                        if (verdict === 'fail') return Promise.reject(new Error('detached'));
                        if (verdict === 'hang') return new Promise(() => undefined);
                        const answered = frame.evaluate(fn, argument);
                        return verdict
                          ? answered.then((answer: unknown) => {
                              verdict(answer);
                              return answer;
                            })
                          : answered;
                      };
                    }),
                  );
                }
              : null,
  );
}

describe('loans with their schedules', () => {
  withBrowser();
  test('two loans, one with a two-page schedule, each from the loans page opened through the menu', async () => {
    await open();
    const result = await read();
    expect(result).toMatchObject({
      source: 'mizrahi-shekel-loans',
      status: 'reported',
      reason: null,
      accountBinding: null,
      bankAsOf: '2026-12-02',
      total: 43735,
      totalLabel: 'סך יתרה משוערכת',
    });
    if (result.status !== 'reported') throw new Error('unavailable');
    expect(result.loans.map(loan => loan.loanNumber)).toEqual([A, B]);
    expect(Object.keys(result.loans[0])).toEqual([
      'loanNumber',
      'type',
      'purpose',
      'valueDate',
      'endDate',
      'totalRatePercent',
      'baseRateName',
      'linkage',
      'originalAmount',
      'revaluedBalance',
      'currency',
      'schedule',
    ]);
    const [first, second] = result.loans.map(loan => loan.schedule);
    if (first.status !== 'reported' || second.status !== 'reported') throw new Error('schedule unavailable');
    expect(first.payments.map(payment => payment.number)).toEqual(Array.from({ length: 60 }, (_, i) => i + 1));
    expect(first.payments[50]).toEqual({
      number: 51,
      date: '2028-06-15',
      principal: 1000,
      interest: 52.5,
      total: 1052.5,
      principalBalance: 9000,
    });
    expect(first).toMatchObject({ totalPrincipal: 60000, totalInterest: 9607.5, totalPayments: 69607.5 });
    expect(second.payments).toHaveLength(3);
    expect(second).toMatchObject({ totalPrincipal: 3000, totalInterest: 60, totalPayments: 3060 });
    // The section opens the submenu and the loans link opens the list and the
    // first loan. The second loan leaves through the sibling link in the
    // submenu and comes back through the loans link.
    expect(await menuClicks()).toEqual([SECTION_PATH, LOANS_PATH, LEAVE_PATH, LOANS_PATH]);
    // No document is ever loaded for the loans address: the route changes in place.
    expect(requestsFor(LOANS_PATH)).toHaveLength(0);
    expect(requestsFor(DEPOSITS_PATH)).toHaveLength(1);
    expect(requestsFor(MIDDLE_PATH)).toHaveLength(2);
    expect(new URL(page.url()).pathname).toBe(LOANS_PATH);
    expect(requestsFor(SCHEDULE_PATH)).toEqual([
      `GET ${SCHEDULE_PATH}?misHalvaa=${A}`,
      `GET ${SCHEDULE_PATH}?misHalvaa=${B}`,
    ]);
  });
  test('a pager that reloads the whole schedule document is followed just the same', async () => {
    let posts = 0;
    await open({
      schedule: (loan, method) => {
        if (loan !== A) return f.scheduleHtml();
        if (method === 'POST') posts += 1;
        return f.scheduleHtml(posts ? pageTwo : { ...pageOne, next: 'type="submit"' });
      },
    });
    expect(schedules(await read())).toEqual(['reported', 'reported']);
    expect(posts).toBe(1);
  });
  test('the loans link already on screen is clicked at once, the section is not needed', async () => {
    await open(shell({ collapsed: false }));
    expect(schedules(await read())).toEqual(['reported', 'reported']);
    expect(await menuClicks()).toEqual([LOANS_PATH, LEAVE_PATH, LOANS_PATH]);
  });
  test('the frame around the loans page copies its title: it is not a second loans page', async () => {
    // The fixture's frame around the loans page carries the loans title, as the bank's does.
    expect(f.PORTAL_MIDDLE_HTML).toContain('<title>פירוט הלוואות שקליות</title>');
    await open();
    expect(schedules(await read())).toEqual(['reported', 'reported']);
  });
  test('the frame around the loans page while the page in it is still loading is not read, not even as no loans', async () => {
    // The page in it answers after ten settle times.
    await open({ loans: () => ({ status: 200, body: f.loansHtml(), delayMs: 1000 }) });
    expect(schedules(await read({ settleMs: 100, stepMs: 4000 }))).toEqual(['reported', 'reported']);
    await page.close();
    // The page in it never comes.
    await open({ loans: () => HANG });
    expect(await read({ stepMs: 600 })).toEqual(unavailable('loans-frame-missing'));
  });
  test('the section link forwards to a page of the section below its own address: the loans link is clicked there', async () => {
    const below = `if (path === '${SECTION_PATH}') history.replaceState(null, '', '${SECTION_PATH}/maslolim');`;
    await open(shell({ after: below }));
    expect(schedules(await read())).toEqual(['reported', 'reported']);
    expect(await menuClicks()).toEqual([SECTION_PATH, LOANS_PATH, LEAVE_PATH, LOANS_PATH]);
  });
  test('without the sibling link, the next loan leaves through the section, which forwards below its own address', async () => {
    const below = `if (path === '${SECTION_PATH}') history.replaceState(null, '', '${SECTION_PATH}/maslolim');`;
    await open(shell({ after: below, menu: without(f.LEAVE_LINK_HTML) }));
    expect(schedules(await read())).toEqual(['reported', 'reported']);
    expect(await menuClicks()).toEqual([SECTION_PATH, LOANS_PATH, SECTION_PATH, LOANS_PATH]);
  });
  test('a route whose name only begins with the section name is not the section', async () => {
    const other = `if (path === '${SECTION_PATH}') history.replaceState(null, '', '${SECTION_PATH}-other');`;
    await open(shell({ after: other }));
    expect(await read({ stepMs: 800 })).toEqual(unavailable('loans-navigation-redirected'));
    expect(await menuClicks()).toEqual([SECTION_PATH]);
  });
  test('the section route forwards by itself to the loans route: the loans are read', async () => {
    const onward = `if (path === '${SECTION_PATH}') { history.replaceState(null, '', '${LOANS_PATH}'); render(); return; }`;
    await open(shell({ after: onward }));
    expect(schedules(await read())).toEqual(['reported', 'reported']);
    expect(await menuClicks()).toEqual([SECTION_PATH, LEAVE_PATH, LOANS_PATH]);
  });
  test('without the sibling link on screen, the next loan leaves through the section', async () => {
    await open(shell({ menu: without(f.LEAVE_LINK_HTML) }));
    expect(schedules(await read())).toEqual(['reported', 'reported']);
    expect(await menuClicks()).toEqual([SECTION_PATH, LOANS_PATH, SECTION_PATH, LOANS_PATH]);
  });
  test('the section link only folds the submenu on the loans route: the sibling link is the way off, quickly', async () => {
    // The sibling link is on screen only once the section link was clicked,
    // and the section link never changes the route.
    const menu = dead(f.SECTION_LINK_HTML).replace(
      `<li>${f.LEAVE_LINK_HTML}</li>`,
      `<li id="leaveItem" style="display:none">${f.LEAVE_LINK_HTML}</li>`,
    );
    const unfold = `<script>document.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('a[href="${SECTION_PATH}"]'))
        document.getElementById('leaveItem').style.display = '';
    }, true);</script>`;
    await open(shell({ menu, collapsed: false, extra: unfold }));
    const started = Date.now();
    expect(schedules(await read({ stepMs: 3000 }))).toEqual(['reported', 'reported']);
    expect(await menuClicks()).toEqual([LOANS_PATH, SECTION_PATH, LEAVE_PATH, LOANS_PATH]);
    // The section's click is given the settle time, not a whole step.
    expect(Date.now() - started).toBeLessThan(2500);
    await page.close();
    // With no sibling link at all, the next loan's page is unavailable and named.
    await open(
      shell({
        menu: without(f.LEAVE_LINK_HTML).replace(
          f.SECTION_LINK_HTML,
          `<a data-dead href="${SECTION_PATH}">הלוואות ומשכנתאות</a>`,
        ),
        collapsed: false,
      }),
    );
    const { result, lines } = await logged(() => read({ stepMs: 400 }));
    expect(schedules(result)).toEqual(['reported', 'schedule-loans-page-unavailable']);
    expect(lines.join('\n')).toContain('loans page for schedule 2: loans-leave-link-missing');
  });
  test('loans-document-stale: the loans document read before, still shown after the menu, is not read again', async () => {
    await open(shell({ holdLoans: true }));
    const { result, lines } = await logged(() => read({ stepMs: 500 }));
    expect(schedules(result)).toEqual(['reported', 'schedule-loans-page-unavailable']);
    expect(lines.join('\n')).toContain('loans page for schedule 2: loans-document-stale');
    // The loans link is not clicked while the loans already read are still there.
    expect(await menuClicks()).toEqual([SECTION_PATH, LOANS_PATH, LEAVE_PATH]);
    expect(requestsFor(SCHEDULE_PATH)).toHaveLength(1);
  });
  test('a schedule popup the application keeps through the route change: nothing is clicked for the next loan', async () => {
    await open(shell({ keepPopup: true }));
    expect(schedules(await read())).toEqual(['reported', 'schedule-popup-preexisting']);
    expect(requestsFor(SCHEDULE_PATH)).toHaveLength(1);
  });
  test('a route that shows a while after the click is waited for, and the loans link waits for the old list to go', async () => {
    await open(shell({ renderMs: 300 }));
    expect(schedules(await read())).toEqual(['reported', 'reported']);
    expect(await menuClicks()).toEqual([SECTION_PATH, LOANS_PATH, LEAVE_PATH, LOANS_PATH]);
    // The address changes at once and what is shown 300 ms later: the second
    // click on the loans link came only once the list read before had gone.
    expect(await framesAtClick()).toEqual([false, false, true, false]);
  });
  test('the sibling page on the same grid is no loans list already read: the next loan does not wait for it to go', async () => {
    const P513_DOC = '/Online/Loan/P513.aspx';
    await open({
      ...shell({ routes: { [LEAVE_PATH]: `<iframe src="${P513_DOC}"></iframe>` } }),
      other: path => (path === P513_DOC ? f.loansHtml({ title: FX_TITLE, heading: FX_TITLE }) : null),
    });
    const started = Date.now();
    expect(schedules(await read())).toEqual(['reported', 'reported']);
    expect(requestsFor(P513_DOC)).toHaveLength(1);
    expect(await menuClicks()).toEqual([SECTION_PATH, LOANS_PATH, LEAVE_PATH, LOANS_PATH]);
    // Not a whole step spent waiting for the sibling page to go.
    expect(Date.now() - started).toBeLessThan(timing.stepMs ?? 0);
  });
  describe('the sibling page on the same grid stays until the loans page comes', () => {
    const P513_DOC = '/Online/Loan/P513.aspx';
    const sibling = (overrides: Partial<f.AppShell>): Partial<Routes> => ({
      ...shell({ routes: { [LEAVE_PATH]: `<iframe src="${P513_DOC}"></iframe>` }, ...overrides }),
      other: path => (path === P513_DOC ? f.loansHtml({ title: FX_TITLE, heading: FX_TITLE }) : null),
    });
    test('longer than the settle time: it is waited past, never refused, and both schedules are read', async () => {
      // Each route shows 400 ms after its click, four times the settle time.
      await open(sibling({ renderMs: 400 }));
      expect(schedules(await read())).toEqual(['reported', 'reported']);
      expect(await menuClicks()).toEqual([SECTION_PATH, LOANS_PATH, LEAVE_PATH, LOANS_PATH]);
    });
    test('for good: the next loan ends named within the step, nothing of the sibling page is read', async () => {
      await open(sibling({ holdFrom: LEAVE_PATH }));
      const started = Date.now();
      const { result, lines } = await logged(() => read({ stepMs: 600 }));
      expect(schedules(result)).toEqual(['reported', 'schedule-loans-page-unavailable']);
      expect(lines.join('\n')).toContain('loans page for schedule 2: loans-document-stale');
      expect(await menuClicks()).toEqual([SECTION_PATH, LOANS_PATH, LEAVE_PATH, LOANS_PATH]);
      expect(requestsFor(SCHEDULE_PATH)).toHaveLength(1);
      // About one step for the loans page, not the whole budget.
      expect(Date.now() - started).toBeLessThan(3000);
    });
  });
  test('loans-document-stale: the loans list already read, shown again after the loans link, is never read twice', async () => {
    // The application keeps the list it showed. The look for it before the
    // loans link is clicked again does not see it, as when its frame does not
    // answer in time, so only the check on the list found after the click is left.
    await open(shell({ holdLoans: true }));
    const leaving = () => new URL(page.url()).pathname === LEAVE_PATH;
    const { result, lines } = await logged(() =>
      readMizrahiLoans(
        seamed({
          evaluate: (fn, argument) =>
            fn === extractMizrahiGridDocument && argument === MIZRAHI_LOANS_SPEC && leaving() ? 'hang' : undefined,
        }),
        { ...timing, stepMs: 500 },
      ),
    );
    expect(schedules(result)).toEqual(['reported', 'schedule-loans-page-unavailable']);
    expect(lines.join('\n')).toContain('loans page for schedule 2: loans-document-stale');
    // This time the loans link was clicked, and the list it showed was refused.
    expect(await menuClicks()).toEqual([SECTION_PATH, LOANS_PATH, LEAVE_PATH, LOANS_PATH]);
    expect(requestsFor(SCHEDULE_PATH)).toHaveLength(1);
  });
  test('loans-document-unidentified: a loans document whose beginning cannot be read is never read', async () => {
    await open();
    const result = await readMizrahiLoans(
      seamed({
        evaluate: (fn, argument) =>
          fn === extractMizrahiGridDocument && argument === MIZRAHI_LOANS_SPEC
            ? answer => {
                delete (answer as RawGridDocument).timeOrigin;
              }
            : undefined,
      }),
      { ...timing, stepMs: 400 },
    );
    expect(result).toEqual(unavailable('loans-document-unidentified'));
    expect(requestsFor(SCHEDULE_PATH)).toHaveLength(0);
  });
  test('the loans link is told apart by where it leads, then by its label', async () => {
    // A second link on screen to the same address, labelled otherwise: the label
    // picks. Should the other one be clicked, nothing would navigate.
    const twin = `<a data-dead href="${LOANS_PATH}">אחר</a>`;
    await open(shell({ menu: `${twin}${f.MENU_HTML}`, collapsed: false }));
    expect(schedules(await read())).toEqual(['reported', 'reported']);
    await page.close();
    // A link with the loans label that leads elsewhere is never taken for it.
    const decoy = '<a href="/OnlineApp/elsewhere">פירוט הלוואות שקליות</a>';
    await open(shell({ menu: `${decoy}${without(f.LOANS_LINK_HTML)}` }));
    expect(await read({ stepMs: 300 })).toEqual(unavailable('loans-menu-link-missing'));
    expect(await menuClicks()).toEqual([SECTION_PATH]);
    await page.close();
    // A hidden copy of the link, as a second menu for small screens would be, does not count.
    const hidden = `<div style="display:none">${f.LOANS_LINK_HTML}</div>`;
    await open(shell({ menu: `${hidden}${f.MENU_HTML}` }));
    expect(schedules(await read())).toEqual(['reported', 'reported']);
  });
  test('a frame beside the loans that never loads costs nothing: the page is not waited for as a whole', async () => {
    await open({
      ...shell({ loans: [`${f.LEGACY_FRAME}<iframe src="/slow-frame"></iframe>`] }),
      other: path => (path === '/slow-frame' ? HANG : null),
    });
    const started = Date.now();
    expect(schedules(await read())).toEqual(['reported', 'reported']);
    // Two visits to the route. Waiting for all its frames would cost a whole step each.
    expect(Date.now() - started).toBeLessThan(1400);
    expect(requestsFor('/slow-frame')).toHaveLength(2);
  });
  test('the bank stating no loans is a reported, empty list', async () => {
    await open({ loans: () => f.loansHtml({ rows: [], total: '₪ 0.00' }) });
    expect(await read()).toEqual({
      source: 'mizrahi-shekel-loans',
      status: 'reported',
      reason: null,
      accountBinding: null,
      bankAsOf: '2026-12-02',
      total: 0,
      totalLabel: 'סך יתרה משוערכת',
      loans: [],
    });
  });
  test('a page that shows an empty grid before it fills is not believed while it is empty', async () => {
    const fill = `<script>setTimeout(function () {
      document.querySelector('#ctl00_ContentPlaceHolder2_grvHalv_ctl00').tBodies[0].innerHTML = ${JSON.stringify(
        f.loanRowsHtml([f.loanCells(f.LOAN_A), f.loanCells(f.LOAN_B)]),
      )};
      document.querySelector('#ctl00_ContentPlaceHolder2_lblYitra').textContent = ${JSON.stringify(f.LOANS_TOTAL)};
    }, 150);</script>`;
    await open({ loans: () => f.loansHtml({ rows: [], total: '₪ 0.00', extra: fill }) });
    const result = await read({ settleMs: 600 });
    expect(result.status === 'reported' && result.loans).toHaveLength(2);
  });
  test('a stated "no loans" is believed only once it has held for the whole settle time itself', async () => {
    // Empty with a total that is not zero, then a total of zero for a while,
    // then the rows. The zero is seen for 450 ms, less than the settle time.
    const filled = JSON.stringify(f.loanRowsHtml([f.loanCells(f.LOAN_A), f.loanCells(f.LOAN_B)]));
    const script = `<script>
      setTimeout(function () { document.querySelector('#ctl00_ContentPlaceHolder2_lblYitra').textContent = '₪ 0.00'; }, 450);
      setTimeout(function () {
        document.querySelector('#ctl00_ContentPlaceHolder2_grvHalv_ctl00').tBodies[0].innerHTML = ${filled};
        document.querySelector('#ctl00_ContentPlaceHolder2_lblYitra').textContent = ${JSON.stringify(f.LOANS_TOTAL)};
      }, 900);
    </script>`;
    await open({ loans: () => f.loansHtml({ rows: [], total: f.LOANS_TOTAL, extra: script }) });
    const result = await read({ settleMs: 700 });
    expect(result.status === 'reported' && result.loans).toHaveLength(2);
  });
  test('only the first twelve loans are asked for a schedule', async () => {
    const rows = Array.from({ length: 13 }, (_, i) => {
      const number = String(7700000001 + i);
      return f.loanCells({ ...f.LOAN_B, number, balance: '100.00', link: f.LOAN_B.link.replace(B, number) });
    });
    await open({ loans: () => f.loansHtml({ rows, total: '₪ 1,300.00' }) });
    expect(schedules(await read())).toEqual([...Array<string>(12).fill('reported'), 'schedule-loan-cap']);
    expect(requestsFor(SCHEDULE_PATH)).toHaveLength(12);
    expect(requestsFor(MIDDLE_PATH)).toHaveLength(12);
    expect(requestsFor(LOANS_PATH)).toHaveLength(0);
  });
});

describe('the loans list is unavailable, with its reason', () => {
  withBrowser();
  const reason = async (overrides: Partial<MizrahiLoansOptions> = {}) => {
    const result = await read(overrides);
    return result.status === 'unavailable' ? result : 'reported';
  };
  test('loans-origin-unexpected: the session is not on the bank application, and nothing is requested', async () => {
    await open();
    await page.goto('about:blank');
    const before = site.requests.length;
    expect(await reason()).toEqual(unavailable('loans-origin-unexpected'));
    expect(site.requests).toHaveLength(before);
  });
  test('loans-menu-link-missing: the section opens without the loans link', async () => {
    await open(shell({ menu: without(f.LOANS_LINK_HTML) }));
    const started = Date.now();
    expect(await reason({ stepMs: 400 })).toEqual(unavailable('loans-menu-link-missing'));
    // Looked for until the step was up, and no longer.
    expect(Date.now() - started).toBeLessThan(1500);
    expect(await menuClicks()).toEqual([SECTION_PATH]);
    expect(requestsFor(MIDDLE_PATH)).toHaveLength(0);
  });
  test('loans-menu-link-hidden: the loans link is never on screen, the section open or not', async () => {
    const tucked = f.MENU_HTML.replace(f.LOANS_LINK_HTML, `<span style="display:none">${f.LOANS_LINK_HTML}</span>`);
    await open(shell({ menu: tucked }));
    expect(await reason({ stepMs: 400 })).toEqual(unavailable('loans-menu-link-hidden'));
    expect(await menuClicks()).toEqual([SECTION_PATH]);
  });
  test('loans-menu-link-ambiguous: two links on screen lead to the loans and bear its label', async () => {
    await open(shell({ menu: `${f.LOANS_LINK_HTML}${f.MENU_HTML}`, collapsed: false }));
    expect(await reason({ stepMs: 400 })).toEqual(unavailable('loans-menu-link-ambiguous'));
    expect(await menuClicks()).toEqual([SECTION_PATH]);
  });
  test('loans-section-link-missing, -hidden, -ambiguous: the submenu cannot be opened, nothing is clicked', async () => {
    const cases: Array<[string, string]> = [
      ['loans-section-link-missing', without(f.SECTION_LINK_HTML)],
      ['loans-section-link-hidden', f.MENU_HTML.replace(f.SECTION_LINK_HTML, `<i hidden>${f.SECTION_LINK_HTML}</i>`)],
      ['loans-section-link-ambiguous', `${f.SECTION_LINK_HTML}${f.MENU_HTML}`],
    ];
    for (const [code, menu] of cases) {
      await open(shell({ menu }));
      expect(await reason({ stepMs: 300 })).toEqual(unavailable(code));
      expect(await menuClicks()).toEqual([]);
      await page.close();
    }
  });
  test('loans-menu-not-navigated: a click on the loans link that leads nowhere costs one step and no more', async () => {
    await open(shell({ menu: dead(f.LOANS_LINK_HTML) }));
    const started = Date.now();
    expect(await reason({ stepMs: 500 })).toEqual(unavailable('loans-menu-not-navigated'));
    expect(Date.now() - started).toBeLessThan(1500);
    // Clicked once: a click is never repeated.
    expect(await menuClicks()).toEqual([SECTION_PATH, LOANS_PATH]);
    expect(new URL(page.url()).pathname).toBe(SECTION_PATH);
    await page.close();
    // The same for the section link.
    await open(shell({ menu: dead(f.SECTION_LINK_HTML) }));
    expect(await reason({ stepMs: 500 })).toEqual(unavailable('loans-menu-not-navigated'));
    expect(await menuClicks()).toEqual([SECTION_PATH]);
  });
  test('loans-menu-not-navigated: the whole read stays inside its budget when the click leads nowhere', async () => {
    await open(shell({ menu: dead(f.LOANS_LINK_HTML) }));
    const started = Date.now();
    // The step is longer than the whole budget: the budget ends it.
    expect(await reason({ budgetMs: 600, stepMs: 5000 })).toEqual(unavailable('budget-exhausted'));
    expect(Date.now() - started).toBeLessThan(2000);
  });
  test('a link that opens another tab, or leads to another origin, is never the loans link', async () => {
    const elsewhere = [
      f.LOANS_LINK_HTML.replace('<a ', '<a target="_blank" '),
      f.LOANS_LINK_HTML.replace(`href="${LOANS_PATH}"`, `href="https://other.example.invalid${LOANS_PATH}"`),
    ];
    for (const link of elsewhere) {
      await open(shell({ menu: f.MENU_HTML.replace(f.LOANS_LINK_HTML, link) }));
      expect(await read({ stepMs: 300 })).toEqual(unavailable('loans-menu-link-missing'));
      expect(await menuClicks()).toEqual([SECTION_PATH]);
      await page.close();
    }
  });
  test('nothing in the menu is clicked once the time is up', async () => {
    await open();
    // The time runs out at the look for the outage notice, right before the first click.
    let looks = 0;
    const result = await withClock(jump =>
      readMizrahiLoans(
        seamed({
          frames: () => {
            looks += 1;
            if (looks === 1) jump();
          },
        }),
        timing,
      ),
    );
    expect(result).toEqual(unavailable('budget-exhausted'));
    expect(await menuClicks()).toEqual([]);
  });
  test('loans-menu-click-failed: the call that clicks fails, and is not tried again', async () => {
    await open();
    let clicks = 0;
    const result = await readMizrahiLoans(
      seamed({
        menu: argument => {
          if (!(argument as { click: boolean }).click) return undefined;
          clicks += 1;
          return 'fail';
        },
      }),
      timing,
    );
    expect(result).toEqual(unavailable('loans-menu-click-failed'));
    expect(clicks).toBe(1);
  });
  test('the reader never loads a page itself and never listens to the page', async () => {
    await open();
    const touched = new Set<string>();
    const listened: unknown[] = [];
    const watched = seamed({
      other: key => void touched.add(key),
      listen: (action, type) => void listened.push(`${action} ${String(type)}`),
    });
    expect(schedules(await readMizrahiLoans(watched, timing))).toEqual(['reported', 'reported']);
    expect([...touched].filter(key => ['goto', 'reload', 'goBack', 'goForward', 'setContent'].includes(key))).toEqual(
      [],
    );
    expect(listened).toEqual([]);
    expect(requestsFor(LOANS_PATH)).toHaveLength(0);
  });
  test('loans-frame-missing: the page loads without the loans document', async () => {
    await open({ middle: () => '<!doctype html><title></title><p>empty</p>' });
    expect(await reason()).toEqual(unavailable('loans-frame-missing'));
  });
  test('loans-frame-foreign-origin: the loans document is not served by the bank application', async () => {
    const inline = `<!doctype html><title></title><iframe id="contentFrame"></iframe>
<script>document.querySelector('iframe').srcdoc = ${JSON.stringify(f.loansHtml())};</script>`;
    await open({ middle: () => inline });
    expect(await reason()).toEqual(unavailable('loans-frame-foreign-origin'));
  });
  test('two-frames-matched: two frames hold a loans document', async () => {
    // Two frames around the loans page, side by side, each with the page in it.
    await open(shell({ loans: [f.LEGACY_FRAME.repeat(2)] }));
    expect(await reason()).toEqual(unavailable('two-frames-matched'));
    await page.close();
    // Two loans pages side by side in one frame around them.
    const twice = f.PORTAL_MIDDLE_HTML.replace(
      '</body>',
      '<iframe src="/Online/Loan/P060.aspx?copy=2"></iframe></body>',
    );
    await open({ middle: () => twice });
    expect(await reason()).toEqual(unavailable('two-frames-matched'));
  });
  test('loans-document-not-ready: the loans document never finishes loading', async () => {
    await open({
      loans: () => f.loansHtml({ extra: '<img src="/slow.png">' }),
      other: path => (path === '/slow.png' ? HANG : null),
    });
    expect(await reason({ stepMs: 600 })).toEqual(unavailable('loans-document-not-ready'));
  });
  test('a reason from the document itself comes through unchanged', async () => {
    await open({ loans: () => f.loansHtml({ total: '₪ 43,735.01' }) });
    expect(await reason()).toEqual(unavailable('loans-total-mismatch'));
    await page.close();
    await open({ loans: () => f.loansHtml({ title: 'אחר' }) });
    expect(await reason()).toEqual(unavailable('loans-title-mismatch'));
    expect(requestsFor(SCHEDULE_PATH)).toHaveLength(0);
    await page.close();
    // The sibling page of foreign-currency loans, on the same grid, is never the shekel list.
    await open({ loans: () => f.loansHtml({ title: FX_TITLE, heading: FX_TITLE }) });
    expect(await reason()).toEqual(unavailable('loans-title-mismatch'));
    await page.close();
    await open({ loans: () => f.loansHtml({ heading: FX_TITLE }) });
    expect(await reason()).toEqual(unavailable('loans-heading-mismatch'));
  });
  test('budget-exhausted: the time is up before anything was asked for, and nothing is requested', async () => {
    await open();
    const before = site.requests.length;
    // The time runs out as the reader takes its first look at where the session is.
    const result = await withClock(jump => readMizrahiLoans(seamed({ url: jump }), timing));
    expect(result).toEqual(unavailable('budget-exhausted'));
    expect(site.requests).toHaveLength(before);
  });
  test('budget-exhausted: a page whose calls never return costs the budget and no more', async () => {
    const never = () => new Promise(() => undefined);
    const stuck = {
      url: () => `${FIXTURE_ORIGIN}${DEPOSITS_PATH}`,
      frames: () => [{ url: () => `${FIXTURE_ORIGIN}${DEPOSITS_PATH}`, evaluate: never }],
      mainFrame: () => ({ evaluate: never }),
    } as unknown as Page;
    const started = Date.now();
    const result = await readMizrahiLoans(stuck, { ...timing, budgetMs: 200 });
    expect(result).toEqual(unavailable('budget-exhausted'));
    expect(Date.now() - started).toBeLessThan(5000);
  });
  test('without options the only origin read is the bank application, and a stand-in page is never navigated', async () => {
    const visited: string[] = [];
    const at = (url: string) =>
      ({
        url: () => url,
        goto: (to: string) => visited.push(to),
        frames: () => [],
        mainFrame: () => ({ evaluate: (_: unknown, argument: unknown) => visited.push(JSON.stringify(argument)) }),
      }) as unknown as Page;
    expect(await readMizrahiLoans(at('https://www.mizrahi-tefahot.co.il/login/index.html'))).toEqual(
      unavailable('loans-origin-unexpected'),
    );
    expect(await readMizrahiLoans(at('https://mto.mizrahi-tefahot.co.il.example.invalid/OnlineApp/'))).toEqual(
      unavailable('loans-origin-unexpected'),
    );
    // On the bank application the reader goes on, here only as far as its first check of the time.
    const onBank = await withClock(jump => {
      const bank = at('https://mto.mizrahi-tefahot.co.il/OnlineApp/');
      const url = bank.url.bind(bank);
      bank.url = () => {
        jump();
        return url();
      };
      return readMizrahiLoans(bank);
    });
    expect(onBank).toEqual(unavailable('budget-exhausted'));
    expect(visited).toEqual([]);
  });
  test('read-failed: an unexpected error never escapes', async () => {
    const broken = {
      url: () => {
        throw new Error('detached');
      },
    } as unknown as Page;
    expect(await readMizrahiLoans(broken, timing)).toEqual(unavailable('read-failed'));
  });
});

describe('a redirect is named, and where it landed is logged without its query or fragment', () => {
  withBrowser();
  const SECRET = 'session=invented-secret-0001';
  const FRAGMENT = 'invented-fragment';
  const LOGOUT = '/especially-for-you/';
  const logoutPage = (path: string) =>
    path === LOGOUT ? '<!doctype html><title>bye</title><p>יציאה מהחשבון בהצלחה</p>' : null;
  // The log lines that say where the session landed.
  const landings = (lines: string[]) => lines.filter(line => line.includes('loans navigation landed on'));
  test('the loans click leaves the application for a page of its own: redirected at once, the path alone logged', async () => {
    const leave = `if (path === '${LOANS_PATH}') location.replace('${LOGOUT}?${SECRET}#${FRAGMENT}');`;
    await open({ ...shell({ after: leave }), other: logoutPage });
    const started = Date.now();
    const { result, lines } = await logged(() => read({ stepMs: 4000 }));
    expect(result).toEqual(unavailable('loans-navigation-redirected'));
    // Not at the end of the step: as soon as the session has settled elsewhere.
    expect(Date.now() - started).toBeLessThan(2000);
    expect(landings(lines)).toHaveLength(1);
    expect(landings(lines)[0]).toContain(`loans navigation landed on ${FIXTURE_ORIGIN}${LOGOUT}`);
    const all = lines.join('\n');
    expect(all).not.toContain('invented-secret');
    expect(all).not.toContain(FRAGMENT);
    expect(all).not.toContain('יציאה');
    expect(landings(lines)[0]).not.toMatch(/[?#]/);
  });
  test('the application routes the click elsewhere in itself, with a query and a fragment: redirected, path alone logged', async () => {
    const reroute = `if (path === '${LOANS_PATH}') history.replaceState(null, '', '/OnlineApp/home?${SECRET}#${FRAGMENT}');`;
    await open(shell({ after: reroute }));
    const { result, lines } = await logged(() => read());
    expect(result).toEqual(unavailable('loans-navigation-redirected'));
    expect(landings(lines)).toEqual([expect.stringContaining(`landed on ${FIXTURE_ORIGIN}/OnlineApp/home`)]);
    expect(lines.join('\n')).not.toMatch(/invented-secret|invented-fragment/);
  });
  test('the session leaves the loans route while the list is looked for: redirected at once', async () => {
    const later = `if (path === '${LOANS_PATH}') setTimeout(function () { location.replace('about:blank#${FRAGMENT}'); }, 150);`;
    // The route holds no list, only a frame that never loads, so the list is still looked for.
    await open({
      ...shell({ after: later, loans: ['<iframe src="/slow-frame"></iframe>'] }),
      other: path => (path === '/slow-frame' ? HANG : null),
    });
    const started = Date.now();
    const { result, lines } = await logged(() => read({ stepMs: 4000 }));
    expect(result).toEqual(unavailable('loans-navigation-redirected'));
    expect(Date.now() - started).toBeLessThan(2000);
    // Not a web address: its scheme alone.
    expect(landings(lines)).toEqual([expect.stringContaining('landed on about:')]);
    expect(lines.join('\n')).not.toContain(FRAGMENT);
  });
  test('the loans page for the next loan lands elsewhere: that schedule is unavailable, the rest stands', async () => {
    const second = `if (path === '${LOANS_PATH}' && visits === 2) location.replace('${LOGOUT}?${SECRET}');`;
    await open({ ...shell({ after: second }), other: logoutPage });
    const { result, lines } = await logged(() => read());
    expect(schedules(result)).toEqual(['reported', 'schedule-loans-page-unavailable']);
    expect(landings(lines)).toEqual([expect.stringContaining(`landed on ${FIXTURE_ORIGIN}${LOGOUT}`)]);
    expect(lines.join('\n')).not.toContain('invented-secret');
  });
  test('the address logged for a landing keeps the origin and the path, and nothing else', () => {
    expect(mizrahiLandedAddress('https://bank.example.invalid/a/b/?x=1&y=2#frag')).toBe(
      'https://bank.example.invalid/a/b/',
    );
    expect(mizrahiLandedAddress('https://user:pw@bank.example.invalid:8443/p?q#h')).toBe(
      'https://bank.example.invalid:8443/p',
    );
    expect(mizrahiLandedAddress('about:blank#frag')).toBe('about:');
    expect(mizrahiLandedAddress('data:text/html,invented-secret')).toBe('data:');
    expect(mizrahiLandedAddress('chrome-error://chromewebdata/')).toBe('chrome-error:');
    expect(mizrahiLandedAddress('not an address')).toBe('unreadable');
    // A path segment with a digit in it may name a session or an account.
    expect(mizrahiLandedAddress('https://bank.example.invalid/acct/123456/view/s9x/')).toBe(
      'https://bank.example.invalid/acct/:id/view/:id/',
    );
    // The application's own routes that the reader knows are logged as they are.
    for (const known of [LOANS_PATH, LEAVE_PATH, SECTION_PATH])
      expect(mizrahiLandedAddress(`${FIXTURE_ORIGIN}${known}?s=1#h`)).toBe(`${FIXTURE_ORIGIN}${known}`);
    // Any other segment with a digit is not, a look-alike of a known one included.
    expect(mizrahiLandedAddress(`${FIXTURE_ORIGIN}/OnlineApp/mashkanta/legacy/legacy-Loan-P999`)).toBe(
      `${FIXTURE_ORIGIN}/OnlineApp/mashkanta/legacy/:id`,
    );
    expect(mizrahiLandedAddress(`${FIXTURE_ORIGIN}/OnlineApp/legacy-Loan-P060x/7`)).toBe(
      `${FIXTURE_ORIGIN}/OnlineApp/:id/:id`,
    );
  });
  test('a landing on a path with an id in it is logged without the id', async () => {
    const leave = `if (path === '${LOANS_PATH}') history.replaceState(null, '', '/OnlineApp/account/40400404/home');`;
    await open(shell({ after: leave }));
    const { result, lines } = await logged(() => read());
    expect(result).toEqual(unavailable('loans-navigation-redirected'));
    expect(lines.join('\n')).toContain(`landed on ${FIXTURE_ORIGIN}/OnlineApp/account/:id/home`);
    expect(lines.join('\n')).not.toContain('40400404');
  });
});

describe('the bank says its site is unavailable', () => {
  withBrowser();
  const BANNER = 'לתשומת ליבך, האתר אינו זמין כעת. אנו פועלים על מנת להחזירו לפעילות תקינה בהקדם';
  const withBanner = `<!doctype html><html><head><meta charset="utf-8"><title></title></head><body>
<div class="notice">${BANNER}</div></body></html>`;
  test('loans-site-unavailable: the notice in the legacy frame, where the loans would be', async () => {
    await open({ middle: () => withBanner });
    const started = Date.now();
    expect(await read({ stepMs: 4000 })).toEqual(unavailable('loans-site-unavailable'));
    // Said at once, not after the step.
    expect(Date.now() - started).toBeLessThan(2000);
    expect(requestsFor('/Online/Loan/P060.aspx')).toHaveLength(0);
  });
  test('loans-site-unavailable: the notice on the page, and the loans link leads nowhere', async () => {
    const routes = { [SECTION_PATH]: `<p>${BANNER}</p>` };
    await open(shell({ menu: dead(f.LOANS_LINK_HTML), routes }));
    expect(await read({ stepMs: 4000 })).toEqual(unavailable('loans-site-unavailable'));
    // Seen before the loans link was clicked.
    expect(await menuClicks()).toEqual([SECTION_PATH]);
  });
  test('loans-site-unavailable: the notice beside a list that would read whole', async () => {
    await open(shell({ loans: [`${f.LEGACY_FRAME}<p>${BANNER.replace(/ /g, '\u00a0')}</p>`] }));
    expect(await read()).toEqual(unavailable('loans-site-unavailable'));
  });
  test('the notice where it is not shown, or in a frame whose address is not on the bank application, is not the bank saying so', async () => {
    // Not displayed, folded to no height, fully transparent, and in an inline
    // srcdoc frame, whose address is about:srcdoc.
    const unseen = [
      `<p style="display:none">${BANNER}</p>`,
      `<div style="height:0;overflow:hidden"><p>${BANNER}</p></div>`,
      `<p style="opacity:0">${BANNER}</p>`,
      `<iframe srcdoc="<p>${BANNER}</p>"></iframe>`,
    ];
    await open(shell({ loans: [`${f.LEGACY_FRAME}${unseen.join('')}`] }));
    expect(schedules(await read())).toEqual(['reported', 'reported']);
  });
  test('the notice folded or transparent is not counted, the same notice shown is', async () => {
    for (const [style, expected] of [
      ['height:0;overflow:hidden', 'reported'],
      ['opacity:0', 'reported'],
      ['', 'loans-site-unavailable'],
    ]) {
      await open(shell({ loans: [`${f.LEGACY_FRAME}<div style="${style}"><p>${BANNER}</p></div>`] }));
      expect(schedules(await read())[0]).toBe(expected);
      await page.close();
    }
  });
  test('loans-site-unavailable: the notice appears after the loans link was clicked, and the route stays', async () => {
    // Said as soon as it shows, not after the step as a click that led nowhere.
    const notice = `<script>document.addEventListener('click', function (e) {
      if (e.target.closest && e.target.closest('a[href="${LOANS_PATH}"]'))
        document.body.insertAdjacentHTML('beforeend', '<p>${BANNER}</p>');
    }, true);</script>`;
    await open(shell({ menu: dead(f.LOANS_LINK_HTML), extra: notice }));
    const started = Date.now();
    expect(await read({ stepMs: 4000 })).toEqual(unavailable('loans-site-unavailable'));
    expect(Date.now() - started).toBeLessThan(2000);
    expect(await menuClicks()).toEqual([SECTION_PATH, LOANS_PATH]);
  });
  test('the notice when the next loan comes back: that schedule is unavailable, the rest stands', async () => {
    await open({ middle: visit => (visit === 1 ? f.PORTAL_MIDDLE_HTML : withBanner) });
    expect(schedules(await read())).toEqual(['reported', 'schedule-loans-page-unavailable']);
  });
});

describe('one schedule is unavailable, the list and the other schedule are not', () => {
  withBrowser();
  const onlyFor = (loan: string, open: string) =>
    `if (number !== '${loan}') { ${f.OPEN_SCHEDULE_POPUP} return; } ${open}`;
  const forA = async (overrides: Partial<Routes>, options: Partial<MizrahiLoansOptions> = {}) => {
    await open(overrides);
    const result = await read(options);
    expect(result.status).toBe('reported');
    if (result.status === 'reported')
      expect(result.loans.map(loan => loan.revaluedBalance)).toEqual([41234.56, 2500.44]);
    const [first, second] = schedules(result);
    expect(second).toBe('reported');
    if (result.status === 'reported') expect(result.loans[0].schedule).not.toHaveProperty('payments');
    return first;
  };
  test('schedule-popup-missing: the click opens nothing', async () => {
    expect(await forA(shell({ open: onlyFor(A, '') }))).toBe('schedule-popup-missing');
  });
  test('schedule-popup-loan-mismatch: the popup is another loan', async () => {
    const open = f.OPEN_SCHEDULE_POPUP.replace("' + number", `${B}'`);
    expect(await forA(shell({ open: onlyFor(A, open) }))).toBe('schedule-popup-loan-mismatch');
  });
  test('schedule-popup-url-unexpected: the popup is some other document', async () => {
    const open = f.OPEN_SCHEDULE_POPUP.replace('P512.aspx', 'P513.aspx');
    expect(
      await forA({
        ...shell({ open: onlyFor(A, open) }),
        other: path => (path === '/Online/Loan/P513.aspx' ? f.scheduleHtml() : null),
      }),
    ).toBe('schedule-popup-url-unexpected');
  });
  test('two-frames-matched: the click opens two popups', async () => {
    const twice = `${f.OPEN_SCHEDULE_POPUP} (function () { ${f.OPEN_SCHEDULE_POPUP} })();`;
    expect(await forA(shell({ open: onlyFor(A, twice) }))).toBe('two-frames-matched');
  });
  test('schedule-popup-misplaced: the popup is not a frame of the top document', async () => {
    const inside = `<a href="#" onclick="var p = document.createElement('iframe'); p.name = 'sharedPopup'; p.src = '${SCHEDULE_PATH}?misHalvaa=${A}'; document.body.appendChild(p); return false;">לוח סילוקין</a>`;
    expect(
      await forA({
        loans: () => f.loansHtml({ rows: [f.loanCells({ ...f.LOAN_A, link: inside }), f.loanCells(f.LOAN_B)] }),
      }),
    ).toBe('schedule-popup-misplaced');
  });
  test('schedule-popup-preexisting: a popup is already open before anything is clicked', async () => {
    const stale = `<iframe name="sharedPopup" src="${SCHEDULE_PATH}?misHalvaa=${A}"></iframe>`;
    expect(await forA(shell({ loans: [`${f.LEGACY_FRAME}${stale}`, f.LEGACY_FRAME] }))).toBe(
      'schedule-popup-preexisting',
    );
  });
  test('schedule-document-not-ready: the schedule never finishes loading', async () => {
    expect(
      await forA(
        {
          schedule: loan => (loan === A ? f.scheduleHtml({ extra: '<img src="/slow.png">' }) : f.scheduleHtml()),
          other: path => (path === '/slow.png' ? HANG : null),
        },
        { stepMs: 600 },
      ),
    ).toBe('schedule-document-not-ready');
  });
  test('schedule-paging-failed: the pager does not bring the next page', async () => {
    expect(await forA({ schedule: loan => (loan === A ? f.scheduleHtml(pageOne) : f.scheduleHtml()) })).toBe(
      'schedule-paging-failed',
    );
  });
  test('schedule-paging-failed: the pager brings a page that does not follow', async () => {
    const skipping = f.scheduleHtml({
      ...pageOne,
      extra: f.swappingPagerScript([rowsOne, f.SCHEDULE_A.slice(51).map(f.paymentCells)]),
    });
    expect(await forA({ schedule: loan => (loan === A ? skipping : f.scheduleHtml()) })).toBe('schedule-paging-failed');
  });
  test('schedule-too-many-pages', async () => {
    const long = f.payments(13, 100000, 100, 1, 27);
    const pages = long.map(p => [f.paymentCells(p)]);
    const totals = { principal: '13,000.00', interest: '91.00', payments: '13,091.00' };
    const html = f.scheduleHtml({ rows: pages[0], totals, pager: true, extra: f.swappingPagerScript(pages) });
    expect(await forA({ schedule: loan => (loan === A ? html : f.scheduleHtml()) })).toBe('schedule-too-many-pages');
  });
  test('a reason from the schedule document itself comes through unchanged', async () => {
    const wrong = f.scheduleHtml({ ...pageOne, totals: { ...f.SCHEDULE_A_TOTALS, interest: '9,607.51' } });
    expect(
      await forA({
        schedule: loan =>
          loan === A
            ? wrong.replace('</body>', `${f.swappingPagerScript([rowsOne, rowsTwo])}</body>`)
            : f.scheduleHtml(),
      }),
    ).toBe('schedule-interest-total-mismatch');
    await page.close();
    expect(await forA({ schedule: loan => (loan === A ? f.scheduleHtml({ title: 'אחר' }) : f.scheduleHtml()) })).toBe(
      'schedule-title-mismatch',
    );
  });
});

describe('a schedule is whole or it is unavailable', () => {
  withBrowser();
  const forA = async (schedule: Routes['schedule']) => {
    await open({ schedule: (loan, method) => (loan === A ? schedule(loan, method) : f.scheduleHtml()) });
    const result = await read();
    if (result.status !== 'reported') throw new Error('unavailable');
    expect(result.loans[1].schedule.status).toBe('reported');
    expect(result.loans[0].schedule.status).toBe('unavailable');
    expect(result.loans[0].schedule).not.toHaveProperty('payments');
    return schedules(result)[0];
  };
  // Page 1 of 60 payments, and page 2, each stating its own three sums.
  const ownOne = { ...pageOne, totals: ownTotals(f.SCHEDULE_A.slice(0, 50)) };
  const ownTwo = { ...pageTwo, totals: ownTotals(f.SCHEDULE_A.slice(50)) };
  test('totals stated per page: the first page is never reported as the schedule', async () => {
    // The grid swaps its rows in place and the stated totals stay those of page 1.
    const swapping = f.scheduleHtml({ ...ownOne, extra: f.swappingPagerScript([rowsOne, rowsTwo]) });
    expect(await forA(() => swapping)).toBe('schedule-principal-total-mismatch');
    await page.close();
    // The document reloads for page 2 and states that page's own sums.
    let posts = 0;
    expect(
      await forA((_, method) => {
        if (method === 'POST') posts += 1;
        return f.scheduleHtml(posts ? ownTwo : { ...ownOne, next: 'type="submit"' });
      }),
    ).toBe('schedule-totals-changed');
    expect(posts).toBe(1);
    await page.close();
    // The first page with nothing that says it continues.
    expect(await forA(() => f.scheduleHtml({ ...ownOne, pager: false }))).toBe('schedule-last-balance-not-zero');
    await page.close();
    // The first page with a pager that leads nowhere.
    expect(await forA(() => f.scheduleHtml(ownOne))).toBe('schedule-paging-failed');
  });
  test('the "next" still offered on the last page is not clicked once the balance is zero', async () => {
    let posts = 0;
    await open({
      schedule: (loan, method) => {
        if (loan !== A) return f.scheduleHtml();
        if (method === 'POST') posts += 1;
        return f.scheduleHtml(posts ? { ...pageTwo, next: 'type="submit"' } : { ...pageOne, next: 'type="submit"' });
      },
    });
    expect(schedules(await read())).toEqual(['reported', 'reported']);
    expect(posts).toBe(1);
  });

  const [one, two, three] = f.SCHEDULE_B;
  const first = (overrides: Partial<f.FixturePayment>): Partial<f.SchedulePage> => ({
    rows: [{ ...one, ...overrides }, two, three].map(f.paymentCells),
  });
  const totals = (overrides: Partial<f.SchedulePage['totals']>): Partial<f.SchedulePage> => ({
    totals: { ...f.SCHEDULE_B_TOTALS, ...overrides },
  });
  const documents: Array<[string, Partial<f.SchedulePage>]> = [
    ['schedule-title-mismatch', { title: 'פירוט הלוואה' }],
    ['schedule-grid-missing', { table: false }],
    ['schedule-headers-mismatch', { headers: f.SCHEDULE_HEADERS.slice(1) }],
    ['schedule-unknown-row', { bodyExtra: '<tr class="rgFooter"><td>1</td><td>2</td></tr>' }],
    ['schedule-no-rows', { rows: [] }],
    ['schedule-row-shape-mismatch', { rows: [f.paymentCells(one).slice(0, 5)] }],
    ['schedule-row-number-invalid', first({ number: 'א' })],
    ['schedule-numbering-gap', first({ number: '2' })],
    ['schedule-row-date-invalid', first({ date: '15/10/2026' })],
    ['schedule-dates-not-increasing', first({ date: '15/12/26' })],
    ['schedule-row-amount-invalid', first({ balance: '' })],
    ['schedule-row-sum-mismatch', first({ total: '1,030.01' })],
    ['schedule-balance-increasing', first({ balance: '999.99' })],
    ['schedule-row-after-zero-balance', { rows: [one, { ...two, balance: '0.00' }, three].map(f.paymentCells) }],
    ['schedule-totals-invalid', totals({ interest: null })],
    ['schedule-last-balance-not-zero', { rows: [one, two, { ...three, balance: '777.77' }].map(f.paymentCells) }],
    ['schedule-principal-total-mismatch', totals({ principal: '3,000.01' })],
    ['schedule-interest-total-mismatch', totals({ interest: '60.01' })],
    ['schedule-payments-total-mismatch', totals({ payments: '3,059.99' })],
  ];
  test.each(documents)('%s comes through the reader', async (reason, schedule) => {
    expect(await forA(() => f.scheduleHtml(schedule))).toBe(reason);
  });
});

describe('a zero balance ends the schedule only when no page can follow', () => {
  withBrowser();
  // Loan A's first schedule, or its reason. Loan B's schedule is always whole.
  const readA = async (schedule: Routes['schedule']) => {
    await open({ schedule: (loan, method) => (loan === A ? schedule(loan, method) : f.scheduleHtml()) });
    const result = await read();
    if (result.status !== 'reported') throw new Error('unavailable');
    expect(result.loans[1].schedule.status).toBe('reported');
    const first = result.loans[0].schedule;
    if (first.status === 'unavailable') expect(first).not.toHaveProperty('payments');
    return first;
  };
  const verdict = (schedule: Awaited<ReturnType<typeof readA>>) =>
    schedule.status === 'reported' ? `reported ${schedule.payments.length}` : schedule.reason;
  const swapping = (pages: string[][][], totals: f.SchedulePage['totals']) =>
    f.scheduleHtml({ rows: pages[0], totals, pager: true, extra: f.swappingPagerScript(pages) });
  // Loan A's 60 payments with the balance column read as zero from row 50, the
  // last row of the first page. Ten more payments follow on page 2.
  const zeroed = f.SCHEDULE_A.map((p, i) => (i < 49 ? p : { ...p, balance: '0.00' }));
  const zeroOne = zeroed.slice(0, 50).map(f.paymentCells);
  const zeroTwo = zeroed.slice(50).map(f.paymentCells);
  const perPage = ownTotals(zeroed.slice(0, 50));

  test('page 1 ends at zero and page 2 has more rows, with totals stated per page: refused', async () => {
    const html = swapping([zeroOne, zeroTwo], perPage);
    expect(verdict(await readA(() => html))).toBe('schedule-row-after-zero-balance');
  });
  test('page 1 ends at zero and page 2 has more rows, with totals of the whole schedule: refused', async () => {
    const html = swapping([zeroOne, zeroTwo], f.SCHEDULE_A_TOTALS);
    expect(verdict(await readA(() => html))).toBe('schedule-row-after-zero-balance');
  });
  test('page 2 holds a payment of interest alone after the zero: refused', async () => {
    const interestOnly = { ...f.SCHEDULE_A[50], principal: '0.00', total: '52.50', balance: '0.00' };
    const html = swapping([zeroOne, [f.paymentCells(interestOnly)]], perPage);
    expect(verdict(await readA(() => html))).toBe('schedule-row-after-zero-balance');
  });
  test('one page that ends at zero with no next page offered is reported as before', async () => {
    const schedule = await readA(() => f.scheduleHtml());
    expect(schedule).toMatchObject({
      status: 'reported',
      totalPrincipal: 3000,
      totalInterest: 60,
      totalPayments: 3060,
    });
    expect(verdict(schedule)).toBe('reported 3');
    await page.close();
    // A pager whose "next" is disabled offers no next page either.
    const disabled = f.scheduleHtml({ pager: true, next: 'type="button" disabled' });
    expect(verdict(await readA(() => disabled))).toBe('reported 3');
  });
  // A pager that posts the document for its next page, so every click counts.
  const posting = (pages: Array<Partial<f.SchedulePage>>) => {
    const counter = { posts: 0 };
    const serve = (_: string, method: string) => {
      if (method === 'POST') counter.posts += 1;
      return f.scheduleHtml({ next: 'type="submit"', ...pages[Math.min(counter.posts, pages.length - 1)] });
    };
    return { counter, serve };
  };
  test('one short page of 3 rows that ends at zero, its "next" enabled, is reported without a click', async () => {
    const { counter, serve } = posting([{ pager: true }]);
    const started = Date.now();
    expect(verdict(await readA(serve))).toBe('reported 3');
    expect(counter.posts).toBe(0);
    // Asking for a page that does not come would cost a whole step.
    expect(Date.now() - started).toBeLessThan(timing.stepMs ?? 0);
  });
  test('two pages that end at zero on a shorter page 2, its "next" still enabled, are reported', async () => {
    const { counter, serve } = posting([pageOne, pageTwo]);
    const started = Date.now();
    expect(verdict(await readA(serve))).toBe('reported 60');
    // One click to reach page 2, none after it.
    expect(counter.posts).toBe(1);
    expect(Date.now() - started).toBeLessThan(timing.stepMs ?? 0);
    await page.close();
    // The same with a grid that swaps its rows in place.
    expect(verdict(await readA(() => swappingA))).toBe('reported 60');
  });
  test('one full page of exactly 50 rows that ends at zero, its "next" bringing nothing: schedule-paging-failed', async () => {
    // A whole schedule of 50 payments cannot be told from the first page of a
    // longer one without asking for the next page, and asking brings nothing.
    const fifty = f.payments(50, 100000, 100, 1, 27);
    const { counter, serve } = posting([{ rows: fifty.map(f.paymentCells), totals: ownTotals(fifty), pager: true }]);
    expect(verdict(await readA(serve))).toBe('schedule-paging-failed');
    expect(counter.posts).toBe(1);
  });
  test('page 1 ends at zero and the "next" it offers brings nothing: schedule-paging-failed', async () => {
    const stuck = f.scheduleHtml({ rows: zeroOne, totals: perPage, pager: true });
    expect(verdict(await readA(() => stuck))).toBe('schedule-paging-failed');
    await page.close();
    // The next page comes, and it is empty.
    const empty = swapping([zeroOne, []], perPage);
    expect(verdict(await readA(() => empty))).toBe('schedule-paging-failed');
  });
  test('page 1 ends at zero and the "next" click fails: schedule-paging-failed', async () => {
    await open({ schedule: loan => (loan === A ? swapping([zeroOne, zeroTwo], perPage) : f.scheduleHtml()) });
    const result = await readMizrahiLoans(
      seamed({ evaluate: fn => (fn === clickMizrahiGridNext ? 'fail' : undefined) }),
      timing,
    );
    expect(schedules(result)).toEqual(['schedule-paging-failed', 'reported']);
  });
  test('a full last page that ends at zero, its "next" still offered and bringing nothing, is not reported', async () => {
    // 100 payments on two full pages. Whether a third page follows cannot be
    // told without asking, and asking brings nothing.
    const hundred = f.payments(100, 100000, 100, 1, 27);
    const pages = [hundred.slice(0, 50), hundred.slice(50)].map(rows => rows.map(f.paymentCells));
    expect(verdict(await readA(() => swapping(pages, ownTotals(hundred))))).toBe('schedule-paging-failed');
    await page.close();
    // The same two pages with no next page offered on page 2.
    let posts = 0;
    const reloading = (_: string, method: string) => {
      if (method === 'POST') posts += 1;
      const rows = pages[posts ? 1 : 0];
      const next = posts ? 'type="submit" disabled' : 'type="submit"';
      return f.scheduleHtml({ rows, totals: ownTotals(hundred), pager: true, next });
    };
    expect(verdict(await readA(reloading))).toBe('reported 100');
    expect(posts).toBe(1);
  });
  test('the page cap holds when every page ends full', async () => {
    // Twelve full pages of 50 payments, the last ending at zero: a thirteenth
    // page would have to be asked for, and the cap forbids it.
    const many = f.payments(600, 100000, 1, 1, 0);
    const pages = Array.from({ length: 12 }, (_, i) => many.slice(i * 50, (i + 1) * 50).map(f.paymentCells));
    expect(verdict(await readA(() => swapping(pages, ownTotals(many))))).toBe('schedule-too-many-pages');
  });
});

describe('the time budget holds', () => {
  withBrowser();
  test('a call into the page that never answers costs the budget and no more', async () => {
    await open();
    const started = Date.now();
    // A look is allowed far longer than there is time left: the budget ends it.
    const options = { ...timing, budgetMs: 600, scanMs: 4000 };
    const result = await readMizrahiLoans(seamed({ evaluate: () => 'hang' }), options);
    expect(result).toEqual(unavailable('budget-exhausted'));
    // The backstop, five seconds later, is not what ends this.
    expect(Date.now() - started).toBeLessThan(2500);
  });
  test('a click that never answers costs the budget and no more, and the list stands', async () => {
    await open();
    const started = Date.now();
    const result = await readMizrahiLoans(
      seamed({ evaluate: fn => (fn === clickMizrahiScheduleLink ? 'hang' : undefined) }),
      { ...timing, budgetMs: 1500 },
    );
    expect(schedules(result)).toEqual(['schedule-click-failed', 'budget-exhausted']);
    expect(Date.now() - started).toBeLessThan(3500);
  });
  test('a time that is not a positive finite number is replaced by its default', async () => {
    const defaults = mizrahiLoansOptions();
    expect(defaults).toEqual({
      origin: 'https://mto.mizrahi-tefahot.co.il',
      budgetMs: 60000,
      stepMs: 15000,
      pollMs: 200,
      settleMs: 3000,
      backstopMs: 5000,
      scanMs: 1000,
    });
    const junk = { budgetMs: NaN, stepMs: undefined, pollMs: 0, settleMs: -1, backstopMs: Infinity, origin: '' };
    expect(mizrahiLoansOptions({ ...junk, scanMs: '5' as unknown as number })).toEqual(defaults);
    expect(mizrahiLoansOptions(timing)).toEqual({ ...defaults, ...timing });
    // The read itself: no budget that ends at once, no step that never ends.
    await open();
    const started = Date.now();
    const result = await read({ budgetMs: NaN, stepMs: NaN, backstopMs: undefined });
    expect(schedules(result)).toEqual(['reported', 'reported']);
    await page.close();
    // A read that ends early: the bank's outage notice where the loans would be.
    await open({ middle: () => '<!doctype html><meta charset="utf-8"><p>האתר אינו זמין כעת</p>' });
    expect(await read({ budgetMs: undefined, stepMs: NaN })).toEqual(unavailable('loans-site-unavailable'));
    expect(Date.now() - started).toBeLessThan(4000);
  });
  test('nothing goes on looking at the page behind a result the backstop handed over', async () => {
    // The loans document never comes, so the reader would look for it until its time is up.
    await open({ middle: () => '<!doctype html><title></title>' });
    let looks = 0;
    const counted = seamed({
      frames: () => {
        looks += 1;
      },
    });
    // One poll sleeps past the budget and the backstop, then would look again.
    const result = await readMizrahiLoans(counted, { ...timing, budgetMs: 150, pollMs: 500, backstopMs: 100 });
    expect(result).toEqual(unavailable('budget-exhausted'));
    const atReturn = looks;
    await new Promise(resolve => setTimeout(resolve, 1200));
    expect(looks).toBe(atReturn);
  });
  test('the backstop returns what there is when something sleeps through the budget', async () => {
    await open();
    const started = Date.now();
    // One poll sleeps far past the budget. Only the backstop can come back in time.
    const result = await read({ budgetMs: 150, pollMs: 4000, backstopMs: 200 });
    expect(result).toEqual(unavailable('budget-exhausted'));
    expect(Date.now() - started).toBeLessThan(2000);
  });

  describe('nothing is clicked once the time is up', () => {
    // A clock the test can push past the deadline at a chosen moment.
    let late = 0;
    let clock: jest.SpyInstance;
    beforeEach(() => {
      late = 0;
      const now = Date.now.bind(Date);
      clock = jest.spyOn(Date, 'now').mockImplementation(() => now() + late);
    });
    afterEach(() => clock.mockRestore());
    test('no schedule link, when the time runs out after the list was read', async () => {
      await open();
      const calls: unknown[] = [];
      const result = await readMizrahiLoans(
        seamed({
          evaluate: fn => void calls.push(fn),
          // The look for an open popup comes right before the click.
          frameElement: () => {
            late = 3600000;
          },
        }),
        timing,
      );
      expect(schedules(result)).toEqual(['budget-exhausted', 'budget-exhausted']);
      expect(calls).not.toContain(clickMizrahiScheduleLink);
      expect(requestsFor(SCHEDULE_PATH)).toHaveLength(0);
    });
    test('no pager, when the time runs out after a page was read', async () => {
      await open();
      const calls: unknown[] = [];
      const result = await readMizrahiLoans(
        seamed({
          evaluate: (fn, argument) => {
            calls.push(fn);
            if (argument !== MIZRAHI_SCHEDULE_SPEC) return undefined;
            return answer => {
              if ((answer as RawGridDocument).readyState === 'complete') late = 3600000;
            };
          },
        }),
        timing,
      );
      expect(schedules(result)).toEqual(['budget-exhausted', 'budget-exhausted']);
      expect(calls).toContain(clickMizrahiScheduleLink);
      expect(calls).not.toContain(clickMizrahiGridNext);
    });
  });
});

describe('a call into the page fails', () => {
  withBrowser();
  test('read-failed: an unexpected error in one schedule stays with the schedules, the list stands', async () => {
    await open();
    let clicked = false;
    const result = await readMizrahiLoans(
      seamed({
        evaluate: fn => {
          if (fn === clickMizrahiScheduleLink) clicked = true;
          return undefined;
        },
        frames: () => {
          if (clicked) throw new Error('closed');
        },
      }),
      timing,
    );
    expect(result.status === 'reported' && result.loans.map(loan => loan.loanNumber)).toEqual([A, B]);
    expect(schedules(result)).toEqual(['read-failed', 'read-failed']);
  });
  test('schedule-click-failed: the list stands, no schedule is guessed', async () => {
    await open();
    const result = await readMizrahiLoans(
      seamed({ evaluate: fn => (fn === clickMizrahiScheduleLink ? 'fail' : undefined) }),
      timing,
    );
    expect(schedules(result)).toEqual(['schedule-click-failed', 'schedule-click-failed']);
    expect(requestsFor(SCHEDULE_PATH)).toHaveLength(0);
  });
  test('schedule-popup-unreadable: the popup opens and cannot be read', async () => {
    await open();
    const result = await readMizrahiLoans(
      seamed({ evaluate: (_, argument) => (argument === MIZRAHI_SCHEDULE_SPEC ? 'fail' : undefined) }),
      { ...timing, stepMs: 400 },
    );
    expect(schedules(result)).toEqual(['schedule-popup-unreadable', 'schedule-popup-unreadable']);
    expect(requestsFor(SCHEDULE_PATH)).toHaveLength(2);
  });
});

describe('a later schedule is unavailable', () => {
  withBrowser();
  test('schedule-link-missing: the row has no schedule link, and nothing is clicked for it', async () => {
    await open({
      loans: () =>
        f.loansHtml({ rows: [f.loanCells(f.LOAN_A), f.loanCells({ ...f.LOAN_B, link: '<a href="#">פרטים</a>' })] }),
    });
    expect(schedules(await read())).toEqual(['reported', 'schedule-link-missing']);
    expect(requestsFor(MIDDLE_PATH)).toHaveLength(1);
  });
  test('schedule-loans-page-unavailable: the loans page does not come back for the next loan', async () => {
    await open({ middle: visit => (visit === 1 ? f.PORTAL_MIDDLE_HTML : { status: 500, body: 'error' }) });
    expect(schedules(await read())).toEqual(['reported', 'schedule-loans-page-unavailable']);
  });
  test('schedule-loan-row-missing: the loan is gone from the reloaded list', async () => {
    await open({
      loans: visit =>
        visit === 1 ? f.loansHtml() : f.loansHtml({ rows: [f.loanCells(f.LOAN_A)], total: '₪ 41,234.56' }),
    });
    expect(schedules(await read())).toEqual(['reported', 'schedule-loan-row-missing']);
  });
  test('budget-exhausted: the list is kept, the schedules there was no time for are not guessed', async () => {
    await open({ schedule: () => HANG });
    const result = await read({ budgetMs: 1200, stepMs: 5000 });
    expect(schedules(result)).toEqual(['budget-exhausted', 'budget-exhausted']);
    expect(result.status === 'reported' && result.loans.map(loan => loan.loanNumber)).toEqual([A, B]);
  });
});
