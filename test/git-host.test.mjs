import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { loadBackground } from './helpers/background-harness.mjs';
import { startMockOpencode } from './helpers/mock-opencode.mjs';

const host = createRequire(import.meta.url)('../native-host/host.js');

function gitExec(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_TERMINAL_PROMPT: '0',
      LC_ALL: 'C'
    }
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('입력 검증: 해시·ref·경로 인젝션 차단', () => {
  assert.equal(host.isValidGitHash('a1b2c3d'), true);
  assert.equal(host.isValidGitHash('0123456789abcdef0123456789abcdef01234567'), true);
  assert.equal(host.isValidGitHash('--exec=evil'), false);
  assert.equal(host.isValidGitHash('abc'), false);
  assert.equal(host.isValidGitHash('abc1234; rm -rf /'), false);

  assert.equal(host.isSafeGitRef('main'), true);
  assert.equal(host.isSafeGitRef('feat/git-history'), true);
  assert.equal(host.isSafeGitRef('--all'), false);
  assert.equal(host.isSafeGitRef('a..b'), false);
  assert.equal(host.isSafeGitRef('main;id'), true); // argv 전달이므로 세미콜론은 셸 해석 안 됨
  assert.equal(host.isSafeGitRef('bad ref'), false);

  assert.equal(host.isSafeGitPath('src/app.js'), true);
  assert.equal(host.isSafeGitPath(''), false);
  assert.equal(host.isSafeGitPath('a\0b'), false);
});

test('buildGitSpawnSpec: Windows에서 WSL/Windows 런타임별 argv·env를 올바르게 구성한다', () => {
  const wslSpec = host.buildGitSpawnSpec('/home/user/repo', ['status'], 'wsl', 'win32');
  assert.equal(wslSpec.command, 'wsl.exe');
  assert.equal(wslSpec.useWsl, true);
  assert.deepEqual(wslSpec.args, ['--exec', 'env', 'GIT_TERMINAL_PROMPT=0', 'LC_ALL=C', 'git', '-C', '/home/user/repo', 'status']);

  const winSpec = host.buildGitSpawnSpec('C:\\repo', ['status'], 'windows', 'win32');
  assert.equal(winSpec.useWsl, false);
  assert.deepEqual(winSpec.args, ['-C', 'C:\\repo', 'status']);
  assert.equal(winSpec.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(winSpec.env.LC_ALL, 'C');
});

test('classifyGitError: safe.directory 힌트·ENOENT·비Git 오류를 구분한다', () => {
  const sd = host.classifyGitError(
    "fatal: detected dubious ownership in repository at '/work/x'\nTo add an exception for this directory, call:\n\tgit config --global --add safe.directory /work/x\n",
    '',
    null
  );
  assert.equal(sd.errorCode, 'safe-directory');
  assert.equal(sd.safeDirectoryHint, 'git config --global --add safe.directory /work/x');

  assert.equal(host.classifyGitError('fatal: not a git repository', '', null).errorCode, 'not-git');
  assert.equal(host.classifyGitError('', '', 'ENOENT').errorCode, 'git-not-found');
  assert.equal(host.classifyGitError("fatal: your current branch 'main' does not have any commits yet", '', null).errorCode, 'empty-repo');
});

test('parseGitRefs & truncateDiffOutput: ref 분류(full/short) 및 바이너리/크기 제한', () => {
  const fullRefs = host.parseGitRefs('HEAD -> refs/heads/main, tag: refs/tags/v1.0.0, refs/remotes/origin/main, refs/heads/feat/a');
  assert.deepEqual(fullRefs, [
    { type: 'branch', name: 'main', current: true },
    { type: 'tag', name: 'v1.0.0', current: false },
    { type: 'remote', name: 'origin/main', current: false },
    { type: 'branch', name: 'feat/a', current: false },
  ]);

  const shortRefs = host.parseGitRefs('HEAD -> main, tag: v1.0.0, origin/main, feat/a');
  assert.deepEqual(shortRefs, fullRefs);

  assert.equal(host.truncateDiffOutput(Buffer.from([65, 0, 66])).binary, true);
  assert.equal(host.truncateDiffOutput('Binary files a/img.png and b/img.png differ\n').binary, true);

  const manyLines = Array.from({ length: 20 }, (_, i) => `+line ${i}`).join('\n');
  const capped = host.truncateDiffOutput(manyLines, 10000, 5);
  assert.equal(capped.truncated, true);
  assert.equal(capped.diff.split('\n').length, 5);
});

test('실제 Git 저장소 E2E: gitCheck / gitStatus / gitLog / gitCommitDetail / gitDiff', (t) => {
  const nonGitDir = makeTempDir('opencode-nongit-');
  const emptyRepoDir = makeTempDir('opencode-emptygit-');
  const repoDir = makeTempDir('opencode-git-');
  t.after(() => {
    fs.rmSync(nonGitDir, { recursive: true, force: true });
    fs.rmSync(emptyRepoDir, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  });

  // 1. 비-Git 폴더
  const nonRes = host.gitCheck(nonGitDir, 'wsl');
  assert.equal(nonRes.status, 'success');
  assert.equal(nonRes.isGit, false);

  // 2. 커밋 없는 빈 Git 저장소
  gitExec(emptyRepoDir, ['init', '-b', 'main']);
  const emptyCheck = host.gitCheck(emptyRepoDir, 'wsl');
  assert.equal(emptyCheck.isGit, true);
  assert.equal(emptyCheck.branch, 'main');
  const emptyLog = host.gitLog(emptyRepoDir, 'wsl', { includeBranches: true });
  assert.equal(emptyLog.status, 'success');
  assert.equal(emptyLog.isEmpty, true);
  assert.deepEqual(emptyLog.commits, []);

  // 3. 실제 커밋·브랜치·머지·변경사항·리네임이 있는 저장소
  gitExec(repoDir, ['init', '-b', 'main']);
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'line1\nline2\n');
  gitExec(repoDir, ['add', 'hello.txt']);
  gitExec(repoDir, ['commit', '-m', 'feat: initial commit\n\nBody details here.']);

  gitExec(repoDir, ['checkout', '-b', 'feature/ui']);
  fs.writeFileSync(path.join(repoDir, 'ui.txt'), 'button\n');
  gitExec(repoDir, ['add', 'ui.txt']);
  gitExec(repoDir, ['commit', '-m', 'feat: add ui button']);

  gitExec(repoDir, ['checkout', 'main']);
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'line1\nline2-updated\nline3\n');
  gitExec(repoDir, ['add', 'hello.txt']);
  gitExec(repoDir, ['commit', '-m', 'fix: update hello text']);
  gitExec(repoDir, ['merge', '--no-ff', 'feature/ui', '-m', 'merge: feature/ui into main']);

  // 워킹 트리 상태 만들기: staged + unstaged + untracked
  fs.writeFileSync(path.join(repoDir, 'staged.txt'), 'staged content\n');
  gitExec(repoDir, ['add', 'staged.txt']);
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'line1\nline2-dirty\nline3\n');
  fs.writeFileSync(path.join(repoDir, 'untracked.txt'), 'brand new\n');

  const check = host.gitCheck(repoDir, 'wsl');
  assert.equal(check.isGit, true);
  assert.equal(check.branch, 'main');
  assert.equal(check.detached, false);

  const st = host.gitStatus(repoDir, 'wsl');
  assert.equal(st.status, 'success');
  assert.equal(st.branch, 'main');
  assert.ok(st.staged.some((f) => f.path === 'staged.txt' && f.status === 'A'));
  assert.ok(st.unstaged.some((f) => f.path === 'hello.txt' && f.status === 'M'));
  assert.ok(st.untracked.some((f) => f.path === 'untracked.txt' && f.status === '?'));

  // 로그 & 페이지네이션 & 브랜치 목록
  const logPage1 = host.gitLog(repoDir, 'wsl', { limit: 2, skip: 0, includeBranches: true });
  assert.equal(logPage1.status, 'success');
  assert.equal(logPage1.commits.length, 2);
  assert.equal(logPage1.hasMore, true);
  assert.ok(logPage1.branches.some((b) => b.name === 'main' && b.current));
  assert.ok(logPage1.branches.some((b) => b.name === 'feature/ui'));

  // 검색 (메시지 + 해시)
  const searchMsg = host.gitLog(repoDir, 'wsl', { query: 'ui button' });
  assert.equal(searchMsg.commits.length, 1);
  assert.equal(searchMsg.commits[0].subject, 'feat: add ui button');

  const targetHash = searchMsg.commits[0].shortHash;
  const searchHash = host.gitLog(repoDir, 'wsl', { query: targetHash });
  assert.equal(searchHash.commits.length, 1);
  assert.equal(searchHash.commits[0].shortHash, targetHash);

  // 해시 중간 글자 부분 일치 (대소문자 무시) + 메시지 검색과 병합·중복 제거
  const fullHash = searchHash.commits[0].hash;
  const mid = fullHash.slice(10, 16);
  const midRes = host.gitLog(repoDir, 'wsl', { query: mid.toUpperCase() });
  assert.ok(midRes.commits.some((c) => c.hash === fullHash), '해시 중간 글자로 찾아야 한다');
  assert.equal(new Set(midRes.commits.map((c) => c.hash)).size, midRes.commits.length);
  // 기록 순서 유지
  const allOrder = host.gitLog(repoDir, 'wsl', { limit: 20 }).commits.map((c) => c.hash);
  const midIdx = midRes.commits.map((c) => allOrder.indexOf(c.hash));
  assert.deepEqual(midIdx, [...midIdx].sort((a, b) => a - b));
  // 비16진수 검색어(zzzz-not-hex)는 해시 경로를 타지 않고 0건이다
  const noHexRes = host.gitLog(repoDir, 'wsl', { query: 'zzzz-not-hex' });
  assert.equal(noHexRes.commits.length, 0);
  const shortRes = host.gitLog(repoDir, 'wsl', { query: fullHash.slice(0, 3) });
  assert.ok(!shortRes.commits.some((c) => c.hash === fullHash && !c.subject.includes(fullHash.slice(0, 3))), '3자 이하는 해시 검색을 하지 않는다');

  // 커밋 상세 (루트 커밋 포함)
  const fullLog = host.gitLog(repoDir, 'wsl', { limit: 20 });
  const initCommit = fullLog.commits[fullLog.commits.length - 1];
  const detail = host.gitCommitDetail(repoDir, 'wsl', initCommit.hash);
  assert.equal(detail.status, 'success');
  assert.equal(detail.commit.subject, 'feat: initial commit');
  assert.equal(detail.commit.body, 'Body details here.');
  assert.equal(detail.files.length, 1);
  assert.equal(detail.files[0].path, 'hello.txt');
  assert.equal(detail.files[0].status, 'A');
  assert.equal(detail.files[0].additions, 2);

  // 잘못된 해시 거절
  const badDetail = host.gitCommitDetail(repoDir, 'wsl', '--evil');
  assert.equal(badDetail.status, 'error');
  assert.equal(badDetail.errorCode, 'invalid-hash');

  // Diff: commit / staged / unstaged / untracked
  const commitDiff = host.gitDiff(repoDir, 'wsl', { mode: 'commit', hash: initCommit.hash, filePath: 'hello.txt' });
  assert.equal(commitDiff.status, 'success');
  assert.ok(commitDiff.diff.includes('+line1'));

  const stagedDiff = host.gitDiff(repoDir, 'wsl', { mode: 'staged', filePath: 'staged.txt' });
  assert.equal(stagedDiff.status, 'success');
  assert.ok(stagedDiff.diff.includes('+staged content'));

  const unstagedDiff = host.gitDiff(repoDir, 'wsl', { mode: 'unstaged', filePath: 'hello.txt' });
  assert.equal(unstagedDiff.status, 'success');
  assert.ok(unstagedDiff.diff.includes('-line2-updated'));
  assert.ok(unstagedDiff.diff.includes('+line2-dirty'));

  const untrackedDiff = host.gitDiff(repoDir, 'wsl', { mode: 'untracked', filePath: 'untracked.txt' });
  assert.equal(untrackedDiff.status, 'success');
  assert.ok(untrackedDiff.diff.includes('+brand new'));
});

test('background.js git 핸들러: 세션 폴더·런타임 전달', async (t) => {
  const server = await startMockOpencode();
  const nativeCalls = [];
  const bg = await loadBackground({
    port: server.port,
    local: { serverCwd: '/home/fanta/workspace', workingDirectory: '/home/fanta/workspace' },
    session: { sessionDirectories: [['ses_git1', '/home/fanta/repo-a']] },
    nativeMessage: async (msg) => {
      nativeCalls.push(msg);
      if (msg.action === 'git-check') {
        return { status: 'success', isGit: true, root: '/home/fanta/repo-a', branch: 'main', detached: false };
      }
      if (msg.action === 'git-log') {
        return { status: 'success', commits: [{ hash: '1234567890abcdef', shortHash: '1234567', subject: 'init' }], hasMore: false, isEmpty: false };
      }
      if (msg.action === 'git-commit-detail') {
        return { status: 'success', commit: { hash: msg.hash, shortHash: msg.hash.slice(0, 7), subject: 'init' }, files: [] };
      }
      if (msg.action === 'git-diff') {
        return { status: 'success', diff: '+hello\n', binary: false, truncated: false };
      }
      return { status: 'error', error: 'Unknown action' };
    }
  });
  t.after(async () => {
    bg.cleanup();
    await server.close();
  });

  const checkRes = await bg.send({ action: 'git-check', sessionId: 'ses_git1' });
  assert.equal(checkRes.isGit, true);
  assert.equal(checkRes.branch, 'main');
  assert.equal(checkRes.directory, '/home/fanta/repo-a');
  assert.equal(nativeCalls[0].directory, '/home/fanta/repo-a');
  assert.equal(nativeCalls[0].runtime, 'wsl');

  const logRes = await bg.send({ action: 'git-log', sessionId: 'ses_git1', limit: 25, all: true, query: 'init' });
  assert.equal(logRes.status, 'success');
  assert.equal(logRes.commits.length, 1);
  assert.equal(nativeCalls[1].all, true);
  assert.equal(nativeCalls[1].query, 'init');

  const detailRes = await bg.send({ action: 'git-commit-detail', sessionId: 'ses_git1', hash: '1234567890abcdef' });
  assert.equal(detailRes.status, 'success');
  assert.equal(detailRes.commit.shortHash, '1234567');

  const diffRes = await bg.send({ action: 'git-diff', sessionId: 'ses_git1', mode: 'unstaged', filePath: 'a.txt' });
  assert.equal(diffRes.status, 'success');
  assert.equal(diffRes.diff, '+hello\n');
});

test('background.js git 핸들러: 구버전 host(Unknown action) 우아한 폴백 및 Windows 런타임 판별', async (t) => {
  const server = await startMockOpencode();
  let seenRuntime = null;
  const bgOld = await loadBackground({
    port: server.port,
    local: { serverCwd: 'C:\\repo', workingDirectory: 'C:\\repo' },
    nativeMessage: async (msg) => {
      seenRuntime = msg.runtime;
      return { status: 'error', error: 'Unknown action' };
    }
  });
  t.after(async () => {
    bgOld.cleanup();
    await server.close();
  });

  const oldCheck = await bgOld.send({ action: 'git-check' });
  assert.equal(seenRuntime, 'windows');
  assert.equal(oldCheck.isGit, false);
  assert.equal(oldCheck.unsupported, true);
});

test('해시 검색 경계: 3자/4자/40자/41자·비16진수, 메시지 검색 페이지네이션', (t) => {
  const repoDir = makeTempDir('opencode-hashedge-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));

  gitExec(repoDir, ['init', '-b', 'main']);
  const commitFile = (name, msg) => {
    fs.writeFileSync(path.join(repoDir, name), `${msg}\n`);
    gitExec(repoDir, ['add', name]);
    gitExec(repoDir, ['commit', '-m', msg]);
  };
  commitFile('a.txt', 'cafe one');
  commitFile('b.txt', 'cafe two');
  commitFile('c.txt', 'plain message');

  const all = host.gitLog(repoDir, 'wsl', { limit: 20 });
  const target = all.commits.find((c) => c.subject === 'plain message');
  assert.ok(target, '대상 커밋이 있어야 한다');
  const hash = target.hash;

  // 4자 16진수 부분 일치 → 해당 커밋이 잡힌다 (경계: 최소 길이)
  const four = host.gitLog(repoDir, 'wsl', { query: hash.slice(12, 16) });
  assert.ok(four.commits.some((c) => c.hash === hash), '4자 해시 부분 일치');

  // 40자 전체 해시 → 정확히 그 커밋 1개
  const full = host.gitLog(repoDir, 'wsl', { query: hash });
  assert.equal(full.commits.length, 1);
  assert.equal(full.commits[0].hash, hash);

  // 41자는 유효한 해시가 아니므로 해시 경로를 타지 않고, 메시지에도 없으니 0건
  const tooLong = host.gitLog(repoDir, 'wsl', { query: hash + 'a' });
  assert.equal(tooLong.status, 'success');
  assert.equal(tooLong.commits.length, 0);

  // 3자 16진수는 해시 부분 일치 대상이 아니다(메시지 검색만).
  // 대상 커밋 메시지에 그 3자가 없을 때만 검사한다.
  const tri = hash.slice(5, 8);
  if (!target.subject.toLowerCase().includes(tri)) {
    const triRes = host.gitLog(repoDir, 'wsl', { query: tri });
    assert.ok(!triRes.commits.some((c) => c.hash === hash), '3자는 해시 부분 일치를 하지 않는다');
  }

  // 비16진수 4자(zzzz)는 메시지·해시 어디에도 없으므로 0건
  const nonHex = host.gitLog(repoDir, 'wsl', { query: 'zzzz' });
  assert.equal(nonHex.commits.length, 0);

  // 병합 경로의 페이지네이션: 'cafe'(4자 16진수)는 메시지 2건 → limit 1이면 hasMore
  const p1 = host.gitLog(repoDir, 'wsl', { query: 'cafe', limit: 1, skip: 0 });
  assert.equal(p1.commits.length, 1);
  assert.equal(p1.hasMore, true);
  const p2 = host.gitLog(repoDir, 'wsl', { query: 'cafe', limit: 1, skip: 1 });
  assert.equal(p2.commits.length, 1);
  assert.equal(p2.hasMore, false);
  assert.notEqual(p1.commits[0].hash, p2.commits[0].hash);
});

test('해시 병합 검색: 스캔 한도 밖 메시지 일치도 포함하고 기록 순서를 유지한다', (t) => {
  const dir = makeTempDir('opencode-git-scan-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  gitExec(dir, ['init', '-b', 'main']);
  for (let i = 1; i <= 6; i++) {
    fs.writeFileSync(path.join(dir, 'f.txt'), `v${i}\n`);
    gitExec(dir, ['add', 'f.txt']);
    gitExec(dir, ['commit', '-m', i % 2 === 0 ? `plain ${i}` : `fix: cafe ${i}`]);
  }
  const allOrder = host.gitLog(dir, 'wsl', { limit: 20 }).commits.map((c) => c.subject);
  const expected = allOrder.filter((s) => s.includes('cafe'));
  assert.equal(expected.length, 3);

  // 스캔 한도(2)는 최신 2개만 덮는다. 나머지 메시지 일치도 빠지면 안 된다.
  const res = host.gitLog(dir, 'wsl', { query: 'cafe', limit: 20, hashScanMax: 2 });
  assert.deepEqual(res.commits.map((c) => c.subject), expected);
  assert.equal(res.hasMore, false);

  // 페이지네이션도 합친 목록 기준
  const p1 = host.gitLog(dir, 'wsl', { query: 'cafe', limit: 2, hashScanMax: 2 });
  assert.equal(p1.hasMore, true);
  const p2 = host.gitLog(dir, 'wsl', { query: 'cafe', limit: 2, skip: 2, hashScanMax: 2 });
  assert.deepEqual([...p1.commits, ...p2.commits].map((c) => c.subject), expected);
  assert.equal(p2.hasMore, false);
});
