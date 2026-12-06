'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');

const controller = require('./controller.cjs');

const repository = { owner: 'octo', repo: 'sample' };
const branch = 'main';
const appSlug = 'maintenance-app';
const appLogin = `${appSlug}[bot]`;
const initialTestEnvironment = {
  APP_SLUG: process.env.APP_SLUG,
  PR_NUMBER: process.env.PR_NUMBER,
  PREPARATION_WORKFLOW: process.env.PREPARATION_WORKFLOW
};
process.env.APP_SLUG = appSlug;
process.env.PR_NUMBER = '17';
process.env.PREPARATION_WORKFLOW = 'prepare.yml';
test.after(() => {
  for (const [key, value] of Object.entries(initialTestEnvironment)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function makePr(overrides = {}) {
  return {
    number: 17,
    state: 'open',
    draft: false,
    user: { login: 'dependabot[bot]' },
    head: {
      sha: 'head-sha',
      ref: 'dependabot/npm/demo',
      repo: { full_name: 'octo/sample' }
    },
    base: {
      sha: 'base-sha',
      ref: branch,
      repo: { full_name: 'octo/sample' }
    },
    commits: 1,
    updated_at: '2020-01-01T00:00:00Z',
    mergeable: false,
    ...overrides
  };
}

function makeContext(eventName = 'workflow_run', overrides = {}) {
  const { payload: payloadOverrides, ...contextOverrides } = overrides;
  return {
    eventName,
    ref: 'refs/heads/main',
    repo: repository,
    payload: {
      repository: { default_branch: branch },
      pull_request: { number: 17 },
      workflow_run: { id: 501, run_attempt: 2 },
      ...payloadOverrides
    },
    ...contextOverrides
  };
}

function makeWorkflowRun(overrides = {}) {
  return {
    id: 501,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    path: '.github/workflows/prepare.yml',
    run_attempt: 2,
    head_sha: 'head-sha',
    repository: { full_name: 'octo/sample' },
    head_repository: { full_name: 'octo/sample' },
    pull_requests: [{ number: 17 }],
    ...overrides
  };
}

function makeGitHub({ pr = makePr(), workflowRun, commits, files = [] } = {}) {
  const calls = [];
  const github = {
    graphql: async (query, params) => {
      calls.push(['graphql', params]);
      const commit = (commits || []).find(item => item.sha === params.sha);
      return {
        repository: {
          object: commit && {
            oid: commit.sha,
            author: { user: { login: commit.author?.login } },
            signature: { isValid: true, wasSignedByGitHub: true, signer: { login: 'web-flow' } }
          }
        }
      };
    },
    rest: {
      pulls: {
        get: async params => {
          calls.push(['pulls.get', params]);
          return { data: pr };
        },
        list: async params => {
          calls.push(['pulls.list', params]);
          return { data: [pr] };
        },
        listCommits: async params => {
          calls.push(['pulls.listCommits', params]);
          return { data: commits || [] };
        }
      },
      actions: {
        getWorkflowRun: async params => {
          calls.push(['actions.getWorkflowRun', params]);
          return { data: workflowRun || makeWorkflowRun() };
        },
        listWorkflowRuns: async params => {
          calls.push(['actions.listWorkflowRuns', params]);
          return { data: { workflow_runs: [] } };
        },
        listWorkflowRunArtifacts: async params => {
          calls.push(['actions.listWorkflowRunArtifacts', params]);
          return { data: [] };
        }
      },
      issues: {
        listComments: async params => {
          calls.push(['issues.listComments', params]);
          return { data: [] };
        },
        createComment: async params => {
          calls.push(['issues.createComment', params]);
          return { data: { id: 1 } };
        }
      },
      repos: {
        compareCommitsWithBasehead: async params => {
          calls.push(['repos.compareCommitsWithBasehead', params]);
          return { data: { behind_by: 1 } };
        }
      },
      users: {
        getByUsername: async params => {
          calls.push(['users.getByUsername', params]);
          return { data: { id: 1234 } };
        }
      }
    },
    paginate: async (method, params, mapResponse) => {
      calls.push(['paginate', method, params]);
      if (method === github.rest.pulls.list) return [pr];
      if (method === github.rest.pulls.listCommits) return commits || [];
      if (method === github.rest.issues.listComments) return [];
      if (method === github.rest.actions.listWorkflowRunArtifacts) return [];
      if (method === github.rest.actions.listWorkflowRuns) return [];
      if (typeof method === 'string') return mapResponse({ data: { files } });
      throw new Error('Unexpected paginated GitHub API');
    }
  };
  return { github, calls };
}

function git(cwd, args, input) {
  if (fs.existsSync(path.join(cwd, 'HEAD')) && fs.existsSync(path.join(cwd, 'objects'))) {
    args = [`--git-dir=${cwd}`, ...args];
    cwd = path.dirname(cwd);
  }
  return execFileSync('git', args, {
    cwd,
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  }).trim();
}

function makeGitFixture(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dependabot-controller-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const work = path.join(root, 'work');
  const remote = path.join(root, 'host', 'octo', 'sample.git');
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(path.dirname(remote), { recursive: true });
  git(root, ['init', '--bare', remote]);
  git(remote, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  git(work, ['init', '-b', 'dependabot/npm/demo']);
  git(work, ['config', 'user.name', 'Fixture Author']);
  git(work, ['config', 'user.email', 'fixture@example.invalid']);
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(work, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  git(work, ['add', '--all']);
  git(work, ['commit', '-m', 'Dependabot update']);
  git(work, ['remote', 'add', 'origin', remote]);
  git(work, ['push', '-u', 'origin', 'dependabot/npm/demo']);
  const head = git(work, ['rev-parse', 'HEAD']);
  return { root, work, remote, head };
}

function bundleOptions(fixture, files) {
  const bundle = path.join(fixture.root, 'bundle');
  fs.mkdirSync(bundle, { recursive: true });
  for (const [name, bytes] of Object.entries(files)) {
    const target = path.join(bundle, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
  }
  return {
    directory: fixture.root,
    remote: fixture.remote,
    head: fixture.head,
    dist: 'dist',
    files: Object.keys(files),
    token: 'test-token'
  };
}

function makeStoredZip(name, contents) {
  const filename = Buffer.from(name);
  const data = Buffer.from(contents);
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(filename.length, 26);
  const localRecord = Buffer.concat([local, filename, data]);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(filename.length, 28);
  const centralRecord = Buffer.concat([central, filename]);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(centralRecord.length, 12);
  end.writeUInt32LE(localRecord.length, 16);
  return Buffer.concat([localRecord, centralRecord, end]);
}

function makeMaintenanceFixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dependabot-fake-gh-'));
  const capture = path.join(root, 'gh-call.json');
  const gh = path.join(root, 'gh');
  fs.writeFileSync(gh, `#!${process.execPath}
require('node:fs').writeFileSync(process.env.TEST_GH_CAPTURE, JSON.stringify({
  argv: process.argv.slice(2),
  token: process.env.GH_TOKEN
}));
`, { mode: 0o755 });
  const values = {
    PATH: `${root}${path.delimiter}${process.env.PATH}`,
    TEST_GH_CAPTURE: capture,
    GH_TOKEN: 'offline-fixture-token',
    EXPECTED_HEAD_SHA: 'head-sha',
    DIST_DIRECTORY: 'dist',
    PACKAGE_ECOSYSTEM: 'github_actions',
    UPDATE_TYPE: 'minor',
    DEPENDENCY_NAMES: 'action-name',
    ALLOWED_UPDATE_TYPES: 'patch,minor',
    ALLOWED_MAJOR_DEPENDENCIES: '',
    MERGE_METHOD: 'merge',
    ...overrides
  };
  const previous = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const verifiedBot = {
    sha: 'verified-sha',
    author: { login: 'dependabot[bot]' },
    commit: { verification: { verified: true }, message: 'Bump dependency' },
    parents: ['parent']
  };
  return { capture, ...makeGitHub({ commits: [verifiedBot] }) };
}

test('npm and GitHub Actions ecosystems are classified separately', () => {
  assert.equal(controller.isNpm('npm'), true);
  assert.equal(controller.isNpm('npm_and_yarn'), true);
  assert.equal(controller.isNpm('github_actions'), false);
  assert.equal(controller.isNpm('github-actions'), false);
});

test('patch and minor updates stay eligible and grouped major allowlists match a member', () => {
  assert.equal(controller.eligible('patch', '', 'patch, minor', ''), true);
  assert.equal(controller.eligible('minor', '', 'patch, minor', ''), true);
  assert.equal(controller.eligible('major', 'core-lib,utility-lib', 'patch, minor', 'utility-lib,other-lib'), true);
  assert.equal(controller.eligible('major', 'core-lib,utility-lib', 'patch, minor', 'unrelated-lib'), false);
});

test('Dependabot discovery rejects non-bot, fork, draft, closed, and non-default-base PRs', async t => {
  const cases = [
    ['human author', { user: { login: 'someone' } }],
    ['fork head', { head: { ...makePr().head, repo: { full_name: 'someone/sample' } } }],
    ['fork base repository', { base: { ...makePr().base, repo: { full_name: 'someone/sample' } } }],
    ['draft', { draft: true }],
    ['closed', { state: 'closed' }],
    ['different base branch', { base: { ...makePr().base, ref: 'release' } }]
  ];
  for (const [label, overrides] of cases) {
    await t.test(label, async () => {
      const { github } = makeGitHub({ pr: makePr(overrides) });
      assert.deepEqual(await controller.discover({
        github,
        context: makeContext('workflow_run')
      }), []);
    });
  }
  const { github } = makeGitHub();
  assert.deepEqual(await controller.discover({
    github,
    context: makeContext('workflow_run')
  }), [17]);
});

test('push discovery ignores non-default branches without listing pull requests', async () => {
  const { github, calls } = makeGitHub();
  const context = makeContext('push', { ref: 'refs/heads/release' });
  assert.deepEqual(await controller.discover({ github, context }), []);
  assert.equal(calls.some(([name]) => name === 'pulls.list'), false);
});

test('workflow-run discovery rejects failed, stale, and duplicate-attempt runs', async t => {
  const cases = [
    ['failed conclusion', { conclusion: 'failure' }, 2, true],
    ['unfinished status', { status: 'in_progress' }, 2, true],
    ['old attempt redelivery', { run_attempt: 1 }, 2, true],
    ['wrong originating event', { event: 'push' }, 2, true],
    ['different workflow', { path: '.github/workflows/other.yml' }, 2, true],
    ['different repository', { repository: { full_name: 'someone/sample' } }, 2, true],
    ['fork workflow head', { head_repository: { full_name: 'someone/sample' } }, 2, true],
    ['stale pull request head', {}, 2, false]
  ];
  for (const [label, runOverrides, eventAttempt, matchingHead] of cases) {
    await t.test(label, async () => {
      const pr = makePr({ head: { ...makePr().head, sha: matchingHead ? 'head-sha' : 'different-sha' } });
      const { github, calls } = makeGitHub({ pr, workflowRun: makeWorkflowRun(runOverrides) });
      const context = makeContext('workflow_run', {
        payload: { workflow_run: { id: 501, run_attempt: eventAttempt } }
      });
      assert.deepEqual(await controller.discover({ github, context }), []);
      if (!matchingHead) {
        assert.equal(calls.some(([name]) => name === 'pulls.get'), true);
      } else {
        assert.equal(calls.some(([name]) => name === 'pulls.get'), false);
      }
    });
  }
});

test('metadata exports the exact verified PR head', async t => {
  const previous = {
    RUNNER_TEMP: process.env.RUNNER_TEMP,
    DIST_DIRECTORY: process.env.DIST_DIRECTORY
  };
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'dependabot-metadata-test-'));
  fs.mkdirSync(temporary, { recursive: true });
  process.env.RUNNER_TEMP = temporary;
  process.env.DIST_DIRECTORY = 'dist';
  t.after(() => {
    fs.rmSync(temporary, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const verifiedBot = {
    sha: 'verified-sha',
    author: { login: 'dependabot[bot]' },
    commit: { verification: { verified: true }, message: 'Bump dependency' },
    parents: ['parent']
  };
  const { github } = makeGitHub({ commits: [verifiedBot] });
  const outputs = {};
  await controller.prepareMetadata({
    github,
    context: makeContext(),
    core: { info() {}, setOutput: (name, value) => { outputs[name] = value; } }
  });
  assert.equal(outputs['head-sha'], 'head-sha');
  assert.equal(outputs.ready, 'true');
  assert.deepEqual(JSON.parse(fs.readFileSync(outputs['event-path'], 'utf8')).pull_request.head.sha, 'head-sha');
});

test('maintenance searches for a missed preparation only after clean reconciliation and for the exact head', async t => {
  const saved = {
    PACKAGE_ECOSYSTEM: process.env.PACKAGE_ECOSYSTEM,
    PREPARATION_WORKFLOW: process.env.PREPARATION_WORKFLOW,
    DIST_DIRECTORY: process.env.DIST_DIRECTORY,
    UPDATE_TYPE: process.env.UPDATE_TYPE,
    DEPENDENCY_NAMES: process.env.DEPENDENCY_NAMES,
    ALLOWED_UPDATE_TYPES: process.env.ALLOWED_UPDATE_TYPES,
    ALLOWED_MAJOR_DEPENDENCIES: process.env.ALLOWED_MAJOR_DEPENDENCIES,
    EXPECTED_HEAD_SHA: process.env.EXPECTED_HEAD_SHA
  };
  Object.assign(process.env, {
    PACKAGE_ECOSYSTEM: 'npm',
    PREPARATION_WORKFLOW: 'prepare.yml',
    DIST_DIRECTORY: 'dist',
    UPDATE_TYPE: 'unlisted',
    DEPENDENCY_NAMES: '',
    ALLOWED_UPDATE_TYPES: 'patch,minor',
    ALLOWED_MAJOR_DEPENDENCIES: '',
    EXPECTED_HEAD_SHA: 'head-sha'
  });
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const verifiedBot = {
    sha: 'verified-sha',
    author: { login: 'dependabot[bot]' },
    commit: { verification: { verified: true }, message: 'Bump dependency' },
    parents: ['parent']
  };
  const run = makeWorkflowRun({ id: 700, path: '.github/workflows/not-the-preparation.yml' });
  const { github, calls } = makeGitHub({
    pr: makePr({ mergeable: true }),
    workflowRun: run,
    commits: [verifiedBot]
  });
  github.rest.repos.compareCommitsWithBasehead = async params => {
    calls.push(['repos.compareCommitsWithBasehead', params]);
    return { data: { behind_by: 0 } };
  };
  const originalPaginate = github.paginate;
  github.paginate = async (method, params, mapper) => {
    if (method === github.rest.actions.listWorkflowRuns) {
      calls.push(['paginate.workflowRuns', params]);
      return [{ id: 699 }, { id: 700 }];
    }
    if (method === github.rest.pulls.listCommits) return [verifiedBot];
    return originalPaginate(method, params, mapper);
  };
  const infos = [];
  const warnings = [];
  const context = makeContext('schedule');
  await controller.maintain({
    github,
    context,
    core: { info: message => infos.push(message), warning: message => warnings.push(message) }
  });
  const listing = calls.find(([name]) => name === 'paginate.workflowRuns')[1];
  assert.equal(listing.head_sha, 'head-sha');
  assert.equal(listing.event, 'pull_request');
  assert.equal(calls.find(([name]) => name === 'actions.getWorkflowRun')[1].run_id, 700);
  assert.match(infos.join('\n'), /stale or does not match this PR/);

  await t.test('cooldown-blocked rebase does not search for preparation runs', async () => {
    const recent = makePr({
      mergeable: false,
      updated_at: new Date(Date.now() - 60_000).toISOString()
    });
    const blocked = makeGitHub({ pr: recent, commits: [verifiedBot] });
    blocked.github.paginate = async (method, params) => {
      if (method === blocked.github.rest.pulls.listCommits) return [verifiedBot];
      if (method === blocked.github.rest.issues.listComments) return [];
      throw new Error('Preparation run lookup must wait until reconciliation succeeds');
    };
    await controller.maintain({
      github: blocked.github,
      context: makeContext('schedule'),
      core: { info() {}, warning() {} }
    });
    assert.equal(blocked.calls.some(([name]) => name === 'actions.listWorkflowRuns'), false);
  });
});

test('metadata head mismatch defers without preparation lookup, publication, or merge', async t => {
  const previousExpectedHead = process.env.EXPECTED_HEAD_SHA;
  process.env.EXPECTED_HEAD_SHA = 'metadata-head';
  t.after(() => {
    if (previousExpectedHead === undefined) delete process.env.EXPECTED_HEAD_SHA;
    else process.env.EXPECTED_HEAD_SHA = previousExpectedHead;
  });
  const { github, calls } = makeGitHub({
    pr: makePr({ head: { ...makePr().head, sha: 'new-live-head' } })
  });
  const infos = [];
  await controller.maintain({
    github,
    context: makeContext('schedule'),
    core: { info: message => infos.push(message), warning() {} }
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'pulls.get');
  assert.match(infos[0], /head changed since metadata verification/);
});

test('successful metadata-only workflow run enables GitHub Actions auto merge without a bundle', async t => {
  const { github, calls, capture } = makeMaintenanceFixture(t);
  const infos = [];
  const context = makeContext('workflow_run');
  assert.deepEqual(await controller.discover({ github, context }), [17]);
  await controller.maintain({
    github,
    context,
    core: { info: message => infos.push(message), warning() {} }
  });
  const invocation = JSON.parse(fs.readFileSync(capture, 'utf8'));
  assert.deepEqual(invocation.argv, [
    'pr', 'merge', '17', '--repo', 'octo/sample',
    '--auto', '--merge', '--match-head-commit', 'head-sha'
  ]);
  assert.equal(invocation.argv.includes('--admin'), false);
  assert.equal(invocation.token, 'offline-fixture-token');
  assert.match(infos.join('\n'), /enabled eligible auto-merge/);
  assert.equal(calls.filter(([name]) => name === 'actions.getWorkflowRun').length, 1);
  assert.equal(calls.some(([name, method]) =>
    name === 'paginate' && method === github.rest.actions.listWorkflowRunArtifacts), false);
});

test('disallowed GitHub Actions major update does not invoke gh', async t => {
  const { github, capture } = makeMaintenanceFixture(t, {
    UPDATE_TYPE: 'major',
    DEPENDENCY_NAMES: 'action-name',
    ALLOWED_MAJOR_DEPENDENCIES: 'other-action'
  });
  await controller.maintain({
    github,
    context: makeContext('workflow_run'),
    core: { info() {}, warning() {} }
  });
  assert.equal(fs.existsSync(capture), false);
});

test('npm watchdog does not publish or merge without successful preparation', async t => {
  const { github, calls, capture } = makeMaintenanceFixture(t, {
    PACKAGE_ECOSYSTEM: 'npm'
  });
  const originalFetch = global.fetch;
  let fetchCount = 0;
  global.fetch = async () => {
    fetchCount += 1;
    throw new Error('Unexpected artifact download');
  };
  t.after(() => { global.fetch = originalFetch; });
  await controller.maintain({
    github,
    context: makeContext('schedule'),
    core: { info() {}, warning() {} }
  });
  assert.equal(fetchCount, 0);
  assert.equal(fs.existsSync(capture), false);
  assert.equal(calls.some(([name]) => name === 'actions.getWorkflowRun'), false);
  assert.equal(calls.some(([name, method]) =>
    name === 'paginate' && method === github.rest.actions.listWorkflowRunArtifacts), false);
});

test('verified Dependabot commits are accepted while unrecognized human commits are rejected', async t => {
  const verifiedBot = {
    sha: 'verified-sha',
    author: { login: 'dependabot[bot]' },
    commit: { verification: { verified: true }, message: 'Bump dependency' },
    parents: ['parent']
  };
  await t.test('verified bot commit', async () => {
    const { github } = makeGitHub({ commits: [verifiedBot] });
    await assert.doesNotReject(() =>
      controller.verifyCommits(github, repository, makePr(), appSlug, 'dist'));
  });
  await t.test('unrecognized human commit', async () => {
    const human = {
      ...verifiedBot,
      sha: 'human-sha',
      author: { login: 'contributor' },
      commit: { verification: { verified: true }, message: 'Manual change' }
    };
    const { github } = makeGitHub({ commits: [verifiedBot, human] });
    await assert.rejects(
      controller.verifyCommits(github, repository, makePr(), appSlug, 'dist'),
      /Human or unrecognized commits/
    );
  });
});

test('recognized app-generated commits accept dist-only changes and reject outside paths', async t => {
  const verifiedBot = {
    sha: 'verified-sha',
    author: { login: 'dependabot[bot]' },
    commit: { verification: { verified: true }, message: 'Bump dependency' },
    parents: ['parent']
  };
  const generated = {
    sha: 'generated-sha',
    author: { login: appLogin },
    committer: { login: appLogin },
    commit: { message: 'chore: rebuild dist [dependabot skip]\n\nDependabot-Dist-Run: 501/2' },
    parents: [{ sha: 'verified-sha' }]
  };
  await t.test('dist-only added and renamed files are accepted', async () => {
    const { github, calls } = makeGitHub({
      commits: [verifiedBot, generated],
      files: [
        { filename: 'dist/new.js' },
        { filename: 'dist/renamed.js', previous_filename: 'dist/old.js' }
      ]
    });
    await assert.doesNotReject(() =>
      controller.verifyCommits(github, repository, makePr(), appSlug, 'dist'));
    const lookup = calls.find(([name, method]) =>
      name === 'paginate' && typeof method === 'string');
    assert.equal(lookup[2].ref, 'generated-sha');
  });
  await t.test('file outside dist is rejected', async () => {
    const { github } = makeGitHub({
      commits: [verifiedBot, generated],
      files: [{ filename: 'package.json' }]
    });
    await assert.rejects(
      controller.verifyCommits(github, repository, makePr(), appSlug, 'dist'),
      /changes outside the configured dist directory/
    );
  });
  await t.test('rename from outside dist is rejected', async () => {
    const { github } = makeGitHub({
      commits: [verifiedBot, generated],
      files: [{ filename: 'dist/new.js', previous_filename: 'src/old.js' }]
    });
    await assert.rejects(
      controller.verifyCommits(github, repository, makePr(), appSlug, 'dist'),
      /changes outside the configured dist directory/
    );
  });
});

test('commit provenance rejects unsigned, non-GitHub-signed, and mismatched identities', async t => {
  const bot = {
    sha: 'verified-sha',
    author: { login: 'dependabot[bot]' },
    commit: { verification: { verified: true }, message: 'Bump dependency' },
    parents: ['parent']
  };
  const generated = {
    sha: 'generated-sha',
    author: { login: appLogin },
    commit: { message: 'chore: rebuild dist [dependabot skip]\n\nDependabot-Dist-Run: 501/2' },
    parents: [{ sha: bot.sha }]
  };
  for (const [label, sha, patch] of [
    ['unsigned generated commit', generated.sha, { signature: null }],
    ['human-signed spoofed Dependabot author', bot.sha, { signature: { isValid: true, wasSignedByGitHub: false, signer: { login: 'attacker' } } }],
    ['unverified GitHub signature', generated.sha, { signature: { isValid: false, wasSignedByGitHub: true, signer: { login: 'web-flow' } } }],
    ['wrong signer', generated.sha, { signature: { isValid: true, wasSignedByGitHub: true, signer: { login: 'attacker' } } }],
    ['wrong author', generated.sha, { author: { user: { login: 'attacker' } } }],
    ['wrong commit', generated.sha, { oid: 'other-sha' }]
  ]) {
    await t.test(label, async () => {
      const { github } = makeGitHub({ commits: [bot, generated], files: [{ filename: 'dist/index.js' }] });
      const original = github.graphql;
      github.graphql = async (query, params) => {
        const result = await original(query, params);
        if (params.sha === sha) Object.assign(result.repository.object, patch);
        return result;
      };
      await assert.rejects(
        controller.verifyCommits(github, repository, makePr(), appSlug, 'dist'),
        /does not have trusted/
      );
    });
  }
});

test('unknown mergeability defers reconciliation without writing a comment', async () => {
  const { github, calls } = makeGitHub({ pr: makePr({ mergeable: null }) });
  const warnings = [];
  await controller.reconcile({
    github,
    context: makeContext(),
    core: { warning: message => warnings.push(message), info() {} },
    pr: makePr({ mergeable: null })
  });
  assert.equal(calls.some(([name]) => name === 'issues.createComment'), false);
  assert.equal(calls.some(([name]) => name === 'issues.listComments'), false);
  assert.match(warnings[0], /mergeability is unknown/);
});

test('reconciliation requests rebase after a fresh head check', async () => {
  const { github, calls } = makeGitHub();
  const infos = [];
  await controller.reconcile({
    github,
    context: makeContext(),
    core: { warning() {}, info: message => infos.push(message) },
    pr: makePr()
  });
  const comment = calls.find(([name]) => name === 'issues.createComment')[1];
  assert.match(comment.body, /^@dependabot rebase/);
  assert.match(comment.body, /dependabot-maintenance:rebase:head-sha:base-sha/);
  assert.match(infos[0], /requested @dependabot rebase/);
});

test('confirmed failed rebase requests recreate only after the cooldown', () => {
  const pr = makePr({ mergeable: false });
  const rebase = {
    user: { login: appLogin },
    created_at: '2020-01-01T00:00:00Z',
    body: '@dependabot rebase\n\n<!-- dependabot-maintenance:rebase:head-sha:base-sha -->'
  };
  const failure = {
    user: { login: 'dependabot[bot]' },
    created_at: '2020-01-01T00:01:00Z',
    body: 'Could not rebase this branch due to a conflict.'
  };
  const afterCooldown = Date.parse('2020-01-01T00:20:00Z');
  const decision = controller.commandDecision(pr, [rebase, failure], afterCooldown);
  assert.match(decision.body, /^@dependabot recreate/);
  assert.match(decision.body, /dependabot-maintenance:recreate:head-sha:base-sha/);
});

test('rebase cooldown and duplicate or excessive command retries suppress comments', async t => {
  const pr = makePr();
  const shortlyAfterUpdate = Date.parse(pr.updated_at) + 60_000;
  await t.test('recent PR update waits for automatic rebase', () => {
    const decision = controller.commandDecision(pr, [], shortlyAfterUpdate);
    assert.match(decision.blocked, /time to rebase automatically/);
  });
  await t.test('existing recreate command is not repeated', () => {
    const duplicate = {
      user: { login: appLogin },
      created_at: '2020-01-01T00:00:00Z',
      body: '<!-- dependabot-maintenance:recreate:head-sha:base-sha -->'
    };
    const decision = controller.commandDecision(pr, [duplicate], Date.parse('2021-01-01'));
    assert.match(decision.blocked, /already requested/);
  });
  await t.test('command retry limit requires manual intervention', () => {
    const comments = Array.from({ length: 6 }, (_, index) => ({
      user: { login: appLogin },
      created_at: `2020-01-0${index + 1}T00:00:00Z`,
      body: `<!-- dependabot-maintenance:rebase:older-${index} -->`
    }));
    const decision = controller.commandDecision(pr, comments, Date.parse('2021-01-01'));
    assert.match(decision.blocked, /retry limit reached/);
  });
});

test('bundle changes replace dist while preserving hidden and binary file contents', t => {
  const fixture = makeGitFixture(t, {
    'README.md': 'outside dist',
    'dist/obsolete.js': 'remove me',
    'dist/keep.js': 'old keep'
  });
  const marker = path.join(fixture.root, 'ran-marker');
  const packageJson = JSON.stringify({
    scripts: {
      preinstall: `node -e 'require("node:fs").writeFileSync("${marker}", "ran")'`
    }
  });
  fs.writeFileSync(path.join(fixture.work, 'package.json'), packageJson);
  git(fixture.work, ['add', 'package.json']);
  git(fixture.work, ['commit', '-m', 'Add package scripts fixture']);
  git(fixture.work, ['push', 'origin', 'dependabot/npm/demo']);
  fixture.head = git(fixture.work, ['rev-parse', 'HEAD']);
  const hiddenBytes = Buffer.from([0x00, 0x7f, 0x80, 0xff, 0x0a]);
  const result = controller.bundleChanges(bundleOptions(fixture, {
    'keep.js': Buffer.from('new keep'),
    '.hidden-map': Buffer.from('# hidden map'),
    'opaque.bin': hiddenBytes
  }));
  assert.deepEqual(result.additions, [
    { path: 'dist/keep.js', contents: Buffer.from('new keep').toString('base64') },
    { path: 'dist/.hidden-map', contents: Buffer.from('# hidden map').toString('base64') },
    { path: 'dist/opaque.bin', contents: hiddenBytes.toString('base64') }
  ]);
  assert.deepEqual(result.deletions, [{ path: 'dist/obsolete.js' }]);
  assert.equal(fs.existsSync(path.join(fixture.root, 'ran-marker')), false);
});

test('unchanged bundle produces no file changes', t => {
  const fixture = makeGitFixture(t, { 'dist/current.js': 'same bytes' });
  const result = controller.bundleChanges(bundleOptions(fixture, {
    'current.js': Buffer.from('same bytes')
  }));
  assert.deepEqual(result, { additions: [], deletions: [] });
});

test('bundle changes reject unsupported executable dist files', t => {
  const fixture = makeGitFixture(t, { 'dist/current.js': 'old' });
  git(fixture.work, ['update-index', '--chmod=+x', 'dist/current.js']);
  git(fixture.work, ['commit', '-m', 'Executable dist']);
  git(fixture.work, ['push', 'origin', 'dependabot/npm/demo']);
  fixture.head = git(fixture.work, ['rev-parse', 'HEAD']);
  assert.throws(() => controller.bundleChanges(bundleOptions(fixture, {
    'current.js': Buffer.from('new bundle')
  })), /unsupported file type or mode/);
});

test('publish discards a prepared bundle when the live PR head has changed', async t => {
  const fixture = makeGitFixture(t, { 'dist/old.js': 'old', 'package.json': '{"scripts":{"build":"false"}}' });
  const previousEnvironment = {};
  const keys = {
    PR_NUMBER: '17',
    APP_SLUG: appSlug,
    GH_TOKEN: 'offline-token',
    DIST_DIRECTORY: 'dist',
    GITHUB_API_URL: 'https://api.example.invalid',
    GITHUB_SERVER_URL: `file://${path.join(fixture.root, 'host')}`
  };
  for (const [key, value] of Object.entries(keys)) {
    previousEnvironment[key] = process.env[key];
    process.env[key] = value;
  }
  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const zip = makeStoredZip('new.js', 'bundle output');
  const pr = makePr({ head: { ...makePr().head, sha: fixture.head } });
  const run = makeWorkflowRun({ head_sha: fixture.head });
  const fetchCalls = [];
  global.fetch = async (url, options) => {
    fetchCalls.push([String(url), options]);
    if (String(url).startsWith(keys.GITHUB_API_URL)) {
      return {
        status: 302,
        headers: { get: name => name.toLowerCase() === 'location' ? 'https://artifact.example.invalid/archive' : null }
      };
    }
    return { ok: true, status: 200, body: Readable.from([zip]) };
  };

  const calls = [];
  const github = {
    rest: {
      actions: {
        listWorkflowRunArtifacts: async params => {
          calls.push(['artifacts', params]);
          return { data: [{
            id: 900,
            name: `dependabot-dist-${fixture.head}-2`,
            expired: false,
            size_in_bytes: zip.length
          }] };
        }
      },
      users: {
        getByUsername: async params => {
          calls.push(['user', params]);
          return { data: { id: 1234 } };
        }
      },
      pulls: {
        get: async params => {
          calls.push(['pull', params]);
          return { data: makePr({
            state: 'open',
            head: { ...makePr().head, sha: 'new-live-head' }
          }) };
        }
      }
    },
    paginate: async (method, params) => method === github.rest.actions.listWorkflowRunArtifacts
      ? github.rest.actions.listWorkflowRunArtifacts(params).then(result => result.data)
      : []
  };
  const logs = [];
  const result = await controller.publish({
    github,
    context: makeContext(),
    core: { info: message => logs.push(message) },
    pr,
    run
  });
  assert.equal(result, null);
  assert.equal(calls.filter(([kind]) => kind === 'pull').length, 1);
  assert.match(logs[0], /discarding stale result/);
  assert.equal(
    git(fixture.remote, ['rev-parse', 'refs/heads/dependabot/npm/demo']),
    fixture.head
  );
  assert.equal(fetchCalls.length, 2);
  assert.equal(fetchCalls[0][1].headers.Authorization, 'Bearer offline-token');
  assert.equal(fetchCalls[1][1].headers, undefined);
});

test('publication uses one exact-head GitHub mutation and verifies its commit', async t => {
  for (const scenario of ['success', 'stale head', 'untrusted signature']) {
    await t.test(scenario, async t => {
      const fixture = makeGitFixture(t, { 'dist/old.js': 'old', 'README.md': 'outside' });
      const keys = {
        PR_NUMBER: '17',
        APP_SLUG: appSlug,
        GH_TOKEN: 'offline-token',
        DIST_DIRECTORY: 'dist',
        GITHUB_API_URL: 'https://api.example.invalid',
        GITHUB_SERVER_URL: `file://${path.join(fixture.root, 'host')}`
      };
      const previous = {};
      for (const [key, value] of Object.entries(keys)) {
        previous[key] = process.env[key];
        process.env[key] = value;
      }
      const originalFetch = global.fetch;
      t.after(() => {
        global.fetch = originalFetch;
        for (const [key, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      });
      const zip = makeStoredZip('new.js', 'bundle output');
      global.fetch = async url => String(url).startsWith(keys.GITHUB_API_URL)
        ? { status: 302, headers: { get: () => 'https://artifact.example.invalid/archive' } }
        : { ok: true, status: 200, body: Readable.from([zip]) };
      const pr = makePr({ head: { ...makePr().head, sha: fixture.head } });
      const run = makeWorkflowRun({ head_sha: fixture.head });
      const requests = [];
      const github = {
        rest: {
          actions: { listWorkflowRunArtifacts: async () => ({}) },
          pulls: { get: async () => ({ data: pr }) }
        },
        paginate: async () => [{
          id: 900,
          name: `dependabot-dist-${fixture.head}-2`,
          expired: false,
          size_in_bytes: zip.length
        }],
        graphql: async (query, params) => {
          requests.push(params);
          if (params.input) {
            if (scenario === 'stale head') throw new Error('Expected head does not match');
            return { createCommitOnBranch: { commit: { oid: 'published-sha' } } };
          }
          return {
            repository: {
              object: {
                oid: 'published-sha',
                author: { user: { login: appLogin } },
                signature: {
                  isValid: scenario !== 'untrusted signature',
                  wasSignedByGitHub: true,
                  signer: { login: 'web-flow' }
                }
              }
            }
          };
        }
      };
      const action = () => controller.publish({
        github, context: makeContext(), core: { info() {} }, pr, run
      });
      if (scenario === 'success') assert.equal(await action(), 'published-sha');
      else await assert.rejects(action, scenario === 'stale head' ? /Expected head/ : /trusted/);
      assert.deepEqual(requests[0].input, {
        branch: { repositoryNameWithOwner: 'octo/sample', branchName: 'dependabot/npm/demo' },
        expectedHeadOid: fixture.head,
        message: {
          headline: 'chore: rebuild dist [dependabot skip]',
          body: 'Dependabot-Dist-Run: 501/2\n\nCo-authored-by: Copilot App <223556219+Copilot@users.noreply.github.com>'
        },
        fileChanges: {
          additions: [{ path: 'dist/new.js', contents: Buffer.from('bundle output').toString('base64') }],
          deletions: [{ path: 'dist/old.js' }]
        }
      });
      assert.equal(requests.length, scenario === 'stale head' ? 1 : 2);
    });
  }
});

test('publish rejects duplicate current bundle artifacts before fetching bytes', async t => {
  const previousEnvironment = {
    PR_NUMBER: process.env.PR_NUMBER,
    GITHUB_API_URL: process.env.GITHUB_API_URL
  };
  process.env.PR_NUMBER = '17';
  process.env.GITHUB_API_URL = 'https://api.example.invalid';
  const originalFetch = global.fetch;
  let fetchCount = 0;
  global.fetch = async () => {
    fetchCount += 1;
    throw new Error('unexpected network fetch');
  };
  t.after(() => {
    global.fetch = originalFetch;
    for (const [key, value] of Object.entries(previousEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const github = {
    rest: {
      actions: {
        listWorkflowRunArtifacts: async () => ({
          data: [1, 2].map(id => ({
            id,
            name: 'dependabot-dist-head-sha-2',
            expired: false,
            size_in_bytes: 10
          }))
        })
      }
    },
    paginate: async () => [1, 2].map(id => ({
      id,
      name: 'dependabot-dist-head-sha-2',
      expired: false,
      size_in_bytes: 10
    }))
  };
  await assert.rejects(controller.publish({
    github,
    context: makeContext(),
    core: { info() {} },
    pr: makePr(),
    run: makeWorkflowRun()
  }), /Expected exactly one current/);
  assert.equal(fetchCount, 0);
});
