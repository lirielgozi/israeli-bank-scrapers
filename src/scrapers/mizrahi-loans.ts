import type {
  MizrahiLoan,
  MizrahiLoanPayment,
  MizrahiLoanSchedule,
  MizrahiLoanScheduleReason,
  MizrahiLoansReason,
} from '../mizrahi-products';

// Reading and validation of the bank's shekel loans page and of one loan's
// repayment schedule. Nothing here navigates: the functions marked "in page"
// read a document, the rest are pure and decide on plain extracted data.
// Structure observed on 2026-12-03. Fail closed: a value is exact or absent.

export interface MizrahiGridSpec {
  containerId: string | null;
  tableId: string;
  labelIds: string[];
}
export interface RawGridCell {
  tag: string;
  text: string;
  hidden: boolean;
}
export interface RawGridRow {
  classes: string[];
  cells: RawGridCell[];
  // Texts of the links in the row's last cell.
  links: string[];
}
export interface RawGridDocument {
  readyState: string;
  title: string;
  headings: string[];
  containers: number;
  // Data rows anywhere under the container, to cross-check the table's own rows.
  containerDataRows: number;
  tables: number;
  tableInContainer: boolean;
  head: RawGridRow[];
  body: RawGridRow[];
  pagerRows: number;
  nextControls: number;
  labels: Record<string, string[]>;
  // When the document itself began, read from the page and never written. Two
  // reads with the same value are the same document, loaded once.
  timeOrigin?: number;
}

export const MIZRAHI_LOANS_TITLE = 'פירוט הלוואות שקליות';
export const MIZRAHI_SCHEDULE_TITLE = 'לוח סילוקין';
export const MIZRAHI_SCHEDULE_LINK = 'לוח סילוקין';
const LOANS_PREFIX = 'ctl00_ContentPlaceHolder2_';
const SCHEDULE_PREFIX = 'ctl00_ContentPlaceHolder1_';
const LOANS_LABELS = {
  totalCaption: `${LOANS_PREFIX}lblcapYitra`,
  total: `${LOANS_PREFIX}lblYitra`,
  asOfCaption: `${LOANS_PREFIX}lblcapDate`,
  asOf: `${LOANS_PREFIX}lblDate`,
};
const SCHEDULE_LABELS = {
  principal: [`${SCHEDULE_PREFIX}lblTashKeren`],
  // The interest total was noted without the final letter of its caption's id.
  // Either id is accepted, never both: the sum check decides what it holds.
  interest: [`${SCHEDULE_PREFIX}lblTashRibi`, `${SCHEDULE_PREFIX}lblTashRibit`],
  payments: [`${SCHEDULE_PREFIX}lblSuchTash`],
};
export const MIZRAHI_LOANS_SPEC: MizrahiGridSpec = {
  containerId: `${LOANS_PREFIX}grvHalv`,
  tableId: `${LOANS_PREFIX}grvHalv_ctl00`,
  labelIds: Object.values(LOANS_LABELS),
};
export const MIZRAHI_SCHEDULE_SPEC: MizrahiGridSpec = {
  containerId: null,
  tableId: `${SCHEDULE_PREFIX}grvHalv_ctl00`,
  labelIds: Object.values(SCHEDULE_LABELS).flat(),
};

// Header text and visibility by position. Four hidden columns share the
// visible rate column's header, so position is part of a column's identity.
// Column 6 holds a number whose meaning is not verified: it is never read.
const LOAN_COLUMNS: Array<{ header: string; hidden: boolean }> = [
  { header: 'מספר הלוואה', hidden: false },
  { header: 'סוג הלוואה', hidden: false },
  { header: 'תאריך ערך', hidden: false },
  { header: 'תאריך סיום', hidden: false },
  { header: 'HalTaaBitsua2Z', hidden: true },
  { header: '% ריבית', hidden: true },
  { header: '% ריבית', hidden: true },
  { header: '% ריבית', hidden: true },
  { header: '% ריבית', hidden: true },
  { header: '% ריבית', hidden: false },
  { header: 'סכום הלוואה מקורי', hidden: false },
  { header: 'יתרה משוערכת', hidden: false },
  { header: 'מטרת הלוואה', hidden: false },
  { header: 'PirutHalvaa', hidden: true },
  { header: '', hidden: false },
];
const SCHEDULE_HEADERS = [
  'מספר תשלום',
  'תאריך חיוב',
  'תשלום על חשבון הקרן',
  'תשלום על חשבון הריבית',
  'סך החזר חודשי',
  'יתרת הקרן',
];
const TOTAL_CAPTION = 'סך יתרה משוערכת';
const AS_OF_CAPTION = 'נכון לתאריך';
const MAX_LOAN_ROWS = 100;
const MAX_TEXT = 200;

// IN PAGE. Passed to evaluate(), so it is serialised: it must not use anything
// from this module's scope. It reads structure only and decides nothing.
export function extractMizrahiGridDocument(spec: MizrahiGridSpec): RawGridDocument {
  const byId = (id: string) => Array.from(document.querySelectorAll(`[id="${id}"]`));
  const readRow = (tr: HTMLTableRowElement) => ({
    classes: Array.from(tr.classList),
    cells: Array.from(tr.cells, cell => ({
      tag: cell.tagName.toLowerCase(),
      text: cell.textContent || '',
      hidden: getComputedStyle(cell).display === 'none',
    })),
    links: tr.cells.length
      ? Array.from(tr.cells[tr.cells.length - 1].querySelectorAll('a'), a => a.textContent || '')
      : [],
  });
  const containers = spec.containerId ? byId(spec.containerId) : [];
  const tables = byId(spec.tableId).filter(e => e.tagName === 'TABLE') as HTMLTableElement[];
  const table = tables.length === 1 ? tables[0] : null;
  const labels: Record<string, string[]> = {};
  for (const id of spec.labelIds) labels[id] = byId(id).map(e => e.textContent || '');
  return {
    readyState: document.readyState,
    title: document.title,
    headings: Array.from(document.querySelectorAll('h1[id="titleDiv"]'), e => e.textContent || ''),
    containers: containers.length,
    containerDataRows: containers.length === 1 ? containers[0].querySelectorAll('tr.rgRow, tr.rgAltRow').length : 0,
    tables: tables.length,
    tableInContainer: !!table && containers.length === 1 && containers[0].contains(table),
    // Own rows only: pager rows hold nested tables with rows and cells of their own.
    head: table && table.tHead ? Array.from(table.tHead.rows, readRow) : [],
    body: table ? Array.from(table.tBodies).flatMap(section => Array.from(section.rows, readRow)) : [],
    pagerRows: table ? table.querySelectorAll('tr.rgPager').length : 0,
    nextControls: table
      ? Array.from(table.querySelectorAll('.rgPageNext')).filter(e => !(e as HTMLInputElement).disabled).length
      : 0,
    labels,
    timeOrigin: performance.timeOrigin,
  };
}

// IN PAGE (serialised, self-contained). Clicks the one schedule link of the one
// data row that carries this loan number, or clicks nothing.
export function clickMizrahiScheduleLink(target: {
  tableId: string;
  loanNumber: string;
  linkText: string;
}): 'clicked' | 'row-missing' | 'link-missing' {
  const strip = (s: string | null) =>
    (s || '')
      .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  const tables = Array.from(document.querySelectorAll(`[id="${target.tableId}"]`)).filter(e => e.tagName === 'TABLE');
  if (tables.length !== 1) return 'row-missing';
  const rows = Array.from((tables[0] as HTMLTableElement).tBodies)
    .flatMap(section => Array.from(section.rows))
    .filter(
      row =>
        (row.classList.contains('rgRow') || row.classList.contains('rgAltRow')) &&
        row.cells.length > 0 &&
        strip(row.cells[0].textContent) === target.loanNumber,
    );
  if (rows.length !== 1) return 'row-missing';
  const last = rows[0].cells[rows[0].cells.length - 1];
  const links = Array.from(last.querySelectorAll('a')).filter(a => strip(a.textContent) === target.linkText);
  if (links.length !== 1) return 'link-missing';
  links[0].click();
  return 'clicked';
}

// IN PAGE (serialised, self-contained). The grid shows the same pager above and
// below its rows: exactly one enabled "next" control is clicked, once.
export function clickMizrahiGridNext(tableId: string): 'clicked' | 'control-missing' {
  const tables = Array.from(document.querySelectorAll(`[id="${tableId}"]`)).filter(e => e.tagName === 'TABLE');
  if (tables.length !== 1) return 'control-missing';
  const controls = Array.from(tables[0].querySelectorAll('.rgPageNext')).filter(e => !(e as HTMLInputElement).disabled);
  if (!controls.length) return 'control-missing';
  (controls[0] as HTMLElement).click();
  return 'clicked';
}

// A link of the application's side menu: where it leads, and its label.
export interface MizrahiMenuLink {
  path: string;
  label: string;
}
export type MizrahiMenuLinkState = 'shown' | 'clicked' | 'hidden' | 'missing' | 'ambiguous';

// IN PAGE (serialised, self-contained). Finds a side-menu link by where it leads
// first: its resolved address must be exactly this path on the document's own
// origin, opening in the same tab. Only a link on screen counts. When more than
// one such link is on screen, the label picks between them, and it never picks a
// link on its own. The one link found is clicked when asked, or nothing is.
export function findMizrahiMenuLink(target: MizrahiMenuLink & { click: boolean }): MizrahiMenuLinkState {
  const strip = (s: string | null) =>
    (s || '')
      .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  const leads = (a: HTMLAnchorElement) => {
    if (a.target && a.target !== '_self') return false;
    try {
      const url = new URL(a.href, document.baseURI);
      return url.origin === window.location.origin && url.pathname === target.path;
    } catch {
      return false;
    }
  };
  const links = Array.from(document.querySelectorAll('a[href]')).filter(
    (a): a is HTMLAnchorElement => a instanceof HTMLAnchorElement && leads(a),
  );
  if (!links.length) return 'missing';
  const shown = links.filter(a => {
    const box = a.getBoundingClientRect();
    if (!a.isConnected || !box.width || !box.height) return false;
    for (let e: Element | null = a; e; e = e.parentElement) {
      const style = getComputedStyle(e);
      if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
    }
    return true;
  });
  if (!shown.length) return 'hidden';
  const chosen = shown.length === 1 ? shown : shown.filter(a => strip(a.textContent) === target.label);
  if (chosen.length !== 1) return 'ambiguous';
  if (!target.click) return 'shown';
  chosen[0].click();
  return 'clicked';
}

// The bank's notice that the site is down, seen in the loans section during an
// outage on 2026-12-04.
export const MIZRAHI_SITE_UNAVAILABLE_TEXT = 'האתר אינו זמין כעת';

// IN PAGE (serialised, self-contained). Whether the notice is on screen in this
// document: the innermost elements whose text holds it, at least one of them
// with a box of some size, inside no ancestor that is not displayed, invisible,
// fully transparent, or of no size with its overflow cut off. Text that is in
// the document and not seen, a collapsed or transparent notice included, does
// not count.
export function hasMizrahiNotice(text: string): boolean {
  const strip = (s: string | null) =>
    (s || '').replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/\s+/g, ' ');
  const body = document.body;
  if (!body || !strip(body.textContent).includes(text)) return false;
  const holders = Array.from(body.querySelectorAll('*')).filter(
    e =>
      !['SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT'].includes(e.tagName) &&
      strip(e.textContent).includes(text) &&
      !Array.from(e.children).some(child => strip(child.textContent).includes(text)),
  );
  const seen = (e: Element) => {
    const own = e.getBoundingClientRect();
    if (!own.width || !own.height) return false;
    for (let current: Element | null = e; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0) return false;
      const box = current.getBoundingClientRect();
      if ((!box.width || !box.height) && style.overflow !== 'visible') return false;
    }
    return true;
  };
  return holders.some(seen);
}

// Direction marks are removed and every whitespace run, non-breaking included,
// becomes one space. Any other invisible character is left to fail the parse.
export const cleanMizrahiText = (s: string) =>
  s
    .replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

// Whole agorot, or null. Accepted: an optional shekel sign on one side, digits
// with complete thousands groups or none, and no decimals or exactly two.
export function parseMizrahiAgorot(raw: string): number | null {
  let s = cleanMizrahiText(raw);
  if (s.startsWith('₪')) s = s.slice(1).trimStart();
  else if (s.endsWith('₪')) s = s.slice(0, -1).trimEnd();
  const m = /^(0|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d{0,12})(?:\.(\d{2}))?$/.exec(s);
  if (!m) return null;
  const agorot = Number(m[1].replace(/,/g, '')) * 100 + Number(m[2] ?? '0');
  return Number.isSafeInteger(agorot) ? agorot : null;
}

function isoDate(year: number, month: string, day: string): string | null {
  const iso = `${String(year).padStart(4, '0')}-${month}-${day}`;
  const time = Date.parse(`${iso}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === iso ? iso : null;
}
// dd/mm/yy. The bank's two-digit years are read as 20yy.
export function parseMizrahiShortDate(raw: string): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{2})$/.exec(cleanMizrahiText(raw));
  return m ? isoDate(2000 + Number(m[3]), m[2], m[1]) : null;
}
// dd/mm/yyyy.
export function parseMizrahiLongDate(raw: string): string | null {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(cleanMizrahiText(raw));
  return m ? isoDate(Number(m[3]), m[2], m[1]) : null;
}
// A percentage from 0 to 100, with or without a percent sign on one side.
export function parseMizrahiRate(raw: string): number | null {
  let s = cleanMizrahiText(raw);
  if (s.startsWith('%')) s = s.slice(1).trimStart();
  else if (s.endsWith('%')) s = s.slice(0, -1).trimEnd();
  if (!/^(?:0|[1-9]\d{0,2})(?:\.\d{1,6})?$/.test(s)) return null;
  const rate = Number(s);
  return Number.isFinite(rate) && rate <= 100 ? rate : null;
}

const isDataRow = (row: RawGridRow) => row.classes.includes('rgRow') || row.classes.includes('rgAltRow');
// A row of one cell is a message (the grid's "no records" line), never a record.
const isUnknownRow = (row: RawGridRow) => !isDataRow(row) && row.cells.length > 1;
const headerRows = (raw: RawGridDocument) => raw.head.filter(row => !row.classes.includes('rgPager'));
const single = (raw: RawGridDocument, ids: string[]): string | null => {
  const found = ids.flatMap(id => raw.labels[id] ?? []);
  return found.length === 1 ? cleanMizrahiText(found[0]) : null;
};
const caption = (s: string | null) => (s === null ? null : s.replace(/[\s:\-–—]+$/, ''));

export type MizrahiLoanRow = Omit<MizrahiLoan, 'schedule'> & { scheduleLinks: number };
export type MizrahiLoansParse =
  | { ok: true; bankAsOf: string; total: number; loans: MizrahiLoanRow[] }
  | { ok: false; reason: MizrahiLoansReason };

// Whether a document is the loans page at all. Everything else about it is
// judged by parseMizrahiLoansDocument, which names what is wrong with it.
// The title alone never makes a document a candidate: the application's own
// frame around the loans page copies its title, with no heading and no grid
// (observed 2026-12-05). Only the page that holds the grid or the heading is.
export function isMizrahiLoansDocument(raw: RawGridDocument): boolean {
  return raw.containers > 0 || raw.headings.some(heading => cleanMizrahiText(heading) === MIZRAHI_LOANS_TITLE);
}

function parseLoanRow(row: RawGridRow): MizrahiLoanRow | MizrahiLoansReason {
  if (
    row.cells.length !== LOAN_COLUMNS.length ||
    row.cells.some((cell, i) => cell.tag !== 'td' || cell.hidden !== LOAN_COLUMNS[i].hidden)
  )
    return 'loans-row-shape-mismatch';
  const text = row.cells.map(cell => cleanMizrahiText(cell.text));
  const loanNumber = text[0];
  if (!/^\d{1,20}$/.test(loanNumber)) return 'loans-row-number-invalid';
  const [type, baseRateName, linkage, purpose] = [text[1], text[5], text[7], text[12]];
  if (!type || [type, baseRateName, linkage, purpose].some(s => s.length > MAX_TEXT)) return 'loans-row-text-invalid';
  // The visible value date has a two-digit year. The hidden one, when the bank
  // fills it, has four and is the one taken, and the two must be the same day.
  const shortValueDate = parseMizrahiShortDate(text[2]);
  const endDate = parseMizrahiShortDate(text[3]);
  if (!shortValueDate || !endDate) return 'loans-row-date-invalid';
  let valueDate = shortValueDate;
  if (text[4]) {
    const longValueDate = parseMizrahiLongDate(text[4]);
    if (!longValueDate) return 'loans-row-date-invalid';
    if (longValueDate.slice(2) !== shortValueDate.slice(2)) return 'loans-row-date-mismatch';
    valueDate = longValueDate;
  }
  if (endDate <= valueDate) return 'loans-row-dates-inconsistent';
  const totalRatePercent = parseMizrahiRate(text[9]);
  if (totalRatePercent === null) return 'loans-row-rate-invalid';
  if (text[8]) {
    const hiddenRate = parseMizrahiRate(text[8]);
    if (hiddenRate === null) return 'loans-row-rate-invalid';
    if (hiddenRate !== totalRatePercent) return 'loans-row-rate-mismatch';
  }
  const originalAmount = parseMizrahiAgorot(text[10]);
  const revaluedBalance = parseMizrahiAgorot(text[11]);
  if (originalAmount === null || revaluedBalance === null) return 'loans-row-amount-invalid';
  return {
    loanNumber,
    type,
    purpose: purpose || null,
    valueDate,
    endDate,
    totalRatePercent,
    baseRateName: baseRateName || null,
    linkage: linkage || null,
    originalAmount: originalAmount / 100,
    revaluedBalance: revaluedBalance / 100,
    currency: 'ILS',
    scheduleLinks: row.links.filter(link => cleanMizrahiText(link) === MIZRAHI_SCHEDULE_LINK).length,
  };
}

export function parseMizrahiLoansDocument(raw: RawGridDocument): MizrahiLoansParse {
  const fail = (reason: MizrahiLoansReason): MizrahiLoansParse => ({ ok: false, reason });
  if (raw.readyState !== 'complete') return fail('loans-document-not-ready');
  if (cleanMizrahiText(raw.title) !== MIZRAHI_LOANS_TITLE) return fail('loans-title-mismatch');
  if (raw.headings.length !== 1 || cleanMizrahiText(raw.headings[0]) !== MIZRAHI_LOANS_TITLE)
    return fail('loans-heading-mismatch');
  if (raw.containers !== 1) return fail('loans-grid-missing');

  const labels = (): MizrahiLoansReason | { total: number; bankAsOf: string } => {
    if (caption(single(raw, [LOANS_LABELS.totalCaption])) !== TOTAL_CAPTION) return 'loans-total-caption-mismatch';
    const total = parseMizrahiAgorot(single(raw, [LOANS_LABELS.total]) ?? '');
    if (total === null) return 'loans-total-invalid';
    if (caption(single(raw, [LOANS_LABELS.asOfCaption])) !== AS_OF_CAPTION) return 'loans-as-of-caption-mismatch';
    const bankAsOf = parseMizrahiShortDate(single(raw, [LOANS_LABELS.asOf]) ?? '');
    return bankAsOf ? { total, bankAsOf } : 'loans-as-of-invalid';
  };
  // "No loans" is the bank's own statement or nothing: an empty grid AND a
  // stated total of exactly zero. An empty grid alone proves nothing.
  const empty = (): MizrahiLoansParse => {
    const stated = labels();
    if (typeof stated === 'string') return fail(stated);
    if (stated.total !== 0 || raw.containerDataRows !== 0) return fail('loans-empty-unverified');
    return { ok: true, bankAsOf: stated.bankAsOf, total: 0, loans: [] };
  };

  if (raw.tables === 0 && raw.containerDataRows === 0) {
    const result = empty();
    return result.ok ? result : fail('loans-table-missing');
  }
  if (raw.tables !== 1 || !raw.tableInContainer) return fail('loans-table-missing');
  // The list must be whole on one page: a pager means rows may be elsewhere.
  if (raw.pagerRows !== 0) return fail('loans-grid-paged');
  const rows = raw.body.filter(isDataRow);
  const head = headerRows(raw);
  // A grid with no records may drop its header row. Any header that is there,
  // and every header above data, has to be exactly the expected one.
  if (rows.length > 0 || raw.head.length > 0) {
    if (
      raw.head.length !== 1 ||
      head.length !== 1 ||
      head[0].cells.length !== LOAN_COLUMNS.length ||
      head[0].cells.some((cell, i) => cell.tag !== 'th' || cleanMizrahiText(cell.text) !== LOAN_COLUMNS[i].header)
    )
      return fail('loans-headers-mismatch');
    if (head[0].cells.some((cell, i) => cell.hidden !== LOAN_COLUMNS[i].hidden))
      return fail('loans-header-visibility-mismatch');
  }
  if (raw.body.some(isUnknownRow)) return fail('loans-unknown-row');
  if (rows.length === 0) return empty();
  if (rows.length !== raw.containerDataRows) return fail('loans-unknown-row');
  if (rows.length > MAX_LOAN_ROWS) return fail('loans-too-many-rows');
  const loans: MizrahiLoanRow[] = [];
  for (const row of rows) {
    const loan = parseLoanRow(row);
    if (typeof loan === 'string') return fail(loan);
    if (loans.some(other => other.loanNumber === loan.loanNumber)) return fail('loans-duplicate-number');
    loans.push(loan);
  }
  const stated = labels();
  if (typeof stated === 'string') return fail(stated);
  const sum = loans.reduce((agorot, loan) => agorot + Math.round(loan.revaluedBalance * 100), 0);
  if (sum !== stated.total) return fail('loans-total-mismatch');
  return { ok: true, bankAsOf: stated.bankAsOf, total: stated.total / 100, loans };
}

export const unavailableMizrahiSchedule = (reason: MizrahiLoanScheduleReason): MizrahiLoanSchedule => ({
  status: 'unavailable',
  reason,
});
export type MizrahiScheduleEvaluation =
  | { status: 'unavailable'; reason: MizrahiLoanScheduleReason }
  | { status: 'incomplete'; nextPaymentNumber: number }
  | { status: 'ended'; schedule: MizrahiLoanSchedule; nextPaymentNumber: number; lastPageFull: boolean };

// Rows per page of the schedule grid. Observed on the live schedule page on
// 2026-12-03: 50 rows per page, the pager reading "1 - 50". The grid fills
// every page but its last, so a page with fewer rows is the last one. The
// pager's text is not read: only this count of data rows is used.
export const MIZRAHI_SCHEDULE_PAGE_SIZE = 50;

// Judges the pages of one schedule read so far, in order. A schedule is whole
// only when ALL of this holds: payment numbers run 1..N with no gap, every
// row's principal and interest make its payment, the principal balance never
// rises from one row to the next and is exactly zero after the last row, and
// the three columns add up to the bank's three stated totals.
// The stated totals cannot say the last page was read: totals stated per page
// would agree with any single page. Nor can the zero balance alone: a column
// misread as zero at the end of a page would end the schedule early. So:
// 'incomplete' means every row so far is valid and the balance has not reached
// zero yet, so the schedule continues on a page not read.
// 'ended' means every row so far is valid and the balance reached zero on the
// last page. `schedule` is the verdict if no page follows, by the stated
// totals. A page that follows with any row in it is refused, since nothing is
// left to pay after a zero balance. `lastPageFull` is false when the last
// page holds fewer rows than MIZRAHI_SCHEDULE_PAGE_SIZE, the first page
// included: no page can follow that one. Whether a further page can be had is the caller's business. Nothing partial
// is ever returned as a schedule.
export function evaluateMizrahiSchedule(pages: RawGridDocument[]): MizrahiScheduleEvaluation {
  const fail = (reason: MizrahiLoanScheduleReason) => ({ status: 'unavailable' as const, reason });
  const payments: MizrahiLoanPayment[] = [];
  const sums = { principal: 0, interest: 0, payments: 0 };
  let totals: typeof sums | null = null;
  let lastDate = '';
  let lastBalance: number | null = null;
  for (const raw of pages) {
    if (raw.readyState !== 'complete') return fail('schedule-document-not-ready');
    if (!cleanMizrahiText(raw.title).startsWith(MIZRAHI_SCHEDULE_TITLE)) return fail('schedule-title-mismatch');
    if (raw.tables !== 1) return fail('schedule-grid-missing');
    const head = headerRows(raw);
    if (
      head.length !== 1 ||
      head[0].cells.length !== SCHEDULE_HEADERS.length ||
      head[0].cells.some((cell, i) => cell.tag !== 'th' || cleanMizrahiText(cell.text) !== SCHEDULE_HEADERS[i])
    )
      return fail('schedule-headers-mismatch');
    if (raw.body.some(isUnknownRow)) return fail('schedule-unknown-row');
    const rows = raw.body.filter(isDataRow);
    if (!rows.length) return fail('schedule-no-rows');
    for (const row of rows) {
      if (row.cells.length !== SCHEDULE_HEADERS.length || row.cells.some(cell => cell.tag !== 'td'))
        return fail('schedule-row-shape-mismatch');
      const text = row.cells.map(cell => cleanMizrahiText(cell.text));
      if (!/^[1-9]\d{0,3}$/.test(text[0])) return fail('schedule-row-number-invalid');
      // Exactly 1..N across pages: a gap, a repeat or a restart all end here.
      if (Number(text[0]) !== payments.length + 1) return fail('schedule-numbering-gap');
      const date = parseMizrahiShortDate(text[1]);
      if (!date) return fail('schedule-row-date-invalid');
      if (date <= lastDate) return fail('schedule-dates-not-increasing');
      const [principal, interest, total, principalBalance] = text.slice(2).map(parseMizrahiAgorot);
      if (principal === null || interest === null || total === null || principalBalance === null)
        return fail('schedule-row-amount-invalid');
      if (principal + interest !== total) return fail('schedule-row-sum-mismatch');
      // After a balance of zero nothing is left to pay: a further payment means the
      // column was misread. A level balance above zero, as in a bullet loan, is fine.
      if (lastBalance === 0) return fail('schedule-row-after-zero-balance');
      if (lastBalance !== null && principalBalance > lastBalance) return fail('schedule-balance-increasing');
      lastBalance = principalBalance;
      lastDate = date;
      sums.principal += principal;
      sums.interest += interest;
      sums.payments += total;
      payments.push({
        number: payments.length + 1,
        date,
        principal: principal / 100,
        interest: interest / 100,
        total: total / 100,
        principalBalance: principalBalance / 100,
      });
    }
    const stated = {
      principal: parseMizrahiAgorot(single(raw, SCHEDULE_LABELS.principal) ?? ''),
      interest: parseMizrahiAgorot(single(raw, SCHEDULE_LABELS.interest) ?? ''),
      payments: parseMizrahiAgorot(single(raw, SCHEDULE_LABELS.payments) ?? ''),
    };
    if (stated.principal === null || stated.interest === null || stated.payments === null)
      return fail('schedule-totals-invalid');
    if (
      totals &&
      (totals.principal !== stated.principal ||
        totals.interest !== stated.interest ||
        totals.payments !== stated.payments)
    )
      return fail('schedule-totals-changed');
    totals = { principal: stated.principal, interest: stated.interest, payments: stated.payments };
  }
  // No page at all is no rows at all.
  if (!totals || lastBalance === null) return fail('schedule-no-rows');
  const nextPaymentNumber = payments.length + 1;
  if (lastBalance !== 0) return { status: 'incomplete', nextPaymentNumber };
  const lastPageFull = pages[pages.length - 1].body.filter(isDataRow).length >= MIZRAHI_SCHEDULE_PAGE_SIZE;
  const ended = (schedule: MizrahiLoanSchedule): MizrahiScheduleEvaluation => ({
    status: 'ended',
    schedule,
    nextPaymentNumber,
    lastPageFull,
  });
  if (sums.principal !== totals.principal) return ended(fail('schedule-principal-total-mismatch'));
  if (sums.interest !== totals.interest) return ended(fail('schedule-interest-total-mismatch'));
  if (sums.payments !== totals.payments) return ended(fail('schedule-payments-total-mismatch'));
  return ended({
    status: 'reported',
    reason: null,
    payments,
    totalPrincipal: totals.principal / 100,
    totalInterest: totals.interest / 100,
    totalPayments: totals.payments / 100,
  });
}

// The pages handed in are all there is: a schedule whose balance has not
// reached zero is unavailable, never a shorter schedule.
export function parseMizrahiSchedule(pages: RawGridDocument[]): MizrahiLoanSchedule {
  const result = evaluateMizrahiSchedule(pages);
  if (result.status === 'incomplete') return unavailableMizrahiSchedule('schedule-last-balance-not-zero');
  return result.status === 'ended' ? result.schedule : result;
}

// The first payment number a schedule page shows, to tell a new page from the
// one before it. Null when the page has no readable first row.
export function firstMizrahiPaymentNumber(raw: RawGridDocument): number | null {
  const first = raw.body.find(isDataRow);
  const text = first && first.cells.length ? cleanMizrahiText(first.cells[0].text) : '';
  return /^[1-9]\d{0,3}$/.test(text) ? Number(text) : null;
}

// The popup is the schedule of the loan that was clicked only if its address
// says so: the bank's own path, one parameter, and that parameter is the loan.
export function checkMizrahiScheduleUrl(
  url: string,
  origin: string,
  loanNumber: string,
): 'schedule-popup-url-unexpected' | 'schedule-popup-loan-mismatch' | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return 'schedule-popup-url-unexpected';
  }
  const keys = [...parsed.searchParams.keys()];
  if (
    parsed.origin !== origin ||
    parsed.pathname !== '/Online/Loan/P512.aspx' ||
    keys.length !== 1 ||
    keys[0] !== 'misHalvaa'
  )
    return 'schedule-popup-url-unexpected';
  const value = parsed.searchParams.get('misHalvaa') ?? '';
  const digits = (s: string) => s.replace(/^0+(?=\d)/, '');
  return /^\d{1,20}$/.test(value) && digits(value) === digits(loanNumber) ? null : 'schedule-popup-loan-mismatch';
}
