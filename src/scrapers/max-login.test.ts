// The Max login through the web API, with the page and the network replaced by test doubles.
// Nothing here reaches a real host: the code that runs "inside the page" runs in this process
// against a stub document and a stub fetch. Every value is invented.
import MaxScraper, {
  isBotChallenge,
  MAX_BOOTSTRAP_ERROR,
  MAX_BOT_PROTECTION_ERROR,
  MAX_LOGIN_REJECTED_ERROR,
  MAX_NON_JSON_ERROR,
  MAX_REQUEST_FAILED_ERROR,
  MAX_REQUEST_NOT_SENT_ERROR,
} from './max';
import { format } from 'util';
import * as fetchHelper from '../helpers/fetch';
import { CompanyTypes } from '../definitions';

// Every debug line of the scraper and of the base class it extends is collected here.
const mockDebugLines: string[] = [];
jest.mock('../helpers/debug', () => ({
  getDebug:
    (name: string) =>
    (...args: unknown[]) =>
      mockDebugLines.push(`${name} ${format(...args)}`),
}));

function expectNoCredentialsInDebugLines() {
  expect(mockDebugLines.length).toBeGreaterThan(0);
  for (const line of mockDebugLines) {
    expect(line).not.toContain(credentials.username);
    expect(line).not.toContain(credentials.password);
  }
}

const CLIENT_CONTEXT_URL = 'https://onlinelcapi.max.co.il/api/registered/clientcontext';
const credentials = { username: 'invented-user', password: 'invented-password' };

const CHALLENGE_HTML =
  '<html><head><title>Bot Manager</title></head><body><h1>Are you a robot?</h1>' +
  '<div class="h-captcha" data-sitekey="fixture"></div></body></html>';
const MAINTENANCE_HTML = '<html><body><h1>Service unavailable</h1></body></html>';

type ApiReply = { status: number; contentType?: string; body?: string; token?: string } | Error;

type Scenario = {
  navigationRetryCount?: number;
  // The document the browser shows after navigating to the client context address.
  bootstrap?: { json?: unknown; html?: string; url?: string };
  navigationStatus?: number;
  cookie?: string;
  logoff?: ApiReply;
  login?: ApiReply;
};

const clientContext = { ReturnCode: 0, Result: { IsAuthenticated: false, Version: 'V0.0-fixture' } };
const loginReply = (code: unknown, status: unknown, loginCode: unknown): ApiReply => ({
  status: 200,
  contentType: 'application/json; charset=utf-8',
  body: JSON.stringify({ ReturnCode: code, Result: { LoginStatus: status, LoginCode: loginCode } }),
});

const globals = globalThis as Record<string, unknown>;
const originalFetch = globals.fetch;

function setup(scenario: Scenario = {}) {
  const bootstrap = scenario.bootstrap ?? { json: clientContext };
  const json = bootstrap.html === undefined ? JSON.stringify(bootstrap.json) : undefined;
  const visibleText = (bootstrap.html ?? '').replace(/<[^>]*>/g, ' ');
  globals.window = { location: { href: bootstrap.url ?? CLIENT_CONTEXT_URL } };
  globals.document = {
    cookie: scenario.cookie ?? '',
    querySelector: (selector: string) => (selector === 'pre' && json !== undefined ? { textContent: json } : null),
    body: { innerText: json ?? visibleText },
    documentElement: { outerHTML: bootstrap.html ?? `<html><body><pre>${json}</pre></body></html>` },
  };

  const fetchMock = jest.fn((...[url]: [string, RequestInit]) => {
    const reply = url.endsWith('/logoff')
      ? (scenario.logoff ?? { status: 204, token: 'logoff-token' })
      : (scenario.login ?? loginReply(0, 0, 0));
    if (reply instanceof Error) return Promise.reject(reply);
    const headers: Record<string, string> = {};
    if (reply.contentType) headers['Content-Type'] = reply.contentType;
    if (reply.token) headers.Token = reply.token;
    return Promise.resolve(new Response(reply.body ?? null, { status: reply.status, headers }));
  });
  globals.fetch = fetchMock;

  const navigationStatus = scenario.navigationStatus ?? 200;
  const page = {
    goto: jest.fn().mockResolvedValue({ ok: () => navigationStatus < 400, status: () => navigationStatus }),
    // Runs the page function here, against the stubs above.
    evaluate: jest.fn((pageFunction: (arg: unknown) => unknown, arg: unknown) => Promise.resolve(pageFunction(arg))),
  };
  const scraper = new MaxScraper({
    companyId: CompanyTypes.max,
    startDate: new Date('2026-01-01'),
    navigationRetryCount: scenario.navigationRetryCount,
  });
  Object.defineProperty(scraper, 'page', { value: page });

  const requests = () =>
    fetchMock.mock.calls.map(([url, init]) => ({
      url,
      init,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(init.body as string),
    }));
  return { scraper, page, fetchMock, requests };
}

async function loginError(scenario: Scenario) {
  const context = setup(scenario);
  const error: Error = await context.scraper.login(credentials).then(
    () => {
      throw new Error('Expected the login to fail');
    },
    (e: Error) => e,
  );
  // Whatever fails, the credentials never appear in what is reported.
  expect(error.message).not.toContain(credentials.username);
  expect(error.message).not.toContain(credentials.password);
  expectNoCredentialsInDebugLines();
  return { ...context, message: error.message };
}

describe('Max API login', () => {
  beforeEach(() => {
    mockDebugLines.length = 0;
  });
  afterEach(() => {
    jest.restoreAllMocks();
    delete globals.window;
    delete globals.document;
    globals.fetch = originalFetch;
  });

  test('logs in through the API without opening the interactive login page', async () => {
    const { scraper, page, requests } = setup({ cookie: 'other=1; OnlineLC-XSRF-TOKEN=xsrf-fixture' });

    await expect(scraper.login(credentials)).resolves.toEqual({ success: true });

    expect(page.goto).toHaveBeenCalledTimes(1);
    expect(page.goto).toHaveBeenCalledWith(CLIENT_CONTEXT_URL, { waitUntil: 'domcontentloaded' });
    const [logoff, login] = requests();
    expect(requests()).toHaveLength(2);
    expect(logoff.url).toBe('https://onlinelcapi.max.co.il/api/login/logoff');
    expect(logoff.body).toEqual({ logoff: true });
    expect(login.url).toBe('https://onlinelcapi.max.co.il/api/login/login');
    expect(login.body).toEqual({ username: credentials.username, password: credentials.password, id: null });
    for (const request of [logoff, login]) {
      expect(request.init).toMatchObject({ method: 'POST', credentials: 'include', redirect: 'error' });
      expect(request.headers).toMatchObject({
        'Content-Type': 'application/json',
        CAV: 'V0.0-fixture',
        URF: '',
        'X-OnlineLC-XSRF-TOKEN': 'xsrf-fixture',
      });
    }
    expect(logoff.headers.Authorization).toBeUndefined();
    expect(login.headers.Authorization).toBe('Bearer logoff-token');
    expect(login.headers.CID).toBe(logoff.headers.CID);
    expect(login.headers.SID).not.toBe(logoff.headers.SID);
    expectNoCredentialsInDebugLines();
  });

  test('sends no XSRF header when the page has no XSRF cookie', async () => {
    const { scraper, requests } = setup();
    await scraper.login(credentials);
    expect(requests()[1].headers).not.toHaveProperty('X-OnlineLC-XSRF-TOKEN');
  });

  test('maxCardPayment is still read after an API login', async () => {
    const urls: string[] = [];
    jest.spyOn(fetchHelper, 'fetchGetWithinPage').mockImplementation((_page, url) => {
      urls.push(url);
      if (url.includes('getHomePageData')) {
        const cards = [
          {
            Last4Digits: '0000',
            CreditLimit: 5000,
            OpenToBuy: 4000,
            FixedDebit: 300,
            CycleSummary: [
              { Date: '2026-12-10T00:00:00', Currency: 376, CurrencySymbol: ' ₪', ActualDebitSum: 250, IsFinnal: true },
            ],
          },
        ];
        return Promise.resolve({ Result: { UserCards: { Cards: cards } } }) as never;
      }
      if (url.includes('getCategories')) return Promise.resolve({ result: [] }) as never;
      return Promise.resolve({ result: { transactions: [] } }) as never;
    });
    const { scraper } = setup();
    Object.assign(scraper.options, { startDate: new Date(), futureMonthsToScrape: 0 });

    await expect(scraper.login(credentials)).resolves.toEqual({ success: true });
    const result = await scraper.fetchData();

    expect(result.accounts).toHaveLength(1);
    expect(result.accounts[0]).toMatchObject({ accountNumber: '0000', txns: [], cardFrame: 5000 });
    expect(result.accounts[0].maxCardPayment).toMatchObject({
      scope: 'card',
      source: 'max-homepage',
      status: 'reported',
      nextPayment: 250,
      nextPaymentDate: '2026-12-10',
      isFinal: true,
      configuredMonthlyPayment: 300,
    });
    const homePageUrl = urls.find(url => url.includes('getHomePageData'));
    expect(homePageUrl).toBe('https://onlinelcapi.max.co.il/api/registered/getHomePageData');
  });

  describe('bot protection before login', () => {
    test('a challenge page in place of the client context is named, and no credentials are sent', async () => {
      const { message, fetchMock } = await loginError({ bootstrap: { html: CHALLENGE_HTML } });
      expect(message).toBe(`${MAX_BOT_PROTECTION_ERROR} (challenge page before login)`);
      expect(message).toBe('Max login blocked by bot protection (challenge page before login)');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test('a redirect to the bot manager is recognised by its address', async () => {
      const { message } = await loginError({
        bootstrap: { html: '<html><body></body></html>', url: 'https://www.max.co.il/fixture/?ssk=botmanager_support' },
      });
      expect(message).toBe('Max login blocked by bot protection (challenge page before login)');
    });

    test('a challenge answered with an error status is named too', async () => {
      const { message, fetchMock } = await loginError({ bootstrap: { html: CHALLENGE_HTML }, navigationStatus: 403 });
      expect(message).toMatch(
        /^Max login blocked by bot protection \(challenge page before login: .*status code: 403\)$/,
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test('with navigation retries the challenge is named once, not once per retry', async () => {
      const { message, page } = await loginError({
        bootstrap: { html: CHALLENGE_HTML },
        navigationStatus: 403,
        navigationRetryCount: 2,
      });
      expect(page.goto).toHaveBeenCalledTimes(3);
      expect(message).toBe(
        `Max login blocked by bot protection (challenge page before login: Failed to navigate to url ${CLIENT_CONTEXT_URL}, status code: 403)`,
      );
    });

    test('a challenge that shows only in the markup, and only as the word captcha, is recognised', async () => {
      const html = '<html><body><script src="/fixture/captcha.js"></script></body></html>';
      const { message, fetchMock } = await loginError({ bootstrap: { html } });
      expect(message).toBe('Max login blocked by bot protection (challenge page before login)');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test('a return code that is not a number is not echoed', async () => {
      const { message } = await loginError({
        bootstrap: { json: { ReturnCode: 'server-text', Result: { IsAuthenticated: false } } },
      });
      expect(message).toBe('Max API login bootstrap returned an unexpected response (ReturnCode non-numeric)');
    });

    test('a failed navigation that is not a challenge keeps its own error', async () => {
      const { message } = await loginError({ bootstrap: { html: MAINTENANCE_HTML }, navigationStatus: 503 });
      expect(message).toBe(`Failed to navigate to url ${CLIENT_CONTEXT_URL}, status code: 503`);
    });

    test('a document that is neither the client context nor a challenge is reported as such', async () => {
      const { message, fetchMock } = await loginError({ bootstrap: { html: MAINTENANCE_HTML } });
      expect(message).toBe(`${MAX_BOOTSTRAP_ERROR} (not JSON)`);
      expect(message).toBe('Max API login bootstrap returned an unexpected response (not JSON)');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    test.each([
      [{ ReturnCode: 7, Result: { IsAuthenticated: false } }, 7],
      [{ ReturnCode: 0, Result: {} }, 0],
    ])('a client context that is not usable is reported with its return code: %j', async (json, code) => {
      const { message } = await loginError({ bootstrap: { json } });
      expect(message).toBe(`Max API login bootstrap returned an unexpected response (ReturnCode ${code})`);
    });
  });

  describe('login status', () => {
    test('an invalid password is the INVALID_PASSWORD error type', async () => {
      const { scraper } = setup({ login: loginReply(0, 4, 11) });
      await expect(scraper.login(credentials)).resolves.toEqual({
        success: false,
        errorType: 'INVALID_PASSWORD',
        errorMessage: 'Login failed with INVALID_PASSWORD error',
      });
      expectNoCredentialsInDebugLines();
    });

    test('an expired password is the CHANGE_PASSWORD error type', async () => {
      const { scraper } = setup({ login: loginReply(0, 1, 0) });
      await expect(scraper.login(credentials)).resolves.toEqual({ success: false, errorType: 'CHANGE_PASSWORD' });
      expectNoCredentialsInDebugLines();
    });

    test.each([
      [0, 4, 13],
      [0, 4, 17],
      [0, 4, 30],
      [0, 4, 9],
      [0, 4, 0],
      [1, 4, 11],
      [1, 0, 0],
    ])(
      'envelope %i, LoginStatus %i, LoginCode %i is a rejection with its codes, not a wrong password',
      async (...codes) => {
        const [code, status, loginCode] = codes;
        const { message } = await loginError({ login: loginReply(code, status, loginCode) });
        expect(message).toBe(
          `${MAX_LOGIN_REJECTED_ERROR} (ReturnCode ${code}, LoginStatus ${status}, LoginCode ${loginCode})`,
        );
      },
    );

    test.each([0, 4, 11])(
      'an expired password with envelope 1 and LoginCode %i is still CHANGE_PASSWORD',
      async code => {
        const { scraper } = setup({ login: loginReply(1, 1, code) });
        await expect(scraper.login(credentials)).resolves.toEqual({ success: false, errorType: 'CHANGE_PASSWORD' });
        expectNoCredentialsInDebugLines();
      },
    );

    test.each([2, 3, 5])('LoginCode 11 with LoginStatus %i is a rejection, not a wrong password', async status => {
      const { message } = await loginError({ login: loginReply(0, status, 11) });
      expect(message).toBe(`Max API login was rejected (ReturnCode 0, LoginStatus ${status}, LoginCode 11)`);
    });

    test('codes that are not numbers are not echoed', async () => {
      const { message } = await loginError({ login: loginReply('server-text', { nested: 'server-text' }, null) });
      expect(message).toBe(
        'Max API login was rejected (ReturnCode non-numeric, LoginStatus non-numeric, LoginCode non-numeric)',
      );
      expect(message).not.toContain('server-text');
    });

    test('a JSON reply without a login result is a rejection', async () => {
      const { message } = await loginError({ login: { status: 200, contentType: 'application/json', body: '{}' } });
      expect(message).toBe(
        'Max API login was rejected (ReturnCode non-numeric, LoginStatus non-numeric, LoginCode non-numeric)',
      );
    });
  });

  describe('API request failures', () => {
    test('HTTP 400 with an empty body on login', async () => {
      const { message, requests } = await loginError({ login: { status: 400 } });
      expect(message).toBe(`${MAX_REQUEST_FAILED_ERROR} (400) during login`);
      expect(message).toBe('Max API login request failed (400) during login');
      expect(requests()).toHaveLength(2);
    });

    test('HTTP 400 on logoff stops before the credentials are sent', async () => {
      const { message, requests } = await loginError({ logoff: { status: 400 } });
      expect(message).toBe('Max API login request failed (400) during logoff');
      expect(requests()).toHaveLength(1);
      expect(JSON.stringify(requests()[0].body)).not.toContain(credentials.password);
    });

    test('HTTP 500 with a JSON error body keeps the status wording', async () => {
      const { message } = await loginError({
        login: { status: 500, contentType: 'application/json', body: '{"ReturnCode":99}' },
      });
      expect(message).toBe('Max API login request failed (500) during login');
    });

    test('an error status that carries a challenge is bot protection', async () => {
      const { message } = await loginError({ login: { status: 403, contentType: 'text/html', body: CHALLENGE_HTML } });
      expect(message).toBe(`${MAX_BOT_PROTECTION_ERROR} (HTTP 403 during login)`);
    });

    test('a non-JSON response', async () => {
      const { message } = await loginError({
        login: { status: 200, contentType: 'text/html', body: MAINTENANCE_HTML },
      });
      expect(message).toBe(`${MAX_NON_JSON_ERROR} during login`);
      expect(message).toBe('Max API login returned a non-JSON response during login');
    });

    test('a JSON body under a content type that is not JSON is not read as a login result', async () => {
      const body = JSON.stringify({ ReturnCode: 0, Result: { LoginStatus: 0, LoginCode: 0 } });
      const { message } = await loginError({ login: { status: 200, contentType: 'text/plain', body } });
      expect(message).toBe('Max API login returned a non-JSON response during login');
    });

    test('a JSON content type with a body that does not parse', async () => {
      const { message } = await loginError({ login: { status: 200, contentType: 'application/json', body: '<html>' } });
      expect(message).toBe('Max API login returned a non-JSON response during login');
    });

    test('an empty 204 answer to the login', async () => {
      const { message } = await loginError({ login: { status: 204 } });
      expect(message).toBe('Max API login returned a non-JSON response during login');
    });

    test('a challenge served with status 200 in place of the JSON is bot protection', async () => {
      const { message } = await loginError({ login: { status: 200, contentType: 'text/html', body: CHALLENGE_HTML } });
      expect(message).toBe(`${MAX_BOT_PROTECTION_ERROR} (challenge response during login)`);
    });

    test('a request that gets no response', async () => {
      const { message } = await loginError({ login: new TypeError('Failed to fetch') });
      expect(message).toBe(`${MAX_REQUEST_NOT_SENT_ERROR} during login (Failed to fetch)`);
      expect(message).toBe('Max API login request got no response during login (Failed to fetch)');
    });
  });

  test('isBotChallenge recognises the bot manager and leaves ordinary documents alone', () => {
    expect(isBotChallenge(CHALLENGE_HTML)).toBe(true);
    expect(isBotChallenge(null, 'https://validate.perfdrive.com/fixture')).toBe(true);
    expect(isBotChallenge('Radware Bot Manager Captcha')).toBe(true);
    expect(isBotChallenge(MAINTENANCE_HTML, JSON.stringify(clientContext), undefined, '')).toBe(false);
  });
});
