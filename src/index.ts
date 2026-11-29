import { createLogger } from '@ideasquared/log';
import { z } from 'zod';
import { cachedTeamMembership } from './access.ts';
import {
  ENVIRONMENTS,
  noEnvironments,
  noRequestIds,
  notReachable,
  ORG,
  PROJECTS,
  type Environment,
  type Project,
} from './projects.ts';
import { routeRules, type RouteRules } from './route-words.ts';
import { sanitiseEvent, scrubText, templateRoute, type SanitisedEvent } from './sanitise.ts';
import { jobLogTail, listRuns, runJobs } from './sources/github-actions.ts';
import { latestFrames, listIssues, MAX_TEXT, type GlitchTipConfig } from './sources/glitchtip.ts';
import { fetchLokiLogs, REQUEST_ID_PATTERN, type LokiConfig } from './sources/loki.ts';
import { fetchWorkerLogs } from './sources/workers-logs.ts';

// Bindings and vars come from worker-configuration.d.ts (`pnpm cf-typegen`). Every var and secret may be unset, since
// unconfigured is a valid state (see docs/ads-tunnel.md), so only the KV binding is required. Secrets are set with
// `wrangler secret put` and are not in wrangler.jsonc, so they are declared here.
type Secrets =
  'PSEUDONYM_KEY' | 'CF_API_TOKEN' | 'ADS_GLITCHTIP_TOKEN' | 'ADS_ACCESS_CLIENT_ID' | 'ADS_ACCESS_CLIENT_SECRET';

export type Env = Pick<Cloudflare.Env, 'ACCESS_CACHE'> &
  Partial<Omit<Cloudflare.Env, 'ACCESS_CACHE'>> &
  Partial<Record<Secrets, string>>;

const HOUR = 3_600_000;
// Workers Logs keeps 7 days.
const MAX_SINCE_HOURS = 168;
// How many of the newest events a search looks through. Cloudflare returns a few hundred at most per query.
const SEARCH_SCAN = 1000;

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

function bearer(request: Request): string | undefined {
  const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '');
  return match?.[1];
}

const log = createLogger({ service: 'agent-idea', fields: ['actor', 'project', 'route', 'outcome'] });

// Who asked for what, and the outcome. Never the results. The staff member's GitHub login is the audit `actor`.
function audit(entry: { login?: string; project: string; route: string; outcome: string }): void {
  log.info('access checked', {
    actor: entry.login ?? null,
    project: entry.project,
    route: entry.route,
    outcome: entry.outcome,
  });
}

const LogsParamsSchema = z.object({
  since: z.coerce.number().positive().max(MAX_SINCE_HOURS).default(1),
  level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
  env: z.enum(ENVIRONMENTS).optional(),
  search: z.string().min(1).max(100).optional(),
  // Strict, because it goes into a LogQL query: see REQUEST_ID_PATTERN.
  requestId: z
    .string()
    .regex(REQUEST_ID_PATTERN, 'requestId must be 1 to 128 characters of letters, digits and . _ : -')
    .optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

// Search runs on sanitised events only, so it can never match data the sanitiser removed.
function matches(event: SanitisedEvent, search: string): boolean {
  const needle = search.toLowerCase();
  return [event.message, event.route, event.service, event.errorType].some((field) =>
    field?.toLowerCase().includes(needle),
  );
}

// Unconfigured is a valid state: an empty var or a missing secret means "not set up yet", not an error.
function lokiConfig(env: Env): LokiConfig | undefined {
  const { ADS_LOKI_URL: url, ADS_ACCESS_CLIENT_ID: accessClientId, ADS_ACCESS_CLIENT_SECRET: accessClientSecret } = env;
  return url && accessClientId && accessClientSecret ? { url, accessClientId, accessClientSecret } : undefined;
}

function glitchTipConfig(env: Env): GlitchTipConfig | undefined {
  const {
    ADS_GLITCHTIP_URL: url,
    ADS_GLITCHTIP_ORG: org,
    ADS_GLITCHTIP_PROJECT: project,
    ADS_GLITCHTIP_TOKEN: token,
  } = env;
  const { ADS_ACCESS_CLIENT_ID: accessClientId, ADS_ACCESS_CLIENT_SECRET: accessClientSecret } = env;
  return url && org && project && token && accessClientId && accessClientSecret
    ? { url, org, project, token, accessClientId, accessClientSecret }
    : undefined;
}

type LogLevel = 'debug' | 'info' | 'warn' | 'error';

// Raw events from the project's log source, or the response to send when the source can't be read.
async function rawLogs(
  name: string,
  project: Project,
  env: Env,
  query: { from: number; to: number; level?: LogLevel; requestId?: string; limit: number },
  environment?: Environment,
): Promise<Array<Record<string, unknown>> | Response> {
  if (project.logs === 'loki') {
    if (environment && environment !== project.reachable) {
      return json({ error: project.reachable ? notReachable(name, environment) : noEnvironments(name) }, 400);
    }
    const loki = lokiConfig(env);
    if (!loki) return json({ error: 'ADS logs are not configured' }, 501);
    // A fixed message: an upstream error can quote the body it choked on.
    return fetchLokiLogs({ ...query, env: environment }, loki, fetch).catch(() =>
      json({ error: 'Loki could not be read' }, 502),
    );
  }
  // Workers Logs events carry no request id that is read or can be matched, so this is refused, as --env is.
  if (query.requestId) return json({ error: noRequestIds(name) }, 400);
  const workers = environment ? project.environments?.[environment] : project.workers;
  if (!workers) return json({ error: noEnvironments(name) }, 400);
  if (!env.CF_ACCOUNT_ID || !env.CF_API_TOKEN) return json({ error: 'Workers Logs is not configured' }, 503);
  return fetchWorkerLogs({ ...query, workers }, { accountId: env.CF_ACCOUNT_ID, apiToken: env.CF_API_TOKEN }, fetch);
}

async function logs(url: URL, name: string, project: Project, env: Env, key: string): Promise<Response> {
  const params = LogsParamsSchema.safeParse(Object.fromEntries(url.searchParams));
  if (!params.success)
    return json({ error: 'Bad query', details: params.error.issues.map((issue) => issue.message) }, 400);
  const { since, level, env: environment, search, requestId, limit } = params.data;

  const to = Date.now();
  const raw = await rawLogs(
    name,
    project,
    env,
    { from: to - since * HOUR, to, level, requestId, limit: search ? SEARCH_SCAN : limit },
    environment,
  );
  if (raw instanceof Response) return raw;
  const rules = routeRules(name);
  const settled = await Promise.allSettled(raw.map((event) => sanitiseEvent(event, key, rules)));
  const sanitised = settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
  const events = (search ? sanitised.filter((event) => matches(event, search)) : sanitised).slice(0, limit);
  return json({ events, scanned: sanitised.length });
}

const ErrorsParamsSchema = z.object({
  env: z.enum(ENVIRONMENTS).optional(),
  limit: z.coerce.number().int().min(1).max(25).default(10),
  frames: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
});

// An issue title is usually `Type: message`, and the message is free text that can name a person, so only the
// exception type is returned. Anything that does not start with an identifier becomes `Error`.
function issueType(title: string): string {
  return /^([A-Za-z_$][\w$.]{0,99})(?::|$)/.exec(title.trim())?.[1] ?? 'Error';
}

// A culprit is a route (`/api/v1/users/alex`), a `METHOD /route`, or a function (`handler in src/file.ts`). Routes are
// templated, functions are scrubbed, and anything else is dropped rather than guessed at.
async function safeCulprit(culprit: string, key: string, rules: RouteRules): Promise<string> {
  const text = culprit.trim();
  const route = /^(?:([A-Z]+)\s+)?(\/\S*)$/.exec(text);
  if (route) return `${route[1] ? `${route[1]} ` : ''}${templateRoute(route[2] ?? '/', rules)}`;
  if (/^[\w$.<>]+(?: in [\w./@<>-]+)?$/.test(text)) return scrubText(text, key, rules);
  return '';
}

// Top unresolved issues from the project's error tracker. Titles and culprits are scrubbed like log messages;
// with frames=true each issue carries its latest event's stack frames, file:line only.
async function errors(url: URL, name: string, project: Project, env: Env, key: string): Promise<Response> {
  const params = ErrorsParamsSchema.safeParse(Object.fromEntries(url.searchParams));
  if (!params.success) return badQuery(params.error);
  if (project.errors !== 'glitchtip') return json({ error: `No error tracker for ${name}` }, 404);
  const environment = params.data.env;
  if (environment && environment !== project.reachable) {
    return json({ error: project.reachable ? notReachable(name, environment) : noEnvironments(name) }, 400);
  }
  const config = glitchTipConfig(env);
  if (!config) return json({ error: 'ADS errors are not configured' }, 501);
  const rules = routeRules(name);
  try {
    const issues = await listIssues(config, params.data.limit, fetch, environment);
    const scrubbed = await inBatches(issues, LOG_BATCH, async ({ id, ...issue }) => ({
      ...issue,
      title: issueType(issue.title),
      culprit: (await safeCulprit(issue.culprit, key, rules)).slice(0, MAX_TEXT),
      ...(params.data.frames
        ? {
            frames: await Promise.all(
              (await latestFrames(config, id, fetch, environment)).map((frame) => scrubText(frame, key, rules)),
            ),
          }
        : {}),
    }));
    return json({ issues: scrubbed });
  } catch {
    // A fixed message: an upstream error can quote the body it choked on.
    return json({ error: 'GlitchTip could not be read' }, 502);
  }
}

const RunsParamsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(50).default(10),
  failed: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
});

const RunParamsSchema = z.object({
  tail: z.coerce.number().int().min(1).max(300).default(80),
});

const MAX_LINE = 500;

function badQuery(error: z.ZodError): Response {
  return json({ error: 'Bad query', details: error.issues.map((issue) => issue.message) }, 400);
}

// Workflow, job and step names come from workflow files and can hold expression results, so they are scrubbed too.
async function runs(url: URL, name: string, project: Project, token: string, key: string): Promise<Response> {
  const params = RunsParamsSchema.safeParse(Object.fromEntries(url.searchParams));
  if (!params.success) return badQuery(params.error);
  const rules = routeRules(name);
  const list = await listRuns(project.repo, token, params.data, fetch);
  const scrubbed = await Promise.all(
    list.map(async (item) => ({ ...item, workflow: await scrubText(item.workflow, key, rules) })),
  );
  return json({ runs: scrubbed });
}

// Failed jobs' logs are fetched a few at a time, and only for the first few failed jobs, to bound memory and time.
const LOG_BATCH = 3;
const MAX_LOGGED_JOBS = 10;

async function inBatches<T, R>(items: readonly T[], size: number, work: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const done = await Promise.all(items.slice(0, size).map(work));
  return [...done, ...(await inBatches(items.slice(size), size, work))];
}

// One run's jobs, with the sanitised tail of each failed job's log.
async function run(
  url: URL,
  name: string,
  project: Project,
  token: string,
  runId: number,
  key: string,
): Promise<Response> {
  const params = RunParamsSchema.safeParse(Object.fromEntries(url.searchParams));
  if (!params.success) return badQuery(params.error);
  const rules = routeRules(name);
  const scrub = async (text: string): Promise<string> => (await scrubText(text, key, rules)).slice(0, MAX_LINE);
  const jobs = await runJobs(project.repo, token, runId, fetch);
  const named = await Promise.all(
    jobs.map(async (job) => ({
      ...job,
      name: await scrub(job.name),
      failedSteps: await Promise.all(job.failedSteps.map(scrub)),
    })),
  );
  const failedIds = new Set(
    named
      .filter((job) => job.conclusion === 'failure')
      .slice(0, MAX_LOGGED_JOBS)
      .map((job) => job.id),
  );
  const logs = new Map(
    await inBatches([...failedIds], LOG_BATCH, async (id) => {
      const lines = await jobLogTail(project.repo, token, id, params.data.tail, fetch);
      return [id, await Promise.all(lines.map(scrub))] as const;
    }),
  );
  return json({
    jobs: named.map((job) => {
      const log = logs.get(job.id);
      if (log) return { ...job, log };
      return job.conclusion === 'failure' ? { ...job, logOmitted: true } : job;
    }),
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/health') return json({ ok: true });

    // Without the pseudonym key nothing can be sanitised, so nothing is served.
    const key = env.PSEUDONYM_KEY;
    if (!key) return json({ error: 'Agent Idea is not configured' }, 503);

    const match = /^\/v1\/(access|logs|runs|errors)\/([\w-]+)(?:\/(\d+))?$/.exec(url.pathname);
    if (!match || request.method !== 'GET') return json({ error: 'Not found' }, 404);
    const [, route = '', name = '', runId] = match;
    if (runId !== undefined && route !== 'runs') return json({ error: 'Not found' }, 404);

    const project = PROJECTS[name];
    if (!project) return json({ error: `Unknown project '${name}'` }, 404);

    const token = bearer(request);
    if (!token) return json({ error: 'Sign in with gh auth login' }, 401);

    const access = await cachedTeamMembership(token, { org: ORG, team: project.team }, env.ACCESS_CACHE, fetch);
    const login = access.outcome === 'unauthenticated' ? undefined : access.login;
    audit({ login, project: name, route, outcome: access.outcome });
    if (access.outcome === 'unauthenticated') return json({ error: 'GitHub did not accept that token' }, 401);
    if (access.outcome === 'denied') return json({ error: `You need to be in the ${ORG}/${project.team} team` }, 403);

    let response: Response;
    if (route === 'logs') response = await logs(url, name, project, env, key);
    else if (route === 'runs' && runId !== undefined)
      response = await run(url, name, project, token, Number(runId), key);
    else if (route === 'runs') response = await runs(url, name, project, token, key);
    else if (route === 'errors') response = await errors(url, name, project, env, key);
    else response = json({ project: name, team: `${ORG}/${project.team}`, login: access.login, access: 'member' });
    // Tell the CLI when the caller's token expires, so it can warn them to rotate it before it stops working.
    if (access.tokenExpiresAt) response.headers.set('x-token-expires-at', access.tokenExpiresAt);
    return response;
  },
} satisfies ExportedHandler<Env>;
