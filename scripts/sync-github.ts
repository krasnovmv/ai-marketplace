import { appendFileSync } from 'node:fs';
import { check, repository, branch } from '../src/config.ts';
import { git } from '../src/git.ts';
import { prepare } from '../src/mirror.ts';
import { type ApiRequest, botBranch, publishCandidate } from '../src/automation.ts';

let result;
try {
  check(process.env.GITHUB_ACTIONS === 'true', 'environment', 'run this publisher only in GitHub Actions');
  const repo = repository(process.env.GITHUB_REPOSITORY, 'GITHUB_REPOSITORY');
  const defaultBranch = branch(process.env.DEFAULT_BRANCH, 'DEFAULT_BRANCH');
  const token = process.env.GH_TOKEN;
  check(Boolean(token), 'GH_TOKEN', 'token is required');
  async function api(path: string, { method = 'GET', body, missing = false }: ApiRequest = {}) {
    const response = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      // Synchronous Git work between calls outlives the server's keep-alive; a reused socket fails with "other side closed".
      method, headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', Connection: 'close' },
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(120000),
    }).catch(error => { throw new Error(`GitHub API ${method} ${path}: ${error.cause?.code ?? error.name}: ${error.cause?.message ?? error.message}`); });
    if (missing && response.status === 404) return null;
    check(response.ok, 'GitHub API', `request failed (${response.status}); check repository Actions permissions`);
    return response.status === 204 ? null : response.json();
  }
  const initialBot = (await api(`/git/ref/heads/${encodeURIComponent(botBranch)}`, { missing: true }))?.object.sha ?? null;
  result = prepare(process.cwd());
  const runGit = (root: string, args: string[]) => git(root, args, { gitEnv: {
    GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  } });
  const outcome = await publishCandidate(result, { repo, defaultBranch, initialBot, api, runGit });
  console.log(JSON.stringify(outcome));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${outcome.status}${outcome.pr ? `: ${outcome.pr}` : ': no plugin changes'}\n`);
} catch (error) {
  console.error(`BROKEN: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  result?.cleanup();
}
