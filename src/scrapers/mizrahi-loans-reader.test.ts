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
  MIZRAHI_SCHEDULE_SPEC,
  type RawGridDocument,
  clickMizrahiGridNext,
  clickMizrahiScheduleLink,
  parseMizrahiAgorot,
} from './mizrahi-loans';
import { type MizrahiLoansOptions, mizrahiLoansOptions, readMizrahiLoans } from './mizrahi-loans-reader';

// The navigation, against a synthetic copy of the portal's frames that the test
// serves itself. The browser cannot reach any host and every value is invented.
const LOANS_PATH = '/OnlineApp/mashkanta/legacy/legacy-Loan-P060';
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
  // `visit` counts the requests for the same address, from 1.
  top: (visit: number) => FixtureResponse;
  middle: () => FixtureResponse;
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
  top: () => f.portalTopHtml(),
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
    if (url.pathname === '/start') return '<!doctype html><title>start</title>';
    if (url.pathname === LOANS_PATH) return routes.top(visit);
    if (url.pathname === '/OnlineApp/ngOnline/index.html') return routes.middle();
    if (url.pathname === '/Online/Loan/P060.aspx') return routes.loans(visit);
    if (url.pathname === SCHEDULE_PATH) return routes.schedule(url.searchParams.get('misHalvaa') ?? '', method);
    return routes.other(url.pathname);
  });
  await page.goto(`${FIXTURE_ORIGIN}/start`);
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
    key === 'on' || key === 'off'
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
  test('two loans, one with a two-page schedule, each from a freshly loaded page', async () => {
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
    // One load for the list and the first loan, one more for the second loan.
    expect(requestsFor(LOANS_PATH)).toHaveLength(2);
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
  test('a frame beside the loans that never loads costs nothing: the page is not waited for as a whole', async () => {
    await open({
      top: () => f.portalTopHtml({ extra: '<iframe src="/slow-frame"></iframe>' }),
      other: path => (path === '/slow-frame' ? HANG : null),
    });
    const started = Date.now();
    expect(schedules(await read())).toEqual(['reported', 'reported']);
    // Two loads of the page. Waiting for all its frames would cost a whole step each.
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
  test('only the first twelve loans are asked for a schedule', async () => {
    const rows = Array.from({ length: 13 }, (_, i) => {
      const number = String(7700000001 + i);
      return f.loanCells({ ...f.LOAN_B, number, balance: '100.00', link: f.LOAN_B.link.replace(B, number) });
    });
    await open({ loans: () => f.loansHtml({ rows, total: '₪ 1,300.00' }) });
    expect(schedules(await read())).toEqual([...Array<string>(12).fill('reported'), 'schedule-loan-cap']);
    expect(requestsFor(SCHEDULE_PATH)).toHaveLength(12);
    expect(requestsFor(LOANS_PATH)).toHaveLength(12);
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
  test('loans-navigation-rejected: the address answers with an error', async () => {
    await open({ top: () => ({ status: 404, body: 'not found' }) });
    expect(await reason()).toEqual(unavailable('loans-navigation-rejected'));
  });
  test('loans-navigation-failed: the address does not answer in time', async () => {
    await open({ top: () => HANG });
    expect(await reason({ stepMs: 300 })).toEqual(unavailable('loans-navigation-failed'));
  });
  test('loans-navigation-redirected: the server or the page itself sends the session elsewhere', async () => {
    const other = (path: string) => (path === '/OnlineApp/elsewhere' ? '<!doctype html><title>else</title>' : null);
    await open({ top: () => ({ status: 302, location: '/OnlineApp/elsewhere' }), other });
    expect(await reason()).toEqual(unavailable('loans-navigation-redirected'));
    await page.close();
    await open({ top: () => '<script>location.replace("/OnlineApp/elsewhere")</script>', other });
    expect(await reason()).toEqual(unavailable('loans-navigation-redirected'));
  });
  test('loans-navigation-redirected: a page that leaves a while after it was answered is not waited for', async () => {
    // The page never finishes loading around a frame that never answers, then goes elsewhere,
    // to a page that never finishes loading either.
    const elsewhere = '<!doctype html><title>else</title><iframe src="/slow-frame"></iframe>';
    const leaving = `<!doctype html><title>portal</title><iframe src="/slow-frame"></iframe>
<script>setTimeout(function () { location.replace('/OnlineApp/elsewhere'); }, 150);</script>`;
    await open({
      top: () => leaving,
      other: path => (path === '/slow-frame' ? HANG : path === '/OnlineApp/elsewhere' ? elsewhere : null),
    });
    const started = Date.now();
    expect(await reason({ stepMs: 4000 })).toEqual(unavailable('loans-navigation-redirected'));
    // Not at the end of the step: as soon as the session has landed elsewhere.
    expect(Date.now() - started).toBeLessThan(2000);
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
    await open({ top: () => f.portalTopHtml({ frames: 2 }) });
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
    const stuck = {
      url: () => `${FIXTURE_ORIGIN}/start`,
      goto: () => new Promise(() => undefined),
      frames: () => [],
      mainFrame: () => null,
      on: () => undefined,
      off: () => undefined,
    } as unknown as Page;
    const started = Date.now();
    const result = await readMizrahiLoans(stuck, { ...timing, budgetMs: 200 });
    expect(result).toEqual(unavailable('budget-exhausted'));
    expect(Date.now() - started).toBeLessThan(5000);
  });
  test('without options the only origin read is the bank application, and a stand-in page is never navigated', async () => {
    const visited: string[] = [];
    const at = (url: string) =>
      ({ url: () => url, goto: (to: string) => visited.push(to), frames: () => [] }) as unknown as Page;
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

describe('a redirect is a step on the way, never the answer', () => {
  withBrowser();
  // The poll of the real reader, and answers that come before, between and after its polls.
  const delays = [0, 100, 300, 800];
  const slowly = (body: string, delayMs: number): FixtureResponse => ({ status: 200, body, delayMs });
  const LOGIN = '/login/index.html';
  const login = (delayMs: number) => (path: string) =>
    path === LOGIN ? slowly('<!doctype html><title>login</title>', delayMs) : null;
  test.each(delays)('redirect to the loans address itself, answered %d ms later: the loans are read', async delayMs => {
    await open({
      top: visit =>
        visit % 2 ? { status: 302, location: `${LOANS_PATH}?session=1` } : slowly(f.portalTopHtml(), delayMs),
    });
    expect(schedules(await read({ pollMs: 200 }))).toEqual(['reported', 'reported']);
    expect(requestsFor(LOANS_PATH)).toHaveLength(4);
  });
  test.each(delays)('redirect to a login page, answered %d ms later: loans-navigation-redirected', async delayMs => {
    await open({ top: () => ({ status: 302, location: LOGIN }), other: login(delayMs) });
    expect(await read({ pollMs: 200 })).toEqual(unavailable('loans-navigation-redirected'));
    expect(requestsFor('/OnlineApp/ngOnline')).toHaveLength(0);
  });
  test('a chain of redirects is followed to its end, wherever that is', async () => {
    const hops = (last: FixtureResponse) => (visit: number) =>
      visit % 3 === 1
        ? { status: 301, location: `${LOANS_PATH}?hop=1` }
        : visit % 3 === 2
          ? { status: 307, location: `${LOANS_PATH}?hop=2` }
          : last;
    await open({ top: hops(slowly(f.portalTopHtml(), 300)) });
    expect(schedules(await read({ pollMs: 200 }))).toEqual(['reported', 'reported']);
    await page.close();
    await open({ top: hops({ status: 302, location: LOGIN }), other: login(300) });
    expect(await read({ pollMs: 200 })).toEqual(unavailable('loans-navigation-redirected'));
  });
  test('the final answer is judged: an error at the loans address is rejected, an error elsewhere is redirected', async () => {
    await open({
      top: visit =>
        visit % 2 ? { status: 302, location: `${LOANS_PATH}?session=1` } : { status: 500, body: 'error', delayMs: 300 },
    });
    expect(await read({ pollMs: 200 })).toEqual(unavailable('loans-navigation-rejected'));
    await page.close();
    await open({
      top: () => ({ status: 302, location: LOGIN }),
      other: path => (path === LOGIN ? { status: 500, body: 'error', delayMs: 300 } : null),
    });
    expect(await read({ pollMs: 200 })).toEqual(unavailable('loans-navigation-redirected'));
  });
  test('only the page answers for the page: a frame beside the loans that fails or redirects changes nothing', async () => {
    await open({
      top: () =>
        f.portalTopHtml({ extra: '<iframe src="/broken-frame"></iframe><iframe src="/moved-frame"></iframe>' }),
      other: path =>
        path === '/broken-frame'
          ? { status: 500, body: 'error' }
          : path === '/moved-frame'
            ? { status: 302, location: LOGIN }
            : login(0)(path),
    });
    expect(schedules(await read())).toEqual(['reported', 'reported']);
    expect(requestsFor('/broken-frame')).toHaveLength(2);
    expect(requestsFor(LOGIN)).toHaveLength(2);
  });
  const endings: Array<[string, Partial<Routes>, Partial<MizrahiLoansOptions>]> = [
    ['reported', {}, {}],
    ['loans-navigation-rejected', { top: () => ({ status: 404, body: 'not found' }) }, {}],
    ['loans-navigation-failed', { top: () => HANG }, { stepMs: 300 }],
    ['loans-navigation-redirected', { top: () => ({ status: 302, location: LOGIN }), other: login(0) }, {}],
    ['budget-exhausted', { middle: () => '<!doctype html><title></title>' }, { budgetMs: 400 }],
  ];
  test.each(endings)('the reader stops listening to the page when it returns: %s', async (ending, routes, options) => {
    await open(routes);
    const listening = new Set<unknown>();
    let listened = 0;
    const watched = seamed({
      listen: (action, type, handler) => {
        if (type !== 'response') return;
        if (action === 'off') listening.delete(handler);
        else {
          listening.add(handler);
          listened += 1;
        }
      },
    });
    expect(schedules(await readMizrahiLoans(watched, { ...timing, ...options }))[0]).toBe(ending);
    expect(listened).toBeGreaterThan(0);
    expect(listening.size).toBe(0);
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
    expect(await forA({ top: () => f.portalTopHtml({ open: onlyFor(A, '') }) })).toBe('schedule-popup-missing');
  });
  test('schedule-popup-loan-mismatch: the popup is another loan', async () => {
    const open = f.OPEN_SCHEDULE_POPUP.replace("' + number", `${B}'`);
    expect(await forA({ top: () => f.portalTopHtml({ open: onlyFor(A, open) }) })).toBe('schedule-popup-loan-mismatch');
  });
  test('schedule-popup-url-unexpected: the popup is some other document', async () => {
    const open = f.OPEN_SCHEDULE_POPUP.replace('P512.aspx', 'P513.aspx');
    expect(
      await forA({
        top: () => f.portalTopHtml({ open: onlyFor(A, open) }),
        other: path => (path === '/Online/Loan/P513.aspx' ? f.scheduleHtml() : null),
      }),
    ).toBe('schedule-popup-url-unexpected');
  });
  test('two-frames-matched: the click opens two popups', async () => {
    const twice = `${f.OPEN_SCHEDULE_POPUP} (function () { ${f.OPEN_SCHEDULE_POPUP} })();`;
    expect(await forA({ top: () => f.portalTopHtml({ open: onlyFor(A, twice) }) })).toBe('two-frames-matched');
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
    expect(await forA({ top: visit => f.portalTopHtml(visit === 1 ? { extra: stale } : {}) })).toBe(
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
    await open({ top: () => ({ status: 404, body: 'not found' }) });
    expect(await read({ budgetMs: undefined, stepMs: NaN })).toEqual(unavailable('loans-navigation-rejected'));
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
    expect(requestsFor(LOANS_PATH)).toHaveLength(1);
  });
  test('schedule-loans-page-unavailable: the loans page does not come back for the next loan', async () => {
    await open({ top: visit => (visit === 1 ? f.portalTopHtml() : { status: 500, body: 'error' }) });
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
