// GitHub 的 CI 提供方：Actions 构建状态与失败日志、Pull Request、webhook。接口见 @dutydeck/shared 的 CiProvider。
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const API_ORIGIN = 'https://api.github.com';
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const MAX_COMMENT_BYTES = 8 * 1024 * 1024;
const MAX_COMMENT_PAGES = 100;
const LOG_TAIL_CHARS = 3_000;
const MAX_FAILED_JOBS = 10;
const failureConclusions = new Set(['failure', 'timed_out', 'action_required', 'startup_failure']);
const sha40 = /^[a-f0-9]{40}$/;

export class GithubError extends Error {
  constructor(code, message, statusCode = 502) {
    super(message);
    this.name = 'GithubError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/** github.com 的 HTTPS 或 SSH 地址解析成 owner/name；其他地址返回 undefined。 */
export function repositoryFromRemote(remote) {
  const trimmed = String(remote ?? '').trim();
  let owner;
  let name;
  const scp = /^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(trimmed);
  if (scp) {
    [, owner, name] = scp;
  } else {
    let parsed;
    try { parsed = new URL(trimmed); } catch { return undefined; }
    if (parsed.hostname.toLowerCase() !== 'github.com' || !['https:', 'ssh:'].includes(parsed.protocol) || parsed.username && parsed.protocol === 'https:') return undefined;
    const parts = parsed.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length !== 2) return undefined;
    [owner, name] = parts;
    name = name?.replace(/\.git$/i, '');
  }
  const segment = /^[A-Za-z0-9_.-]+$/;
  if (!owner || !name || !segment.test(owner) || !segment.test(name) || ['.', '..'].includes(owner) || ['.', '..'].includes(name)) return undefined;
  return { owner, name, slug: `${owner}/${name}` };
}

const runResult = conclusion => conclusion === 'success' ? 'success'
  : failureConclusions.has(conclusion) ? 'failed'
  : conclusion === 'cancelled' ? 'cancelled'
  : conclusion === 'skipped' ? 'skipped'
  : conclusion ? 'neutral' : undefined;
const runStatus = status => status === 'completed' ? 'completed' : ['queued', 'waiting', 'requested', 'pending'].includes(status) ? 'queued' : 'running';

/** 汇总状态：有未完成的为 running，全部完成且有失败为 failed，有取消为 cancelled，没有构建为 unknown。 */
export function summarizeRuns(runs) {
  if (!runs.length) return 'unknown';
  if (runs.some(run => run.status !== 'completed')) return 'running';
  if (runs.some(run => run.result === 'failed')) return 'failed';
  if (runs.some(run => run.result === 'cancelled')) return 'cancelled';
  return 'success';
}

const header = (headers, name) => { const value = headers?.[name]; return Array.isArray(value) ? value[0] : value; };
const digestEqual = (left, right) => timingSafeEqual(createHash('sha256').update(left).digest(), createHash('sha256').update(right).digest());
const badRequest = message => Object.assign(new Error(message), { statusCode: 400, code: 'WEBHOOK_BODY_INVALID' });
const sameRepository = (full, slug) => typeof full === 'string' && typeof slug === 'string' && full.toLowerCase() === slug.toLowerCase();
const time = value => { const parsed = typeof value === 'string' ? Date.parse(value) : NaN; return Number.isFinite(parsed) ? parsed : undefined; };

/**
 * @param {{ token?: string; webhookSecret?: string; fetch?: typeof fetch; requestTimeoutMs?: number }} options
 */
export function createGithubProvider(options = {}) {
  const request = options.fetch ?? globalThis.fetch;
  const timeoutMs = Math.max(1_000, Math.min(30_000, options.requestTimeoutMs ?? 10_000));
  const token = options.token?.trim() || undefined;
  const baseHeaders = { Accept: 'application/vnd.github+json', 'User-Agent': 'DutyDeck', 'X-GitHub-Api-Version': '2026-03-10' };

  /** 单次请求自己的时限，再叠加宿主给的 signal（整次调用超出宿主时限时 abort，分页也随之停下）。 */
  const requestSignal = signal => signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs);
  const send = async (url, init, authenticated, signal) => {
    const headers = { ...baseHeaders, ...(init.headers ?? {}), ...(authenticated && token ? { Authorization: `Bearer ${token}` } : {}) };
    try {
      return await request(url, { ...init, headers, redirect: 'manual', signal: requestSignal(signal) });
    } catch (error) {
      if (signal?.aborted) throw new GithubError('GITHUB_REQUEST_CANCELLED', 'GitHub request was cancelled by the host');
      throw new GithubError('GITHUB_REQUEST_FAILED', error instanceof Error && error.name === 'TimeoutError' ? 'GitHub request timed out' : 'GitHub request failed');
    }
  };

  const apiUrl = (path, query = {}) => {
    const url = new URL(`${API_ORIGIN}${path}`);
    if (url.origin !== API_ORIGIN) throw new GithubError('GITHUB_API_HOST_INVALID', 'GitHub API request host is invalid', 500);
    for (const [key, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(key, String(value));
    return url;
  };

  const responseTooLarge = () => new GithubError('GITHUB_RESPONSE_TOO_LARGE', 'GitHub API response exceeded the size limit');
  const commentsTooLarge = () => new GithubError('GITHUB_COMMENT_SET_TOO_LARGE', 'GitHub comments exceeded the pagination or response budget');
  const readText = async (response, limit, tailChars, budget) => {
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && (declared > limit || budget && declared > budget.bytes)) {
      await response.body?.cancel();
      throw declared > limit ? responseTooLarge() : commentsTooLarge();
    }
    if (!response.body) return '';
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > limit) throw responseTooLarge();
        if (budget && (budget.bytes -= value.byteLength) < 0) throw commentsTooLarge();
        text += decoder.decode(value, { stream: true });
        if (tailChars) text = text.slice(-tailChars);
      }
      text += decoder.decode();
      return tailChars ? text.slice(-tailChars) : text;
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally { reader.releaseLock(); }
  };

  const readJson = async (response, budget) => {
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      throw new GithubError('GITHUB_REDIRECT_REJECTED', 'GitHub API redirect was rejected');
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new GithubError('GITHUB_RESPONSE_ERROR', `GitHub API returned HTTP ${response.status}`, response.status === 401 || response.status === 403 ? 403 : 502);
    }
    const text = await readText(response, MAX_RESPONSE_BYTES, undefined, budget);
    try { return JSON.parse(text); } catch { throw new GithubError('GITHUB_RESPONSE_INVALID', 'GitHub API returned invalid JSON'); }
  };

  /** 读接口先不带令牌（公开仓库够用），401/403/404 时再带令牌重试一次。 */
  const getPublicResponse = async (url, signal) => {
    let response = await send(url, { method: 'GET' }, false, signal);
    if (token && [401, 403, 404].includes(response.status)) {
      await response.body?.cancel();
      response = await send(url, { method: 'GET' }, true, signal);
    }
    return response;
  };
  const getPublic = async (url, signal) => readJson(await getPublicResponse(url, signal));
  const requireToken = () => { if (!token) throw new GithubError('GITHUB_TOKEN_REQUIRED', 'GitHub 插件没有配置 token：dutydeck plugin config github token --value-fd 0', 400); };
  const call = async (method, url, body, signal) => {
    requireToken();
    return readJson(await send(url, { method, ...(body ? { body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } } : {}) }, true, signal));
  };
  const repoPath = repository => `/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`;

  async function queryRuns(repository, headSha, workflow, completedOnly, signal) {
    if (!sha40.test(headSha)) throw new GithubError('GITHUB_HEAD_INVALID', 'GitHub query requires a full commit SHA', 400);
    const base = `${repoPath(repository)}/actions`;
    const url = apiUrl(workflow ? `${base}/workflows/${encodeURIComponent(workflow)}/runs` : `${base}/runs`, { head_sha: headSha, status: completedOnly ? 'completed' : undefined, per_page: 100 });
    const payload = await getPublic(url, signal);
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.workflow_runs)) throw new GithubError('GITHUB_RESPONSE_INVALID', 'GitHub API response did not contain workflow runs');
    if (typeof payload.total_count === 'number' && payload.total_count > 100) throw new GithubError('GITHUB_RUN_SET_TOO_LARGE', 'GitHub returned more than 100 workflow runs for this commit');
    const latest = new Map();
    const slug = repository.slug ?? `${repository.owner}/${repository.name}`;
    for (const value of payload.workflow_runs.slice(0, 100)) {
      if (!value || typeof value !== 'object') continue;
      // fork 的同名分支、同一提交也会出现在这个列表里，它的结果不能算作本仓库的构建。
      if (!sameRepository(value.head_repository?.full_name, slug)) continue;
      if (!Number.isSafeInteger(value.id) || typeof value.head_sha !== 'string' || value.head_sha.toLowerCase() !== headSha || typeof value.status !== 'string' || completedOnly && value.status !== 'completed') continue;
      if (typeof value.name !== 'string' || !Number.isSafeInteger(value.workflow_id) || typeof value.html_url !== 'string' || typeof value.created_at !== 'string' || typeof value.updated_at !== 'string') continue;
      let htmlUrl;
      try { htmlUrl = new URL(value.html_url); } catch { continue; }
      if (htmlUrl.protocol !== 'https:' || htmlUrl.hostname.toLowerCase() !== 'github.com') continue;
      const conclusion = typeof value.conclusion === 'string' ? value.conclusion : undefined;
      const run = {
        id: value.id, name: value.name, attempt: Number.isSafeInteger(value.run_attempt) ? value.run_attempt : 1, headSha,
        status: runStatus(value.status), ...(runResult(conclusion) ? { result: runResult(conclusion) } : {}), ...(conclusion ? { conclusion } : {}),
        url: htmlUrl.toString()
      };
      if (!latest.has(run.id) || latest.get(run.id).attempt < run.attempt) latest.set(run.id, run);
    }
    return [...latest.values()].sort((left, right) => left.id - right.id);
  }

  async function getPipelineStatus(query, context) {
    const runs = await queryRuns(query.repository, String(query.sha).toLowerCase(), query.workflow, query.completedOnly === true, context?.signal);
    return { state: summarizeRuns(runs), runs };
  }

  /** 失败 job 的日志：日志接口 302 到临时下载地址，跟一次跳转，下载时不带令牌，只留末尾。 */
  async function jobLogTail(repository, jobId, signal) {
    const response = await send(apiUrl(`${repoPath(repository)}/actions/jobs/${encodeURIComponent(jobId)}/logs`), { method: 'GET' }, true, signal);
    const location = response.status >= 300 && response.status < 400 ? response.headers.get('location') : undefined;
    await response.body?.cancel();
    if (!location) return undefined;
    let target;
    try { target = new URL(location); } catch { return undefined; }
    if (target.protocol !== 'https:') return undefined;
    const download = await request(target, { method: 'GET', redirect: 'error', signal: requestSignal(signal) });
    if (!download.ok) { await download.body?.cancel(); return undefined; }
    return readText(download, MAX_LOG_BYTES, LOG_TAIL_CHARS);
  }

  async function getFailureLogs(repository, runId, context) {
    if (!/^\d+$/.test(String(runId))) throw new GithubError('GITHUB_RUN_INVALID', 'GitHub run id must be numeric', 400);
    const payload = await getPublic(apiUrl(`${repoPath(repository)}/actions/runs/${runId}/jobs`, { filter: 'latest', per_page: 100 }), context?.signal);
    const jobs = Array.isArray(payload?.jobs) ? payload.jobs : [];
    const failed = jobs.filter(job => job && failureConclusions.has(job.conclusion)).slice(0, MAX_FAILED_JOBS);
    return Promise.all(failed.map(async job => {
      const step = Array.isArray(job.steps) ? job.steps.find(item => failureConclusions.has(item?.conclusion)) : undefined;
      const log = token && Number.isSafeInteger(job.id) ? await jobLogTail(repository, job.id, context?.signal).catch(() => undefined) : undefined;
      return {
        ...(typeof job.name === 'string' ? { job: job.name } : {}),
        ...(typeof step?.name === 'string' ? { stage: step.name } : {}),
        reason: job.conclusion,
        ...(log ? { log } : {})
      };
    }));
  }

  async function createPullRequest(repository, input, context) {
    const value = await call('POST', apiUrl(`${repoPath(repository)}/pulls`), { title: input.title, body: input.body ?? '', head: input.head, base: input.base, draft: input.draft === true }, context?.signal);
    if (!Number.isSafeInteger(value?.number) || typeof value.html_url !== 'string') throw new GithubError('GITHUB_RESPONSE_INVALID', 'GitHub did not return the created pull request');
    return { id: String(value.node_id ?? value.id), number: value.number, url: value.html_url };
  }

  const trustedAssociations = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
  const comment = (kind, value) => ({
    id: `${kind}:${value.id}`,
    ...(typeof value.user?.login === 'string' ? { author: value.user.login } : {}),
    // 只有仓库所有者、成员、协作者的人类账号算可信；路人和机器人的评论只发卡片问人，不自动改代码。
    trusted: trustedAssociations.has(value.author_association) && value.user?.type !== 'Bot',
    isBot: value.user?.type === 'Bot',
    ...(typeof value.author_association === 'string' ? { authorAssociation: value.author_association } : {}),
    body: typeof value.body === 'string' ? value.body : '',
    ...(typeof value.path === 'string' ? { path: value.path } : {}),
    ...(Number.isSafeInteger(value.line) ? { line: value.line } : Number.isSafeInteger(value.original_line) ? { line: value.original_line } : {}),
    ...(typeof value.html_url === 'string' ? { url: value.html_url } : {}),
    ...(typeof value.created_at === 'string' ? { createdAt: value.created_at } : {})
  });

  /** 行内评审意见和普通评论合在一起，按时间排序；预算用尽时拒绝返回不完整集合。 */
  async function listReviewComments(repository, pullRequest, context) {
    if (!Number.isSafeInteger(pullRequest) || pullRequest <= 0) throw new GithubError('GITHUB_PULL_REQUEST_INVALID', 'Pull request number is invalid', 400);
    const budget = { bytes: MAX_COMMENT_BYTES, pages: MAX_COMMENT_PAGES };
    const list = async path => {
      let url = apiUrl(path, { per_page: 100 });
      const items = [];
      for (let page = 1; ; page++) {
        if (--budget.pages < 0) throw commentsTooLarge();
        if (context?.signal?.aborted) throw new GithubError('GITHUB_REQUEST_CANCELLED', 'GitHub request was cancelled by the host');
        const response = await getPublicResponse(url, context?.signal);
        const values = await readJson(response, budget);
        if (!Array.isArray(values)) throw new GithubError('GITHUB_RESPONSE_INVALID', 'GitHub API response did not contain comments');
        items.push(...values);
        const link = response.headers.get('link');
        let next;
        for (const entry of link?.split(/,(?=\s*<)/) ?? []) {
          const match = /^\s*<([^>]+)>\s*(.*)$/.exec(entry);
          const rel = /;\s*rel=(?:"([^"]*)"|([^;\s]+))/.exec(match?.[2] ?? '');
          if (!match || !rel) throw new GithubError('GITHUB_PAGINATION_INVALID', 'GitHub comment pagination is invalid');
          if ((rel[1] ?? rel[2]).split(/\s+/).includes('next')) next = match[1];
        }
        if (!next) return items;
        let target;
        try { target = new URL(next, url); } catch {}
        if (!target || target.origin !== API_ORIGIN || target.username || target.password || target.pathname !== path || target.hash
          || target.searchParams.get('page') !== String(page + 1) || target.searchParams.get('per_page') !== '100'
          || [...target.searchParams.keys()].some(key => !['page', 'per_page'].includes(key))
          || target.searchParams.getAll('page').length !== 1 || target.searchParams.getAll('per_page').length !== 1) {
          throw new GithubError('GITHUB_PAGINATION_INVALID', 'GitHub comment pagination is invalid');
        }
        url = target;
      }
    };
    const [review, issue] = await Promise.all([
      list(`${repoPath(repository)}/pulls/${pullRequest}/comments`),
      list(`${repoPath(repository)}/issues/${pullRequest}/comments`)
    ]);
    return [...review.map(value => comment('review', value)), ...issue.map(value => comment('issue', value))]
      .sort((left, right) => (left.createdAt ?? '').localeCompare(right.createdAt ?? ''));
  }

  async function getPullRequest(repository, pullRequest, context) {
    if (!Number.isSafeInteger(pullRequest) || pullRequest <= 0) throw new GithubError('GITHUB_PULL_REQUEST_INVALID', 'Pull request number is invalid', 400);
    const value = await getPublic(apiUrl(`${repoPath(repository)}/pulls/${pullRequest}`), context?.signal);
    if (!value || typeof value !== 'object' || typeof value.state !== 'string') throw new GithubError('GITHUB_RESPONSE_INVALID', 'GitHub did not return the pull request');
    return {
      state: value.merged === true || typeof value.merged_at === 'string' ? 'merged' : value.state === 'closed' ? 'closed' : 'open',
      ...(typeof value.head?.sha === 'string' ? { headSha: value.head.sha.toLowerCase() } : {}),
      // 认领已有 PR（/pr follow）要知道往哪个分支推；来自 fork 的 PR 的 head 仓库不是本仓库，宿主据此拒绝。
      ...(typeof value.head?.ref === 'string' ? { headBranch: value.head.ref } : {}),
      ...(typeof value.base?.ref === 'string' ? { baseBranch: value.base.ref } : {}),
      ...(typeof value.head?.repo?.full_name === 'string' ? { headRepository: value.head.repo.full_name } : {}),
      ...(typeof value.title === 'string' ? { title: value.title } : {}),
      ...(typeof value.html_url === 'string' ? { url: value.html_url } : {})
    };
  }

  async function postComment(repository, pullRequest, body, context) {
    if (!Number.isSafeInteger(pullRequest) || pullRequest <= 0) throw new GithubError('GITHUB_PULL_REQUEST_INVALID', 'Pull request number is invalid', 400);
    const value = await call('POST', apiUrl(`${repoPath(repository)}/issues/${pullRequest}/comments`), { body }, context?.signal);
    if (!Number.isSafeInteger(value?.id) || value.id <= 0) throw new GithubError('GITHUB_RESPONSE_INVALID', 'GitHub did not return a valid created comment');
    // 与 listReviewComments 里普通评论的 id 同一写法，跟进时才能认出自己发的回复。
    return { id: `issue:${value?.id}`, ...(typeof value?.html_url === 'string' ? { url: value.html_url } : {}) };
  }

  /** X-Hub-Signature-256: sha256=HMAC-SHA256(secret, 原始请求体)。 */
  function verify(webhookRequest) {
    const signature = header(webhookRequest.headers, 'x-hub-signature-256')?.trim().toLowerCase();
    const expected = `sha256=${createHmac('sha256', options.webhookSecret).update(webhookRequest.rawBody).digest('hex')}`;
    if (!signature || !digestEqual(signature, expected)) return { ok: false, statusCode: 401, code: 'WEBHOOK_SIGNATURE_INVALID', message: 'GitHub webhook 签名无效' };
    return { ok: true };
  }

  const bodyOf = webhookRequest => {
    const raw = webhookRequest.rawBody.toString('utf8');
    const type = String(header(webhookRequest.headers, 'content-type') ?? '');
    const text = type.includes('application/x-www-form-urlencoded') ? new URLSearchParams(raw).get('payload') ?? '' : raw;
    try { return JSON.parse(text); } catch { throw badRequest('请求体不是合法 JSON'); }
  };

  /**
   * workflow_run 完成时按这个提交的全部构建汇总：还有没完成的就先不报；全部完成后报 success 或 failed，
   * 同一汇总结果用同一个 eventId，多条 workflow_run 事件只触发一次。查不到汇总时只报单条构建的失败，不报成功。
   * 只认 head 仓库就是本仓库的事件（fork 的同名分支不算）。GitHub 事件没有签名时间，updated_at 只用于排序（timeIsAdvisory），
   * 重放靠 X-GitHub-Delivery 去重。
   */
  async function parse(webhookRequest) {
    const kind = header(webhookRequest.headers, 'x-github-event');
    const delivery = header(webhookRequest.headers, 'x-github-delivery')?.trim();
    if (kind !== 'workflow_run' && kind !== 'pull_request') return undefined;
    const body = bodyOf(webhookRequest);
    const slug = body?.repository?.full_name;
    if (typeof slug !== 'string') return undefined;
    const operator = typeof body.sender?.login === 'string' ? body.sender.login : undefined;
    if (kind === 'pull_request') {
      const pull = body.pull_request ?? {};
      const action = body.action === 'closed' ? (pull.merged ? 'merge' : 'close')
        : body.action === 'opened' ? 'open' : body.action === 'reopened' ? 'reopen'
        : ['synchronize', 'edited'].includes(body.action) ? 'update' : undefined;
      if (!action) return undefined;
      if (!sameRepository(pull.head?.repo?.full_name, slug)) return undefined;
      return {
        kind: 'pull_request', repository: slug, state: action,
        ...(typeof pull.head?.ref === 'string' ? { branch: pull.head.ref } : {}),
        ...(Number.isSafeInteger(pull.number) ? { pullRequest: pull.number } : {}),
        ...(typeof pull.head?.sha === 'string' ? { headSha: pull.head.sha } : {}),
        ...(typeof pull.html_url === 'string' ? { url: pull.html_url } : {}),
        ...(operator ? { operator } : {}),
        ...(delivery ? { eventId: `delivery:${delivery}` } : {}),
        ...(time(pull.updated_at) ? { occurredAt: time(pull.updated_at) } : {}),
        timeIsAdvisory: true
      };
    }
    const run = body.workflow_run;
    if (body.action !== 'completed' || !run || typeof run.head_sha !== 'string') return undefined;
    if (!sameRepository(run.head_repository?.full_name, slug)) return undefined;
    const headSha = run.head_sha.toLowerCase();
    const base = {
      kind: 'pipeline', repository: slug, headSha,
      ...(typeof run.head_branch === 'string' ? { branch: run.head_branch } : {}),
      ...(Number.isSafeInteger(run.pull_requests?.[0]?.number) ? { pullRequest: run.pull_requests[0].number } : {}),
      ...(operator ? { operator } : {}),
      ...(time(run.updated_at) ? { occurredAt: time(run.updated_at) } : {}),
      timeIsAdvisory: true
    };
    const [owner, name] = slug.split('/');
    let runs;
    try { runs = await queryRuns({ owner, name, slug }, headSha, undefined, false); } catch { runs = undefined; }
    if (runs?.length) {
      const state = summarizeRuns(runs);
      if (state !== 'success' && state !== 'failed') return undefined;
      const failed = runs.find(item => item.result === 'failed');
      const shown = failed ?? runs.at(-1);
      const fingerprint = createHash('sha256').update(`${slug}\0${headSha}\0${state}\0${runs.map(item => `${item.id}.${item.attempt}`).join(',')}`).digest('hex');
      return { ...base, state, runId: String(shown.id), url: shown.url, eventId: `aggregate:${fingerprint}` };
    }
    // 汇总查不到时只能确认失败；单个 workflow 成功不代表整个提交通过，等后续事件。
    if (runResult(run.conclusion) !== 'failed') return undefined;
    return { ...base, state: 'failed', ...(Number.isSafeInteger(run.id) ? { runId: String(run.id) } : {}), ...(typeof run.html_url === 'string' ? { url: run.html_url } : {}), ...(delivery ? { eventId: `delivery:${delivery}` } : {}) };
  }

  return {
    id: 'github',
    displayName: 'GitHub Actions',
    changeRequestLabel: number => `PR #${number}`,
    // 单次请求最长 timeoutMs（默认 10 秒），带令牌时读接口最多两次请求（先匿名、401/403/404 再带令牌）。
    // 除评论外每个方法只读一页，最坏 2 × 10 = 20 秒，宿主默认 25 秒够用；评论两条列表并行、各自逐页读，
    // 最多 100 页，按最坏每页 20 秒算 25 秒只够 1 页，所以申请宿主上限 120 秒（最坏也能读完每条列表 6 页、各 600 条）。
    callTimeoutMs: { listReviewComments: 120_000 },
    matchRepository: repositoryFromRemote,
    getPipelineStatus,
    getFailureLogs,
    createPullRequest,
    listReviewComments,
    getPullRequest,
    postComment,
    ...(options.webhookSecret ? { webhook: { verify, parse } } : {})
  };
}
