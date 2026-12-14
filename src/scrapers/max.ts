import { randomUUID } from 'crypto';
import moment, { type Moment } from 'moment';
import { type Page } from 'puppeteer';
import { DOLLAR_CURRENCY, EURO_CURRENCY, SHEKEL_CURRENCY } from '../constants';
import getAllMonthMoments from '../helpers/dates';
import { getDebug } from '../helpers/debug';
import { fetchGetWithinPage } from '../helpers/fetch';
import {
  filterOldTransactions,
  fixInstallments,
  sortTransactionsByDate,
  getRawTransaction,
} from '../helpers/transactions';
import {
  TransactionStatuses,
  TransactionTypes,
  type Transaction,
  type TransactionsAccount,
  type MaxCardPayment,
} from '../transactions';
import { BaseScraperWithBrowser, LoginResults, type LoginOptions } from './base-scraper-with-browser';
import { type ScraperOptions } from './interface';

const debug = getDebug('max');

export interface ScrapedTransaction {
  shortCardNumber: string;
  paymentDate?: string;
  purchaseDate: string;
  actualPaymentAmount: string;
  paymentCurrency: number | null;
  originalCurrency: string;
  originalAmount: number;
  planName: string;
  planTypeId: number;
  comments: string;
  merchantName: string;
  categoryId: number;
  fundsTransferComment?: string;
  fundsTransferReceiverOrTransfer?: string;
  promotionClub?: string | null;
  promotionAmount?: number | null;
  dealData?: {
    arn: string;
  };
}

const BASE_API_ACTIONS_URL = 'https://onlinelcapi.max.co.il';
const HOME_PAGE_DATA_URL = `${BASE_API_ACTIONS_URL}/api/registered/getHomePageData`;
const LOGIN_URL = `${BASE_API_ACTIONS_URL}/api/registered/clientcontext`;

// Subset of Max's LoginStatus enum, with locally normalized names.
// Source: https://www.max.co.il/main-es2015.fb3c4dbdfbfa73f8df44.js.map
// Original source: ClientApp/app/shared/cardholders-core/models/login-result.ts:19-27.
enum MaxLoginStatus {
  Success = 0,
  PasswordExpired = 1,
  Failed = 4,
}

// Inferred name for the LoginCode used here, not an enum published by Max (LoginCode is a number).
// Source: https://www.max.co.il/main-es2015.fb3c4dbdfbfa73f8df44.js.map
// Original source: ClientApp/app/modules/login/login-popup/base-components/base-login.component.ts:263-275.
// Case 11 displays wrongDetails11 or wrongDetails11Id.
enum MaxLoginCode {
  InvalidDetails = 11,
}

// Inferred name for the ReturnCode used here, not an enum published by Max (ReturnCode is a number).
// Source: https://www.max.co.il/main-es2015.fb3c4dbdfbfa73f8df44.js.map
// Original source: ClientApp/app/modules/login/login-popup/otp-login-form/otp-login-form.component.ts:294-326.
// Case 0 advances the OTP flow; API request success alone does not mean login succeeded.
enum MaxReturnCode {
  Success = 0,
}

enum MaxPlanName {
  Normal = 'רגילה',
  ImmediateCharge = 'חיוב עסקות מיידי',
  InternetShopping = 'אינטרנט/חו"ל',
  Installments = 'תשלומים',
  MonthlyCharge = 'חיוב חודשי',
  OneMonthPostponed = 'דחוי חודש',
  MonthlyPostponed = 'דחוי לחיוב החודשי',
  MonthlyPayment = 'תשלום חודשי',
  FuturePurchaseFinancing = 'מימון לרכישה עתידית',
  MonthlyPostponedInstallments = 'דחוי חודש תשלומים',
  ThirtyDaysPlus = 'עסקת 30 פלוס',
  TwoMonthsPostponed = 'דחוי חודשיים',
  TwoMonthsPostponed2 = "דחוי 2 ח' תשלומים",
  MonthlyChargePlusInterest = 'חודשי + ריבית',
  Credit = 'קרדיט',
  CreditOutsideTheLimit = 'קרדיט-מחוץ למסגרת',
  AccumulatingBasket = 'סל מצטבר',
  PostponedTransactionInstallments = 'פריסת העסקה הדחויה',
  ReplacementCard = 'כרטיס חליפי',
  EarlyRepayment = 'פרעון מוקדם',
  MonthlyCardFee = 'דמי כרטיס',
  CurrencyPocket = 'חיוב ארנק מטח',
  MonthlyChargeDistribution = 'חלוקת חיוב חודשי',
  TransferToAccumulatingBasket = 'העברה לסל מצטבר',
}

interface HomePageCard {
  Last4Digits: string;
  CreditLimit: number | null;
  OpenToBuy: number | null;
  FixedDebit?: number | null;
  CycleSummary: Array<{
    Date: string;
    CurrencySymbol: string;
    Currency?: number;
    ActualDebitSum?: number | null;
    IsFinnal?: boolean;
  }>;
}

// Observed on MAX's getHomePageData response, 2026-11-07. ActualDebitSum is
// the card's next debit; TotalDebitSum is the cycle total before revolving
// repayment. FixedDebit is the configured amount, not a fallback for a bill.
export function getMaxCardPayment(card: HomePageCard | undefined, sourceAsOf: string): MaxCardPayment {
  const entries = card?.CycleSummary?.filter(entry => entry.Currency === 376) ?? [];
  const entry = entries.length === 1 ? entries[0] : undefined;
  const amount = entry?.ActualDebitSum;
  const validAmount = typeof amount === 'number' && Number.isFinite(amount) && amount >= 0;
  const validDate =
    typeof entry?.Date === 'string' &&
    /^\d{4}-\d{2}-\d{2}T/.test(entry.Date) &&
    Number.isFinite(Date.parse(entry.Date));
  const reported = validAmount && validDate;
  const fixed = card?.FixedDebit;
  return {
    scope: 'card',
    source: 'max-homepage',
    sourceAsOf,
    status: reported ? 'reported' : 'unavailable',
    currency: 'ILS',
    nextPayment: reported ? Math.round(amount * 100) / 100 : null,
    nextPaymentDate: reported ? entry.Date.slice(0, 10) : null,
    isFinal: reported && typeof entry.IsFinnal === 'boolean' ? entry.IsFinnal : null,
    configuredMonthlyPayment: typeof fixed === 'number' && Number.isFinite(fixed) && fixed >= 0 ? fixed : null,
  };
}

interface HomePageDataResult {
  Result?: {
    UserCards?: {
      Cards?: HomePageCard[];
    };
  };
}

const categories = new Map<number, string>();

function getTransactionsUrl(monthMoment: Moment) {
  const month = monthMoment.month() + 1;
  const year = monthMoment.year();
  const date = `${year}-${month}-01`;

  /**
   * url explanation:
   * userIndex: -1 for all account owners
   * cardIndex: -1 for all cards under the account
   * all other query params are static, beside the date which changes for request per month
   */
  const url = new URL(`${BASE_API_ACTIONS_URL}/api/registered/transactionDetails/getTransactionsAndGraphs`);
  url.searchParams.set(
    'filterData',
    `{"userIndex":-1,"cardIndex":-1,"monthView":true,"date":"${date}","dates":{"startDate":"0","endDate":"0"},"bankAccount":{"bankAccountIndex":-1,"cards":null}}`,
  );
  url.searchParams.set('firstCallCardIndex', '-1');
  return url.toString();
}

interface FetchCategoryResult {
  result?: Array<{
    id: number;
    name: string;
  }>;
}

async function loadHomePageData(page: Page): Promise<Map<string, HomePageCard>> {
  debug('Loading home page data for card balances');
  const res = await fetchGetWithinPage<HomePageDataResult>(page, HOME_PAGE_DATA_URL);
  const cardMap = new Map<string, HomePageCard>();
  if (res?.Result?.UserCards?.Cards) {
    for (const card of res.Result.UserCards.Cards) {
      cardMap.set(card.Last4Digits, card);
    }
  }
  return cardMap;
}

function getCardBalance(card: HomePageCard): number | undefined {
  if (card.CreditLimit == null || card.OpenToBuy == null) return undefined;
  const balance = -(card.CreditLimit - card.OpenToBuy);
  return Math.round(balance * 100) / 100;
}

function getCardBalanceDate(card: HomePageCard): string | undefined {
  const shekelEntry = card.CycleSummary?.find(entry => entry.CurrencySymbol.includes('₪'));
  return shekelEntry ? shekelEntry.Date : undefined;
}

async function loadCategories(page: Page) {
  debug('Loading categories');
  const res = await fetchGetWithinPage<FetchCategoryResult>(page, `${BASE_API_ACTIONS_URL}/api/contents/getCategories`);
  if (res && Array.isArray(res.result)) {
    debug(`${res.result.length} categories loaded`);
    res.result?.forEach(({ id, name }) => categories.set(id, name));
  }
}

export function getTransactionType(planName: string, planTypeId: number) {
  const cleanedUpTxnTypeStr = planName.replace('\t', ' ').trim() as MaxPlanName;
  switch (cleanedUpTxnTypeStr) {
    case MaxPlanName.ImmediateCharge:
    case MaxPlanName.Normal:
    case MaxPlanName.MonthlyCharge:
    case MaxPlanName.OneMonthPostponed:
    case MaxPlanName.MonthlyPostponed:
    case MaxPlanName.FuturePurchaseFinancing:
    case MaxPlanName.MonthlyPayment:
    case MaxPlanName.MonthlyPostponedInstallments:
    case MaxPlanName.ThirtyDaysPlus:
    case MaxPlanName.TwoMonthsPostponed:
    case MaxPlanName.TwoMonthsPostponed2:
    case MaxPlanName.AccumulatingBasket:
    case MaxPlanName.InternetShopping:
    case MaxPlanName.MonthlyChargePlusInterest:
    case MaxPlanName.PostponedTransactionInstallments:
    case MaxPlanName.ReplacementCard:
    case MaxPlanName.EarlyRepayment:
    case MaxPlanName.MonthlyCardFee:
    case MaxPlanName.CurrencyPocket:
    case MaxPlanName.MonthlyChargeDistribution:
    case MaxPlanName.TransferToAccumulatingBasket:
      return TransactionTypes.Normal;
    case MaxPlanName.Installments:
    case MaxPlanName.Credit:
    case MaxPlanName.CreditOutsideTheLimit:
      return TransactionTypes.Installments;
    default:
      switch (planTypeId) {
        case 2:
        case 3:
          return TransactionTypes.Installments;
        case 5:
          return TransactionTypes.Normal;
        default:
          // An unknown plan name must not abort the whole scrape, so treat it as a normal transaction
          debug(`Unknown transaction type ${cleanedUpTxnTypeStr as string} (planTypeId ${planTypeId})`);
          return TransactionTypes.Normal;
      }
  }
}

function getInstallmentsInfo(comments: string) {
  if (!comments) {
    return undefined;
  }
  const matches = comments.match(/\d+/g);
  if (!matches || matches.length < 2) {
    return undefined;
  }

  return {
    number: parseInt(matches[0], 10),
    total: parseInt(matches[1], 10),
  };
}

function getChargedCurrency(currencyId: number | null) {
  switch (currencyId) {
    case 376:
      return SHEKEL_CURRENCY;
    case 840:
      return DOLLAR_CURRENCY;
    case 978:
      return EURO_CURRENCY;
    default:
      return undefined;
  }
}

export function getMemo({
  comments,
  fundsTransferReceiverOrTransfer,
  fundsTransferComment,
  promotionClub,
  promotionAmount,
}: Pick<
  ScrapedTransaction,
  'comments' | 'fundsTransferReceiverOrTransfer' | 'fundsTransferComment' | 'promotionClub' | 'promotionAmount'
>) {
  let memo = comments;
  if (fundsTransferReceiverOrTransfer) {
    memo = comments ? `${comments} ${fundsTransferReceiverOrTransfer}` : fundsTransferReceiverOrTransfer;
    memo = fundsTransferComment ? `${memo}: ${fundsTransferComment}` : memo;
  }

  const promotion = [promotionClub, promotionAmount].filter(value => value != null && value !== '').join(': ');
  return promotion ? [memo, promotion].filter(Boolean).join(' | ') : memo;
}

function mapTransaction(rawTransaction: ScrapedTransaction, options?: ScraperOptions): Transaction {
  const isPending = rawTransaction.paymentDate === null;
  const processedDate = moment(isPending ? rawTransaction.purchaseDate : rawTransaction.paymentDate).toISOString();
  const status = isPending ? TransactionStatuses.Pending : TransactionStatuses.Completed;

  const installments = getInstallmentsInfo(rawTransaction.comments);
  const identifier = installments
    ? `${rawTransaction.dealData?.arn}_${installments.number}`
    : rawTransaction.dealData?.arn;

  const result: Transaction = {
    type: getTransactionType(rawTransaction.planName, rawTransaction.planTypeId),
    date: moment(rawTransaction.purchaseDate).toISOString(),
    processedDate,
    originalAmount: -rawTransaction.originalAmount,
    originalCurrency: rawTransaction.originalCurrency,
    chargedAmount: -rawTransaction.actualPaymentAmount,
    chargedCurrency: getChargedCurrency(rawTransaction.paymentCurrency),
    description: (rawTransaction.merchantName ?? '').trim(),
    memo: getMemo(rawTransaction),
    category: categories.get(rawTransaction?.categoryId),
    installments,
    identifier,
    status,
  };

  if (options?.includeRawTransaction) {
    result.rawTransaction = getRawTransaction(rawTransaction);
  }

  return result;
}
interface ScrapedTransactionsResult {
  result?: {
    transactions: ScrapedTransaction[];
  };
}

async function fetchTransactionsForMonth(page: Page, monthMoment: Moment, options?: ScraperOptions) {
  const url = getTransactionsUrl(monthMoment);

  const data = await fetchGetWithinPage<ScrapedTransactionsResult>(page, url);
  const transactionsByAccount: Record<string, Transaction[]> = {};

  if (!data || !data.result) return transactionsByAccount;

  data.result.transactions
    // Filter out non-transactions without a plan type, e.g. summary rows
    .filter(transaction => !!transaction.planName)
    .forEach((transaction: ScrapedTransaction) => {
      if (!transactionsByAccount[transaction.shortCardNumber]) {
        transactionsByAccount[transaction.shortCardNumber] = [];
      }

      const mappedTransaction = mapTransaction(transaction, options);
      transactionsByAccount[transaction.shortCardNumber].push(mappedTransaction);
    });

  return transactionsByAccount;
}

function addResult(allResults: Record<string, Transaction[]>, result: Record<string, Transaction[]>) {
  const clonedResults: Record<string, Transaction[]> = { ...allResults };
  Object.keys(result).forEach(accountNumber => {
    if (!clonedResults[accountNumber]) {
      clonedResults[accountNumber] = [];
    }
    clonedResults[accountNumber].push(...result[accountNumber]);
  });
  return clonedResults;
}

function prepareTransactions(
  txns: Transaction[],
  startMoment: moment.Moment,
  combineInstallments: boolean,
  enableTransactionsFilterByDate: boolean,
) {
  let clonedTxns = Array.from(txns);
  if (!combineInstallments) {
    clonedTxns = fixInstallments(clonedTxns);
  }
  clonedTxns = sortTransactionsByDate(clonedTxns);
  clonedTxns = enableTransactionsFilterByDate
    ? filterOldTransactions(clonedTxns, startMoment, combineInstallments || false)
    : clonedTxns;
  return clonedTxns;
}

async function fetchTransactions(page: Page, options: ScraperOptions) {
  const futureMonthsToScrape = options.futureMonthsToScrape ?? 1;
  const defaultStartMoment = moment().subtract(1, 'years');
  const startMomentLimit = moment().subtract(4, 'years');
  const startDate = options.startDate || defaultStartMoment.toDate();
  const startMoment = moment.max(startMomentLimit, moment(startDate));
  const allMonths = getAllMonthMoments(startMoment, futureMonthsToScrape);

  await loadCategories(page);
  const homePageCards = await loadHomePageData(page);
  const homePageObservedAt = new Date().toISOString();

  let allResults: Record<string, Transaction[]> = {};
  for (let i = 0; i < allMonths.length; i += 1) {
    const result = await fetchTransactionsForMonth(page, allMonths[i], options);
    allResults = addResult(allResults, result);
  }

  Object.keys(allResults).forEach(accountNumber => {
    let txns = allResults[accountNumber];
    txns = prepareTransactions(
      txns,
      startMoment,
      options.combineInstallments || false,
      options.outputData?.enableTransactionsFilterByDate ?? true,
    );
    allResults[accountNumber] = txns;
  });

  return { allResults, homePageCards, homePageObservedAt };
}

// Error messages of the login, kept apart so that a caller can tell the failures from each other by
// their text. An invalid password and a required password change are not errors thrown here: they are
// returned through the library's own INVALID_PASSWORD and CHANGE_PASSWORD error types.
export const MAX_BOT_PROTECTION_ERROR = 'Max login blocked by bot protection';
export const MAX_BOOTSTRAP_ERROR = 'Max API login bootstrap returned an unexpected response';
export const MAX_REQUEST_FAILED_ERROR = 'Max API login request failed';
export const MAX_REQUEST_NOT_SENT_ERROR = 'Max API login request got no response';
export const MAX_NON_JSON_ERROR = 'Max API login returned a non-JSON response';
export const MAX_LOGIN_REJECTED_ERROR = 'Max API login was rejected';

// How much of a document that is not the expected JSON is read to tell what it is.
const SNIPPET_LENGTH = 20000;

// The bot manager in front of Max (Radware, with hCaptcha) answers with an HTML page of its own, or
// sends the browser to one, in place of the document that was asked for.
const BOT_CHALLENGE_MARKERS = /radware|perfdrive|bot[\s_-]?manager|h-?captcha|captcha/i;

export function isBotChallenge(...texts: Array<string | null | undefined>) {
  return texts.some(text => !!text && BOT_CHALLENGE_MARKERS.test(text));
}

type LoginDocument = { url: string; text: string; html: string };

type LoginApiResponse =
  | { status: number; ok: boolean; token: string | null; contentType: string; body: string; hadXsrfToken: boolean }
  | { networkError: string };

type LoginRequestState = { sessionId: string; correlationId: string; version: string; token: string | null };

// A code of Max's is printed only when it is a number: anything else came from the server as it is.
function printCode(value: unknown) {
  return typeof value === 'number' ? String(value) : 'non-numeric';
}

function parseObject(text: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

type ScraperSpecificCredentials = { username: string; password: string };

class MaxScraper extends BaseScraperWithBrowser<ScraperSpecificCredentials> {
  private readLoginDocument(): Promise<LoginDocument> {
    return this.page.evaluate(
      length => ({
        url: window.location.href,
        text: document.querySelector('pre')?.textContent || document.body?.innerText || '',
        html: (document.documentElement?.outerHTML || '').slice(0, length),
      }),
      SNIPPET_LENGTH,
    );
  }

  // A challenge that is answered with an error status fails the navigation itself, before the
  // readiness check, so it is named here.
  override async navigateTo(...args: Parameters<BaseScraperWithBrowser<ScraperSpecificCredentials>['navigateTo']>) {
    try {
      await super.navigateTo(...args);
    } catch (e) {
      // A retry of the base class comes back through here: an error already named stays as it is.
      if (e instanceof Error && e.message.startsWith(MAX_BOT_PROTECTION_ERROR)) throw e;
      if (args[0] === LOGIN_URL) {
        const page = await this.readLoginDocument().catch(() => null);
        if (page && isBotChallenge(page.url, page.text, page.html)) {
          throw new Error(`${MAX_BOT_PROTECTION_ERROR} (challenge page before login: ${(e as Error).message})`);
        }
      }
      throw e;
    }
  }

  private async readClientVersion() {
    const page = await this.readLoginDocument();
    const context = parseObject(page.text);
    if (!context) {
      if (isBotChallenge(page.url, page.text, page.html)) {
        throw new Error(`${MAX_BOT_PROTECTION_ERROR} (challenge page before login)`);
      }
      throw new Error(`${MAX_BOOTSTRAP_ERROR} (not JSON)`);
    }
    if (context.ReturnCode !== MaxReturnCode.Success || typeof context.Result?.IsAuthenticated !== 'boolean') {
      throw new Error(`${MAX_BOOTSTRAP_ERROR} (ReturnCode ${printCode(context.ReturnCode)})`);
    }
    return typeof context.Result.Version === 'string' ? context.Result.Version : '';
  }

  // One POST to Max's login API, sent from inside the page so that it carries the page's cookies.
  // Nothing of the response body goes into an error message or a log.
  private async postLoginApi(path: 'logoff' | 'login', body: Record<string, unknown>, state: LoginRequestState) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      SID: state.sessionId,
      CID: state.correlationId,
      URF: '',
      CAV: state.version,
    };
    if (state.token) headers.Authorization = `Bearer ${state.token}`;
    const response: LoginApiResponse = await this.page.evaluate(
      async request => {
        const requestHeaders = { ...request.headers };
        const xsrf = document.cookie.split('; ').find(cookie => cookie.startsWith('OnlineLC-XSRF-TOKEN='));
        if (xsrf) requestHeaders['X-OnlineLC-XSRF-TOKEN'] = xsrf.slice('OnlineLC-XSRF-TOKEN='.length);
        try {
          const result = await fetch(request.url, {
            method: 'POST',
            credentials: 'include',
            redirect: 'error',
            headers: requestHeaders,
            body: JSON.stringify(request.body),
          });
          const contentType = result.headers.get('Content-Type') || '';
          const text = await result.text();
          return {
            status: result.status,
            ok: result.ok,
            token: result.headers.get('Token'),
            contentType,
            body: contentType.includes('application/json') ? text : text.slice(0, request.snippetLength),
            hadXsrfToken: !!xsrf,
          };
        } catch (e) {
          return { networkError: e instanceof Error ? e.message : String(e) };
        }
      },
      { url: `${BASE_API_ACTIONS_URL}/api/login/${path}`, headers, body, snippetLength: SNIPPET_LENGTH },
    );

    if ('networkError' in response) {
      throw new Error(`${MAX_REQUEST_NOT_SENT_ERROR} during ${path} (${response.networkError})`);
    }
    if (!response.ok) {
      debug(`${path} request failed with status ${response.status}, xsrf token sent: ${response.hadXsrfToken}`);
      if (isBotChallenge(response.body)) {
        throw new Error(`${MAX_BOT_PROTECTION_ERROR} (HTTP ${response.status} during ${path})`);
      }
      throw new Error(`${MAX_REQUEST_FAILED_ERROR} (${response.status}) during ${path}`);
    }
    state.token = response.token;
    if (response.status === 204) return null;
    const parsed = response.contentType.includes('application/json') ? parseObject(response.body) : null;
    if (!parsed) {
      if (isBotChallenge(response.body)) {
        throw new Error(`${MAX_BOT_PROTECTION_ERROR} (challenge response during ${path})`);
      }
      throw new Error(`${MAX_NON_JSON_ERROR} during ${path}`);
    }
    return parsed;
  }

  getLoginOptions(credentials: ScraperSpecificCredentials): LoginOptions {
    let version = '';
    let loginResult: { code?: unknown; status?: unknown; loginCode?: unknown } | undefined;
    const isSuccess = () =>
      loginResult?.code === MaxReturnCode.Success && loginResult.status === MaxLoginStatus.Success;
    const isPasswordExpired = () => loginResult?.status === MaxLoginStatus.PasswordExpired;
    const isInvalidPassword = () =>
      loginResult?.code === MaxReturnCode.Success &&
      loginResult.status === MaxLoginStatus.Failed &&
      loginResult.loginCode === MaxLoginCode.InvalidDetails;
    return {
      loginUrl: LOGIN_URL,
      fields: [],
      checkReadiness: async () => {
        version = await this.readClientVersion();
      },
      submitButtonSelector: async () => {
        const state: LoginRequestState = {
          sessionId: randomUUID(),
          correlationId: randomUUID(),
          version,
          token: null,
        };
        await this.postLoginApi('logoff', { logoff: true }, state);
        state.sessionId = randomUUID();
        const response = await this.postLoginApi(
          'login',
          { username: credentials.username, password: credentials.password, id: null },
          state,
        );
        if (!response) throw new Error(`${MAX_NON_JSON_ERROR} during login`);
        loginResult = {
          code: response.ReturnCode,
          status: response.Result?.LoginStatus,
          loginCode: response.Result?.LoginCode,
        };
        if (!isSuccess() && !isPasswordExpired() && !isInvalidPassword()) {
          // The codes are Max's own numbers and say nothing about the user.
          throw new Error(
            `${MAX_LOGIN_REJECTED_ERROR} (ReturnCode ${printCode(loginResult.code)}, LoginStatus ${printCode(
              loginResult.status,
            )}, LoginCode ${printCode(loginResult.loginCode)})`,
          );
        }
      },
      postAction: async () => {},
      possibleResults: {
        [LoginResults.Success]: [() => Promise.resolve(isSuccess())],
        [LoginResults.ChangePassword]: [() => Promise.resolve(isPasswordExpired())],
        [LoginResults.InvalidPassword]: [() => Promise.resolve(isInvalidPassword())],
      },
      waitUntil: 'domcontentloaded',
    };
  }

  async fetchData() {
    const { allResults, homePageCards, homePageObservedAt } = await fetchTransactions(this.page, this.options);
    // Metadata still refreshes for a card with no transactions in this window.
    const accountNumbers = new Set([...Object.keys(allResults), ...homePageCards.keys()]);
    const accounts: TransactionsAccount[] = [...accountNumbers].map(accountNumber => {
      const card = homePageCards.get(accountNumber);
      return {
        accountNumber,
        txns: allResults[accountNumber] ?? [],
        balance: card ? getCardBalance(card) : undefined,
        balanceDate: card ? getCardBalanceDate(card) : undefined,
        cardFrame: card?.CreditLimit ?? undefined,
        maxCardPayment: getMaxCardPayment(card, homePageObservedAt),
      };
    });

    return {
      success: true,
      accounts,
    };
  }
}

export default MaxScraper;
