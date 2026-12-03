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
import { MIZRAHI_SCHEDULE_SPEC, clickMizrahiScheduleLink } from './mizrahi-loans';
import { type MizrahiLoansOptions, readMizrahiLoans } from './mizrahi-loans-reader';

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
beforeAll(async () => {
  browser = await launchFixtureBrowser();
});
afterAll(async () => {
  await closeFixtureBrowser(browser);
});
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

describe('loans with their schedules', () => {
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
  const reason = async (overrides: Partial<MizrahiLoansOptions> = {}) => {
    const result = await read(overrides);
    return result.status === 'unavailable' ? result : 'reported';
  };
  const unavailable = (code: string) => ({ source: 'mizrahi-shekel-loans', status: 'unavailable', reason: code });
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
  test('budget-exhausted: no time at all', async () => {
    await open();
    const before = site.requests.length;
    expect(await reason({ budgetMs: 0 })).toEqual(unavailable('budget-exhausted'));
    expect(site.requests).toHaveLength(before);
  });
  test('budget-exhausted: a page whose calls never return costs the budget and no more', async () => {
    const stuck = {
      url: () => `${FIXTURE_ORIGIN}/start`,
      goto: () => new Promise(() => undefined),
      frames: () => [],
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
    expect(await readMizrahiLoans(at('https://mto.mizrahi-tefahot.co.il/OnlineApp/'), { budgetMs: 0 })).toEqual(
      unavailable('budget-exhausted'),
    );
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

describe('one schedule is unavailable, the list and the other schedule are not', () => {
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

describe('a call into the page fails', () => {
  // The real page, with one kind of call into its frames made to fail.
  const failing = (fails: (fn: unknown, argument: unknown) => boolean): Page => {
    const through = <T extends object>(target: T, override: (key: string | symbol) => unknown): T =>
      new Proxy(target, {
        get(inner, key) {
          const replaced = override(key);
          if (replaced) return replaced;
          const value: unknown = Reflect.get(inner, key);
          return typeof value === 'function' ? (value.bind(inner) as unknown) : value;
        },
      });
    return through(page, key =>
      key === 'frames'
        ? () =>
            page
              .frames()
              .map(frame =>
                through(frame, inner =>
                  inner === 'evaluate'
                    ? (fn: never, argument: never) =>
                        fails(fn, argument) ? Promise.reject(new Error('detached')) : frame.evaluate(fn, argument)
                    : null,
                ),
              )
        : null,
    );
  };
  test('schedule-click-failed: the list stands, no schedule is guessed', async () => {
    await open();
    const result = await readMizrahiLoans(
      failing(fn => fn === clickMizrahiScheduleLink),
      timing,
    );
    expect(schedules(result)).toEqual(['schedule-click-failed', 'schedule-click-failed']);
    expect(requestsFor(SCHEDULE_PATH)).toHaveLength(0);
  });
  test('schedule-popup-unreadable: the popup opens and cannot be read', async () => {
    await open();
    const result = await readMizrahiLoans(
      failing((_, argument) => argument === MIZRAHI_SCHEDULE_SPEC),
      { ...timing, stepMs: 400 },
    );
    expect(schedules(result)).toEqual(['schedule-popup-unreadable', 'schedule-popup-unreadable']);
    expect(requestsFor(SCHEDULE_PATH)).toHaveLength(2);
  });
});

describe('a later schedule is unavailable', () => {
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
