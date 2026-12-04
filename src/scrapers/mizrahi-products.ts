import type { Frame, Page } from 'puppeteer';
import { getDebug } from '../helpers/debug';
import type {
  MizrahiDeposits,
  MizrahiDepositsReason,
  MizrahiMenuReason,
  MizrahiMortgage,
  MizrahiMortgageReason,
  MizrahiProducts,
} from '../mizrahi-products';
import { type MizrahiLoansOptions, bounded, readMizrahiLoans } from './mizrahi-loans-reader';

// Reason codes only: no value read from the bank is ever logged.
const debug = getDebug('mizrahi-products');
// A read is its observation, or the one reason there is none.
type Read<T, R> = { value: T; reason: null } | { value: null; reason: R };

const clean = (s: string) => s.replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
const numeric = '(?:\\d+|\\d{1,3}(?:,\\d{3})+)(?:\\.\\d{1,2})?';
function money(raw: string | undefined): number | null {
  const s = clean(raw ?? '');
  if (!new RegExp(`^(?:₪\\s*${numeric}|${numeric}\\s*₪)$`).test(s)) return null;
  const n = Number(s.replace(/[₪,\s]/g, ''));
  return Number.isFinite(n) && n >= 0 ? n : null;
}
function rate(raw: string | undefined): number | null {
  const s = clean(raw ?? '');
  return /^\d+(?:\.\d+)?%$/.test(s) && Number(s.slice(0, -1)) <= 100 ? Number(s.slice(0, -1)) : null;
}
function date(raw: string | undefined): string | null {
  const m = clean(raw ?? '').match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (!m) return null;
  const iso = `${m[3]}-${m[2]}-${m[1]}`;
  const n = Date.parse(iso);
  return Number.isFinite(n) && new Date(n).toISOString().slice(0, 10) === iso ? iso : null;
}
export function parseMizrahiMortgageOrReason(
  headers: string[],
  rows: string[][],
): Read<MizrahiMortgage, MizrahiMortgageReason> {
  const fail = (reason: MizrahiMortgageReason) => ({ value: null, reason });
  const keys = headers.map(clean);
  const labels = ['שם המסלול', 'יתרת המסלול', 'ריבית בפועל'];
  const counts = labels.map(label => keys.filter(k => k === label).length);
  if (counts.some(n => n === 0)) return fail('mortgage-headers-mismatch');
  if (counts.some(n => n !== 1)) return fail('mortgage-headers-ambiguous');
  if (rows.length === 0) return fail('mortgage-no-rows');
  if (rows.length > 100) return fail('mortgage-too-many-rows');
  const [nameIndex, balanceIndex, rateIndex] = labels.map(label => keys.indexOf(label));
  const tracks: MizrahiMortgage['tracks'] = [];
  for (const row of rows) {
    const name = clean(row[nameIndex] ?? '');
    const balance = money(row[balanceIndex]);
    if (!name || name.length > 200) return fail('mortgage-row-name-invalid');
    if (balance === null) return fail('mortgage-row-balance-invalid');
    tracks.push({ name, balance, currency: 'ILS', actualInterestRatePercent: rate(row[rateIndex]) });
  }
  return {
    value: { source: 'mizrahi-mortgage-composition', accountBinding: null, bankAsOf: null, headerTotal: null, tracks },
    reason: null,
  };
}
export function parseMizrahiMortgage(headers: string[], rows: string[][]): MizrahiMortgage | null {
  return parseMizrahiMortgageOrReason(headers, rows).value;
}
export function parseMizrahiDepositsOrReason(
  activeFilter: string,
  fields: Array<Record<string, string>>,
): Read<MizrahiDeposits, MizrahiDepositsReason> {
  const fail = (reason: MizrahiDepositsReason) => ({ value: null, reason });
  const count = clean(activeFilter).match(/^הכל\s*\((\d+)\)$/);
  // An empty source/template is unavailable, not evidence that deposits closed.
  if (!count) return fail('deposits-filter-invalid');
  if (Number(count[1]) !== fields.length) return fail('deposits-count-mismatch');
  if (!fields.length) return fail('deposits-no-cards');
  if (fields.length > 100) return fail('deposits-too-many-cards');
  const records: MizrahiDeposits['records'] = [];
  for (const f of fields) {
    const accumulated = money(f['צברת עד כה']);
    const valuation = money(f['שיערוך ליום עסקים נוכחי']);
    if (accumulated === null || valuation === null) return fail('deposits-amount-invalid');
    records.push({
      accumulated,
      valuation,
      currency: 'ILS',
      interestRatePercent: rate(f['שיעור ריבית']),
      firstDepositDate: date(f['מועד הפקדה ראשונה']),
      maturityDate: date(f['מועד פירעון']),
    });
  }
  return {
    value: {
      source: 'mizrahi-deposit-cards',
      accountBinding: null,
      bankAsOf: null,
      total: null,
      totalLabel: 'סה"כ פיקדונות כולל רווחים (ללא ניכוי מס)',
      records,
    },
    reason: null,
  };
}
export function parseMizrahiDeposits(
  activeFilter: string,
  fields: Array<Record<string, string>>,
): MizrahiDeposits | null {
  return parseMizrahiDepositsOrReason(activeFilter, fields).value;
}

// Exact read-only menu destinations from the source handoff. Run once, AFTER
// all checking accounts, so portal navigation cannot change their scrape scope.
async function navigate(page: Page, deposits: boolean, waitMs: number): Promise<MizrahiMenuReason | null> {
  // The menu has the same wait as the frames after it, and no call outlives it.
  const deadline = Date.now() + waitMs;
  const inTime = <T>(work: Promise<T>) => bounded(work, deadline - Date.now());
  const candidates = [];
  let hidden = 0;
  for (const h of await inTime(page.$$('a'))) {
    const evaluated = h.evaluate((e, isDeposit) => {
      const el = e as HTMLElement;
      const shown = !!el.getBoundingClientRect().width && !!el.getBoundingClientRect().height;
      // textContent only tells a link that is not rendered apart from no link.
      const label = (shown ? el.innerText : el.textContent || '').trim();
      const wanted = isDeposit
        ? el.id === 'mainMenu' &&
          label === 'פיקדונות וחסכונות' &&
          e.getAttribute('href') === '/OnlineApp/hs/legacy/root-main-hs-myDeposits'
        : label === 'הלוואות ומשכנתאות';
      return wanted ? (shown ? 'shown' : 'hidden') : 'other';
    }, deposits);
    const match = await inTime(evaluated);
    if (match === 'shown') candidates.push(h);
    if (match === 'hidden') hidden += 1;
  }
  if (candidates.length > 1) return 'menu-link-ambiguous';
  if (!candidates.length) return hidden ? 'menu-link-hidden' : 'menu-link-missing';
  try {
    await inTime(candidates[0].click());
  } catch {
    return 'menu-click-failed';
  }
  return null;
}

// Whether a frame is on screen, judged from outside it: every call here runs in
// the document that embeds the frame, never in the frame itself. A frame that
// is out of sight is not entered at all, so one that never loads costs nothing.
// Its embedding document can still tell whether it holds the component, and
// that is all 'hidden-holding' says. Every call is bounded by the deadline.
type FrameSight = 'shown' | 'hidden' | 'hidden-holding';
async function frameSight(frame: Frame, component: string, deadline: number): Promise<FrameSight> {
  const inTime = <T>(work: Promise<T>) => bounded(work, deadline - Date.now());
  let holding = false;
  try {
    for (let current: Frame | null = frame; current?.parentFrame(); current = current.parentFrame()) {
      const element = await inTime(current.frameElement());
      if (!element) return 'hidden';
      try {
        const seen = await inTime(
          element.evaluate(
            (e, selector) => {
              let holds = false;
              if (selector) {
                try {
                  holds = !!e.contentDocument?.querySelector(selector);
                } catch {
                  holds = false;
                }
              }
              let visible = e.isConnected && !!e.getBoundingClientRect().width && !!e.getBoundingClientRect().height;
              for (let ancestor: Element | null = e; visible && ancestor; ancestor = ancestor.parentElement) {
                const style = getComputedStyle(ancestor);
                if (style.display === 'none' || style.visibility !== 'visible' || Number(style.opacity) === 0)
                  visible = false;
              }
              return { visible, holds };
            },
            current === frame ? component : null,
          ),
        );
        if (current === frame) holding = seen.holds;
        if (!seen.visible) return holding ? 'hidden-holding' : 'hidden';
      } finally {
        await inTime(element.dispose()).catch(() => undefined);
      }
    }
    return 'shown';
  } catch {
    return holding ? 'hidden-holding' : 'hidden';
  }
}

// How far a frame got before it was turned down, least far first. Most frames
// of the portal simply lack the component, so the reason reported for a read is
// the one of the frame that got furthest in the last look at the page.
const MORTGAGE_PROGRESS: MizrahiMortgageReason[] = [
  'mortgage-component-missing',
  'mortgage-frame-hidden',
  'mortgage-table-missing',
  'mortgage-table-hidden',
  'mortgage-headers-mismatch',
  'mortgage-table-ambiguous',
  'mortgage-header-missing',
  'mortgage-header-hidden',
  'mortgage-headers-ambiguous',
  'mortgage-no-rows',
  'mortgage-too-many-rows',
  'mortgage-row-name-invalid',
  'mortgage-row-balance-invalid',
];
const DEPOSITS_PROGRESS: MizrahiDepositsReason[] = [
  'deposits-component-missing',
  'deposits-frame-hidden',
  'deposits-component-hidden',
  'deposits-component-ambiguous',
  'deposits-filter-missing',
  'deposits-filter-ambiguous',
  'deposits-filter-invalid',
  'deposits-count-mismatch',
  'deposits-no-cards',
  'deposits-too-many-cards',
  'deposits-amount-invalid',
];
type Reason = MizrahiMortgageReason | MizrahiDepositsReason;

async function readComponent(
  page: Page,
  deposits: boolean,
  waitMs: number,
): Promise<Read<MizrahiMortgage | MizrahiDeposits, Reason>> {
  const progress: Reason[] = deposits ? DEPOSITS_PROGRESS : MORTGAGE_PROGRESS;
  const component = deposits ? '.sky-my-deposits' : '.sky-maslolim';
  const hiddenReason = deposits ? 'deposits-frame-hidden' : 'mortgage-frame-hidden';
  const menu = await navigate(page, deposits, waitMs);
  if (menu) return { value: null, reason: menu };
  const deadline = Date.now() + waitMs;
  let reason: Reason = 'frames-unreadable';
  do {
    const values: Array<MizrahiMortgage | MizrahiDeposits> = [];
    let furthest: Reason | null = null;
    const note = (r: Reason) => {
      if (furthest === null || progress.indexOf(r) > progress.indexOf(furthest)) furthest = r;
    };
    for (const frame of page.frames()) {
      // Child-document geometry does not reflect hidden embedding frames, so a
      // hidden frame never supplies a value, and nothing is run inside it.
      const sight = await frameSight(frame, component, deadline);
      if (sight !== 'shown') {
        if (sight === 'hidden-holding') note(hiddenReason);
        continue;
      }
      const evaluated = frame
        .evaluate(isDeposit => {
          const visible = (e: Element) =>
            !!e.getBoundingClientRect().width &&
            !!e.getBoundingClientRect().height &&
            getComputedStyle(e).visibility !== 'hidden';
          const text = (e: Element) => (e as HTMLElement).innerText.trim();
          if (!isDeposit) {
            if (!document.querySelector('.sky-maslolim')) return { reason: 'mortgage-component-missing' as const };
            const all = [...document.querySelectorAll('.sky-maslolim table')];
            if (!all.length) return { reason: 'mortgage-table-missing' as const };
            const shownTables = all.filter(visible);
            if (!shownTables.length) return { reason: 'mortgage-table-hidden' as const };
            const tables = shownTables.filter(t =>
              ['שם המסלול', 'יתרת המסלול', 'ריבית בפועל'].every(label =>
                [...t.querySelectorAll('th')].some(h => text(h) === label),
              ),
            );
            if (!tables.length) return { reason: 'mortgage-headers-mismatch' as const };
            if (tables.length !== 1) return { reason: 'mortgage-table-ambiguous' as const };
            const headers = [...document.querySelectorAll('.sky-mash-header')];
            if (!headers.length) return { reason: 'mortgage-header-missing' as const };
            if (!headers.some(visible)) return { reason: 'mortgage-header-hidden' as const };
            return {
              headers: [...tables[0].querySelectorAll('th')].map(text),
              rows: [...tables[0].querySelectorAll('tr[role="button"]')]
                .filter(visible)
                .map(r => [...r.querySelectorAll('td')].map(text)),
            };
          }
          const everyComponent = [...document.querySelectorAll('.sky-my-deposits')];
          if (!everyComponent.length) return { reason: 'deposits-component-missing' as const };
          const components = everyComponent.filter(visible);
          if (!components.length) return { reason: 'deposits-component-hidden' as const };
          if (components.length !== 1) return { reason: 'deposits-component-ambiguous' as const };
          const root = components[0];
          const filters = [...root.querySelectorAll('li.active')].filter(visible);
          if (!filters.length) return { reason: 'deposits-filter-missing' as const };
          if (filters.length !== 1) return { reason: 'deposits-filter-ambiguous' as const };
          const labels = ['צברת עד כה', 'שיעור ריבית', 'מועד הפקדה ראשונה', 'מועד פירעון', 'שיערוך ליום עסקים נוכחי'];
          const fields = [...root.querySelectorAll('li.deposit-cube')].filter(visible).map(card => {
            const result: Record<string, string> = {};
            const lines = [...card.querySelectorAll('.sky-deposit-details')].filter(visible).flatMap(e =>
              text(e)
                .split(/\r?\n/)
                .map(s => s.trim())
                .filter(Boolean),
            );
            for (const label of labels) {
              const matches = lines.map((s, i) => (s === label ? i : -1)).filter(i => i >= 0);
              if (matches.length === 1 && lines[matches[0] + 1] && !labels.includes(lines[matches[0] + 1]))
                result[label] = lines[matches[0] + 1];
            }
            return result;
          });
          return { activeFilter: text(filters[0]), fields };
        }, deposits)
        .catch(() => null);
      // A frame that does not answer costs the rest of the wait, never more.
      const raw = await bounded(evaluated, deadline - Date.now()).catch(() => null);
      if (!raw) continue;
      if (raw.reason !== undefined) {
        note(raw.reason);
        continue;
      }
      if ((await frameSight(frame, component, deadline)) !== 'shown') {
        note(hiddenReason);
        continue;
      }
      const read =
        raw.headers && raw.rows
          ? parseMizrahiMortgageOrReason(raw.headers, raw.rows)
          : parseMizrahiDepositsOrReason(raw.activeFilter ?? '', raw.fields ?? []);
      if (read.value) values.push(read.value);
      else note(read.reason);
    }
    if (values.length === 1) return { value: values[0], reason: null };
    if (values.length > 1) return { value: null, reason: 'two-frames-matched' };
    reason = furthest ?? 'frames-unreadable';
    await new Promise(resolve => setTimeout(resolve, 200));
  } while (Date.now() < deadline);
  return { value: null, reason };
}
// The options exist for the fixture tests: the scraper calls this with the page alone.
export async function readMizrahiProducts(
  page: Page,
  options: { componentMs?: number; loans?: Partial<MizrahiLoansOptions> } = {},
): Promise<MizrahiProducts> {
  const failed = { value: null, reason: 'read-failed' as const };
  const waitMs = options.componentMs ?? 8000;
  const mortgage = await readComponent(page, false, waitMs).catch(() => failed);
  const deposits = await readComponent(page, true, waitMs).catch(() => failed);
  if (mortgage.reason) debug('mortgage unavailable: %s', mortgage.reason);
  if (deposits.reason) debug('deposits unavailable: %s', deposits.reason);
  // Last, and inside its own time budget: nothing in it can fail the reads above.
  const loans = await readMizrahiLoans(page, options.loans);
  const isMortgage = mortgage.value?.source === 'mizrahi-mortgage-composition';
  const isDeposits = deposits.value?.source === 'mizrahi-deposit-cards';
  return {
    scope: 'connection',
    mortgage: isMortgage ? (mortgage.value as MizrahiMortgage) : null,
    mortgageReason: isMortgage ? null : ((mortgage.reason ?? 'read-failed') as MizrahiMortgageReason),
    deposits: isDeposits ? (deposits.value as MizrahiDeposits) : null,
    depositsReason: isDeposits ? null : ((deposits.reason ?? 'read-failed') as MizrahiDepositsReason),
    loans,
  };
}
