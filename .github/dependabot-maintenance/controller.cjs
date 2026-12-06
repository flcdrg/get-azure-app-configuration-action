const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BOT = 'dependabot[bot]';
const MESSAGE = 'chore: rebuild dist [dependabot skip]';
const COOLDOWN = 15 * 60 * 1000;
const MAX_ARCHIVE = 50 * 1024 * 1024;

function distPath(value) {
  if (
    !value ||
    value.startsWith('/') ||
    value.split('/').some(part => !part || part === '.' || part === '..') ||
    /[\\\x00-\x20:]/.test(value) ||
    value.split('/').some(part => part.toLowerCase() === '.git')
  ) {
    throw new Error('dist-directory must be a safe repository-relative path');
  }
  return value;
}

function isDependabot(pr, repository, branch) {
  return (
    pr.state === 'open' &&
    !pr.draft &&
    pr.user.login === BOT &&
    pr.head.repo?.full_name === repository &&
    pr.base.repo.full_name === repository &&
    pr.base.ref === branch
  );
}

function isNpm(ecosystem) {
  return ecosystem === 'npm' || ecosystem === 'npm_and_yarn';
}

function eligible(updateType, names, allowedTypes, allowedMajor) {
  const types = allowedTypes.split(',').map(value => value.trim());
  const major = allowedMajor
    .split(',')
    .map(value => value.trim())
    .filter(Boolean);
  // Preserve the caller's previous contains(dependency-names, name) policy.
  return types.includes(updateType) || major.some(name => names.includes(name));
}

async function discover({ github, context }) {
  const repo = context.repo;
  const branch = context.payload.repository.default_branch;
  let prs;
  if (context.eventName === 'workflow_run') {
    const eventRun = context.payload.workflow_run;
    const { data: run } = await github.rest.actions.getWorkflowRun({
      ...repo,
      run_id: eventRun.id
    });
    if (
      run.event !== 'pull_request' ||
      run.status !== 'completed' ||
      run.conclusion !== 'success' ||
      run.path !== `.github/workflows/${process.env.PREPARATION_WORKFLOW}` ||
      run.run_attempt !== eventRun.run_attempt ||
      run.repository.full_name !== `${repo.owner}/${repo.repo}` ||
      run.head_repository.full_name !== `${repo.owner}/${repo.repo}`
    ) {
      return [];
    }
    prs = await Promise.all(
      run.pull_requests.map(async pr => {
        const { data } = await github.rest.pulls.get({
          ...repo,
          pull_number: pr.number
        });
        return data;
      })
    );
    prs = prs.filter(pr => pr.head.sha === run.head_sha);
  } else if (context.eventName === 'pull_request_target') {
    const { data } = await github.rest.pulls.get({
      ...repo,
      pull_number: context.payload.pull_request.number
    });
    prs = [data];
  } else if (
    ['push', 'schedule', 'workflow_dispatch'].includes(context.eventName)
  ) {
    if (
      context.eventName === 'push' &&
      context.ref !== `refs/heads/${branch}`
    ) {
      return [];
    }
    prs = await github.paginate(github.rest.pulls.list, {
      ...repo,
      state: 'open',
      base: branch,
      per_page: 100
    });
  } else {
    throw new Error(`Unsupported maintenance event: ${context.eventName}`);
  }
  const selected = prs.filter(pr =>
    isDependabot(pr, `${repo.owner}/${repo.repo}`, branch)
  );
  if (selected.length > 256)
    throw new Error('More than 256 PRs; split the maintenance workload');
  return selected.map(pr => pr.number);
}

async function verifyCommits(github, repo, pr, appSlug, dist) {
  if (pr.commits > 250)
    throw new Error('PR exceeds the supported 250-commit limit');
  const commits = await github.paginate(github.rest.pulls.listCommits, {
    ...repo,
    pull_number: pr.number,
    per_page: 100
  });
  if (!commits.length || commits[0].author?.login !== BOT) {
    throw new Error('First PR commit is not a verified Dependabot commit');
  }
  for (const commit of commits) {
    if (commit.author?.login === BOT) {
      await verifyBotSignature(github, repo, commit.sha, BOT);
      continue;
    }
    const generated =
      commit.author?.login === `${appSlug}[bot]` &&
      commit.commit.message.startsWith(`${MESSAGE}\n\nDependabot-Dist-Run: `) &&
      /^Dependabot-Dist-Run: \d+\/\d+$/m.test(commit.commit.message) &&
      commit.parents.length === 1;
    if (!generated) {
      throw new Error(
        'Human or unrecognized commits present; refusing automated overwrite or merge'
      );
    }
    await verifyBotSignature(github, repo, commit.sha, `${appSlug}[bot]`);
    const files = await github.paginate(
      'GET /repos/{owner}/{repo}/commits/{ref}',
      {
        ...repo,
        ref: commit.sha,
        per_page: 100
      },
      response => response.data.files
    );
    if (
      !files.length ||
      files.some(
        file =>
          !file.filename.startsWith(`${dist}/`) ||
          (file.previous_filename &&
            !file.previous_filename.startsWith(`${dist}/`))
      )
    ) {
      throw new Error(
        'Generated commit contains changes outside the configured dist directory'
      );
    }
  }
}

async function verifyBotSignature(github, repo, sha, login) {
  const { repository } = await github.graphql(
    `query($owner: String!, $name: String!, $sha: String!) {
      repository(owner: $owner, name: $name) {
        object(expression: $sha) {
          ... on Commit {
            oid
            author { user { login } }
            signature { isValid wasSignedByGitHub signer { login } }
          }
        }
      }
    }`,
    { owner: repo.owner, name: repo.repo, sha }
  );
  const commit = repository?.object;
  if (
    commit?.oid !== sha ||
    commit.author?.user?.login !== login ||
    commit.signature?.isValid !== true ||
    commit.signature?.wasSignedByGitHub !== true ||
    commit.signature?.signer?.login !== 'web-flow'
  ) {
    throw new Error(`Commit ${sha} does not have trusted ${login} provenance`);
  }
}

async function livePr(github, context) {
  const number = Number(process.env.PR_NUMBER);
  if (!Number.isSafeInteger(number) || number <= 0)
    throw new Error('Invalid PR number');
  const { data: pr } = await github.rest.pulls.get({
    ...context.repo,
    pull_number: number
  });
  return pr;
}

async function prepareMetadata({ github, context, core }) {
  const pr = await livePr(github, context);
  if (
    !isDependabot(
      pr,
      `${context.repo.owner}/${context.repo.repo}`,
      context.payload.repository.default_branch
    )
  ) {
    core.info('PR is no longer an eligible open Dependabot PR');
    return;
  }
  await verifyCommits(
    github,
    context.repo,
    pr,
    process.env.APP_SLUG,
    distPath(process.env.DIST_DIRECTORY)
  );
  const eventPath = path.join(
    process.env.RUNNER_TEMP,
    `dependabot-event-${pr.number}.json`
  );
  fs.writeFileSync(
    eventPath,
    JSON.stringify({
      repository: context.payload.repository,
      pull_request: pr
    })
  );
  core.setOutput('event-path', eventPath);
  core.setOutput('head-sha', pr.head.sha);
  core.setOutput('ready', 'true');
}

function commandDecision(pr, comments, now = Date.now()) {
  const revision = `${pr.head.sha}:${pr.base.sha}`;
  const marker = command =>
    `<!-- dependabot-maintenance:${command}:${revision} -->`;
  const own = comments.filter(
    comment => comment.user.login === `${process.env.APP_SLUG}[bot]`
  );
  const commands = own.filter(comment =>
    /<!-- dependabot-maintenance:(rebase|recreate):/.test(comment.body)
  );
  if (commands.length >= 6)
    return {
      blocked: 'Command retry limit reached; manual intervention required'
    };
  const recreate = own.find(comment =>
    comment.body.includes(marker('recreate'))
  );
  if (recreate)
    return {
      blocked:
        'Recreation already requested for this revision; waiting for Dependabot'
    };
  const rebase = own.find(comment => comment.body.includes(marker('rebase')));
  if (rebase) {
    const failure = comments.some(
      comment =>
        comment.user.login === BOT &&
        Date.parse(comment.created_at) > Date.parse(rebase.created_at) &&
        /(?:could not|couldn't|cannot|can't|unable|failed|ran into)[\s\S]*(?:rebase|conflict)|(?:rebase|conflict)[\s\S]*(?:failed|unable)/i.test(
          comment.body
        )
    );
    if (
      pr.mergeable === false &&
      failure &&
      now - Date.parse(rebase.created_at) >= COOLDOWN
    ) {
      return { body: `@dependabot recreate\n\n${marker('recreate')}` };
    }
    return {
      blocked:
        'Rebase pending or no confirmed failure; not requesting recreation'
    };
  }
  if (now - Date.parse(pr.updated_at) < COOLDOWN)
    return { blocked: 'Allowing Dependabot time to rebase automatically' };
  return { body: `@dependabot rebase\n\n${marker('rebase')}` };
}

async function reconcile({ github, context, core, pr }) {
  const { data: comparison } =
    await github.rest.repos.compareCommitsWithBasehead({
      ...context.repo,
      basehead: `${pr.base.sha}...${pr.head.sha}`
    });
  if (!comparison.behind_by && pr.mergeable === true) return true;
  if (pr.mergeable == null) {
    core.warning(
      `PR #${pr.number}: mergeability is unknown; deferring reconciliation`
    );
    return;
  }
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...context.repo,
    issue_number: pr.number,
    per_page: 100
  });
  const decision = commandDecision(pr, comments);
  if (!decision.body) {
    core.warning(`PR #${pr.number}: ${decision.blocked}`);
    return;
  }
  const current = await livePr(github, context);
  if (
    current.state !== 'open' ||
    current.head.sha !== pr.head.sha ||
    current.base.sha !== pr.base.sha
  ) {
    core.info('PR changed during reconciliation; deferring command');
    return;
  }
  await github.rest.issues.createComment({
    ...context.repo,
    issue_number: pr.number,
    body: decision.body
  });
  core.info(`PR #${pr.number}: requested ${decision.body.split('\n')[0]}`);
}

async function downloadArchive(github, context, run, destination) {
  const artifacts = await github.paginate(
    github.rest.actions.listWorkflowRunArtifacts,
    {
      ...context.repo,
      run_id: run.id,
      per_page: 100
    }
  );
  const name = `dependabot-dist-${run.head_sha}-${run.run_attempt}`;
  const matching = artifacts.filter(
    artifact => artifact.name === name && !artifact.expired
  );
  if (matching.length !== 1 || matching[0].size_in_bytes > MAX_ARCHIVE) {
    throw new Error(
      'Expected exactly one current, size-limited bundle artifact'
    );
  }
  const api = process.env.GITHUB_API_URL;
  const response = await fetch(
    `${api}/repos/${context.repo.owner}/${context.repo.repo}/actions/artifacts/${matching[0].id}/zip`,
    {
      headers: {
        Authorization: `Bearer ${process.env.GH_TOKEN}`,
        Accept: 'application/vnd.github+json'
      },
      redirect: 'manual'
    }
  );
  if (response.status !== 302)
    throw new Error(`Artifact download API returned ${response.status}`);
  const url = new URL(response.headers.get('location'));
  if (url.protocol !== 'https:')
    throw new Error('Artifact download must use HTTPS');
  // Do not forward the repository token to artifact storage.
  const archive = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!archive.ok)
    throw new Error(`Artifact storage returned ${archive.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of archive.body) {
    size += chunk.length;
    if (size > MAX_ARCHIVE)
      throw new Error('Compressed artifact exceeds size limit');
    chunks.push(chunk);
  }
  fs.writeFileSync(destination, Buffer.concat(chunks));
}

function gitEnvironment(token) {
  return {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'http.extraHeader',
    GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
    GIT_CONFIG_KEY_1: 'core.hooksPath',
    GIT_CONFIG_VALUE_1: '/dev/null'
  };
}

function bundleChanges({
  directory,
  remote,
  head,
  dist,
  files,
  token
}) {
  const gitDir = path.join(directory, 'repository.git');
  const env = gitEnvironment(token);
  const git = (args, input) =>
    execFileSync(
      'git',
      [
        `--git-dir=${gitDir}`,
        `--work-tree=${path.join(directory, 'bundle')}`,
        ...args
      ],
      {
        env,
        input,
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024 * 1024
      }
    ).trim();
  execFileSync('git', ['init', '--bare', gitDir], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  git(['remote', 'add', 'origin', remote]);
  git(['fetch', '--no-tags', 'origin', head]);
  const tracked = new Map();
  for (const entry of git(['ls-tree', '-r', '-z', head, '--', dist])
    .split('\0')
    .filter(Boolean)) {
    const tab = entry.indexOf('\t');
    const [mode, type, oid] = entry.slice(0, tab).split(' ');
    const name = entry.slice(tab + 1);
    if (
      tab < 0 ||
      mode !== '100644' ||
      type !== 'blob' ||
      !name.startsWith(`${dist}/`)
    )
      throw new Error(
        'Existing dist tree contains an unsupported file type or mode'
      );
    tracked.set(name, oid);
  }
  const additions = [];
  for (const file of files) {
    const content = fs.readFileSync(path.join(directory, 'bundle', file));
    const blob = git(['hash-object', '-w', '--stdin', '--no-filters'], content);
    const name = `${dist}/${file}`;
    if (tracked.get(name) !== blob)
      additions.push({ path: name, contents: content.toString('base64') });
    tracked.delete(name);
  }
  const deletions = [...tracked.keys()].map(name => ({ path: name }));
  return { additions, deletions };
}

async function publish({ github, context, core, pr, run }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'dependabot-dist-'));
  try {
    const archive = path.join(directory, 'dist.zip');
    await downloadArchive(github, context, run, archive);
    const files = JSON.parse(
      execFileSync(
        'pwsh',
        [
          '-NoProfile',
          '-NonInteractive',
          '-File',
          path.join(__dirname, 'validate-artifact.ps1'),
          '-ArchivePath',
          archive,
          '-Destination',
          path.join(directory, 'bundle')
        ],
        { encoding: 'utf8' }
      )
    );
    const result = bundleChanges({
      directory,
      remote: `${process.env.GITHUB_SERVER_URL}/${context.repo.owner}/${context.repo.repo}.git`,
      head: pr.head.sha,
      dist: distPath(process.env.DIST_DIRECTORY),
      files,
      token: process.env.GH_TOKEN
    });
    const current = await livePr(github, context);
    if (current.state !== 'open' || current.head.sha !== pr.head.sha) {
      core.info('PR changed while preparing dist; discarding stale result');
      return null;
    }
    if (!result.additions.length && !result.deletions.length) {
      core.info(`PR #${pr.number}: dist is already current`);
      return pr.head.sha;
    }
    const response = await github.graphql(
      `mutation($input: CreateCommitOnBranchInput!) {
        createCommitOnBranch(input: $input) { commit { oid } }
      }`,
      {
        input: {
          branch: {
            repositoryNameWithOwner: `${context.repo.owner}/${context.repo.repo}`,
            branchName: pr.head.ref
          },
          expectedHeadOid: pr.head.sha,
          message: {
            headline: MESSAGE,
            body: `Dependabot-Dist-Run: ${run.id}/${run.run_attempt}\n\nCo-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>`
          },
          fileChanges: result
        }
      }
    );
    const sha = response.createCommitOnBranch?.commit?.oid;
    if (!sha) throw new Error('GitHub did not return the published commit SHA');
    await verifyBotSignature(
      github,
      context.repo,
      sha,
      `${process.env.APP_SLUG}[bot]`
    );
    core.info(`PR #${pr.number}: published dist commit ${sha}`);
    return sha;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function maintain({ github, context, core }) {
  let pr = await livePr(github, context);
  if (pr.head.sha !== process.env.EXPECTED_HEAD_SHA) {
    core.info(
      'PR head changed since metadata verification; deferring maintenance'
    );
    return;
  }
  if (
    !isDependabot(
      pr,
      `${context.repo.owner}/${context.repo.repo}`,
      context.payload.repository.default_branch
    )
  )
    return;
  await verifyCommits(
    github,
    context.repo,
    pr,
    process.env.APP_SLUG,
    distPath(process.env.DIST_DIRECTORY)
  );
  const npm = isNpm(process.env.PACKAGE_ECOSYSTEM);
  if (
    !npm &&
    process.env.PACKAGE_ECOSYSTEM !== 'github_actions' &&
    process.env.PACKAGE_ECOSYSTEM !== 'github-actions'
  ) {
    throw new Error('Unsupported or missing Dependabot package ecosystem');
  }
  let verifiedHead = null;
  let run;
  if (
    npm &&
    ['push', 'schedule', 'workflow_dispatch'].includes(context.eventName)
  ) {
    if (!(await reconcile({ github, context, core, pr }))) return;
    // Recover a missed workflow_run delivery without rebuilding in a privileged job.
    const runs = await github.paginate(github.rest.actions.listWorkflowRuns, {
      ...context.repo,
      workflow_id: process.env.PREPARATION_WORKFLOW,
      head_sha: pr.head.sha,
      event: 'pull_request',
      status: 'success',
      per_page: 100
    });
    const latest = runs.sort((a, b) => b.id - a.id)[0];
    if (!latest) {
      core.warning(
        `PR #${pr.number}: no successful preparation for the current head`
      );
      return;
    }
    ({ data: run } = await github.rest.actions.getWorkflowRun({
      ...context.repo,
      run_id: latest.id
    }));
  } else if (npm && context.eventName === 'workflow_run') {
    ({ data: run } = await github.rest.actions.getWorkflowRun({
      ...context.repo,
      run_id: context.payload.workflow_run.id
    }));
  }
  if (run) {
    if (
      run.event !== 'pull_request' ||
      run.conclusion !== 'success' ||
      run.status !== 'completed' ||
      run.head_sha !== pr.head.sha ||
      (context.eventName === 'workflow_run' &&
        run.run_attempt !== context.payload.workflow_run.run_attempt) ||
      run.path !== `.github/workflows/${process.env.PREPARATION_WORKFLOW}` ||
      run.repository.full_name !==
        `${context.repo.owner}/${context.repo.repo}` ||
      run.head_repository.full_name !==
        `${context.repo.owner}/${context.repo.repo}` ||
      !run.pull_requests.some(item => item.number === pr.number)
    ) {
      core.info('Preparation run is stale or does not match this PR');
      return;
    }
    verifiedHead = await publish({ github, context, core, pr, run });
    if (!verifiedHead) return;
    pr = await livePr(github, context);
  }
  if (npm && pr.head.sha !== verifiedHead) return;
  if (
    !eligible(
      process.env.UPDATE_TYPE,
      process.env.DEPENDENCY_NAMES,
      process.env.ALLOWED_UPDATE_TYPES,
      process.env.ALLOWED_MAJOR_DEPENDENCIES
    )
  )
    return;
  const method = process.env.MERGE_METHOD;
  if (!['merge', 'squash', 'rebase'].includes(method))
    throw new Error('Invalid merge method');
  // --match-head-commit prevents merging a different head. Never use --admin.
  execFileSync(
    'gh',
    [
      'pr',
      'merge',
      String(pr.number),
      '--repo',
      `${context.repo.owner}/${context.repo.repo}`,
      '--auto',
      `--${method}`,
      '--match-head-commit',
      pr.head.sha
    ],
    {
      env: process.env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    }
  );
  core.info(`PR #${pr.number}: enabled eligible auto-merge`);
}

module.exports = {
  distPath,
  isDependabot,
  isNpm,
  eligible,
  discover,
  verifyCommits,
  prepareMetadata,
  commandDecision,
  reconcile,
  bundleChanges,
  publish,
  maintain
};
