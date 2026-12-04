import type { Frame, HTTPResponse, Page } from 'puppeteer';
import { getDebug } from '../helpers/debug';
import type {
  MizrahiLoan,
  MizrahiLoanSchedule,
  MizrahiLoanScheduleReason,
  MizrahiLoans,
  MizrahiLoansReason,
} from '../mizrahi-products';
import {
  MIZRAHI_LOANS_SPEC,
  MIZRAHI_SCHEDULE_LINK,
  MIZRAHI_SCHEDULE_SPEC,
  type MizrahiLoanRow,
  type RawGridDocument,
  checkMizrahiScheduleUrl,
  clickMizrahiGridNext,
  clickMizrahiScheduleLink,
  evaluateMizrahiSchedule,
  extractMizrahiGridDocument,
  firstMizrahiPaymentNumber,
  isMizrahiLoansDocument,
  parseMizrahiLoansDocument,
  unavailableMizrahiSchedule,
} from './mizrahi-loans';

// Navigation only. What a document holds and whether it is valid is decided in
// mizrahi-loans.ts. Reason codes and counts are logged, values never.
const debug = getDebug('mizrahi-loans');

export const MIZRAHI_APP_ORIGIN = 'https://mto.mizrahi-tefahot.co.il';
const LOANS_PATH = '/OnlineApp/mashkanta/legacy/legacy-Loan-P060';
const POPUP_NAME = 'sharedPopup';
const MAX_LOANS = 12;
const MAX_PAGES = 12;

export interface MizrahiLoansOptions {
  origin: string;
  // The whole component: the loans list and every schedule.
  budgetMs: number;
  // One navigation, or one wait for a document to show up.
  stepMs: number;
  pollMs: number;
  // How long a verdict on a loaded document must hold before it is final.
  settleMs: number;
  // How long past the budget the backstop waits before it returns what there is.
  backstopMs: number;
  // How long one look into a frame waits for the frame to answer.
  scanMs: number;
}
const DEFAULTS: MizrahiLoansOptions = {
  origin: MIZRAHI_APP_ORIGIN,
  budgetMs: 60000,
  stepMs: 15000,
  pollMs: 200,
  settleMs: 3000,
  backstopMs: 5000,
  scanMs: 1000,
};
// Every time is a positive finite number of milliseconds. Anything else, a
// missing value, zero or NaN included, would end the read at once or never, so
// it is replaced by the default.
export function mizrahiLoansOptions(overrides: Partial<MizrahiLoansOptions> = {}): MizrahiLoansOptions {
  const time = (key: Exclude<keyof MizrahiLoansOptions, 'origin'>): number => {
    const value: unknown = overrides[key];
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DEFAULTS[key];
  };
  return {
    origin: typeof overrides.origin === 'string' && overrides.origin ? overrides.origin : DEFAULTS.origin,
    budgetMs: time('budgetMs'),
    stepMs: time('stepMs'),
    pollMs: time('pollMs'),
    settleMs: time('settleMs'),
    backstopMs: time('backstopMs'),
    scanMs: time('scanMs'),
  };
}

interface Run {
  page: Page;
  options: MizrahiLoansOptions;
  deadline: number;
  // Rejects when the reader has returned. Every wait of the read ends with
  // it, so nothing goes on polling a page behind a result already handed over.
  halted: Promise<never>;
}
const left = (run: Run) => run.deadline - Date.now();
const pause = (run: Run) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, run.options.pollMs);
    run.halted.catch((error: unknown) => {
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error('halted'));
    });
  });
// Rejects when the work has not settled in time. The work itself is not stopped.
export function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out')), Math.max(1, ms));
    work.then(
      value => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error('failed'));
      },
    );
  });
}
// Ends with the work, or with the reader's return, whichever comes first.
const unlessHalted = <T>(run: Run, work: Promise<T>): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    work.then(resolve, reject);
    run.halted.catch(reject);
  });
// No call into the page may outlive the budget. A frame that went away throws
// at the call itself, before there is a promise, which is a failed call too.
const call = <T>(run: Run, work: () => Promise<T>) =>
  unlessHalted(run, bounded(Promise.resolve().then(work), Math.min(5000, left(run))));
// A look into a frame. A frame that is still loading may not answer for as long
// as it loads, so a look gives up early and is simply taken again.
const look = <T>(run: Run, work: () => Promise<T>) =>
  unlessHalted(run, bounded(Promise.resolve().then(work), Math.min(run.options.scanMs, left(run))));
// One look into every frame of the page, all at once. A frame that fails or
// does not answer in time is left out of this look: an unrelated frame that
// never loads must not hold up the frames that have.
async function scan<T>(run: Run, read: (frame: Frame) => Promise<T>): Promise<Array<{ frame: Frame; value: T }>> {
  const answers = await Promise.all(
    run.page.frames().map(frame =>
      look(run, () => read(frame)).then(
        value => ({ frame, value }),
        () => null,
      ),
    ),
  );
  return answers.filter((answer): answer is { frame: Frame; value: T } => answer !== null);
}
const originOf = (url: string): string => {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
};
// Whether an address is the loans page. A query or a fragment does not matter.
const isLoansAddress = (run: Run, address: string): boolean => {
  try {
    const url = new URL(address);
    return url.origin === run.options.origin && url.pathname === LOANS_PATH;
  } catch {
    return false;
  }
};
const onLoansPage = (run: Run): boolean => isLoansAddress(run, run.page.url());

// True once the same verdict has been handed in for the whole settle time.
// Null, or a different verdict, starts the wait again.
function settler(settleMs: number): (verdict: string | null) => boolean {
  let held: string | null = null;
  let since = 0;
  return verdict => {
    if (verdict !== held) {
      held = verdict;
      since = Date.now();
    }
    return verdict !== null && Date.now() - since >= settleMs;
  };
}

const unavailableLoans = (reason: MizrahiLoansReason): MizrahiLoans => ({
  source: 'mizrahi-shekel-loans',
  status: 'unavailable',
  reason,
});

type Opened =
  | { ok: true; frame: Frame; bankAsOf: string; total: number; loans: MizrahiLoanRow[] }
  | { ok: false; reason: MizrahiLoansReason };

// Exactly one frame may hold the loans document. A list with loans is taken at
// once. Anything else on a loaded document, a stated "no loans" included, has
// to hold for the settle time first, so a page still filling is not believed.
async function findLoansDocument(run: Run, navigation: Navigation): Promise<Opened> {
  const cut = left(run) < run.options.stepMs;
  const until = Math.min(run.deadline, Date.now() + run.options.stepMs);
  let reason: MizrahiLoansReason = 'loans-frame-missing';
  const settled = settler(run.options.settleMs);
  for (;;) {
    // The page finished loading, and not at the loans address: it went elsewhere.
    if (navigation.outcome === 'loaded' && !onLoansPage(run))
      return { ok: false, reason: 'loans-navigation-redirected' };
    const found = (await scan(run, frame => frame.evaluate(extractMizrahiGridDocument, MIZRAHI_LOANS_SPEC)))
      .filter(answer => isMizrahiLoansDocument(answer.value))
      .map(answer => ({ frame: answer.frame, raw: answer.value }));
    let verdict: Opened | null = null;
    if (found.length > 1) reason = 'two-frames-matched';
    else if (!found.length) reason = onLoansPage(run) ? 'loans-frame-missing' : 'loans-navigation-redirected';
    else if (originOf(found[0].frame.url()) !== run.options.origin) reason = 'loans-frame-foreign-origin';
    else {
      const parsed = parseMizrahiLoansDocument(found[0].raw);
      if (parsed.ok) {
        verdict = {
          ok: true,
          frame: found[0].frame,
          bankAsOf: parsed.bankAsOf,
          total: parsed.total,
          loans: parsed.loans,
        };
        if (parsed.loans.length) return verdict;
        reason = 'loans-empty-unverified';
      } else {
        reason = parsed.reason;
        if (reason !== 'loans-document-not-ready') verdict = { ok: false, reason };
      }
    }
    if (settled(verdict ? reason : null) && verdict) return verdict;
    if (Date.now() >= until) break;
    await pause(run);
  }
  return { ok: false, reason: cut ? 'budget-exhausted' : reason };
}

// What is known of the navigation to the loans page while its frames are looked
// for. `answer` is the last answer to a request for the page itself, and where
// it came from. A redirect is a step towards an answer and is never one: only
// the response at the end of the chain counts, however long it takes to come.
interface Navigation {
  answer: { status: number; address: string } | null;
  // 'loaded': the page and every frame in it loaded. 'timed-out': they did not
  // in the step's time, which says nothing about the loans document.
  outcome: 'pending' | 'loaded' | 'empty' | 'timed-out' | 'failed';
}

// The route that was observed is the page's own address. How an automated
// session reaches it is not verified: every way this can go wrong has a reason.
// The navigation is started and not waited for: it only finishes when every
// frame of the page has loaded, and one slow frame that has nothing to do with
// the loans must not cost the loans. What is waited for is the answer to the
// page's own request, and then the loans document itself.
async function openLoansPage(run: Run): Promise<Opened> {
  const fail = (reason: MizrahiLoansReason): Opened => ({ ok: false, reason });
  if (originOf(run.page.url()) !== run.options.origin) return fail('loans-origin-unexpected');
  if (left(run) <= 0) return fail('budget-exhausted');
  const timeout = Math.min(run.options.stepMs, left(run));
  const until = Date.now() + timeout;
  const navigation: Navigation = { answer: null, outcome: 'pending' };
  const main = run.page.mainFrame();
  const answered = (response: HTTPResponse) => {
    const status = response.status();
    // 304 is the page itself, revalidated. Every other 3xx leads somewhere else.
    if (status >= 300 && status < 400 && status !== 304) return;
    navigation.answer = { status, address: response.url() };
  };
  const onResponse = (response: HTTPResponse) => {
    const request = response.request();
    if (request.isNavigationRequest() && request.frame() === main) answered(response);
  };
  run.page.on('response', onResponse);
  try {
    void run.page.goto(`${run.options.origin}${LOANS_PATH}`, { waitUntil: 'domcontentloaded', timeout }).then(
      response => {
        if (response && navigation.answer === null)
          navigation.answer = { status: response.status(), address: response.url() };
        navigation.outcome = response ? 'loaded' : 'empty';
      },
      (error: unknown) => {
        navigation.outcome = error instanceof Error && error.name === 'TimeoutError' ? 'timed-out' : 'failed';
      },
    );
    while (navigation.answer === null) {
      if (navigation.outcome === 'empty') return fail('loans-navigation-rejected');
      if (navigation.outcome !== 'pending' || Date.now() >= until)
        return fail(left(run) <= 0 ? 'budget-exhausted' : 'loans-navigation-failed');
      await pause(run);
    }
    // The final answer is judged, first by where it came from. An answer from
    // another address, a login page included, is not the loans page.
    const { status, address } = navigation.answer;
    if (!isLoansAddress(run, address)) return fail('loans-navigation-redirected');
    // A revalidated copy of the same page is as good as a fresh one.
    if (!((status >= 200 && status < 300) || status === 304)) return fail('loans-navigation-rejected');
    return await findLoansDocument(run, navigation);
  } finally {
    run.page.off('response', onResponse);
  }
}

async function frameName(frame: Frame): Promise<string | null> {
  const element = await frame.frameElement();
  if (!element) return null;
  try {
    return await element.evaluate(e => e.getAttribute('name'));
  } finally {
    await element.dispose().catch(() => undefined);
  }
}
async function popupFrames(run: Run): Promise<Frame[]> {
  const named = await scan(run, frame => (frame.parentFrame() ? frameName(frame) : Promise.resolve(null)));
  return named.filter(answer => answer.value === POPUP_NAME).map(answer => answer.frame);
}

type SchedulePage = { ok: true; frame: Frame; raw: RawGridDocument } | { ok: false; reason: MizrahiLoanScheduleReason };

// The first page is any loaded schedule document of this loan. A later page is
// the same grid once it shows the payment that follows the last one read.
async function waitSchedulePage(run: Run, loanNumber: string, expectedFirst: number | null): Promise<SchedulePage> {
  const cut = left(run) < run.options.stepMs;
  const until = Math.min(run.deadline, Date.now() + run.options.stepMs);
  let reason: MizrahiLoanScheduleReason = 'schedule-popup-missing';
  const settled = settler(run.options.settleMs);
  for (;;) {
    const popups = await popupFrames(run);
    let final = false;
    // A first page whose rows end at zero and whose totals disagree. Its verdict
    // holds for the settle time like any other, and then it is handed on as a
    // page: whether a page follows it is for the caller to find out.
    let ended: { frame: Frame; raw: RawGridDocument } | null = null;
    if (popups.length > 1) reason = 'two-frames-matched';
    else if (!popups.length) reason = 'schedule-popup-missing';
    else if (popups[0].parentFrame() !== run.page.mainFrame()) reason = 'schedule-popup-misplaced';
    else {
      const address = checkMizrahiScheduleUrl(popups[0].url(), run.options.origin, loanNumber);
      const raw = address
        ? null
        : await look(run, () => popups[0].evaluate(extractMizrahiGridDocument, MIZRAHI_SCHEDULE_SPEC)).catch(
            () => null,
          );
      if (address) {
        reason = address;
        final = address === 'schedule-popup-loan-mismatch';
      } else if (!raw) reason = 'schedule-popup-unreadable';
      else if (raw.readyState !== 'complete') reason = 'schedule-document-not-ready';
      else if (expectedFirst !== null) {
        if (firstMizrahiPaymentNumber(raw) === expectedFirst) return { ok: true, frame: popups[0], raw };
        reason = 'schedule-paging-failed';
      } else {
        const first = evaluateMizrahiSchedule([raw]);
        const verdict = first.status === 'ended' ? first.schedule : first;
        if (verdict.status !== 'unavailable') return { ok: true, frame: popups[0], raw };
        reason = verdict.reason;
        final = true;
        if (first.status === 'ended') ended = { frame: popups[0], raw };
      }
    }
    if (settled(final ? reason : null)) return ended ? { ok: true, ...ended } : { ok: false, reason };
    if (Date.now() >= until) break;
    await pause(run);
  }
  return { ok: false, reason: cut ? 'budget-exhausted' : reason };
}

// One loan, on a loans page nothing was clicked on yet. The popup is never
// closed here: how it closes was not observed, so the caller starts each loan
// from a freshly loaded page instead.
async function readSchedule(run: Run, frame: Frame, loanNumber: string): Promise<MizrahiLoanSchedule> {
  const fail = unavailableMizrahiSchedule;
  if ((await popupFrames(run)).length) return fail('schedule-popup-preexisting');
  // A call sent to the page is carried out even when its answer is no longer
  // waited for, so nothing is clicked once the time is up.
  if (left(run) <= 0) return fail('budget-exhausted');
  let clicked: 'clicked' | 'row-missing' | 'link-missing';
  try {
    clicked = await call(run, () =>
      frame.evaluate(clickMizrahiScheduleLink, {
        tableId: MIZRAHI_LOANS_SPEC.tableId,
        loanNumber,
        linkText: MIZRAHI_SCHEDULE_LINK,
      }),
    );
  } catch {
    return fail('schedule-click-failed');
  }
  if (clicked === 'row-missing') return fail('schedule-loan-row-missing');
  if (clicked === 'link-missing') return fail('schedule-link-missing');
  const pages: RawGridDocument[] = [];
  let expectedFirst: number | null = null;
  for (;;) {
    const got = await waitSchedulePage(run, loanNumber, expectedFirst);
    if (!got.ok) return fail(got.reason);
    pages.push(got.raw);
    const result = evaluateMizrahiSchedule(pages);
    if (result.status === 'unavailable') return result;
    if (result.status === 'ended') {
      // The balance reached zero. That ends the schedule only when no page can
      // follow: none is offered, or this page holds fewer rows than a full page
      // (MIZRAHI_SCHEDULE_PAGE_SIZE), which only the grid's last page does,
      // the first page included. Otherwise a misread zero at the end of a full
      // page would cut the schedule short, so the next page is asked for once
      // more. Rows on it are refused by the zero balance before them, and a
      // page that does not come leaves the schedule unavailable.
      if (got.raw.nextControls === 0 || !result.lastPageFull) return result.schedule;
    } else if (got.raw.nextControls === 0) {
      // The balance has not reached zero, so the schedule goes on. With nowhere
      // to go it is not whole. A "next" that is still offered proves nothing by
      // itself either: the grid may offer it on its last page too, and then the
      // click below brings no page that follows.
      return fail('schedule-last-balance-not-zero');
    }
    if (pages.length >= MAX_PAGES) return fail('schedule-too-many-pages');
    if (left(run) <= 0) return fail('budget-exhausted');
    const next = await call(run, () => got.frame.evaluate(clickMizrahiGridNext, MIZRAHI_SCHEDULE_SPEC.tableId)).catch(
      () => null,
    );
    if (next !== 'clicked') return fail('schedule-paging-failed');
    expectedFirst = result.nextPaymentNumber;
  }
}

interface State {
  closed: boolean;
  result: MizrahiLoans;
}

async function collect(run: Run, state: State): Promise<void> {
  const opened = await openLoansPage(run);
  if (state.closed) return;
  if (!opened.ok) {
    state.result = unavailableLoans(opened.reason);
    return;
  }
  const loans: MizrahiLoan[] = opened.loans.map(row => ({
    loanNumber: row.loanNumber,
    type: row.type,
    purpose: row.purpose,
    valueDate: row.valueDate,
    endDate: row.endDate,
    totalRatePercent: row.totalRatePercent,
    baseRateName: row.baseRateName,
    linkage: row.linkage,
    originalAmount: row.originalAmount,
    revaluedBalance: row.revaluedBalance,
    currency: 'ILS',
    schedule: unavailableMizrahiSchedule('budget-exhausted'),
  }));
  state.result = {
    source: 'mizrahi-shekel-loans',
    status: 'reported',
    reason: null,
    accountBinding: null,
    bankAsOf: opened.bankAsOf,
    total: opened.total,
    totalLabel: 'סך יתרה משוערכת',
    loans,
  };
  debug('loans reported: %d', loans.length);
  // A failed schedule never fails the list or another loan's schedule.
  let frame: Frame | null = opened.frame;
  for (let i = 0; i < loans.length; i += 1) {
    const row = opened.loans[i];
    let schedule: MizrahiLoanSchedule;
    if (i >= MAX_LOANS) schedule = unavailableMizrahiSchedule('schedule-loan-cap');
    else if (row.scheduleLinks !== 1) schedule = unavailableMizrahiSchedule('schedule-link-missing');
    else if (left(run) <= 0) schedule = unavailableMizrahiSchedule('budget-exhausted');
    else {
      try {
        let target = frame;
        frame = null;
        schedule = unavailableMizrahiSchedule('schedule-loans-page-unavailable');
        if (!target) {
          const again = await openLoansPage(run);
          if (!again.ok) {
            debug('loans page for schedule %d: %s', i + 1, again.reason);
            if (again.reason === 'budget-exhausted') schedule = unavailableMizrahiSchedule('budget-exhausted');
          } else if (again.loans.some(loan => loan.loanNumber === row.loanNumber)) target = again.frame;
          else schedule = unavailableMizrahiSchedule('schedule-loan-row-missing');
        }
        if (target) schedule = await readSchedule(run, target, row.loanNumber);
      } catch {
        schedule = unavailableMizrahiSchedule('read-failed');
      }
    }
    if (state.closed) return;
    loans[i].schedule = schedule;
    debug('schedule %d of %d: %s', i + 1, loans.length, schedule.status === 'reported' ? 'reported' : schedule.reason);
  }
}

// Runs after every other read of the login and never throws: whatever happens
// here, the transactions result is untouched and at most the budget is spent.
export async function readMizrahiLoans(
  page: Page,
  overrides: Partial<MizrahiLoansOptions> = {},
): Promise<MizrahiLoans> {
  const options = mizrahiLoansOptions(overrides);
  const state: State = { closed: false, result: unavailableLoans('budget-exhausted') };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let halt: () => void = () => undefined;
  const halted = new Promise<never>((_, reject) => {
    halt = () => reject(new Error('halted'));
  });
  halted.catch(() => undefined);
  try {
    // The backstop: should a call into the page hang past every bound, what
    // was read by then is returned and the rest stays 'budget-exhausted'.
    const backstop = new Promise<void>(resolve => {
      timer = setTimeout(resolve, options.budgetMs + options.backstopMs);
    });
    const work = collect({ page, options, deadline: Date.now() + options.budgetMs, halted }, state).catch(() => {
      if (!state.closed && state.result.status !== 'reported') state.result = unavailableLoans('read-failed');
    });
    await Promise.race([work, backstop]);
  } catch {
    if (state.result.status !== 'reported') state.result = unavailableLoans('read-failed');
  } finally {
    state.closed = true;
    halt();
    if (timer) clearTimeout(timer);
  }
  if (state.result.status === 'unavailable') debug('loans unavailable: %s', state.result.reason);
  return state.result;
}
