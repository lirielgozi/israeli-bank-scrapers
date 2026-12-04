import { type Browser, type Page } from 'puppeteer';
import {
  FIXTURE_ORIGIN,
  HANG,
  closeFixtureBrowser,
  launchFixtureBrowser,
  serveFixtures,
} from '../tests/fixture-browser';
import fixture from './fixtures/mizrahi-products';
import { readMizrahiProducts } from './mizrahi-products';

// The mortgage and deposits reads against a synthetic local portal: a menu and
// one frame whose content the menu selects. Entirely invented values, and a
// browser that cannot reach any host.
const MENU =
  '<a href="#mortgage">הלוואות ומשכנתאות</a>' +
  '<a id="mainMenu" href="/OnlineApp/hs/legacy/root-main-hs-myDeposits">פיקדונות וחסכונות</a>';
const table = (headers: string[], rows: string[][], attributes = '') =>
  `<table ${attributes}><thead><tr>${headers.map(h => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows
    .map(r => `<tr role="button">${r.map(v => `<td>${v}</td>`).join('')}</tr>`)
    .join('')}</tbody></table>`;
const HEADER = '<div class="sky-mash-header">כותרת</div>';
const TRACKS = table(fixture.mortgage.headers, fixture.mortgage.rows);
const MORTGAGE = `${HEADER}<div class="sky-maslolim">${TRACKS}</div>`;
const cards = (records: Array<{ fields: Record<string, string> }>) =>
  `<ul>${records
    .map(
      r =>
        `<li class="deposit-cube">${Object.entries(r.fields)
          .map(([k, v]) => `<div class="sky-deposit-details"><div>${k}</div><div>${v}</div></div>`)
          .join('')}</li>`,
    )
    .join('')}</ul>`;
const FILTER = '<li class="active">הכל (2)</li>';
// The hidden table is a template the page keeps beside the cards.
const TEMPLATE = '<table hidden><tr><th>צברת עד כה</th></tr></table>';
const depositsHtml = (inner: string) => `<div class="sky-my-deposits">${inner}</div>`;
const DEPOSITS = depositsHtml(FILTER + TEMPLATE + cards(fixture.deposits.records));

interface Portal {
  menu: string;
  mortgage: string;
  deposits: string;
  // Attributes of the frame the menu fills.
  frame: string;
  // Content of a second frame, loaded before anything is read.
  second: string | null;
  secondFrame: string;
  // Content the first frame holds from the start, whatever the menu does.
  fixed: string | null;
}
const PORTAL: Portal = {
  menu: MENU,
  mortgage: MORTGAGE,
  deposits: DEPOSITS,
  frame: '',
  second: null,
  secondFrame: '',
  fixed: null,
};

let browser: Browser;
let page: Page;
beforeAll(async () => {
  browser = await launchFixtureBrowser();
  page = await browser.newPage();
});
afterAll(async () => {
  await closeFixtureBrowser(browser);
});

async function read(overrides: Partial<Portal> = {}) {
  const portal = { ...PORTAL, ...overrides };
  await page.setContent(
    `${portal.menu}<iframe id="content" ${portal.frame}></iframe>${
      portal.second === null ? '' : `<iframe id="second" ${portal.secondFrame}></iframe>`
    }`,
  );
  await page.evaluate(async ({ mortgage, deposits, second, fixed }) => {
    const frames = document.querySelectorAll('iframe');
    const load = (frame: HTMLIFrameElement, html: string) =>
      new Promise(resolve => {
        frame.addEventListener('load', resolve, { once: true });
        frame.srcdoc = html;
      });
    if (second !== null) await load(frames[1], second);
    if (fixed !== null) await load(frames[0], fixed);
    document.querySelectorAll('a').forEach(a =>
      a.addEventListener('click', e => {
        e.preventDefault();
        if (fixed === null) frames[0].srcdoc = a.id ? deposits : mortgage;
      }),
    );
  }, portal);
  return readMizrahiProducts(page, { componentMs: 400, loans: { origin: FIXTURE_ORIGIN } });
}
const mortgageReason = async (overrides: Partial<Portal>) => {
  const result = await read(overrides);
  expect(result.mortgage).toBeNull();
  return result.mortgageReason;
};
const depositsReason = async (overrides: Partial<Portal>) => {
  const result = await read(overrides);
  expect(result.deposits).toBeNull();
  return result.depositsReason;
};

describe('a successful read is what it was, with a null reason beside it', () => {
  test('six tracks and two cards from the frame the menu fills', async () => {
    const result = await read();
    expect(Object.keys(result)).toEqual(['scope', 'mortgage', 'mortgageReason', 'deposits', 'depositsReason', 'loans']);
    expect(result.scope).toBe('connection');
    expect(result.mortgageReason).toBeNull();
    expect(result.depositsReason).toBeNull();
    expect(result.mortgage).toEqual({
      source: 'mizrahi-mortgage-composition',
      accountBinding: null,
      bankAsOf: null,
      headerTotal: null,
      tracks: [
        { name: 'מסלול בדיקה א', balance: 20501.11, currency: 'ILS', actualInterestRatePercent: 3.125 },
        { name: 'מסלול בדיקה ב', balance: 31602.22, currency: 'ILS', actualInterestRatePercent: 4.375 },
        { name: 'מסלול בדיקה ג', balance: 42703.33, currency: 'ILS', actualInterestRatePercent: 2.875 },
        { name: 'מסלול בדיקה ג', balance: 53804.44, currency: 'ILS', actualInterestRatePercent: 3.625 },
        { name: 'מסלול בדיקה ג', balance: 64905.55, currency: 'ILS', actualInterestRatePercent: 4.125 },
        { name: 'מסלול בדיקה ג', balance: 75106.66, currency: 'ILS', actualInterestRatePercent: 2.625 },
      ],
    });
    expect(result.deposits).toEqual({
      source: 'mizrahi-deposit-cards',
      accountBinding: null,
      bankAsOf: null,
      total: null,
      totalLabel: 'סה"כ פיקדונות כולל רווחים (ללא ניכוי מס)',
      records: [
        {
          accumulated: 12345,
          valuation: 12356.78,
          currency: 'ILS',
          interestRatePercent: 2.13,
          firstDepositDate: '2028-04-03',
          maturityDate: '2029-04-03',
        },
        {
          accumulated: 23456,
          valuation: 23489.12,
          currency: 'ILS',
          interestRatePercent: 3.88,
          firstDepositDate: '2028-06-05',
          maturityDate: '2029-06-05',
        },
      ],
    });
    // The loans read ran last and, off the bank's application, asked for nothing.
    expect(result.loans).toEqual({
      source: 'mizrahi-shekel-loans',
      status: 'unavailable',
      reason: 'loans-origin-unexpected',
    });
  });
  test('a hidden frame holding the same components does not disturb the visible one', async () => {
    const result = await read({ second: MORTGAGE + DEPOSITS, secondFrame: 'style="visibility:hidden"' });
    expect(result.mortgage?.tracks).toHaveLength(6);
    expect(result.deposits?.records).toHaveLength(2);
    expect([result.mortgageReason, result.depositsReason]).toEqual([null, null]);
  });
  test('one component failing leaves the other as it is', async () => {
    const result = await read({ mortgage: '<p>אין</p>' });
    expect([result.mortgage, result.mortgageReason]).toEqual([null, 'mortgage-component-missing']);
    expect(result.deposits?.records).toHaveLength(2);
    expect(result.depositsReason).toBeNull();
  });
});

describe('the menu', () => {
  test('menu-link-missing', async () => {
    const result = await read({ menu: '<a href="#">עובר ושב</a>' });
    expect([result.mortgage, result.deposits]).toEqual([null, null]);
    expect([result.mortgageReason, result.depositsReason]).toEqual(['menu-link-missing', 'menu-link-missing']);
  });
  test('menu-link-missing: the deposits link must be the exact menu destination', async () => {
    const menu = MENU.replace('root-main-hs-myDeposits', 'root-main-hs-newDeposit');
    expect(await depositsReason({ menu })).toBe('menu-link-missing');
  });
  test('menu-link-hidden: the link is in the page but not on screen', async () => {
    const menu = `<div style="display:none">${MENU}</div>`;
    const result = await read({ menu });
    expect([result.mortgageReason, result.depositsReason]).toEqual(['menu-link-hidden', 'menu-link-hidden']);
  });
  test('menu-link-ambiguous', async () => {
    const result = await read({ menu: MENU + MENU });
    expect([result.mortgageReason, result.depositsReason]).toEqual(['menu-link-ambiguous', 'menu-link-ambiguous']);
  });
});

describe('the mortgage is unavailable, with its reason', () => {
  test('mortgage-component-missing', async () => {
    expect(await mortgageReason({ mortgage: HEADER })).toBe('mortgage-component-missing');
  });
  test('mortgage-table-missing', async () => {
    expect(await mortgageReason({ mortgage: `${HEADER}<div class="sky-maslolim">אין</div>` })).toBe(
      'mortgage-table-missing',
    );
  });
  test('mortgage-table-hidden', async () => {
    const hidden = table(fixture.mortgage.headers, fixture.mortgage.rows, 'style="display:none"');
    expect(await mortgageReason({ mortgage: `${HEADER}<div class="sky-maslolim">${hidden}</div>` })).toBe(
      'mortgage-table-hidden',
    );
  });
  test('mortgage-headers-mismatch', async () => {
    const renamed = table(['', 'שם המסלול', 'יתרה', 'ריבית בפועל'], fixture.mortgage.rows);
    expect(await mortgageReason({ mortgage: `${HEADER}<div class="sky-maslolim">${renamed}</div>` })).toBe(
      'mortgage-headers-mismatch',
    );
  });
  test('mortgage-table-ambiguous', async () => {
    expect(await mortgageReason({ mortgage: `${HEADER}<div class="sky-maslolim">${TRACKS}${TRACKS}</div>` })).toBe(
      'mortgage-table-ambiguous',
    );
  });
  test('mortgage-header-missing', async () => {
    expect(await mortgageReason({ mortgage: `<div class="sky-maslolim">${TRACKS}</div>` })).toBe(
      'mortgage-header-missing',
    );
  });
  test('mortgage-header-hidden', async () => {
    const hidden = '<div class="sky-mash-header" style="visibility:hidden">כותרת</div>';
    expect(await mortgageReason({ mortgage: `${hidden}<div class="sky-maslolim">${TRACKS}</div>` })).toBe(
      'mortgage-header-hidden',
    );
  });
  test('mortgage-headers-ambiguous', async () => {
    const twice = table([...fixture.mortgage.headers, 'יתרת המסלול'], fixture.mortgage.rows);
    expect(await mortgageReason({ mortgage: `${HEADER}<div class="sky-maslolim">${twice}</div>` })).toBe(
      'mortgage-headers-ambiguous',
    );
  });
  test('mortgage-no-rows: the table is there and its track rows are not', async () => {
    const plain = TRACKS.replace(/ role="button"/g, '');
    expect(await mortgageReason({ mortgage: `${HEADER}<div class="sky-maslolim">${plain}</div>` })).toBe(
      'mortgage-no-rows',
    );
  });
  test('mortgage-row-balance-invalid', async () => {
    const rows = [['', 'מסלול בדיקה א', '20,501.11', '3.125%']];
    expect(
      await mortgageReason({
        mortgage: `${HEADER}<div class="sky-maslolim">${table(fixture.mortgage.headers, rows)}</div>`,
      }),
    ).toBe('mortgage-row-balance-invalid');
  });
  test('mortgage-frame-hidden: the frame itself, or anything around it, is out of sight', async () => {
    expect(await mortgageReason({ frame: 'style="visibility:hidden"' })).toBe('mortgage-frame-hidden');
    expect(await mortgageReason({ frame: 'style="opacity:0"' })).toBe('mortgage-frame-hidden');
    // A frame with no height, or no width, is on the page and shows nothing.
    expect(await mortgageReason({ frame: 'style="height:0;border:0"' })).toBe('mortgage-frame-hidden');
    expect(await mortgageReason({ frame: 'style="width:0;border:0"' })).toBe('mortgage-frame-hidden');
    expect(await depositsReason({ frame: 'style="height:0;border:0"' })).toBe('deposits-frame-hidden');
    // The frame not displayed, and the frame inside an element that is not displayed.
    for (const menu of [`${MENU}<style>iframe { display: none }</style>`, `${MENU}<div style="display:none">`]) {
      const result = await read({ menu });
      expect([result.mortgage, result.deposits]).toEqual([null, null]);
      expect([result.mortgageReason, result.depositsReason]).toEqual([
        'mortgage-frame-hidden',
        'deposits-frame-hidden',
      ]);
    }
  });
  test('two-frames-matched: two visible frames hold the component in the same look', async () => {
    expect(await mortgageReason({ fixed: MORTGAGE, second: MORTGAGE })).toBe('two-frames-matched');
  });
});

describe('the deposits are unavailable, with their reason', () => {
  test('deposits-component-missing', async () => {
    expect(await depositsReason({ deposits: '<p>אין</p>' })).toBe('deposits-component-missing');
  });
  test('deposits-component-hidden', async () => {
    expect(await depositsReason({ deposits: `<div style="display:none">${DEPOSITS}</div>` })).toBe(
      'deposits-component-hidden',
    );
  });
  test('deposits-component-ambiguous', async () => {
    expect(await depositsReason({ deposits: DEPOSITS + DEPOSITS })).toBe('deposits-component-ambiguous');
  });
  test('deposits-filter-missing', async () => {
    expect(await depositsReason({ deposits: depositsHtml(cards(fixture.deposits.records)) })).toBe(
      'deposits-filter-missing',
    );
  });
  test('deposits-filter-ambiguous', async () => {
    expect(await depositsReason({ deposits: depositsHtml(FILTER + FILTER + cards(fixture.deposits.records)) })).toBe(
      'deposits-filter-ambiguous',
    );
  });
  test('deposits-filter-invalid', async () => {
    const filter = '<li class="active">פעילים</li>';
    expect(await depositsReason({ deposits: depositsHtml(filter + cards(fixture.deposits.records)) })).toBe(
      'deposits-filter-invalid',
    );
  });
  test('deposits-count-mismatch: the filter counts more cards than are shown', async () => {
    expect(await depositsReason({ deposits: depositsHtml(FILTER + cards(fixture.deposits.records.slice(1))) })).toBe(
      'deposits-count-mismatch',
    );
  });
  test('deposits-no-cards: an empty list is not evidence that deposits closed', async () => {
    expect(await depositsReason({ deposits: depositsHtml('<li class="active">הכל (0)</li>') })).toBe(
      'deposits-no-cards',
    );
  });
  test('deposits-amount-invalid', async () => {
    const records = fixture.deposits.records.map(r => ({ fields: { ...r.fields, 'צברת עד כה': '12,345' } }));
    expect(await depositsReason({ deposits: depositsHtml(FILTER + cards(records)) })).toBe('deposits-amount-invalid');
  });
  test('deposits-frame-hidden', async () => {
    expect(await depositsReason({ frame: 'style="visibility:hidden"' })).toBe('deposits-frame-hidden');
  });
  test('two-frames-matched: two visible frames hold the component in the same look', async () => {
    expect(await depositsReason({ fixed: DEPOSITS, second: DEPOSITS })).toBe('two-frames-matched');
  });
});

describe('a frame that never loads', () => {
  // The menu, the frame it fills, and one more frame whose request is never answered.
  async function readBeside(stuckFrame: string, componentMs?: number) {
    const stuck = await browser.newPage();
    try {
      await serveFixtures(stuck, url => (url.pathname === '/hang' ? HANG : null));
      // The stuck frame is added once the page is loaded: a page never finishes
      // loading around a frame that never answers.
      await stuck.setContent(`${MENU}<iframe id="content"></iframe><div id="beside"></div>`);
      await stuck.evaluate(
        ({ mortgage, deposits, frame }) => {
          const content = document.querySelectorAll('iframe')[0];
          (document.querySelector('#beside') as HTMLElement).innerHTML = frame;
          document.querySelectorAll('a').forEach(a =>
            a.addEventListener('click', e => {
              e.preventDefault();
              content.srcdoc = a.id ? deposits : mortgage;
            }),
          );
        },
        {
          mortgage: MORTGAGE,
          deposits: DEPOSITS,
          frame: `<iframe ${stuckFrame} src="${FIXTURE_ORIGIN}/hang"></iframe>`,
        },
      );
      // The same page, counting the calls that run inside the stuck frame.
      const hung = stuck.frames()[2];
      let entered = 0;
      const watched = new Proxy(stuck, {
        get(target, key) {
          const value: unknown = Reflect.get(target, key);
          if (key !== 'frames') return typeof value === 'function' ? (value.bind(target) as unknown) : value;
          return () =>
            target.frames().map(frame =>
              frame !== hung
                ? frame
                : new Proxy(frame, {
                    get(inner, innerKey) {
                      if (innerKey === 'evaluate') entered += 1;
                      const member: unknown = Reflect.get(inner, innerKey);
                      return typeof member === 'function' ? (member.bind(inner) as unknown) : member;
                    },
                  }),
            );
        },
      });
      const started = Date.now();
      const result = await readMizrahiProducts(watched, { componentMs, loans: { origin: FIXTURE_ORIGIN } });
      return { result, elapsed: Date.now() - started, entered };
    } finally {
      await stuck.close();
    }
  }
  test('a hidden one is skipped before anything runs inside it, and costs no time', async () => {
    // The real wait of 8 seconds per component: nothing here may come near it.
    const { result, elapsed, entered } = await readBeside('style="display:none"');
    expect(result.mortgage?.tracks).toHaveLength(6);
    expect(result.deposits?.records).toHaveLength(2);
    expect([result.mortgageReason, result.depositsReason]).toEqual([null, null]);
    expect(entered).toBe(0);
    expect(elapsed).toBeLessThan(2000);
  });
  test('a visible one costs the wait at most, and the component beside it is still read', async () => {
    const { result, elapsed, entered } = await readBeside('', 700);
    expect(result.mortgage?.tracks).toHaveLength(6);
    expect(result.deposits?.records).toHaveLength(2);
    expect(entered).toBeGreaterThan(0);
    expect(elapsed).toBeLessThan(3000);
  });
});

describe('the page itself fails', () => {
  // A stand-in page: one menu link that matches, and whatever else the test says.
  const stub = (parts: { click?: () => Promise<void>; links?: () => Promise<unknown[]> }): Page => {
    const link = { evaluate: () => Promise.resolve('shown'), click: parts.click ?? (() => Promise.resolve()) };
    return {
      $$: parts.links ?? (() => Promise.resolve([link])),
      frames: () => [],
      url: () => 'about:blank',
    } as unknown as Page;
  };
  const reasons = async (page: Page) => {
    const result = await readMizrahiProducts(page, { componentMs: 50, loans: { origin: FIXTURE_ORIGIN } });
    expect([result.mortgage, result.deposits]).toEqual([null, null]);
    expect(result.loans).toMatchObject({ status: 'unavailable', reason: 'loans-origin-unexpected' });
    return [result.mortgageReason, result.depositsReason];
  };
  test('menu-click-failed', async () => {
    expect(await reasons(stub({ click: () => Promise.reject(new Error('covered')) }))).toEqual([
      'menu-click-failed',
      'menu-click-failed',
    ]);
  });
  test('frames-unreadable: no frame could be looked at', async () => {
    expect(await reasons(stub({}))).toEqual(['frames-unreadable', 'frames-unreadable']);
  });
  test('read-failed: an unexpected error never escapes', async () => {
    expect(await reasons(stub({ links: () => Promise.reject(new Error('closed')) }))).toEqual([
      'read-failed',
      'read-failed',
    ]);
  });
  test('a menu that never answers costs the wait and no more', async () => {
    const never = () => new Promise<never>(() => undefined);
    const started = Date.now();
    expect(await reasons(stub({ links: never }))).toEqual(['read-failed', 'read-failed']);
    expect(await reasons(stub({ click: never }))).toEqual(['menu-click-failed', 'menu-click-failed']);
    expect(Date.now() - started).toBeLessThan(2000);
  });
  test('a frame in sight that never answers costs the wait and no more', async () => {
    // A frame with no frame around it is in sight, and this one never answers a look.
    const silent = { parentFrame: () => null, evaluate: () => new Promise(() => undefined) };
    const page = { ...stub({}), frames: () => [silent] } as unknown as Page;
    const started = Date.now();
    expect(await reasons(page)).toEqual(['frames-unreadable', 'frames-unreadable']);
    expect(Date.now() - started).toBeLessThan(2000);
  });
  test('a frame whose place in the page cannot be learned costs the wait and no more', async () => {
    const never = () => new Promise<never>(() => undefined);
    const main = { parentFrame: () => null };
    const missing = (isDeposit: boolean) => ({
      reason: isDeposit ? 'deposits-component-missing' : 'mortgage-component-missing',
    });
    // A frame inside the page: its place is asked of the page around it, in three calls.
    const framed = (frameElement: () => Promise<unknown>) => ({
      parentFrame: () => main,
      frameElement,
      evaluate: (_: unknown, isDeposit: boolean) => Promise.resolve(missing(isDeposit)),
    });
    const seen = { visible: true, holds: false };
    const element = (parts: { evaluate?: () => Promise<unknown>; dispose?: () => Promise<void> }) => ({
      evaluate: parts.evaluate ?? (() => Promise.resolve(seen)),
      dispose: parts.dispose ?? (() => Promise.resolve()),
    });
    const cases: Array<[() => Promise<unknown>, string[]]> = [
      // The frame's element never comes, or never says whether it is in sight: the frame is left out.
      [never, ['frames-unreadable', 'frames-unreadable']],
      [() => Promise.resolve(element({ evaluate: never })), ['frames-unreadable', 'frames-unreadable']],
      // The element is never let go of: the frame was seen, and is read.
      [
        () => Promise.resolve(element({ dispose: never })),
        ['mortgage-component-missing', 'deposits-component-missing'],
      ],
    ];
    for (const [frameElement, expected] of cases) {
      const page = { ...stub({}), frames: () => [framed(frameElement)] } as unknown as Page;
      const started = Date.now();
      expect(await reasons(page)).toEqual(expected);
      expect(Date.now() - started).toBeLessThan(2000);
    }
  });
  test('the loans are read last, after the mortgage and the deposits', async () => {
    const calls: string[] = [];
    const page = {
      $$: () => {
        calls.push('menu');
        return Promise.resolve([{ evaluate: () => Promise.resolve('shown'), click: () => Promise.resolve() }]);
      },
      frames: () => {
        calls.push('frames');
        return [];
      },
      url: () => {
        calls.push('loans');
        return 'about:blank';
      },
    } as unknown as Page;
    await readMizrahiProducts(page, { componentMs: 50, loans: { origin: FIXTURE_ORIGIN } });
    expect(calls.filter(call => call === 'menu')).toHaveLength(2);
    expect(calls.filter(call => call === 'loans')).toHaveLength(1);
    expect(calls.indexOf('loans')).toBe(calls.length - 1);
    expect(calls.lastIndexOf('frames')).toBeGreaterThan(calls.lastIndexOf('menu'));
  });
});
