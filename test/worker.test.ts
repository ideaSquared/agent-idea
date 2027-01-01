import { afterEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '../src/index.ts';
import { adsLogLine, fakeGitHub, fakeHttp, glitchTipEvent, glitchTipIssue, lokiBody } from './fakes.ts';
import { accessCache } from './kv.ts';

const env = (overrides: Partial<Env> = {}): Env => ({
  ACCESS_CACHE: accessCache(),
  PSEUDONYM_KEY: 'k',
  CF_ACCOUNT_ID: 'acc',
  CF_API_TOKEN: 'cf',
  ...overrides,
});

const TEAM = (team: string): string => `/orgs/ideaSquared/teams/${team}/memberships/octocat`;
const member = (active: boolean) => ({ status: 200, body: { state: active ? 'active' : 'pending' } });

const LOGS_PATH = '/client/v4/accounts/acc/workers/observability/telemetry/query';

function request(path: string, token?: string): Request {
  return new Request(`https://agent-idea.example${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
}

function stubGitHub(push: boolean, cloudflareEvents: unknown[] = []) {
  const stub = fakeGitHub({
    '/user': { status: 200, body: { login: 'octocat' } },
    [TEAM('pairflix')]: member(push),
    [LOGS_PATH]: { status: 200, body: { success: true, result: { events: { events: cloudflareEvents } } } },
  });
  vi.stubGlobal('fetch', stub.fetcher);
  return stub;
}

afterEach(() => vi.unstubAllGlobals());

describe('GET /v1/access/:project', () => {
  it('confirms team membership', async () => {
    stubGitHub(true);
    const response = await worker.fetch(request('/v1/access/pairflix', 't'), env());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      project: 'pairflix',
      team: 'ideaSquared/pairflix',
      login: 'octocat',
      access: 'member',
    });
  });

  it('refuses a pending membership, naming the team and nothing personal', async () => {
    stubGitHub(false);
    const response = await worker.fetch(request('/v1/access/pairflix', 'secret-token'), env());
    expect(response.status).toBe(403);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: 'You need to be in the ideaSquared/pairflix team' });
    ['octocat', 'secret-token'].forEach((leak) => expect(text).not.toContain(leak));
  });

  it('refuses a non-member (404 from GitHub)', async () => {
    vi.stubGlobal('fetch', fakeGitHub({ '/user': { status: 200, body: { login: 'octocat' } } }).fetcher);
    const response = await worker.fetch(request('/v1/access/creatrgrid', 't'), env());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: 'You need to be in the ideaSquared/creatrgrid team' });
  });

  it("passes on when the caller's token expires", async () => {
    vi.stubGlobal(
      'fetch',
      fakeGitHub({
        '/user': {
          status: 200,
          body: { login: 'octocat' },
          headers: { 'github-authentication-token-expiration': '2027-11-21 13:20:00 UTC' },
        },
        [TEAM('pairflix')]: member(true),
      }).fetcher,
    );
    const response = await worker.fetch(request('/v1/access/pairflix', 't'), env());
    expect(response.status).toBe(200);
    expect(response.headers.get('x-token-expires-at')).toBe('2027-11-21T13:20:00.000Z');
  });

  it('sends no expiry header for a token that never expires', async () => {
    stubGitHub(true);
    const response = await worker.fetch(request('/v1/access/pairflix', 't'), env());
    expect(response.headers.get('x-token-expires-at')).toBeNull();
  });

  it('answers 401 for a token GitHub rejects', async () => {
    vi.stubGlobal('fetch', fakeGitHub({ '/user': { status: 401 } }).fetcher);
    const response = await worker.fetch(request('/v1/access/pairflix', 'bad'), env());
    expect(response.status).toBe(401);
  });

  it('answers from the cache without calling GitHub', async () => {
    const cache = accessCache();
    const first = stubGitHub(true);
    await worker.fetch(request('/v1/access/pairflix', 't'), env({ ACCESS_CACHE: cache }));
    expect(first.calls).toHaveLength(2);
    const second = stubGitHub(true);
    const response = await worker.fetch(request('/v1/access/pairflix', 't'), env({ ACCESS_CACHE: cache }));
    expect(response.status).toBe(200);
    expect(second.calls).toHaveLength(0);
  });

  it('ignores an old repo-keyed cache entry', async () => {
    const cache = accessCache();
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('t'));
    const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
    await cache.put(`access:${hash}:ideaSquared/pairflix`, JSON.stringify({ outcome: 'allowed', login: 'octocat' }));
    stubGitHub(false);
    const response = await worker.fetch(request('/v1/access/pairflix', 't'), env({ ACCESS_CACHE: cache }));
    expect(response.status).toBe(403);
  });

  it.each([
    ['ads', 'adoptdontshop'],
    ['creatrgrid', 'creatrgrid'],
    ['pairflix', 'pairflix'],
    ['ideasquared-bot', 'ops-platform'],
    ['agent-idea', 'ops-platform'],
  ])('checks %s against the %s team', async (project, team) => {
    const { calls } = stubGitHub(true);
    vi.stubGlobal(
      'fetch',
      fakeGitHub({ '/user': { status: 200, body: { login: 'octocat' } }, [TEAM(team)]: member(true) }).fetcher,
    );
    const response = await worker.fetch(request(`/v1/access/${project}`, 't'), env());
    expect(response.status).toBe(200);
    expect(((await response.json()) as { team: string }).team).toBe(`ideaSquared/${team}`);
    expect(calls).toHaveLength(0);
  });

  it('asks for a sign-in when there is no token', async () => {
    const response = await worker.fetch(request('/v1/access/pairflix'), env());
    expect(response.status).toBe(401);
  });

  it('rejects an unknown project', async () => {
    const response = await worker.fetch(request('/v1/access/nope', 't'), env());
    expect(response.status).toBe(404);
  });

  it('serves nothing until the pseudonym key is set', async () => {
    stubGitHub(true);
    const response = await worker.fetch(request('/v1/access/pairflix', 't'), env({ PSEUDONYM_KEY: undefined }));
    expect(response.status).toBe(503);
  });

  it('records who asked, without the token', async () => {
    stubGitHub(true);
    const log = vi.spyOn(console, 'info').mockImplementation(() => {});
    await worker.fetch(request('/v1/access/pairflix', 'secret-token'), env());
    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        message: 'access checked',
        meta: { actor: 'octocat', project: 'pairflix', route: 'access', outcome: 'allowed' },
      }),
    ]);
    expect(lines.join()).not.toContain('secret-token');
    log.mockRestore();
  });
});

it('answers /health without a token', async () => {
  const response = await worker.fetch(request('/health'), env({ PSEUDONYM_KEY: undefined }));
  expect(response.status).toBe(200);
});

describe('GET /v1/logs/:project', () => {
  const event = {
    timestamp: 1794678701868,
    $metadata: { service: 'pairflix-api', level: 'error', message: 'pick failed for alex@example.com' },
    $workers: {
      event: { path: '/api/households/3f2b8c1e-9d4a-4b7e-8f1a-2c3d4e5f6a7b/pick', response: { status: 500 } },
    },
  };

  it('returns sanitised events', async () => {
    stubGitHub(true, [event]);
    const response = await worker.fetch(request('/v1/logs/pairflix?level=error', 't'), env());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      events: [
        {
          timestamp: '2026-11-14T17:51:41.868Z',
          level: 'error',
          service: 'pairflix-api',
          route: '/api/households/:param/pick',
          status: 500,
          message: 'pick failed for [email]',
        },
      ],
      scanned: 1,
    });
  });

  it('searches only sanitised events, so hidden data cannot be found', async () => {
    const slugEvent = {
      ...event,
      $metadata: { ...event.$metadata, message: 'GET https://x.example/api/creators/paragonjenko' },
    };
    stubGitHub(true, [slugEvent, event]);
    const hidden = await worker.fetch(request('/v1/logs/pairflix?search=paragonjenko', 't'), env());
    expect(await hidden.json()).toEqual({ events: [], scanned: 2 });
    const visible = await worker.fetch(request('/v1/logs/pairflix?search=pick%20failed', 't'), env());
    expect(((await visible.json()) as { events: unknown[] }).events).toHaveLength(1);
  });

  it('refuses without team membership, before asking Cloudflare', async () => {
    const { calls } = stubGitHub(false, [event]);
    const response = await worker.fetch(request('/v1/logs/pairflix', 't'), env());
    expect(response.status).toBe(403);
    expect(calls.some((call) => call.url.includes('cloudflare'))).toBe(false);
  });

  it('rejects a window longer than Workers Logs keeps', async () => {
    stubGitHub(true);
    const response = await worker.fetch(request('/v1/logs/pairflix?since=500', 't'), env());
    expect(response.status).toBe(400);
  });

  it('says so when Cloudflare is not configured', async () => {
    stubGitHub(true);
    const response = await worker.fetch(request('/v1/logs/pairflix', 't'), env({ CF_API_TOKEN: undefined }));
    expect(response.status).toBe(503);
  });
});

describe('GET /v1/runs/:project', () => {
  function stubRuns(
    push: boolean,
    { workflowName = 'CI', jobName = 'test', stepName = 'Test', extraJobs = [] as unknown[] } = {},
  ) {
    const signed = 'https://pipelines.example.net/logs/10?sig=abc';
    const routes: Record<string, { status: number; body?: unknown; text?: string; location?: string }> = {
      '/user': { status: 200, body: { login: 'octocat' } },
      [TEAM('pairflix')]: member(push),
      '/repos/ideaSquared/pairflix': { status: 200, body: { default_branch: 'master' } },
      '/repos/ideaSquared/pairflix/actions/runs': {
        status: 200,
        body: {
          workflow_runs: [
            {
              id: 5,
              run_number: 9,
              name: workflowName,
              event: 'push',
              status: 'completed',
              conclusion: 'failure',
              head_branch: 'master',
              head_sha: '1234567abcdef',
              created_at: '2026-11-14T20:00:00Z',
              html_url: 'https://github.com/ideaSquared/pairflix/actions/runs/5',
            },
          ],
        },
      },
      '/repos/ideaSquared/pairflix/actions/runs/5/jobs': {
        status: 200,
        body: {
          jobs: [
            {
              id: 10,
              name: jobName,
              status: 'completed',
              conclusion: 'failure',
              started_at: null,
              completed_at: null,
              steps: [{ name: stepName, conclusion: 'failure' }],
            },
            ...extraJobs,
          ],
        },
      },
      '/repos/ideaSquared/pairflix/actions/jobs/10/logs': { status: 302, location: signed },
      ...Object.fromEntries(
        Array.from({ length: 20 }, (_, i) => [
          `/repos/ideaSquared/pairflix/actions/jobs/${100 + i}/logs`,
          { status: 200, text: `job ${100 + i} failed` },
        ]),
      ),
      [signed]: {
        status: 200,
        text: 'login failed for alex@example.com\ntoken=ghp_abcdefghijklmnopqrstuvwxyz0123\nGET https://api.example.com/api/households/3f2b8c1e-9d4a-4b7e-8f1a-2c3d4e5f6a7b/pick 500',
      },
    };
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: string) => {
      calls.push(input);
      const parsed = new URL(input);
      const route = routes[input] ?? routes[parsed.pathname];
      if (!route) return new Response('not found', { status: 404 });
      const headers = route.location ? { location: route.location } : undefined;
      return new Response(route.text ?? (route.body === undefined ? null : JSON.stringify(route.body)), {
        status: route.status,
        headers,
      });
    });
    return calls;
  }

  it('lists recent runs', async () => {
    stubRuns(true);
    const response = await worker.fetch(request('/v1/runs/pairflix?limit=5', 't'), env());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      runs: [
        {
          id: 5,
          number: 9,
          workflow: 'CI',
          event: 'push',
          status: 'completed',
          conclusion: 'failure',
          branch: 'master',
          sha: '1234567',
          createdAt: '2026-11-14T20:00:00Z',
          url: 'https://github.com/ideaSquared/pairflix/actions/runs/5',
        },
      ],
    });
  });

  it('returns a run with the sanitised log tail of each failed job', async () => {
    stubRuns(true);
    const response = await worker.fetch(request('/v1/runs/pairflix/5', 't'), env());
    expect(response.status).toBe(200);
    const body = (await response.json()) as { jobs: Array<{ name: string; failedSteps: string[]; log: string[] }> };
    expect(body.jobs[0]).toMatchObject({ name: 'test', failedSteps: ['Test'] });
    const log = body.jobs[0]?.log.join('\n') ?? '';
    expect(log).toContain('login failed for [email]');
    expect(log).toContain('/api/households/:param/pick');
    ['alex@example.com', 'ghp_', '3f2b8c1e'].forEach((leak) => expect(log).not.toContain(leak));
  });

  it('refuses without team membership, before asking for runs', async () => {
    const calls = stubRuns(false);
    const response = await worker.fetch(request('/v1/runs/pairflix', 't'), env());
    expect(response.status).toBe(403);
    expect(calls.some((url) => url.includes('/actions/'))).toBe(false);
  });

  it('scrubs workflow, job and step names', async () => {
    stubRuns(true, {
      workflowName: 'CI for alex@example.com',
      jobName: 'deploy to 203.0.113.42',
      stepName: 'notify bob@example.com',
    });
    const runsBody = JSON.stringify(await (await worker.fetch(request('/v1/runs/pairflix', 't'), env())).json());
    const runBody = JSON.stringify(await (await worker.fetch(request('/v1/runs/pairflix/5', 't'), env())).json());
    ['alex@example.com', '203.0.113.42', 'bob@example.com'].forEach((leak) => {
      expect(runsBody).not.toContain(leak);
      expect(runBody).not.toContain(leak);
    });
    expect(runsBody).toContain('CI for [email]');
  });

  it('fetches logs for at most ten failed jobs and marks the rest', async () => {
    const extraJobs = Array.from({ length: 12 }, (_, i) => ({
      id: 100 + i,
      name: `shard ${i}`,
      status: 'completed',
      conclusion: 'failure',
      started_at: null,
      completed_at: null,
    }));
    stubRuns(true, { extraJobs });
    const body = (await (await worker.fetch(request('/v1/runs/pairflix/5', 't'), env())).json()) as {
      jobs: Array<{ log?: string[]; logOmitted?: boolean }>;
    };
    expect(body.jobs.filter((job) => job.log)).toHaveLength(10);
    expect(body.jobs.filter((job) => job.logOmitted)).toHaveLength(3);
  });

  it('rejects a run id on other routes', async () => {
    stubRuns(true);
    const response = await worker.fetch(request('/v1/logs/pairflix/5', 't'), env());
    expect(response.status).toBe(404);
  });
});

describe('adopt-dont-shop (Loki and GlitchTip behind Cloudflare Access)', () => {
  const adsEnv = (overrides: Partial<Env> = {}): Env =>
    env({
      ADS_LOKI_URL: 'https://loki.ads.example',
      ADS_GLITCHTIP_URL: 'https://errors.ads.example',
      ADS_GLITCHTIP_ORG: 'ideasquared',
      ADS_GLITCHTIP_PROJECT: 'ads-staging',
      ADS_GLITCHTIP_TOKEN: 'gt-token',
      ADS_ACCESS_CLIENT_ID: 'cid.access',
      ADS_ACCESS_CLIENT_SECRET: 'csecret',
      ...overrides,
    });

  function stubAds(
    push: boolean,
    { lines = [adsLogLine()], issues = [glitchTipIssue()], lokiStatus = 200, event = glitchTipEvent() as unknown } = {},
  ) {
    const stub = fakeHttp({
      '/user': { status: 200, body: { login: 'octocat' } },
      [TEAM('adoptdontshop')]: member(push),
      [TEAM('pairflix')]: member(push),
      '/loki/api/v1/query_range': {
        status: lokiStatus,
        body: lokiBody(lines.map((line, i) => [`179467870${i}000000000`, line] as const)),
      },
      '/api/0/projects/ideasquared/ads-staging/issues/': { status: 200, body: issues },
      '/api/0/issues/42/events/latest/': { status: 200, body: event },
    });
    vi.stubGlobal('fetch', stub.fetcher);
    return stub;
  }

  const LEAKS = [
    'alex',
    'Alex Jenkins',
    '203.0.113.42',
    '3f2b8c1e',
    'permalink',
    'glitchtip.example',
    'userCount',
    'session=abc',
    'breadcrumbs',
  ];

  describe('GET /v1/logs/ads', () => {
    it('returns sanitised Loki events', async () => {
      stubAds(true);
      const response = await worker.fetch(request('/v1/logs/ads?level=error', 't'), adsEnv());
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body).toEqual({
        events: [
          {
            timestamp: '2026-11-14T17:51:41.868Z',
            level: 'error',
            service: 'gateway',
            route: '/api/v1/pets/:param',
            status: 500,
            durationMs: 42,
            errorType: 'TypeError',
            message: 'request failed for [email] from [ip]',
            stack: ['src/routes/pets.ts:42', 'process:7'],
          },
        ],
        scanned: 1,
      });
      LEAKS.forEach((leak) => expect(JSON.stringify(body)).not.toContain(leak));
    });

    describe('requestId', () => {
      const lokiQuery = (calls: Array<{ url: string }>) =>
        new URL(calls.find((call) => call.url.includes('/loki/'))?.url ?? 'https://none.example').searchParams.get(
          'query',
        );

      it('asks Loki for only that request, keeping the label selection', async () => {
        const { calls } = stubAds(true);
        const response = await worker.fetch(request('/v1/logs/ads?requestId=req.1:a-b_c', 't'), adsEnv());
        expect(response.status).toBe(200);
        expect(lokiQuery(calls)).toBe('{service=~".+"} |= "req.1:a-b_c" | json | meta_requestId="req.1:a-b_c"');
      });

      it('combines with env and level', async () => {
        const { calls } = stubAds(true);
        await worker.fetch(request('/v1/logs/ads?requestId=abc-123&env=staging&level=error', 't'), adsEnv());
        expect(lokiQuery(calls)).toBe(
          '{service=~".+", env="staging", level="error"} |= "abc-123" | json | meta_requestId="abc-123"',
        );
      });

      it('accepts a 128 character id and refuses a 129 character one', async () => {
        const { calls } = stubAds(true);
        const ok = await worker.fetch(request(`/v1/logs/ads?requestId=${'a'.repeat(128)}`, 't'), adsEnv());
        expect(ok.status).toBe(200);
        const tooLong = await worker.fetch(request(`/v1/logs/ads?requestId=${'a'.repeat(129)}`, 't'), adsEnv());
        expect(tooLong.status).toBe(400);
        expect(calls.filter((call) => call.url.includes('/loki/'))).toHaveLength(1);
      });

      it.each([
        ['an empty value', ''],
        ['a quote', 'abc"def'],
        ['a quote that closes the selector', 'abc"} |= "'],
        ['a pipe', 'abc|json'],
        ['a brace', 'abc{def}'],
        ['a backtick', 'abc`def'],
        ['a space', 'abc def'],
        ['a backslash', 'abc\\def'],
        ['a newline', 'abc\ndef'],
        ['non-ASCII letters', 'ünï'],
      ])('answers 400 for %s and never reaches Loki', async (_label, id) => {
        const { calls } = stubAds(true);
        const response = await worker.fetch(request(`/v1/logs/ads?requestId=${encodeURIComponent(id)}`, 't'), adsEnv());
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error: 'Bad query' });
        expect(calls.some((call) => call.url.includes('/loki/'))).toBe(false);
      });

      it('returns the same sanitised events, with no request id in them', async () => {
        stubAds(true);
        const response = await worker.fetch(request('/v1/logs/ads?requestId=req-1', 't'), adsEnv());
        const body = await response.json();
        expect(body).toEqual({
          events: [
            {
              timestamp: '2026-11-14T17:51:41.868Z',
              level: 'error',
              service: 'gateway',
              route: '/api/v1/pets/:param',
              status: 500,
              durationMs: 42,
              errorType: 'TypeError',
              message: 'request failed for [email] from [ip]',
              stack: ['src/routes/pets.ts:42', 'process:7'],
            },
          ],
          scanned: 1,
        });
        [...LEAKS, 'req-1', 'requestId', '0af76519'].forEach((leak) =>
          expect(JSON.stringify(body)).not.toContain(leak),
        );
      });

      it('refuses without team membership, before asking Loki', async () => {
        const { calls } = stubAds(false);
        const response = await worker.fetch(request('/v1/logs/ads?requestId=req-1', 't'), adsEnv());
        expect(response.status).toBe(403);
        expect(calls.some((call) => call.url.includes('/loki/'))).toBe(false);
      });
    });

    it('searches only sanitised events', async () => {
      stubAds(true);
      const hidden = await worker.fetch(request('/v1/logs/ads?search=alex', 't'), adsEnv());
      expect(await hidden.json()).toEqual({ events: [], scanned: 1 });
      const visible = await worker.fetch(request('/v1/logs/ads?search=request%20failed', 't'), adsEnv());
      expect(((await visible.json()) as { events: unknown[] }).events).toHaveLength(1);
    });

    it('says so when ADS logs are not configured, without asking Loki', async () => {
      const { calls } = stubAds(true);
      const response = await worker.fetch(
        request('/v1/logs/ads', 't'),
        adsEnv({ ADS_LOKI_URL: '', ADS_ACCESS_CLIENT_SECRET: undefined }),
      );
      expect(response.status).toBe(501);
      expect(await response.json()).toEqual({ error: 'ADS logs are not configured' });
      expect(calls.some((call) => call.url.includes('loki'))).toBe(false);
    });

    it('refuses without team membership, before asking Loki', async () => {
      const { calls } = stubAds(false);
      const response = await worker.fetch(request('/v1/logs/ads', 't'), adsEnv());
      expect(response.status).toBe(403);
      expect(calls.some((call) => call.url.includes('loki'))).toBe(false);
    });

    it('answers 502 with a fixed message when Access turns the Worker away', async () => {
      stubAds(true, { lokiStatus: 403 });
      const response = await worker.fetch(request('/v1/logs/ads', 't'), adsEnv());
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: 'Loki could not be read' });
    });
  });

  describe('GET /v1/errors/:project', () => {
    it('returns scrubbed unresolved issues, without links or event bodies', async () => {
      stubAds(true);
      const response = await worker.fetch(request('/v1/errors/ads', 't'), adsEnv());
      expect(response.status).toBe(200);
      const body = (await response.json()) as { issues: Array<Record<string, unknown>> };
      expect(body.issues).toEqual([
        {
          shortId: 'ADS-1A',
          title: 'TypeError',
          culprit: expect.stringMatching(/^GET \/api\/v1\/users\/:param$/),
          count: 17,
          firstSeen: '2026-11-13T09:00:00.000Z',
          lastSeen: '2026-11-14T17:00:00.000Z',
          level: 'error',
        },
      ]);
      LEAKS.forEach((leak) => expect(JSON.stringify(body)).not.toContain(leak));
    });

    it('adds the latest stack frames, file:line only, when asked', async () => {
      stubAds(true);
      const response = await worker.fetch(request('/v1/errors/ads?frames=true', 't'), adsEnv());
      const body = (await response.json()) as { issues: Array<{ frames?: string[] }> };
      expect(body.issues[0]?.frames).toEqual(['src/lib/owner.ts:9', 'src/routes/pets.ts:42']);
      LEAKS.forEach((leak) => expect(JSON.stringify(body)).not.toContain(leak));
    });

    const firstIssue = async (overrides: Record<string, unknown>, query = '') => {
      stubAds(true, { issues: [glitchTipIssue(overrides)] });
      const response = await worker.fetch(request(`/v1/errors/ads${query}`, 't'), adsEnv());
      return ((await response.json()) as { issues: Array<{ title: string; culprit: string; frames?: string[] }> })
        .issues[0];
    };

    it('returns only the exception type of a title, never its free-text message', async () => {
      expect((await firstIssue({ title: 'TypeError: cannot read owner of Alex Jenkins' }))?.title).toBe('TypeError');
      expect((await firstIssue({ title: 'Alex Jenkins could not log in' }))?.title).toBe('Error');
    });

    it('templates a bare-path culprit and drops one it cannot read', async () => {
      expect((await firstIssue({ culprit: '/api/v1/users/alex-jenkins?view=profile' }))?.culprit).toBe(
        '/api/v1/users/:param',
      );
      expect((await firstIssue({ culprit: 'Alex Jenkins pressed save twice' }))?.culprit).toBe('');
    });

    it('clips a culprit only after scrubbing it, so a secret across the limit is still removed', async () => {
      const issue = await firstIssue({ culprit: `${'h'.repeat(284)} in src/alex@example.org.ts` });
      expect(issue?.culprit).not.toContain('alex');
      expect(issue?.culprit.length).toBeLessThanOrEqual(300);
    });

    it('scrubs stack frame paths', async () => {
      const event = glitchTipEvent();
      const entry = event.entries[0];
      if (!entry) throw new Error('the event has no entry');
      const values = (entry.data as { values: Array<{ stacktrace: { frames: Array<Record<string, unknown>> } }> })
        .values;
      values[0]?.stacktrace.frames.push({ filename: '/opt/ads/src/alex@example.org.ts', lineNo: 9, inApp: true });
      stubAds(true, { event });
      const response = await worker.fetch(request('/v1/errors/ads?frames=true', 't'), adsEnv());
      const body = JSON.stringify(await response.json());
      expect(body).not.toContain('alex');
    });

    it('says so when ADS errors are not configured', async () => {
      const { calls } = stubAds(true);
      const response = await worker.fetch(request('/v1/errors/ads', 't'), adsEnv({ ADS_GLITCHTIP_TOKEN: undefined }));
      expect(response.status).toBe(501);
      expect(await response.json()).toEqual({ error: 'ADS errors are not configured' });
      expect(calls.some((call) => call.url.includes('/api/0/'))).toBe(false);
    });

    it('says a project has no error tracker', async () => {
      stubAds(true);
      const response = await worker.fetch(request('/v1/errors/pairflix', 't'), adsEnv());
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'No error tracker for pairflix' });
    });

    it('refuses without team membership, before asking GlitchTip', async () => {
      const { calls } = stubAds(false);
      const response = await worker.fetch(request('/v1/errors/ads', 't'), adsEnv());
      expect(response.status).toBe(403);
      expect(calls.some((call) => call.url.includes('/api/0/'))).toBe(false);
    });

    it('records the audit line for the errors route', async () => {
      stubAds(true);
      const log = vi.spyOn(console, 'info').mockImplementation(() => {});
      await worker.fetch(request('/v1/errors/ads', 't'), adsEnv());
      const lines = log.mock.calls.map((call) => JSON.parse(String(call[0])));
      expect(lines).toEqual([
        expect.objectContaining({
          message: 'access checked',
          meta: { actor: 'octocat', project: 'ads', route: 'errors', outcome: 'allowed' },
        }),
      ]);
      log.mockRestore();
    });

    it('rejects a limit over 25', async () => {
      stubAds(true);
      const response = await worker.fetch(request('/v1/errors/ads?limit=26', 't'), adsEnv());
      expect(response.status).toBe(400);
    });
  });
});

describe('--env on /v1/logs and /v1/errors', () => {
  const adsEnv = env({
    ADS_LOKI_URL: 'https://loki.ads.example',
    ADS_GLITCHTIP_URL: 'https://errors.ads.example',
    ADS_GLITCHTIP_ORG: 'ideasquared',
    ADS_GLITCHTIP_PROJECT: 'ads-staging',
    ADS_GLITCHTIP_TOKEN: 'gt-token',
    ADS_ACCESS_CLIENT_ID: 'cid.access',
    ADS_ACCESS_CLIENT_SECRET: 'csecret',
  });

  function stub() {
    const write = member(true);
    const http = fakeHttp({
      '/user': { status: 200, body: { login: 'octocat' } },
      [TEAM('pairflix')]: write,
      [TEAM('creatrgrid')]: write,
      [TEAM('adoptdontshop')]: write,
      [TEAM('ops-platform')]: write,
      [LOGS_PATH]: { status: 200, body: { success: true, result: { events: { events: [] } } } },
      '/loki/api/v1/query_range': { status: 200, body: lokiBody([]) },
      '/api/0/projects/ideasquared/ads-staging/issues/': { status: 200, body: [] },
    });
    vi.stubGlobal('fetch', http.fetcher);
    return http;
  }

  const queriedWorkers = (calls: Array<{ url: string; body?: string }>): string[] => {
    const body: { parameters: { filters: Array<{ key: string; value: string }> } } = JSON.parse(
      calls.find((call) => call.url.includes('telemetry'))?.body ?? '{}',
    );
    return (body.parameters.filters.find((filter) => filter.key === '$metadata.service')?.value ?? '').split(',');
  };

  const noEnvs = (name: string) => `Project '${name}' has no way to tell environments apart, so --env is not available`;

  it('asks Cloudflare for only that environment, leaving out Workers that do not say which they are', async () => {
    const { calls } = stub();
    await worker.fetch(request('/v1/logs/pairflix?env=staging', 't'), env());
    expect(queriedWorkers(calls)).toEqual(['pairflix-api-staging']);
    calls.length = 0;
    await worker.fetch(request('/v1/logs/pairflix?env=production', 't'), env());
    expect(queriedWorkers(calls)).toEqual(['pairflix-api-production']);
  });

  it('treats unsuffixed creatrgrid Workers as production', async () => {
    const { calls } = stub();
    await worker.fetch(request('/v1/logs/creatrgrid?env=production', 't'), env());
    expect(queriedWorkers(calls)).toEqual([
      'creatorgrid-api',
      'creatorgrid-web',
      'creatorgrid-dashboard',
      'creatorgrid-admin',
    ]);
  });

  it("asks for agent-idea's own Worker in production and for nothing in staging, which it does not have", async () => {
    const { calls } = stub();
    await worker.fetch(request('/v1/logs/agent-idea?env=production', 't'), env());
    expect(queriedWorkers(calls)).toEqual(['agent-idea']);
    calls.length = 0;
    const staging = await worker.fetch(request('/v1/logs/agent-idea?env=staging', 't'), env());
    expect(staging.status).toBe(200);
    expect(calls.some((call) => call.url.includes('telemetry'))).toBe(false);
  });

  it('still asks for every Worker without it', async () => {
    const { calls } = stub();
    await worker.fetch(request('/v1/logs/pairflix', 't'), env());
    expect(queriedWorkers(calls)).toEqual([
      'pairflix-api',
      'pairflix-api-staging',
      'pairflix-api-production',
      'pairflix-client',
      'pairflix-admin',
    ]);
  });

  it('rejects an unknown environment', async () => {
    stub();
    expect((await worker.fetch(request('/v1/logs/pairflix?env=dev', 't'), env())).status).toBe(400);
    expect((await worker.fetch(request('/v1/errors/ads?env=dev', 't'), adsEnv)).status).toBe(400);
  });

  it('fails naming the project when Workers cannot be told apart, rather than returning everything', async () => {
    const { calls } = stub();
    const response = await worker.fetch(request('/v1/logs/ideasquared-bot?env=staging', 't'), env());
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: noEnvs('ideasquared-bot') });
    expect(calls.some((call) => call.url.includes('telemetry'))).toBe(false);
  });

  const NOT_REACHABLE = (environment: string) =>
    `The ${environment} logs and errors for 'ads' are not reachable through Agent Idea yet: only the staging server's Loki and GlitchTip are behind the tunnel`;
  const lokiSelector = (calls: Array<{ url: string }>) =>
    new URL(calls.find((call) => call.url.includes('/loki/'))?.url ?? 'https://none.example').searchParams.get('query');

  it('selects only env="staging" streams in Loki for ads logs', async () => {
    const { calls } = stub();
    const response = await worker.fetch(request('/v1/logs/ads?env=staging&level=error', 't'), adsEnv);
    expect(response.status).toBe(200);
    expect(lokiSelector(calls)).toBe('{service=~".+", env="staging", level="error"}');
  });

  const noRequestIds = (name: string) =>
    `Project '${name}' has no way to filter by request id, so --request-id is not available`;

  it.each(['pairflix', 'creatrgrid', 'agent-idea', 'ideasquared-bot'])(
    'refuses a request id for %s, which reads Workers Logs, and calls nothing',
    async (name) => {
      const { calls } = stub();
      const response = await worker.fetch(request(`/v1/logs/${name}?requestId=req-1`, 't'), adsEnv);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: noRequestIds(name) });
      expect(calls.some((call) => call.url.includes('telemetry'))).toBe(false);
    },
  );

  it('leaves the Loki selector without an env matcher when --env is not given', async () => {
    const { calls } = stub();
    await worker.fetch(request('/v1/logs/ads', 't'), adsEnv);
    expect(lokiSelector(calls)).toBe('{service=~".+"}');
  });

  it('refuses ads production logs with a clear 400 and never calls Loki', async () => {
    const { calls } = stub();
    const response = await worker.fetch(request('/v1/logs/ads?env=production', 't'), adsEnv);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: NOT_REACHABLE('production') });
    expect(calls.some((call) => call.url.includes('loki'))).toBe(false);
  });

  it('asks GlitchTip for only environment=staging issues for ads errors', async () => {
    const { calls } = stub();
    const response = await worker.fetch(request('/v1/errors/ads?env=staging', 't'), adsEnv);
    expect(response.status).toBe(200);
    const issuesCall = calls.find((call) => call.url.includes('/issues/'));
    expect(new URL(issuesCall?.url ?? 'https://none.example').searchParams.get('environment')).toBe('staging');
  });

  it('sends no environment filter to GlitchTip when --env is not given', async () => {
    const { calls } = stub();
    await worker.fetch(request('/v1/errors/ads', 't'), adsEnv);
    const issuesCall = calls.find((call) => call.url.includes('/issues/'));
    expect(new URL(issuesCall?.url ?? 'https://none.example').searchParams.has('environment')).toBe(false);
  });

  it('refuses ads production errors with a clear 400 and never calls GlitchTip', async () => {
    const { calls } = stub();
    const response = await worker.fetch(request('/v1/errors/ads?env=production', 't'), adsEnv);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: NOT_REACHABLE('production') });
    expect(calls.some((call) => call.url.includes('/api/0/'))).toBe(false);
  });

  it('leaves ads logs and errors unchanged without it', async () => {
    const { calls } = stub();
    expect((await worker.fetch(request('/v1/logs/ads', 't'), adsEnv)).status).toBe(200);
    expect((await worker.fetch(request('/v1/errors/ads', 't'), adsEnv)).status).toBe(200);
    expect(calls.some((call) => call.url.includes('loki'))).toBe(true);
  });
});
