// Synthetic documents only, built to the structure of the bank's shekel loans
// page and of one loan's repayment schedule. Every loan number, amount, date,
// rate and name here is invented.
const RLM = '‏';
const LRM = '‎';
const NBSP = ' ';

export const LOAN_HEADERS = [
  'מספר הלוואה',
  'סוג הלוואה',
  'תאריך ערך',
  'תאריך סיום',
  'HalTaaBitsua2Z',
  '% ריבית',
  '% ריבית',
  '% ריבית',
  '% ריבית',
  '% ריבית',
  'סכום הלוואה מקורי',
  'יתרה משוערכת',
  'מטרת הלוואה',
  'PirutHalvaa',
  '',
];
export const LOAN_HIDDEN_COLUMNS = [4, 5, 6, 7, 8, 13];
export const SCHEDULE_HEADERS = [
  'מספר תשלום',
  'תאריך חיוב',
  'תשלום על חשבון הקרן',
  'תשלום על חשבון הריבית',
  'סך החזר חודשי',
  'יתרת הקרן',
];

export interface FixtureLoan {
  number: string;
  type: string;
  valueDate: string;
  endDate: string;
  valueDateLong: string;
  baseRate: string;
  unverified: string;
  linkage: string;
  rateHidden: string;
  rate: string;
  original: string;
  balance: string;
  purpose: string;
  link: string;
}
const scheduleLink = (number: string) =>
  `<a href="#" onclick="if (top.openSchedule) top.openSchedule('${number}'); return false;">לוח סילוקין</a>`;
export const LOAN_A: FixtureLoan = {
  number: '4400123456',
  type: 'הלוואה לכל מטרה',
  valueDate: '15/03/24',
  endDate: '15/03/29',
  valueDateLong: '15/03/2024',
  baseRate: 'פריים',
  unverified: '1.25',
  linkage: 'לא צמוד למדד',
  rateHidden: '7.25',
  rate: '7.25',
  original: '60,000.00',
  // Direction marks around a number, as the bank's pages carry them.
  balance: `${RLM}41,234.56${LRM}`,
  purpose: 'שיפוץ',
  link: scheduleLink('4400123456'),
};
export const LOAN_B: FixtureLoan = {
  number: '4400987654',
  type: 'הלוואת רכב',
  valueDate: '15/09/26',
  endDate: '15/12/26',
  valueDateLong: '15/09/2026',
  baseRate: 'קבועה',
  unverified: '0.00',
  linkage: 'לא צמוד למדד',
  rateHidden: '5.5',
  rate: '5.50%',
  original: '3,000.00',
  balance: '2,500.44',
  purpose: 'רכב',
  link: scheduleLink('4400987654'),
};
// 41,234.56 + 2,500.44
export const LOANS_TOTAL = `₪${NBSP}43,735.00`;

export function loanCells(loan: FixtureLoan): string[] {
  return [
    loan.number,
    loan.type,
    loan.valueDate,
    loan.endDate,
    loan.valueDateLong,
    loan.baseRate,
    loan.unverified,
    loan.linkage,
    loan.rateHidden,
    `<a href="#">${loan.rate}</a>`,
    loan.original,
    loan.balance,
    loan.purpose,
    '',
    loan.link,
  ];
}

export interface LoansPage {
  title: string;
  heading: string | null;
  container: boolean;
  table: boolean;
  headers: string[] | null;
  hiddenColumns: number[];
  rows: string[][];
  // Raw rows placed in the grid's body after the data rows.
  bodyExtra: string;
  // Raw rows placed in the grid's head after the header row.
  headExtra: string;
  totalCaption: string;
  total: string | null;
  asOfCaption: string;
  asOf: string | null;
  // Raw markup placed after the grid and its labels.
  extra: string;
}
const LOANS_DEFAULTS: LoansPage = {
  title: 'פירוט הלוואות שקליות',
  heading: 'פירוט הלוואות שקליות',
  container: true,
  table: true,
  headers: LOAN_HEADERS,
  hiddenColumns: LOAN_HIDDEN_COLUMNS,
  rows: [loanCells(LOAN_A), loanCells(LOAN_B)],
  bodyExtra: '',
  headExtra: '',
  totalCaption: 'סך יתרה משוערכת:',
  total: LOANS_TOTAL,
  asOfCaption: 'נכון לתאריך-',
  asOf: '02/12/26',
  extra: '',
};
const hide = (hidden: boolean) => (hidden ? ' style="display:none"' : '');

export function loanRowsHtml(rows: string[][], hiddenColumns = LOAN_HIDDEN_COLUMNS): string {
  return rows
    .map(
      (cells, r) =>
        `<tr class="${r % 2 ? 'rgAltRow' : 'rgRow'}">${cells
          .map((c, i) => `<td${hide(hiddenColumns.includes(i))}>${c}</td>`)
          .join('')}</tr>`,
    )
    .join('');
}
export function loansHtml(overrides: Partial<LoansPage> = {}): string {
  const page = { ...LOANS_DEFAULTS, ...overrides };
  const p = 'ctl00_ContentPlaceHolder2_';
  const head = page.headers
    ? `<thead><tr>${page.headers
        .map((h, i) => `<th scope="col" class="rgHeader"${hide(page.hiddenColumns.includes(i))}>${h}</th>`)
        .join('')}</tr>${page.headExtra}</thead>`
    : '';
  const body = loanRowsHtml(page.rows, page.hiddenColumns);
  const table = page.table
    ? `<table id="${p}grvHalv_ctl00" class="rgMasterTable">${head}<tbody>${body}${page.bodyExtra}</tbody></table>`
    : '';
  return `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><title>${page.title}</title></head><body>
${page.heading === null ? '' : `<h1 id="titleDiv">${page.heading}</h1>`}
${page.container ? `<div id="${p}grvHalv" class="RadGrid">${table}</div>` : table}
<span id="${p}lblcapYitra">${page.totalCaption}</span>
${page.total === null ? '' : `<span id="${p}lblYitra">${page.total}</span>`}
<span id="${p}lblcapDate">${page.asOfCaption}</span>
${page.asOf === null ? '' : `<span id="${p}lblDate">${page.asOf}</span>`}
${page.extra}</body></html>`;
}

export interface FixturePayment {
  number: string;
  date: string;
  principal: string;
  interest: string;
  total: string;
  balance: string;
}
export const money = (agorot: number): string => {
  const whole = Math.floor(agorot / 100).toString();
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${String(agorot % 100).padStart(2, '0')}`;
};
// Equal principal parts and falling interest, one payment a month.
export function payments(
  count: number,
  principal: number,
  interestStep: number,
  firstMonth: number,
  year: number,
): FixturePayment[] {
  return Array.from({ length: count }, (_, i) => {
    const month = firstMonth - 1 + i;
    const interest = (count - i) * interestStep;
    return {
      number: String(i + 1),
      date: `15/${String((month % 12) + 1).padStart(2, '0')}/${String((year + Math.floor(month / 12)) % 100).padStart(2, '0')}`,
      principal: money(principal),
      interest: money(interest),
      total: money(principal + interest),
      balance: money(principal * (count - i - 1)),
    };
  });
}
// Loan A: 60 payments of 1,000.00 principal. Interest 315.00 falling by 5.25.
export const SCHEDULE_A = payments(60, 100000, 525, 4, 24);
export const SCHEDULE_A_TOTALS = { principal: '60,000.00', interest: '9,607.50', payments: '69,607.50' };
// Loan B: 3 payments of 1,000.00 principal. Interest 30.00 falling by 10.00.
export const SCHEDULE_B = payments(3, 100000, 1000, 10, 26);
export const SCHEDULE_B_TOTALS = { principal: '3,000.00', interest: '60.00', payments: '3,060.00' };

export const paymentCells = (p: FixturePayment): string[] => [
  p.number,
  p.date,
  p.principal,
  `${RLM}${p.interest}`,
  p.total,
  p.balance,
];

export interface SchedulePage {
  title: string;
  table: boolean;
  headers: string[] | null;
  rows: string[][];
  bodyExtra: string;
  headExtra: string;
  pager: boolean;
  // Attributes of the pager's "next" controls.
  next: string;
  pagerText: string;
  totals: { principal: string | null; interest: string | null; payments: string | null };
  interestId: string;
  extra: string;
}
const SCHEDULE_DEFAULTS: SchedulePage = {
  title: 'לוח סילוקין להלוואה',
  table: true,
  headers: SCHEDULE_HEADERS,
  rows: SCHEDULE_B.map(paymentCells),
  bodyExtra: '',
  headExtra: '',
  pager: false,
  next: 'type="button"',
  pagerText: '1 - 50',
  totals: SCHEDULE_B_TOTALS,
  interestId: 'lblTashRibi',
  extra: '',
};
// The grid's pager, as it sits in both the head and the foot of the table: a
// row holding a nested table with a head, cells and controls of its own.
const pagerRow = (page: SchedulePage) =>
  `<tr class="rgPager"><td colspan="6"><table summary="pager"><thead><tr><th scope="col"></th><th scope="col"></th></tr></thead><tbody><tr><td class="rgPagerCell">
<input type="button" class="rgPageFirst"><input type="button" class="rgPagePrev">
<input ${page.next} class="rgPageNext"><input type="button" class="rgPageLast">
</td><td><span class="rgInfoPart">${page.pagerText}</span></td></tr></tbody></table></td></tr>`;

export function scheduleRowsHtml(rows: string[][]): string {
  return rows
    .map((cells, r) => `<tr class="${r % 2 ? 'rgAltRow' : 'rgRow'}">${cells.map(c => `<td>${c}</td>`).join('')}</tr>`)
    .join('');
}
export function scheduleHtml(overrides: Partial<SchedulePage> = {}): string {
  const page = { ...SCHEDULE_DEFAULTS, ...overrides };
  const p = 'ctl00_ContentPlaceHolder1_';
  const pager = page.pager ? pagerRow(page) : '';
  const header = page.headers
    ? `<tr>${page.headers.map(h => `<th scope="col" class="rgHeader">${h}</th>`).join('')}</tr>`
    : '';
  const table = page.table
    ? `<table id="${p}grvHalv_ctl00" class="rgMasterTable"><thead>${pager}${header}${page.headExtra}</thead><tfoot>${pager}</tfoot><tbody>${scheduleRowsHtml(page.rows)}${page.bodyExtra}</tbody></table>`
    : '';
  const total = (id: string, value: string | null) => (value === null ? '' : `<span id="${p}${id}">${value}</span>`);
  return `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><title>${page.title}</title></head><body>
<form method="post"><div class="RadGrid">${table}</div></form>
<span id="${p}lblCapSikum">סה"כ תשלומים</span>
<span id="${p}lblcapTashKeren">קרן</span>${total('lblTashKeren', page.totals.principal)}
<span id="${p}lblcapTashRibit">ריבית</span>${total(page.interestId, page.totals.interest)}
<span id="${p}lblcapSuchTash">סך הכל</span>${total('lblSuchTash', page.totals.payments)}
${page.extra}</body></html>`;
}

// In the page: the pager swaps the grid's rows in place, as a grid that
// refreshes itself without reloading its document does.
export function swappingPagerScript(pages: string[][][]): string {
  const bodies = JSON.stringify(pages.map(scheduleRowsHtml));
  return `<script>(function () {
  var bodies = ${bodies};
  var shown = 0;
  document.addEventListener('click', function (event) {
    if (!event.target.classList || !event.target.classList.contains('rgPageNext')) return;
    event.preventDefault();
    if (shown + 1 >= bodies.length) return;
    shown += 1;
    setTimeout(function () {
      document.querySelector('#ctl00_ContentPlaceHolder1_grvHalv_ctl00').tBodies[0].innerHTML = bodies[shown];
    }, 30);
  });
})();</script>`;
}

// The application around the two documents: one page whose side menu changes
// its route in place, without loading a document. The loans route holds the
// legacy frame, which holds the frame with the loans document. A schedule opens
// as one more frame in the top document, named by the portal.
export const OPEN_SCHEDULE_POPUP = `var holder = document.createElement('div');
  holder.className = 'ng-star-inserted miz-status-notification-container';
  var frame = document.createElement('iframe');
  frame.name = 'sharedPopup';
  frame.src = '/Online/Loan/P512.aspx?misHalvaa=' + number;
  holder.appendChild(frame);
  document.body.appendChild(holder);`;
export const DEPOSITS_PATH = '/OnlineApp/hs/legacy/root-main-hs-myDeposits';
export const SECTION_PATH = '/OnlineApp/mashkanta/legacy/root-main-mashkanta-mash';
export const LOANS_PATH = '/OnlineApp/mashkanta/legacy/legacy-Loan-P060';
export const LEGACY_FRAME =
  '<iframe id="legacyIframe" name="legacyIframe" class="legacyIframe legacy-Loan-P060" src="/OnlineApp/ngOnline/index.html#/empty-page/"></iframe>';
export const SECTION_LINK_HTML = `<a href="${SECTION_PATH}">הלוואות ומשכנתאות</a>`;
export const LOANS_LINK_HTML = `<a href="${LOANS_PATH}">פירוט הלוואות שקליות</a>`;
export const LEAVE_PATH = '/OnlineApp/mashkanta/legacy/legacy-Loan-P513';
export const LEAVE_LINK_HTML = `<a href="${LEAVE_PATH}">פירוט הלוואות במט''ח</a>`;
// The submenu as observed: the loans link and three siblings, labels invented.
export const MENU_HTML = `<a href="${DEPOSITS_PATH}">פיקדונות וחסכונות</a>
${SECTION_LINK_HTML}
<ul id="loansSubmenu">
<li>${LOANS_LINK_HTML}</li>
<li>${LEAVE_LINK_HTML}</li>
<li><a href="/OnlineApp/mashkanta/legacy/legacy-Loan-P461">קישור ב</a></li>
<li><a href="/OnlineApp/mashkanta/legacy/legacy-Loan-P078">קישור ג</a></li>
</ul>`;
export interface AppShell {
  menu: string;
  // The submenu is on screen only inside the loans section. False: always.
  collapsed: boolean;
  // What the loans route shows on each visit to it, the last one repeated.
  loans: string[];
  // What other routes show, by path.
  routes: Record<string, string>;
  // An open schedule popup is left in place when the route changes.
  keepPopup: boolean;
  // Once the loans route was shown, what it shows is kept on every route after.
  holdLoans: boolean;
  // Once the route with this path was shown, what it shows is kept on every route after.
  holdFrom: string | null;
  // How long after a click the new route is shown.
  renderMs: number;
  // Script run after each route is shown, with `path` and `visits` in scope.
  after: string;
  // Markup outside the route's outlet, there from the start.
  extra: string;
  open: string;
}
// A link marked data-dead is clicked and leads nowhere. Every click on a menu
// link is kept in window.menuClicks, as the path it leads to, and whether the
// route's outlet still held a frame at that moment in window.framesAtClick.
export function appShellHtml(overrides: Partial<AppShell> = {}): string {
  const o: AppShell = {
    menu: MENU_HTML,
    collapsed: true,
    loans: [LEGACY_FRAME],
    routes: {},
    keepPopup: false,
    holdLoans: false,
    holdFrom: null,
    renderMs: 0,
    after: '',
    extra: '',
    open: OPEN_SCHEDULE_POPUP,
    ...overrides,
  };
  const config = {
    loansPath: LOANS_PATH,
    loans: o.loans,
    routes: o.routes,
    collapsed: o.collapsed,
    keepPopup: o.keepPopup,
    holdLoans: o.holdLoans,
    holdFrom: o.holdFrom,
    renderMs: o.renderMs,
  };
  return `<!doctype html><html><head><meta charset="utf-8"><title>portal</title></head><body>
<nav id="sideMenu">${o.menu}</nav><main id="outlet"></main>${o.extra}
<script>(function () {
  var config = ${JSON.stringify(config)};
  var visits = 0;
  var held = false;
  window.menuClicks = [];
  window.framesAtClick = [];
  function render() {
    var path = location.pathname;
    var submenu = document.getElementById('loansSubmenu');
    if (submenu && config.collapsed) submenu.style.display = path.indexOf('/OnlineApp/mashkanta/') === 0 ? '' : 'none';
    if (!config.keepPopup)
      document.querySelectorAll('.miz-status-notification-container').forEach(function (e) { e.remove(); });
    if (config.holdLoans && visits) return;
    if (held) return;
    if (path === config.holdFrom) held = true;
    var html = config.routes[path] || '';
    if (path === config.loansPath) {
      html = config.loans[Math.min(visits, config.loans.length - 1)];
      visits += 1;
    }
    document.getElementById('outlet').innerHTML = html;
    ${o.after}
  }
  document.addEventListener('click', function (event) {
    var a = event.target.closest ? event.target.closest('#sideMenu a') : null;
    if (!a) return;
    event.preventDefault();
    var url = new URL(a.href);
    window.menuClicks.push(url.pathname);
    window.framesAtClick.push(!!document.querySelector('#outlet iframe'));
    if (a.hasAttribute('data-dead') || url.pathname === location.pathname) return;
    history.pushState(null, '', url.pathname);
    if (config.renderMs) setTimeout(render, config.renderMs);
    else render();
  });
  render();
})();
window.openSchedule = function (number) {
  ${o.open}
};</script></body></html>`;
}
// The application's frame around the loans page copies that page's title, as
// observed, with no heading and no grid of its own.
export const PORTAL_MIDDLE_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>פירוט הלוואות שקליות</title></head><body>
<iframe id="contentFrame" name="contentFrame" class="sky-frame" src="/Online/Loan/P060.aspx"></iframe></body></html>`;
