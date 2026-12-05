import { type Browser, type Page } from 'puppeteer';
import { closeFixtureBrowser, launchFixtureBrowser } from '../tests/fixture-browser';
import * as f from './fixtures/mizrahi-loans';
import {
  MIZRAHI_LOANS_SPEC,
  MIZRAHI_SCHEDULE_LINK,
  MIZRAHI_SCHEDULE_PAGE_SIZE,
  MIZRAHI_SCHEDULE_SPEC,
  type RawGridDocument,
  checkMizrahiScheduleUrl,
  clickMizrahiGridNext,
  clickMizrahiScheduleLink,
  evaluateMizrahiSchedule,
  extractMizrahiGridDocument,
  firstMizrahiPaymentNumber,
  isMizrahiLoansDocument,
  parseMizrahiAgorot,
  parseMizrahiLoansDocument,
  parseMizrahiLongDate,
  parseMizrahiRate,
  parseMizrahiSchedule,
  parseMizrahiShortDate,
} from './mizrahi-loans';

// Synthetic documents in a local browser that cannot reach any host. Every
// loan number, amount, date, rate and name is invented.
let browser: Browser;
let page: Page;
beforeAll(async () => {
  browser = await launchFixtureBrowser();
  page = await browser.newPage();
});
afterAll(async () => {
  await closeFixtureBrowser(browser);
});

const loansRaw = async (overrides: Partial<f.LoansPage> = {}): Promise<RawGridDocument> => {
  await page.setContent(f.loansHtml(overrides));
  return page.evaluate(extractMizrahiGridDocument, MIZRAHI_LOANS_SPEC);
};
const scheduleRaw = async (overrides: Partial<f.SchedulePage> = {}): Promise<RawGridDocument> => {
  await page.setContent(f.scheduleHtml(overrides));
  return page.evaluate(extractMizrahiGridDocument, MIZRAHI_SCHEDULE_SPEC);
};
const loansReason = async (overrides: Partial<f.LoansPage>) => {
  const result = parseMizrahiLoansDocument(await loansRaw(overrides));
  return result.ok ? 'reported' : result.reason;
};
const scheduleReason = async (...pages: Array<Partial<f.SchedulePage>>) => {
  const raw: RawGridDocument[] = [];
  for (const overrides of pages) raw.push(await scheduleRaw(overrides));
  const result = parseMizrahiSchedule(raw);
  return result.status === 'reported' ? 'reported' : result.reason;
};
const loan = (overrides: Partial<f.FixtureLoan>, base = f.LOAN_A) => f.loanCells({ ...base, ...overrides });
const onlyLoanA = (overrides: Partial<f.FixtureLoan>): Partial<f.LoansPage> => ({
  rows: [loan(overrides)],
  total: '₪ 41,234.56',
});
const payment = (overrides: Partial<f.FixturePayment>, base = f.SCHEDULE_B[0]) =>
  f.paymentCells({ ...base, ...overrides });
const scheduleB = (first: Partial<f.FixturePayment>): Partial<f.SchedulePage> => ({
  rows: [payment(first), ...f.SCHEDULE_B.slice(1).map(f.paymentCells)],
});
// The three sums of some payments, written as the bank writes its totals.
const ownTotals = (rows: f.FixturePayment[]) => {
  const sum = (key: 'principal' | 'interest' | 'total') =>
    f.money(rows.reduce((agorot, row) => agorot + (parseMizrahiAgorot(row[key]) ?? NaN), 0));
  return { principal: sum('principal'), interest: sum('interest'), payments: sum('total') };
};
// Loan A's schedule as the bank pages it: fifty rows, then the last ten.
const pageOne: Partial<f.SchedulePage> = {
  rows: f.SCHEDULE_A.slice(0, 50).map(f.paymentCells),
  totals: f.SCHEDULE_A_TOTALS,
  pager: true,
};
const pageTwo: Partial<f.SchedulePage> = {
  rows: f.SCHEDULE_A.slice(50).map(f.paymentCells),
  totals: f.SCHEDULE_A_TOTALS,
  pager: true,
  pagerText: '51 - 60',
};

describe('strict value parsing', () => {
  test('money is whole agorot from the exact formats only', () => {
    expect(parseMizrahiAgorot('12,345.67')).toBe(1234567);
    expect(parseMizrahiAgorot('₪ 12,345.67')).toBe(1234567);
    expect(parseMizrahiAgorot('12,345.67 ₪')).toBe(1234567);
    expect(parseMizrahiAgorot('‏₪ 1,234,567.89‎')).toBe(123456789);
    expect(parseMizrahiAgorot('‪999.05‬')).toBe(99905);
    expect(parseMizrahiAgorot('0')).toBe(0);
    expect(parseMizrahiAgorot('₪ 0.00')).toBe(0);
    expect(parseMizrahiAgorot('60,000')).toBe(6000000);
    for (const bad of [
      '',
      '₪',
      '12,34.56',
      '1,2345.00',
      '12.5',
      '12.345',
      '-5.00',
      '5.00-',
      '(5.00)',
      '₪ 12.00 ₪',
      '1 234.00',
      '12,345.67 USD',
      '$12.00',
      '012.00',
      '1e3',
      '​12.00',
      '12.00�',
      'אין',
    ])
      expect(parseMizrahiAgorot(bad)).toBeNull();
  });
  test('dates are real calendar days in the exact formats only', () => {
    expect(parseMizrahiShortDate('03/04/28')).toBe('2028-04-03');
    expect(parseMizrahiShortDate('‏29/02/28 ')).toBe('2028-02-29');
    expect(parseMizrahiLongDate('03/04/2028')).toBe('2028-04-03');
    for (const bad of ['', '3/4/28', '31/02/28', '29/02/27', '03/13/28', '03/04/2028', '03-04-28', '03/04/28 00:00'])
      expect(parseMizrahiShortDate(bad)).toBeNull();
    for (const bad of ['', '03/04/28', '31/04/2028', '2028-04-03', '03/04/02028'])
      expect(parseMizrahiLongDate(bad)).toBeNull();
  });
  test('rates are percentages from 0 to 100', () => {
    expect(parseMizrahiRate('7.25')).toBe(7.25);
    expect(parseMizrahiRate('7.25%')).toBe(7.25);
    expect(parseMizrahiRate('% 7.25')).toBe(7.25);
    expect(parseMizrahiRate('‏5.50 %')).toBe(5.5);
    expect(parseMizrahiRate('0')).toBe(0);
    expect(parseMizrahiRate('100')).toBe(100);
    for (const bad of ['', '%', '100.5', '-1', '7,25', '07.5', '7.', '%7%', 'פריים', 'פריים + 1.5'])
      expect(parseMizrahiRate(bad)).toBeNull();
  });
  test('a schedule address is the bank path with the clicked loan as its one parameter', () => {
    const origin = 'https://bank.invalid';
    const check = (url: string) => checkMizrahiScheduleUrl(url, origin, '4400123456');
    expect(check(`${origin}/Online/Loan/P512.aspx?misHalvaa=4400123456`)).toBeNull();
    expect(check(`${origin}/Online/Loan/P512.aspx?misHalvaa=004400123456`)).toBeNull();
    expect(check(`${origin}/Online/Loan/P512.aspx?misHalvaa=4400987654`)).toBe('schedule-popup-loan-mismatch');
    expect(check(`${origin}/Online/Loan/P512.aspx?misHalvaa=`)).toBe('schedule-popup-loan-mismatch');
    expect(check(`${origin}/Online/Loan/P512.aspx?misHalvaa=44001x3456`)).toBe('schedule-popup-loan-mismatch');
    // A number that begins, ends or sits inside the loan's number is another loan.
    for (const other of ['44001234', '440012345678', '0123456', '994400123456', '00'])
      expect(check(`${origin}/Online/Loan/P512.aspx?misHalvaa=${other}`)).toBe('schedule-popup-loan-mismatch');
    for (const bad of [
      'about:blank',
      'not a url',
      `${origin}/Online/Loan/P512.aspx`,
      `${origin}/Online/Loan/P060.aspx?misHalvaa=4400123456`,
      `${origin}/Online/Loan/P512.aspx?misHalvaa=4400123456&x=1`,
      `${origin}/Online/Loan/P512.aspx?other=4400123456`,
      'https://other.invalid/Online/Loan/P512.aspx?misHalvaa=4400123456',
    ])
      expect(check(bad)).toBe('schedule-popup-url-unexpected');
  });
});

describe('loans document', () => {
  test('two loans are read whole: hidden columns by position, marks stripped, total checked', async () => {
    const raw = await loansRaw();
    expect(isMizrahiLoansDocument(raw)).toBe(true);
    expect(raw.head).toHaveLength(1);
    expect(raw.head[0].cells.map(cell => cell.hidden)).toEqual(
      f.LOAN_HEADERS.map((_, i) => f.LOAN_HIDDEN_COLUMNS.includes(i)),
    );
    expect(parseMizrahiLoansDocument(raw)).toEqual({
      ok: true,
      bankAsOf: '2026-12-02',
      total: 43735,
      loans: [
        {
          loanNumber: '4400123456',
          type: 'הלוואה לכל מטרה',
          purpose: 'שיפוץ',
          valueDate: '2024-03-15',
          endDate: '2029-03-15',
          totalRatePercent: 7.25,
          baseRateName: 'פריים',
          linkage: 'לא צמוד למדד',
          originalAmount: 60000,
          revaluedBalance: 41234.56,
          currency: 'ILS',
          scheduleLinks: 1,
        },
        {
          loanNumber: '4400987654',
          type: 'הלוואת רכב',
          purpose: 'רכב',
          valueDate: '2026-09-15',
          endDate: '2026-12-15',
          totalRatePercent: 5.5,
          baseRateName: 'קבועה',
          linkage: 'לא צמוד למדד',
          originalAmount: 3000,
          revaluedBalance: 2500.44,
          currency: 'ILS',
          scheduleLinks: 1,
        },
      ],
    });
  });
  test('the unverified hidden number is never read', async () => {
    expect(f.loansHtml()).toContain('<td style="display:none">1.25</td>');
    expect(JSON.stringify(parseMizrahiLoansDocument(await loansRaw()))).not.toContain('1.25');
    expect(parseMizrahiLoansDocument(await loansRaw(onlyLoanA({ unverified: 'לא מספר' }))).ok).toBe(true);
  });
  test('the four-digit hidden value date is the one taken, and gives the century', async () => {
    const old = parseMizrahiLoansDocument(
      await loansRaw(onlyLoanA({ valueDate: '15/03/98', valueDateLong: '15/03/1998' })),
    );
    expect(old.ok && old.loans[0].valueDate).toBe('1998-03-15');
    const blank = parseMizrahiLoansDocument(await loansRaw(onlyLoanA({ valueDateLong: '' })));
    expect(blank.ok && blank.loans[0].valueDate).toBe('2024-03-15');
  });
  test('blank optional texts and a blank hidden rate are absent, not guessed', async () => {
    const result = parseMizrahiLoansDocument(
      await loansRaw(onlyLoanA({ purpose: '', baseRate: '&nbsp;', linkage: '', rateHidden: '' })),
    );
    expect(result.ok && result.loans[0]).toMatchObject({
      purpose: null,
      baseRateName: null,
      linkage: null,
      totalRatePercent: 7.25,
    });
  });
  test('schedule links are counted by their exact text in the last cell', async () => {
    const none = parseMizrahiLoansDocument(await loansRaw(onlyLoanA({ link: '<a href="#">פרטים</a>' })));
    expect(none.ok && none.loans[0].scheduleLinks).toBe(0);
    const two = parseMizrahiLoansDocument(await loansRaw(onlyLoanA({ link: f.LOAN_A.link + f.LOAN_A.link })));
    expect(two.ok && two.loans[0].scheduleLinks).toBe(2);
  });

  describe('no loans is the bank stating it', () => {
    const noRecords = '<tr class="rgNoRecords"><td colspan="15"><div>אין רשומות להצגה</div></td></tr>';
    const empty = { ok: true, bankAsOf: '2026-12-02', total: 0, loans: [] };
    test('an empty grid with a stated total of exactly zero is reported as no loans', async () => {
      expect(parseMizrahiLoansDocument(await loansRaw({ rows: [], bodyExtra: noRecords, total: '₪ 0.00' }))).toEqual(
        empty,
      );
      expect(parseMizrahiLoansDocument(await loansRaw({ rows: [], headers: null, total: '0' }))).toEqual(empty);
      expect(parseMizrahiLoansDocument(await loansRaw({ table: false, total: '₪ 0.00' }))).toEqual(empty);
    });
    test('loans-empty-unverified: an empty grid beside any other total', async () => {
      expect(await loansReason({ rows: [], bodyExtra: noRecords })).toBe('loans-empty-unverified');
      expect(await loansReason({ rows: [], total: '₪ 0.01' })).toBe('loans-empty-unverified');
    });
    test('an empty grid still needs a readable total and date', async () => {
      expect(await loansReason({ rows: [], total: null })).toBe('loans-total-invalid');
      expect(await loansReason({ rows: [], total: '₪ 0.00', asOf: null })).toBe('loans-as-of-invalid');
      expect(await loansReason({ rows: [], total: '₪ 0.00', headers: f.LOAN_HEADERS.slice(1) })).toBe(
        'loans-headers-mismatch',
      );
    });
  });

  test('the title alone does not make a candidate, the heading or the grid does', async () => {
    // The application's frame around the loans page: the title copied, nothing else.
    await page.setContent('<title>פירוט הלוואות שקליות</title><iframe></iframe>');
    expect(isMizrahiLoansDocument(await page.evaluate(extractMizrahiGridDocument, MIZRAHI_LOANS_SPEC))).toBe(false);
    expect(isMizrahiLoansDocument({ ...(await loansRaw()), containers: 0 })).toBe(true);
    expect(isMizrahiLoansDocument({ ...(await loansRaw()), headings: [], title: '' })).toBe(true);
  });
  test('a document that is not the loans page is not a candidate', async () => {
    await page.setContent('<title>עובר ושב</title><h1 id="titleDiv">עובר ושב</h1><table><tr><td>1</td></tr></table>');
    expect(isMizrahiLoansDocument(await page.evaluate(extractMizrahiGridDocument, MIZRAHI_LOANS_SPEC))).toBe(false);
  });
  test('loans-document-not-ready', async () => {
    const result = parseMizrahiLoansDocument({ ...(await loansRaw()), readyState: 'interactive' });
    expect(result).toEqual({ ok: false, reason: 'loans-document-not-ready' });
  });
  test('loans-title-mismatch', async () => {
    expect(await loansReason({ title: 'פירוט הלוואות' })).toBe('loans-title-mismatch');
  });
  test('loans-heading-mismatch: missing, different or repeated', async () => {
    expect(await loansReason({ heading: null })).toBe('loans-heading-mismatch');
    expect(await loansReason({ heading: 'הלוואות' })).toBe('loans-heading-mismatch');
    expect(await loansReason({ extra: '<h1 id="titleDiv">פירוט הלוואות שקליות</h1>' })).toBe('loans-heading-mismatch');
  });
  test('loans-grid-missing: no grid container, or two', async () => {
    expect(await loansReason({ container: false })).toBe('loans-grid-missing');
    expect(await loansReason({ extra: '<div id="ctl00_ContentPlaceHolder2_grvHalv"></div>' })).toBe(
      'loans-grid-missing',
    );
  });
  test('loans-table-missing: no table beside a total, a table outside the grid, or two', async () => {
    expect(await loansReason({ table: false })).toBe('loans-table-missing');
    expect(await loansReason({ table: false, total: null })).toBe('loans-table-missing');
    expect(await loansReason({ extra: '<table id="ctl00_ContentPlaceHolder2_grvHalv_ctl00"></table>' })).toBe(
      'loans-table-missing',
    );
    await page.setContent(
      f
        .loansHtml()
        .replace('<div id="ctl00_ContentPlaceHolder2_grvHalv" class="RadGrid">', '')
        .replace('</table></div>', '</table><div id="ctl00_ContentPlaceHolder2_grvHalv" class="RadGrid"></div>'),
    );
    const outside = parseMizrahiLoansDocument(await page.evaluate(extractMizrahiGridDocument, MIZRAHI_LOANS_SPEC));
    expect(outside).toEqual({ ok: false, reason: 'loans-table-missing' });
  });
  test('loans-grid-paged: a pager means the list may continue elsewhere', async () => {
    expect(await loansReason({ headExtra: '<tr class="rgPager"><td colspan="15">1 2</td></tr>' })).toBe(
      'loans-grid-paged',
    );
  });
  test('loans-headers-mismatch: text, count, order or an extra header row', async () => {
    const renamed = f.LOAN_HEADERS.map(h => (h === 'יתרה משוערכת' ? 'יתרה' : h));
    expect(await loansReason({ headers: renamed })).toBe('loans-headers-mismatch');
    expect(await loansReason({ headers: f.LOAN_HEADERS.slice(0, 14) })).toBe('loans-headers-mismatch');
    const swapped = [...f.LOAN_HEADERS];
    [swapped[10], swapped[11]] = [swapped[11], swapped[10]];
    expect(await loansReason({ headers: swapped })).toBe('loans-headers-mismatch');
    expect(await loansReason({ headers: null })).toBe('loans-headers-mismatch');
    expect(await loansReason({ headExtra: '<tr><th>עוד</th></tr>' })).toBe('loans-headers-mismatch');
  });
  test('loans-header-visibility-mismatch: a hidden column shown, or a shown one hidden', async () => {
    expect(await loansReason({ hiddenColumns: [4, 5, 6, 7, 13] })).toBe('loans-header-visibility-mismatch');
    expect(await loansReason({ hiddenColumns: [...f.LOAN_HIDDEN_COLUMNS, 12] })).toBe(
      'loans-header-visibility-mismatch',
    );
  });
  test('loans-unknown-row: a row that is not a record, or records outside the table body', async () => {
    expect(await loansReason({ bodyExtra: '<tr class="rgGroupHeader"><td>א</td><td>ב</td></tr>' })).toBe(
      'loans-unknown-row',
    );
    const nested = '<tr><td colspan="15"><table><tr class="rgRow"><td>1</td></tr></table></td></tr>';
    expect(await loansReason({ bodyExtra: nested })).toBe('loans-unknown-row');
  });
  test('loans-too-many-rows', async () => {
    const rows = Array.from({ length: 101 }, (_, i) => loan({ number: String(5500000000 + i) }));
    expect(await loansReason({ rows })).toBe('loans-too-many-rows');
  });
  test('loans-row-shape-mismatch: a cell short, or a cell whose visibility differs from its column', async () => {
    expect(await loansReason({ rows: [f.loanCells(f.LOAN_A).slice(0, 14)] })).toBe('loans-row-shape-mismatch');
    const raw = await loansRaw();
    raw.body[1].cells[4].hidden = false;
    expect(parseMizrahiLoansDocument(raw)).toEqual({ ok: false, reason: 'loans-row-shape-mismatch' });
  });
  test('loans-row-number-invalid', async () => {
    expect(await loansReason(onlyLoanA({ number: '4400-123456' }))).toBe('loans-row-number-invalid');
    expect(await loansReason(onlyLoanA({ number: '' }))).toBe('loans-row-number-invalid');
  });
  test('loans-row-text-invalid: no type, or a text too long to be one', async () => {
    expect(await loansReason(onlyLoanA({ type: '' }))).toBe('loans-row-text-invalid');
    expect(await loansReason(onlyLoanA({ purpose: 'א'.repeat(201) }))).toBe('loans-row-text-invalid');
  });
  test('loans-row-date-invalid', async () => {
    expect(await loansReason(onlyLoanA({ valueDate: '15/3/24' }))).toBe('loans-row-date-invalid');
    expect(await loansReason(onlyLoanA({ endDate: '31/02/29' }))).toBe('loans-row-date-invalid');
    expect(await loansReason(onlyLoanA({ valueDateLong: '2024-03-15' }))).toBe('loans-row-date-invalid');
  });
  test('loans-row-date-mismatch: the hidden and the visible value date disagree', async () => {
    expect(await loansReason(onlyLoanA({ valueDateLong: '16/03/2024' }))).toBe('loans-row-date-mismatch');
    expect(await loansReason(onlyLoanA({ valueDateLong: '15/03/2023' }))).toBe('loans-row-date-mismatch');
  });
  test('loans-row-dates-inconsistent: an end date that is not after the value date', async () => {
    expect(await loansReason(onlyLoanA({ endDate: '15/03/24' }))).toBe('loans-row-dates-inconsistent');
  });
  test('loans-row-rate-invalid', async () => {
    expect(await loansReason(onlyLoanA({ rate: 'פריים + 1.75' }))).toBe('loans-row-rate-invalid');
    expect(await loansReason(onlyLoanA({ rateHidden: 'x' }))).toBe('loans-row-rate-invalid');
  });
  test('loans-row-rate-mismatch: the hidden and the visible total rate disagree', async () => {
    expect(await loansReason(onlyLoanA({ rateHidden: '7.3' }))).toBe('loans-row-rate-mismatch');
  });
  test('loans-row-amount-invalid', async () => {
    expect(await loansReason(onlyLoanA({ original: '60,00.00' }))).toBe('loans-row-amount-invalid');
    expect(await loansReason(onlyLoanA({ balance: '41,234.5' }))).toBe('loans-row-amount-invalid');
    expect(await loansReason(onlyLoanA({ balance: '-41,234.56' }))).toBe('loans-row-amount-invalid');
  });
  test('loans-duplicate-number', async () => {
    expect(await loansReason({ rows: [loan({}), loan({ type: 'אחרת' })] })).toBe('loans-duplicate-number');
  });
  test('loans-total-caption-mismatch', async () => {
    expect(await loansReason({ totalCaption: 'סך יתרה לסילוק:' })).toBe('loans-total-caption-mismatch');
  });
  test('loans-total-invalid: missing, unreadable or repeated', async () => {
    expect(await loansReason({ total: null })).toBe('loans-total-invalid');
    expect(await loansReason({ total: '43,735.00 ש"ח' })).toBe('loans-total-invalid');
    expect(await loansReason({ extra: `<span id="ctl00_ContentPlaceHolder2_lblYitra">${f.LOANS_TOTAL}</span>` })).toBe(
      'loans-total-invalid',
    );
  });
  test('loans-as-of-caption-mismatch', async () => {
    expect(await loansReason({ asOfCaption: 'תאריך הדפסה:' })).toBe('loans-as-of-caption-mismatch');
  });
  test('loans-as-of-invalid', async () => {
    expect(await loansReason({ asOf: null })).toBe('loans-as-of-invalid');
    expect(await loansReason({ asOf: '2/12/26' })).toBe('loans-as-of-invalid');
  });
  test('loans-total-mismatch: one agora is enough', async () => {
    expect(await loansReason({ total: '₪ 43,735.01' })).toBe('loans-total-mismatch');
    expect(await loansReason({ total: '₪ 43,734.99' })).toBe('loans-total-mismatch');
    expect(await loansReason({ total: '₪ 43,735.00' })).toBe('reported');
  });
  test('the total is compared in whole agorot, whatever the binary fraction of a balance', async () => {
    // Amounts that are not exact in binary: 1.15 times 100 is a hair under 115.
    for (const balance of ['1.15', '0.29', '8.70', '1,001.10', '4.35'])
      expect(await loansReason({ rows: [loan({ balance })], total: `₪ ${balance}` })).toBe('reported');
    const rows = [
      loan({ balance: '1.15' }),
      loan({ balance: '0.29' }, f.LOAN_B),
      loan({ number: '4400555555', balance: '4.35' }),
    ];
    expect(await loansReason({ rows, total: '₪ 5.79' })).toBe('reported');
    expect(await loansReason({ rows, total: '₪ 5.78' })).toBe('loans-total-mismatch');
  });
});

describe('schedule document', () => {
  test('a one-page schedule is read whole and checked against the stated totals', async () => {
    const raw = await scheduleRaw();
    expect(firstMizrahiPaymentNumber(raw)).toBe(1);
    expect(parseMizrahiSchedule([raw])).toEqual({
      status: 'reported',
      reason: null,
      payments: [
        { number: 1, date: '2026-10-15', principal: 1000, interest: 30, total: 1030, principalBalance: 2000 },
        { number: 2, date: '2026-11-15', principal: 1000, interest: 20, total: 1020, principalBalance: 1000 },
        { number: 3, date: '2026-12-15', principal: 1000, interest: 10, total: 1010, principalBalance: 0 },
      ],
      totalPrincipal: 3000,
      totalInterest: 60,
      totalPayments: 3060,
    });
  });
  test('pager rows above and below the grid are neither headers nor payments', async () => {
    const raw = await scheduleRaw(pageOne);
    expect(raw.pagerRows).toBe(2);
    expect(raw.nextControls).toBe(2);
    expect(raw.head.map(row => row.classes.includes('rgPager'))).toEqual([true, false]);
    expect(raw.head[1].cells).toHaveLength(6);
    expect(raw.body).toHaveLength(50);
  });
  test('a two-page schedule is incomplete after its first page and whole after its second', async () => {
    const first = await scheduleRaw(pageOne);
    expect(evaluateMizrahiSchedule([first])).toEqual({ status: 'incomplete', nextPaymentNumber: 51 });
    const second = await scheduleRaw(pageTwo);
    expect(firstMizrahiPaymentNumber(second)).toBe(51);
    const schedule = parseMizrahiSchedule([first, second]);
    expect(schedule.status === 'reported' && schedule.payments).toHaveLength(60);
    expect(schedule).toMatchObject({ totalPrincipal: 60000, totalInterest: 9607.5, totalPayments: 69607.5 });
    expect(schedule.status === 'reported' && schedule.payments[0]).toEqual({
      number: 1,
      date: '2024-04-15',
      principal: 1000,
      interest: 315,
      total: 1315,
      principalBalance: 59000,
    });
    expect(schedule.status === 'reported' && schedule.payments[59]).toEqual({
      number: 60,
      date: '2029-03-15',
      principal: 1000,
      interest: 5.25,
      total: 1005.25,
      principalBalance: 0,
    });
  });
  test('no partial schedule, ever: a first page alone, or no page at all, is unavailable', async () => {
    expect(parseMizrahiSchedule([])).toEqual({ status: 'unavailable', reason: 'schedule-no-rows' });
    const partial = parseMizrahiSchedule([await scheduleRaw(pageOne)]);
    expect(partial).toEqual({ status: 'unavailable', reason: 'schedule-last-balance-not-zero' });
    expect(partial).not.toHaveProperty('payments');
  });
  test('totals stated per page never make a page a whole schedule', async () => {
    // Page 1 of 60 payments, with the three totals being that page's own sums.
    const own = { ...pageOne, totals: ownTotals(f.SCHEDULE_A.slice(0, 50)) };
    expect(own.totals).toEqual({ principal: '50,000.00', interest: '9,318.75', payments: '59,318.75' });
    const first = await scheduleRaw(own);
    expect(evaluateMizrahiSchedule([first])).toEqual({ status: 'incomplete', nextPaymentNumber: 51 });
    expect(parseMizrahiSchedule([first])).toEqual({ status: 'unavailable', reason: 'schedule-last-balance-not-zero' });
    // The same page with no pager at all, so with nothing that says it continues.
    expect(await scheduleReason({ ...own, pager: false })).toBe('schedule-last-balance-not-zero');
    // Both pages, each with its own sums, and both pages under the first page's sums.
    const second = { ...pageTwo, totals: ownTotals(f.SCHEDULE_A.slice(50)) };
    expect(await scheduleReason(own, second)).toBe('schedule-totals-changed');
    expect(await scheduleReason(own, { ...pageTwo, totals: own.totals })).toBe('schedule-principal-total-mismatch');
  });
  test('schedule-last-balance-not-zero: rows that add up to the stated totals and do not pay the loan off', async () => {
    const [one, two, three] = f.SCHEDULE_B;
    const rows = [one, two, { ...three, balance: '777.77' }].map(f.paymentCells);
    expect(parseMizrahiSchedule([await scheduleRaw({ rows })])).toEqual({
      status: 'unavailable',
      reason: 'schedule-last-balance-not-zero',
    });
    expect(await scheduleReason({ rows, pager: true })).toBe('schedule-last-balance-not-zero');
    expect(await scheduleReason({ rows: [one, two, { ...three, balance: '0.01' }].map(f.paymentCells) })).toBe(
      'schedule-last-balance-not-zero',
    );
  });
  test('schedule-balance-increasing: on a page or across pages, while a level balance is fine', async () => {
    const [one, two, three] = f.SCHEDULE_B;
    expect(await scheduleReason({ rows: [one, { ...two, balance: '2,000.01' }, three].map(f.paymentCells) })).toBe(
      'schedule-balance-increasing',
    );
    const rising = f.SCHEDULE_A.slice(50).map((p, i) => f.paymentCells(i ? p : { ...p, balance: '10,000.01' }));
    expect(await scheduleReason(pageOne, { ...pageTwo, rows: rising })).toBe('schedule-balance-increasing');
    // Interest only at first, the whole principal at the end.
    const level = [
      { ...one, principal: '0.00', total: '30.00', balance: '3,000.00' },
      { ...two, principal: '0.00', total: '20.00', balance: '3,000.00' },
      { ...three, principal: '3,000.00', total: '3,010.00', balance: '0.00' },
    ];
    expect(await scheduleReason({ rows: level.map(f.paymentCells), totals: ownTotals(level) })).toBe('reported');
  });
  test('schedule-row-after-zero-balance: once nothing is left to pay, a further payment is a misread column', async () => {
    const [one, two, three] = f.SCHEDULE_B;
    const cells = (rows: f.FixturePayment[]) => ({ rows: rows.map(f.paymentCells) });
    expect(await scheduleReason(cells([one, { ...two, balance: '0.00' }, three]))).toBe(
      'schedule-row-after-zero-balance',
    );
    expect(await scheduleReason(cells([{ ...one, balance: '0.00' }, { ...two, balance: '0.00' }, three]))).toBe(
      'schedule-row-after-zero-balance',
    );
    // Across pages too: a first page that ends at zero is not followed by more payments.
    const ended = f.SCHEDULE_A.slice(0, 50).map((p, i) => f.paymentCells(i < 49 ? p : { ...p, balance: '0.00' }));
    expect(await scheduleReason({ ...pageOne, rows: ended }, pageTwo)).toBe('schedule-row-after-zero-balance');
    // A balance that stays level above zero, and a bullet loan paid off in its last row, are fine.
    const bullet = [
      { ...one, principal: '0.00', total: '30.00', balance: '3,000.00' },
      { ...two, principal: '0.00', total: '20.00', balance: '3,000.00' },
      { ...three, principal: '3,000.00', total: '3,010.00', balance: '0.00' },
    ];
    expect(await scheduleReason({ ...cells(bullet), totals: ownTotals(bullet) })).toBe('reported');
    const level = [
      one,
      { ...two, principal: '0.00', total: '20.00', balance: '2,000.00' },
      { ...three, principal: '2,000.00', total: '2,010.00' },
    ];
    expect(await scheduleReason({ ...cells(level), totals: ownTotals(level) })).toBe('reported');
  });
  test('schedule-row-after-zero-balance: a payment of interest alone after the balance reached zero', async () => {
    const [one, two, three] = f.SCHEDULE_B;
    const interestOnly = {
      number: '4',
      date: '15/01/27',
      principal: '0.00',
      interest: '5.00',
      total: '5.00',
      balance: '0.00',
    };
    const rows = [one, two, three, interestOnly];
    expect(await scheduleReason({ rows: rows.map(f.paymentCells), totals: ownTotals(rows) })).toBe(
      'schedule-row-after-zero-balance',
    );
  });
  test('a zero balance ends the rows read so far, and says whether a page could still follow', async () => {
    const ended = f.SCHEDULE_A.slice(0, 50).map((p, i) => (i < 49 ? p : { ...p, balance: '0.00' }));
    const first = await scheduleRaw({ ...pageOne, rows: ended.map(f.paymentCells), totals: ownTotals(ended) });
    // A full page of 50 rows: the grid could hold more pages.
    expect(MIZRAHI_SCHEDULE_PAGE_SIZE).toBe(50);
    expect(evaluateMizrahiSchedule([first])).toMatchObject({
      status: 'ended',
      nextPaymentNumber: 51,
      lastPageFull: true,
      schedule: { status: 'reported' },
    });
    // A page of fewer rows is the grid's last page, the first page included.
    expect(evaluateMizrahiSchedule([await scheduleRaw({ pager: true })])).toMatchObject({
      status: 'ended',
      nextPaymentNumber: 4,
      lastPageFull: false,
      schedule: { status: 'reported' },
    });
    const whole = evaluateMizrahiSchedule([await scheduleRaw(pageOne), await scheduleRaw(pageTwo)]);
    expect(whole).toMatchObject({ status: 'ended', nextPaymentNumber: 61, lastPageFull: false });
    // Totals that disagree are the verdict if nothing follows, and nothing is reported.
    expect(evaluateMizrahiSchedule([await scheduleRaw({ ...pageOne, rows: ended.map(f.paymentCells) })])).toEqual({
      status: 'ended',
      nextPaymentNumber: 51,
      lastPageFull: true,
      schedule: { status: 'unavailable', reason: 'schedule-principal-total-mismatch' },
    });
  });
  test('the last page is known by its zero balance, not by its pager: a "next" still offered changes nothing', async () => {
    const last = await scheduleRaw(pageTwo);
    expect(last.nextControls).toBe(2);
    expect(parseMizrahiSchedule([await scheduleRaw(pageOne), last]).status).toBe('reported');
    expect(await scheduleReason({ pager: true })).toBe('reported');
  });
  test('the interest total is found under either of its two noted ids, never under both', async () => {
    expect(await scheduleReason({ interestId: 'lblTashRibit' })).toBe('reported');
    const both = '<span id="ctl00_ContentPlaceHolder1_lblTashRibit">60.00</span>';
    expect(await scheduleReason({ extra: both })).toBe('schedule-totals-invalid');
  });
  test('schedule-document-not-ready', async () => {
    const result = parseMizrahiSchedule([{ ...(await scheduleRaw()), readyState: 'loading' }]);
    expect(result).toEqual({ status: 'unavailable', reason: 'schedule-document-not-ready' });
  });
  test('schedule-title-mismatch', async () => {
    expect(await scheduleReason({ title: 'פירוט הלוואה' })).toBe('schedule-title-mismatch');
  });
  test('schedule-grid-missing: no grid, or two', async () => {
    expect(await scheduleReason({ table: false })).toBe('schedule-grid-missing');
    expect(await scheduleReason({ extra: '<table id="ctl00_ContentPlaceHolder1_grvHalv_ctl00"></table>' })).toBe(
      'schedule-grid-missing',
    );
  });
  test('schedule-headers-mismatch: text, count, a missing or an extra header row', async () => {
    const renamed = f.SCHEDULE_HEADERS.map(h => (h === 'יתרת הקרן' ? 'יתרה' : h));
    expect(await scheduleReason({ headers: renamed })).toBe('schedule-headers-mismatch');
    expect(await scheduleReason({ headers: f.SCHEDULE_HEADERS.slice(0, 5) })).toBe('schedule-headers-mismatch');
    expect(await scheduleReason({ headers: null })).toBe('schedule-headers-mismatch');
    expect(await scheduleReason({ headers: null, pager: true })).toBe('schedule-headers-mismatch');
    expect(await scheduleReason({ headExtra: '<tr><th>עוד</th></tr>' })).toBe('schedule-headers-mismatch');
  });
  test('schedule-unknown-row', async () => {
    expect(await scheduleReason({ bodyExtra: '<tr class="rgFooter"><td>סה"כ</td><td>1</td></tr>' })).toBe(
      'schedule-unknown-row',
    );
  });
  test('schedule-no-rows', async () => {
    expect(await scheduleReason({ rows: [] })).toBe('schedule-no-rows');
    expect(await scheduleReason({ rows: [], bodyExtra: '<tr class="rgNoRecords"><td colspan="6">אין</td></tr>' })).toBe(
      'schedule-no-rows',
    );
  });
  test('schedule-row-shape-mismatch', async () => {
    expect(await scheduleReason({ rows: [f.paymentCells(f.SCHEDULE_B[0]).slice(0, 5)] })).toBe(
      'schedule-row-shape-mismatch',
    );
  });
  test('schedule-row-number-invalid', async () => {
    for (const number of ['א', '0', '1.0', ''])
      expect(await scheduleReason(scheduleB({ number }))).toBe('schedule-row-number-invalid');
  });
  test('schedule-numbering-gap: a gap, a repeat or a restart, on a page or across pages', async () => {
    const rows = f.SCHEDULE_B.map(f.paymentCells);
    expect(await scheduleReason({ rows: [rows[0], rows[2]] })).toBe('schedule-numbering-gap');
    expect(await scheduleReason({ rows: [rows[0], rows[0], rows[1], rows[2]] })).toBe('schedule-numbering-gap');
    expect(await scheduleReason({ rows: [rows[1], rows[2]] })).toBe('schedule-numbering-gap');
    expect(await scheduleReason(pageOne, pageOne)).toBe('schedule-numbering-gap');
    expect(await scheduleReason(pageOne, { ...pageTwo, rows: f.SCHEDULE_A.slice(51).map(f.paymentCells) })).toBe(
      'schedule-numbering-gap',
    );
  });
  test('schedule-row-date-invalid', async () => {
    expect(await scheduleReason(scheduleB({ date: '15/10/2026' }))).toBe('schedule-row-date-invalid');
    expect(await scheduleReason(scheduleB({ date: '31/09/26' }))).toBe('schedule-row-date-invalid');
  });
  test('schedule-dates-not-increasing: on a page or across pages', async () => {
    expect(await scheduleReason(scheduleB({ date: '15/11/26' }))).toBe('schedule-dates-not-increasing');
    expect(await scheduleReason(scheduleB({ date: '15/12/26' }))).toBe('schedule-dates-not-increasing');
    const late = f.SCHEDULE_A.slice(50).map((p, i) => f.paymentCells(i ? p : { ...p, date: '15/05/28' }));
    expect(await scheduleReason(pageOne, { ...pageTwo, rows: late })).toBe('schedule-dates-not-increasing');
  });
  test('schedule-row-amount-invalid', async () => {
    expect(await scheduleReason(scheduleB({ principal: '1,000.0' }))).toBe('schedule-row-amount-invalid');
    expect(await scheduleReason(scheduleB({ balance: '' }))).toBe('schedule-row-amount-invalid');
    expect(await scheduleReason(scheduleB({ interest: '-30.00' }))).toBe('schedule-row-amount-invalid');
  });
  test('schedule-row-sum-mismatch: principal and interest must make the payment to the agora', async () => {
    expect(await scheduleReason(scheduleB({ total: '1,030.01' }))).toBe('schedule-row-sum-mismatch');
  });
  test('schedule-totals-invalid: a stated total missing or unreadable', async () => {
    expect(await scheduleReason({ totals: { ...f.SCHEDULE_B_TOTALS, principal: null } })).toBe(
      'schedule-totals-invalid',
    );
    expect(await scheduleReason({ totals: { ...f.SCHEDULE_B_TOTALS, interest: 'שישים' } })).toBe(
      'schedule-totals-invalid',
    );
    expect(await scheduleReason({ totals: { ...f.SCHEDULE_B_TOTALS, payments: null } })).toBe(
      'schedule-totals-invalid',
    );
  });
  test('schedule-totals-changed: the stated totals differ between pages', async () => {
    expect(await scheduleReason(pageOne, { ...pageTwo, totals: { ...f.SCHEDULE_A_TOTALS, payments: '1.00' } })).toBe(
      'schedule-totals-changed',
    );
  });
  test('schedule-principal-total-mismatch: a paid-off schedule over or under the stated principal', async () => {
    expect(await scheduleReason({ totals: { ...f.SCHEDULE_B_TOTALS, principal: '2,999.99' } })).toBe(
      'schedule-principal-total-mismatch',
    );
    expect(await scheduleReason({ totals: { ...f.SCHEDULE_B_TOTALS, principal: '3,000.01' } })).toBe(
      'schedule-principal-total-mismatch',
    );
  });
  test('a schedule that stops short of its last payment is unavailable, whatever its pager shows', async () => {
    const short = f.SCHEDULE_A.slice(50, 59).map(f.paymentCells);
    for (const next of ['type="button"', 'type="button" disabled'])
      expect(await scheduleReason(pageOne, { ...pageTwo, next, rows: short })).toBe('schedule-last-balance-not-zero');
  });
  test('schedule-interest-total-mismatch', async () => {
    expect(await scheduleReason({ totals: { ...f.SCHEDULE_B_TOTALS, interest: '60.01' } })).toBe(
      'schedule-interest-total-mismatch',
    );
  });
  test('schedule-payments-total-mismatch', async () => {
    expect(await scheduleReason({ totals: { ...f.SCHEDULE_B_TOTALS, payments: '3,059.99' } })).toBe(
      'schedule-payments-total-mismatch',
    );
  });
});

describe('clicks', () => {
  const clicks = () => page.evaluate(() => (window as unknown as { opened: string[] }).opened);
  const clickLink = (loanNumber: string) =>
    page.evaluate(clickMizrahiScheduleLink, {
      tableId: MIZRAHI_LOANS_SPEC.tableId,
      loanNumber,
      linkText: MIZRAHI_SCHEDULE_LINK,
    });
  const recorder =
    '<script>window.opened = []; window.openSchedule = function (n) { window.opened.push(n); };</script>';
  test('a loan number is matched whole: a number that begins, ends or sits inside another is another loan', async () => {
    const numbers = ['44001234', '4400123456', '994400123456', '0012345'];
    const rows = numbers.map(number =>
      f.loanCells({ ...f.LOAN_A, number, link: f.LOAN_A.link.replace(f.LOAN_A.number, number) }),
    );
    for (const number of numbers) {
      await page.setContent(f.loansHtml({ extra: recorder, rows }));
      expect(await clickLink(number)).toBe('clicked');
      expect(await clicks()).toEqual([number]);
    }
    await page.setContent(f.loansHtml({ extra: recorder, rows }));
    for (const part of ['4400', '440012345', '123456', '4400123456994400123456', ''])
      expect(await clickLink(part)).toBe('row-missing');
    expect(await clicks()).toEqual([]);
  });
  test('the schedule link of exactly the asked loan is clicked, once', async () => {
    await page.setContent(f.loansHtml({ extra: recorder }));
    expect(await clickLink('4400987654')).toBe('clicked');
    expect(await clicks()).toEqual(['4400987654']);
  });
  test('nothing is clicked for an unknown or repeated loan number, or without exactly one link', async () => {
    await page.setContent(f.loansHtml({ extra: recorder, rows: [f.loanCells(f.LOAN_A), f.loanCells(f.LOAN_A)] }));
    expect(await clickLink('4400123456')).toBe('row-missing');
    expect(await clickLink('4400000000')).toBe('row-missing');
    await page.setContent(f.loansHtml({ extra: recorder, rows: [loan({ link: f.LOAN_A.link + f.LOAN_A.link })] }));
    expect(await clickLink('4400123456')).toBe('link-missing');
    await page.setContent(f.loansHtml({ extra: recorder, rows: [loan({ link: 'לוח סילוקין' })] }));
    expect(await clickLink('4400123456')).toBe('link-missing');
    expect(await clicks()).toEqual([]);
  });
  test('one of the two pager "next" controls is clicked, once', async () => {
    const counter =
      '<script>window.opened = []; document.addEventListener("click", function (e) { if (e.target.classList.contains("rgPageNext")) window.opened.push("next"); });</script>';
    await page.setContent(f.scheduleHtml({ ...pageOne, extra: counter }));
    expect(await page.evaluate(clickMizrahiGridNext, MIZRAHI_SCHEDULE_SPEC.tableId)).toBe('clicked');
    expect(await clicks()).toEqual(['next']);
    await page.setContent(f.scheduleHtml({ extra: counter }));
    expect(await page.evaluate(clickMizrahiGridNext, MIZRAHI_SCHEDULE_SPEC.tableId)).toBe('control-missing');
    await page.setContent(f.scheduleHtml({ ...pageOne, next: 'type="button" disabled', extra: counter }));
    expect(await page.evaluate(clickMizrahiGridNext, MIZRAHI_SCHEDULE_SPEC.tableId)).toBe('control-missing');
    expect(await clicks()).toEqual([]);
  });
});
