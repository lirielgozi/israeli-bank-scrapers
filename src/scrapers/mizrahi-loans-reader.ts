import type { Frame, Page } from 'puppeteer';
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
  MIZRAHI_SITE_UNAVAILABLE_TEXT,
  type MizrahiLoanRow,
  type MizrahiMenuLink,
  type MizrahiMenuLinkState,
  type RawGridDocument,
  checkMizrahiScheduleUrl,
  clickMizrahiGridNext,
  clickMizrahiScheduleLink,
  evaluateMizrahiSchedule,
  extractMizrahiGridDocument,
  findMizrahiMenuLink,
  firstMizrahiPaymentNumber,
  hasMizrahiNotice,
  isMizrahiLoansDocument,
  parseMizrahiLoansDocument,
  unavailableMizrahiSchedule,
} from './mizrahi-loans';

// Navigation only. What a document holds and whether it is valid is decided in
// mizrahi-loans.ts. Reason codes and counts are logged, values never.
const debug = getDebug('mizrahi-loans');

export const MIZRAHI_APP_ORIGIN = 'https://mto.mizrahi-tefahot.co.il';
const LOANS_PATH = '/OnlineApp/mashkanta/legacy/legacy-Loan-P060';
// The side menu of the application, observed 2026-12-04: the section link opens
// the loans section and shows its submenu, which holds the loans link.
const SECTION_LINK: MizrahiMenuLink = {
  path: '/OnlineApp/mashkanta/legacy/root-main-mashkanta-mash',
  label: 'הלוואות ומשכנתאות',
};
const LOANS_LINK: MizrahiMenuLink = { path: LOANS_PATH, label: 'פירוט הלוואות שקליות' };
// A sibling of the loans link in the same submenu, a page that only shows
// details. It is the way off the loans route when the section link stays put.
const LEAVE_LINK: MizrahiMenuLink = {
  path: '/OnlineApp/mashkanta/legacy/legacy-Loan-P513',
  label: "פירוט הלוואות במט''ח",
};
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
  // The loans documents read so far, by when each began. The application
  // changes its address before it changes what it shows, so for a while after
  // a click the loans document already read may still be there.
  documents: Set<number>;
  // The documents on the loans grid that were on screen right before the
  // latest click on the loans link, by when each began. The page that was
  // there may stay until the loans page comes, so they are not the answer to
  // that click: they are waited past, never read and never refused.
  shownBefore: Set<number>;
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
// The path of the page's address when it is on the bank application, or null.
const appPath = (run: Run): string | null => {
  try {
    const url = new URL(run.page.url());
    return url.origin === run.options.origin ? url.pathname : null;
  } catch {
    return null;
  }
};
// The segments of the application's own routes that the reader uses. They
// name pages, never a session or an account, and are logged as they are.
const KNOWN_SEGMENTS = new Set(
  [LOANS_PATH, SECTION_LINK.path, LEAVE_LINK.path].flatMap(path => path.split('/')).filter(Boolean),
);
// Where an address leads, for the log: the origin and the path of a web
// address, the scheme alone of anything else. Never its query or its fragment,
// and no other path segment with a digit in it, which may carry a session or
// an account: such a segment is logged as ':id'.
export function mizrahiLandedAddress(address: string): string {
  try {
    const url = new URL(address);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return url.protocol;
    const path = url.pathname
      .split('/')
      .map(segment => (/[0-9]/.test(segment) && !KNOWN_SEGMENTS.has(segment) ? ':id' : segment))
      .join('/');
    return `${url.origin}${path}`;
  } catch {
    return 'unreadable';
  }
}
// The session left the loans route. Where it landed is logged, nothing else.
function redirected(run: Run): 'loans-navigation-redirected' {
  let address = '';
  try {
    address = run.page.url();
  } catch {
    address = '';
  }
  debug('loans navigation landed on %s', mizrahiLandedAddress(address));
  return 'loans-navigation-redirected';
}
// Whether the bank states that the site is down, on the page itself or in any
// frame of the bank application, the legacy frame included. A frame of another
// origin is not asked: its text is not the bank application's to state.
async function siteUnavailable(run: Run): Promise<boolean> {
  const seen = await scan(run, frame =>
    originOf(frame.url()) === run.options.origin
      ? frame.evaluate(hasMizrahiNotice, MIZRAHI_SITE_UNAVAILABLE_TEXT)
      : Promise.resolve(false),
  );
  return seen.some(answer => answer.value === true);
}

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

// When a loans document began, or null when that cannot be read.
const beganAt = (raw: RawGridDocument): number | null =>
  typeof raw.timeOrigin === 'number' && Number.isFinite(raw.timeOrigin) ? raw.timeOrigin : null;
// Whether a loans document is one not read before. One whose beginning cannot
// be read cannot be told from one read before, so it is never read at all.
function isNewDocument(run: Run, raw: RawGridDocument): boolean {
  const began = beganAt(raw);
  return began !== null && !run.documents.has(began);
}
// Whether a document was on screen right before the latest click on the loans
// link. One whose beginning cannot be read is never taken for one of them.
function wasShownBefore(run: Run, raw: RawGridDocument): boolean {
  const began = beganAt(raw);
  return began !== null && run.shownBefore.has(began);
}
// Notes every document on the loans grid that is on screen now, by when it
// began. Read only. A frame that does not answer is not noted, and a document
// of it found later is judged like any other.
async function noteShownBefore(run: Run): Promise<void> {
  run.shownBefore.clear();
  const seen = await scan(run, frame => frame.evaluate(extractMizrahiGridDocument, MIZRAHI_LOANS_SPEC));
  for (const answer of seen) {
    const began = isMizrahiLoansDocument(answer.value) ? beganAt(answer.value) : null;
    if (began !== null) run.shownBefore.add(began);
  }
}

// Called once the page's address is the loans route: leaving it is a redirect.
// The bank's outage notice ends the look, whatever else the page shows. A loans
// document already read is the page before, still shown, and is never read again.
// A document that was on screen before the loans link was clicked is not there
// yet as far as this look goes: it is waited past, within the step.
// Exactly one frame may hold the loans document. A list with loans is taken at
// once. Anything else on a loaded document, a stated "no loans" included, has
// to hold for the settle time first, so a page still filling is not believed.
async function findLoansDocument(run: Run): Promise<Opened> {
  const cut = left(run) < run.options.stepMs;
  const until = Math.min(run.deadline, Date.now() + run.options.stepMs);
  let reason: MizrahiLoansReason = 'loans-frame-missing';
  const settled = settler(run.options.settleMs);
  for (;;) {
    if (!onLoansPage(run)) return { ok: false, reason: redirected(run) };
    if (await siteUnavailable(run)) return { ok: false, reason: 'loans-site-unavailable' };
    const grids = (await scan(run, frame => frame.evaluate(extractMizrahiGridDocument, MIZRAHI_LOANS_SPEC)))
      .filter(answer => isMizrahiLoansDocument(answer.value))
      .map(answer => ({ frame: answer.frame, raw: answer.value }));
    const waitedPast = grids.filter(answer => wasShownBefore(run, answer.raw));
    const all = grids.filter(answer => !wasShownBefore(run, answer.raw));
    const found = all.filter(answer => isNewDocument(run, answer.raw));
    let verdict: Opened | null = null;
    if (found.length > 1) reason = 'two-frames-matched';
    else if (!found.length) {
      if (!onLoansPage(run)) return { ok: false, reason: redirected(run) };
      reason = all.some(answer => beganAt(answer.raw) === null)
        ? 'loans-document-unidentified'
        : all.length || waitedPast.length
          ? 'loans-document-stale'
          : 'loans-frame-missing';
    } else if (originOf(found[0].frame.url()) !== run.options.origin) reason = 'loans-frame-foreign-origin';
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
        if (parsed.loans.length) return kept(run, verdict, found[0].raw);
        reason = 'loans-empty-unverified';
      } else {
        reason = parsed.reason;
        if (reason !== 'loans-document-not-ready') verdict = { ok: false, reason };
      }
    }
    // A list read whole and a document refused share a reason when the grid is
    // empty, so the verdict's kind is part of what must hold: a stated "no
    // loans" is believed only once it has held for the whole settle time itself.
    const held = verdict
      ? `${verdict.ok ? `reported:${verdict.bankAsOf}:${verdict.total}` : 'refused'}:${reason}`
      : null;
    if (settled(held) && verdict) return kept(run, verdict, found[0].raw);
    if (Date.now() >= until) break;
    await pause(run);
  }
  return { ok: false, reason: cut ? 'budget-exhausted' : reason };
}
// A loans document that was read is noted, so that it is never read again.
function kept(run: Run, opened: Opened, raw: RawGridDocument): Opened {
  const began = beganAt(raw);
  if (opened.ok && began !== null) run.documents.add(began);
  return opened;
}

type MenuReasons = Record<'missing' | 'hidden' | 'ambiguous', MizrahiLoansReason>;
const SECTION_REASONS: MenuReasons = {
  missing: 'loans-section-link-missing',
  hidden: 'loans-section-link-hidden',
  ambiguous: 'loans-section-link-ambiguous',
};
const LOANS_REASONS: MenuReasons = {
  missing: 'loans-menu-link-missing',
  hidden: 'loans-menu-link-hidden',
  ambiguous: 'loans-menu-link-ambiguous',
};
const LEAVE_REASONS: MenuReasons = {
  missing: 'loans-leave-link-missing',
  hidden: 'loans-leave-link-hidden',
  ambiguous: 'loans-leave-link-ambiguous',
};

// One look at a menu link in the top document, which holds the side menu. A
// call that fails or does not answer is 'failed'.
const menuLink = (run: Run, link: MizrahiMenuLink, click: boolean): Promise<MizrahiMenuLinkState | 'failed'> =>
  call(run, () => run.page.mainFrame().evaluate(findMizrahiMenuLink, { ...link, click })).catch(
    () => 'failed' as const,
  );

// Waits for the one link on screen that leads to this path, and clicks it. A
// link that is missing, hidden or not alone may still be rendering, so it is
// looked for again until the step's time is up. A click whose call fails is
// never repeated: whether it reached the page is not known.
async function clickMenuLink(
  run: Run,
  link: MizrahiMenuLink,
  reasons: MenuReasons,
): Promise<MizrahiLoansReason | null> {
  const cut = left(run) < run.options.stepMs;
  const until = Math.min(run.deadline, Date.now() + run.options.stepMs);
  let state: MizrahiMenuLinkState | 'failed' = 'missing';
  for (;;) {
    if (appPath(run) === null) return redirected(run);
    if (await siteUnavailable(run)) return 'loans-site-unavailable';
    // A call sent to the page is carried out even when its answer is no longer
    // waited for, so nothing is clicked once the time is up.
    if (left(run) <= 0) return 'budget-exhausted';
    state = await menuLink(run, link, true);
    if (state === 'clicked') return null;
    if (state === 'failed') return left(run) <= 0 ? 'budget-exhausted' : 'loans-menu-click-failed';
    if (Date.now() >= until) break;
    await pause(run);
  }
  if (cut) return 'budget-exhausted';
  return state === 'hidden' ? reasons.hidden : state === 'ambiguous' ? reasons.ambiguous : reasons.missing;
}

type Moved = { ok: true; path: string } | { ok: false; reason: MizrahiLoansReason };
// The section's own route and every route below it. The section link was seen
// to forward to a page of the section below its own address.
const SECTION_ROUTES = `${SECTION_LINK.path}/*`;
// Whether a path is one of these: a path as it is, or one ending in '/*' for
// that path and every path below it.
const reaches = (wanted: string[], path: string | null): boolean =>
  path !== null &&
  wanted.some(want =>
    want.endsWith('/*') ? path === want.slice(0, -2) || path.startsWith(want.slice(0, -1)) : path === want,
  );

// After a click on a menu link: waits for the page's address to become one of
// these paths of the application, for the step's time or a shorter bound.
// Landing outside the application is a redirect at once. Settling on another
// path of it is a redirect too. Staying where the click was made is a click
// that did not navigate.
async function waitForPath(
  run: Run,
  wanted: string[],
  from: string | null,
  boundMs = run.options.stepMs,
): Promise<Moved> {
  const fail = (reason: MizrahiLoansReason): Moved => ({ ok: false, reason });
  const cut = left(run) < boundMs;
  const until = Math.min(run.deadline, Date.now() + boundMs);
  const settled = settler(run.options.settleMs);
  for (;;) {
    const path = appPath(run);
    if (path === null) return fail(redirected(run));
    if (reaches(wanted, path)) return { ok: true, path };
    if (await siteUnavailable(run)) return fail('loans-site-unavailable');
    if (settled(path !== from ? path : null)) return fail(redirected(run));
    if (Date.now() >= until) break;
    await pause(run);
  }
  if (cut) return fail('budget-exhausted');
  return fail(appPath(run) === from ? 'loans-menu-not-navigated' : redirected(run));
}

// Leaves the loans route for the next loan, so that the loans link can bring
// a loans page that was not read yet. The sibling link in the submenu changes
// the route when it is on screen. Otherwise the section link is clicked, which
// may only fold or unfold the submenu while the session is inside the section:
// when the route has not changed within the settle time, the sibling link,
// now on screen or about to be, is the way off.
async function leaveLoansPage(run: Run): Promise<MizrahiLoansReason | null> {
  const from = LOANS_PATH;
  if ((await menuLink(run, LEAVE_LINK, false)) !== 'shown') {
    const section = await clickMenuLink(run, SECTION_LINK, SECTION_REASONS);
    if (section) return section;
    const moved = await waitForPath(run, [SECTION_ROUTES], from, run.options.settleMs);
    if (moved.ok) return null;
    if (moved.reason !== 'loans-menu-not-navigated') return moved.reason;
  }
  const leave = await clickMenuLink(run, LEAVE_LINK, LEAVE_REASONS);
  if (leave) return leave;
  const moved = await waitForPath(run, [LEAVE_LINK.path], from);
  return moved.ok ? null : moved.reason;
}

// Before the loans link is clicked again: no frame may still hold a loans
// document already read, or the page found after the click could be it. The
// application changes its address before it changes what it shows. Another
// page built on the same grid, the sibling page included, is not waited for:
// the loans list is told from it by its title and heading when it is read.
async function waitLoansDocumentGone(run: Run): Promise<MizrahiLoansReason | null> {
  const cut = left(run) < run.options.stepMs;
  const until = Math.min(run.deadline, Date.now() + run.options.stepMs);
  for (;;) {
    if (appPath(run) === null) return redirected(run);
    if (await siteUnavailable(run)) return 'loans-site-unavailable';
    const seen = await scan(run, frame => frame.evaluate(extractMizrahiGridDocument, MIZRAHI_LOANS_SPEC));
    const read = (raw: RawGridDocument) => {
      const began = beganAt(raw);
      return began !== null && run.documents.has(began);
    };
    if (!seen.some(answer => isMizrahiLoansDocument(answer.value) && read(answer.value))) return null;
    if (Date.now() >= until) break;
    await pause(run);
  }
  return cut ? 'budget-exhausted' : 'loans-document-stale';
}

// The loans page is opened the way a person opens it, through the side menu of
// the application: the loans link is clicked, and when it is not on screen the
// section link is clicked first to open its submenu. The page is never loaded
// by its address: a load of that address in a tab of its own was seen to end on
// the bank's logout page. Returning for the next loan, the session is already
// on the loans route, where a click on the loans link may well do nothing. So
// it leaves the route first, waits for the loans already read to be gone, and
// comes back through the loans link. Each step waits for its own outcome, all
// inside the read's time budget.
async function openLoansPage(run: Run): Promise<Opened> {
  const fail = (reason: MizrahiLoansReason): Opened => ({ ok: false, reason });
  if (originOf(run.page.url()) !== run.options.origin) return fail('loans-origin-unexpected');
  if (left(run) <= 0) return fail('budget-exhausted');
  run.shownBefore.clear();
  if (appPath(run) === LOANS_PATH) {
    const leaving = await leaveLoansPage(run);
    if (leaving) return fail(leaving);
  } else if ((await menuLink(run, LOANS_LINK, false)) !== 'shown') {
    // Anything but the loans link on screen, a look that failed included, and
    // the section is opened first. Its own click then names what is wrong.
    const from = appPath(run);
    const section = await clickMenuLink(run, SECTION_LINK, SECTION_REASONS);
    if (section) return fail(section);
    // A click on the section the session is already in need not move it, so
    // its route is not waited for (the wait would also end at once there).
    if (!reaches([SECTION_ROUTES], from)) {
      // The section may forward to the loans route by itself, or to another
      // page of the section. Every check on the loans document holds as for a
      // click on the loans link.
      const moved = await waitForPath(run, [SECTION_ROUTES, LOANS_PATH], from);
      if (!moved.ok) return fail(moved.reason);
      if (moved.path === LOANS_PATH) return findLoansDocument(run);
    }
  }
  if (run.documents.size) {
    const gone = await waitLoansDocumentGone(run);
    if (gone) return fail(gone);
  }
  await noteShownBefore(run);
  const from = appPath(run);
  const clicked = await clickMenuLink(run, LOANS_LINK, LOANS_REASONS);
  if (clicked) return fail(clicked);
  const arrived = await waitForPath(run, [LOANS_PATH], from);
  if (!arrived.ok) return fail(arrived.reason);
  return findLoansDocument(run);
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
// closed here: how it closes was not observed, so the caller opens the loans
// page again through the menu for each loan. Whether the application removes
// an open popup when it changes route is not observed either: a popup still
// there is 'schedule-popup-preexisting', and nothing is clicked.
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
    const work = collect(
      { page, options, deadline: Date.now() + options.budgetMs, halted, documents: new Set(), shownBefore: new Set() },
      state,
    ).catch(() => {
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
