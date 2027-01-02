const { spawn, execSync, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

let opencodeProcess = null;
let currentPort = 4096;
let isWSL = false;

// ============================================
// 파일 로거 (로테이션: 500KB × 3파일 = 최대 1.5MB)
// ============================================

const LOG_DIR = path.join(
  process.env.LOCALAPPDATA || process.env.APPDATA || os.homedir(),
  'OpenCodeChrome', 'logs'
);
const LOG_FILE = path.join(LOG_DIR, 'native-host.log');
const MAX_LOG_SIZE = 500 * 1024;
const MAX_LOG_BACKUPS = 2;

function ensureLogDir() {
  try {
    if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });
  } catch {}
}

function rotateIfNeeded() {
  try {
    if (!fs.existsSync(LOG_FILE)) return;
    if (fs.statSync(LOG_FILE).size < MAX_LOG_SIZE) return;
    for (let i = MAX_LOG_BACKUPS; i >= 1; i--) {
      const from = `${LOG_FILE}.${i}`;
      if (i === MAX_LOG_BACKUPS) {
        if (fs.existsSync(from)) fs.unlinkSync(from);
      } else {
        if (fs.existsSync(from)) fs.renameSync(from, `${LOG_FILE}.${i + 1}`);
      }
    }
    fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch {}
}

function fileLog(level, message) {
  try {
    ensureLogDir();
    rotateIfNeeded();
    const line = `${new Date().toISOString()} [${level.padEnd(5)}] ${message}\n`;
    fs.appendFileSync(LOG_FILE, line, 'utf8');
  } catch {}
  process.stderr.write(`[NativeHost][${level}] ${message}\n`);
}

// ============================================
// 서버 상태 확인
// ============================================

async function checkOpenCodeServer(port) {
  try {
    const http = require('http');
    return new Promise((resolve) => {
      // 401도 "살아 있음"이다: 확장이 비밀번호를 걸고 띄운 서버(OPENCODE_SERVER_PASSWORD)는 인증 없는 요청에 401을 준다.
      // 200만 보면 포트가 비었다고 보고 같은 포트에 서버를 또 띄우거나 종료 확인을 잘못한다.
      // (opencode 2.x는 이 경로에 웹 UI HTML을 200으로 준다.)
      const req = http.get(`http://127.0.0.1:${port}/global/health`, (res) => {
        res.resume();
        resolve(res.statusCode === 200 || res.statusCode === 401);
      });
      req.on('error', () => resolve(false));
      req.setTimeout(2000, () => { req.destroy(); resolve(false); });
    });
  } catch {
    return false;
  }
}

async function findAvailablePort(startPort = 4096) {
  for (let port = startPort; port < startPort + 10; port++) {
    const available = await checkOpenCodeServer(port);
    if (!available) return port;
  }
  return null;
}

// ============================================
// opencode 경로 탐색 (preferredRuntime 순서, 못 찾으면 반대편 fallback)
// ============================================

// Windows 탐색도 WSL처럼 여러 전략을 쓴다. host는 Chrome이 실행될 때의 환경을 물려받으므로
// process.env.PATH는 Chrome을 띄운 뒤 설치한 opencode(npm -g, scoop 등)를 모른다.
// WSL의 `bash -ilc`가 새 로그인 환경을 읽는 것처럼, 레지스트리의 현재 PATH를 다시 읽고
// 흔한 설치 폴더도 직접 확인한다.

/** PATH 문자열들을 ';'로 합친다(빈 항목·대소문자만 다른 중복 제거, 앞쪽 우선). */
function mergeWindowsPath(...parts) {
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    for (const raw of String(part || '').split(';')) {
      const dir = raw.trim();
      const key = dir.replace(/\\+$/, '').toLowerCase();
      if (!dir || seen.has(key)) continue;
      seen.add(key);
      out.push(dir);
    }
  }
  return out.join(';');
}

/** PowerShell이 출력한 Machine/User PATH 두 줄을 하나의 PATH로 합친다. */
function parseRegistryPathOutput(stdout) {
  return mergeWindowsPath(...String(stdout || '').split(/\r?\n/));
}

/** opencode가 흔히 설치되는 Windows 폴더(존재 여부는 which가 확인한다). */
function windowsKnownOpenCodeDirs(env) {
  const home = env.USERPROFILE;
  const dirs = [
    env.APPDATA && path.win32.join(env.APPDATA, 'npm'),               // npm i -g
    home && path.win32.join(home, '.opencode', 'bin'),                 // 공식 설치 스크립트
    home && path.win32.join(home, '.bun', 'bin'),                      // bun i -g
    env.SCOOP ? path.win32.join(env.SCOOP, 'shims') : home && path.win32.join(home, 'scoop', 'shims'),
    env.PNPM_HOME || (env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'pnpm')),
    env.NVM_SYMLINK,                                                   // nvm-windows의 활성 node 폴더
    env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'),
    path.win32.join(env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData', 'chocolatey', 'bin'),
  ];
  return dirs.filter(Boolean);
}

/** env 복사본의 PATH를 바꾼다. Windows는 대소문자를 구분하지 않으므로 Path/PATH 키를 모두 지우고 하나만 둔다. */
function withWindowsPath(env, pathValue) {
  const out = { ...env };
  for (const k of Object.keys(out)) {
    if (k.toUpperCase() === 'PATH') delete out[k];
  }
  out.Path = pathValue;
  return out;
}

/**
 * WSL PATH 정리: 실행 파일 폴더를 맨 앞에 두고, 인자 전달에서 깨질 수 있는 항목(공백·따옴표·`$` 등이
 * 든 경로, 주로 /mnt/c/Program Files/... 같은 Windows interop 경로)과 중복을 뺀다.
 */
function buildWslPath(opencodePath, pathEnv) {
  const dir = path.posix.dirname(opencodePath);
  const out = [];
  for (const entry of [dir, ...String(pathEnv || '').split(':')]) {
    if (!/^\/[^\s"'`$\\;&|<>()]*$/.test(entry)) continue;
    if (!out.includes(entry)) out.push(entry);
  }
  return out.join(':');
}

/**
 * WSL에서 opencode를 실행할 wsl.exe 인자. 탐색 셸의 PATH가 있으면(nvm·로그인 셸로 찾음)
 * `--exec env PATH=... <경로>`로 셸 없이 그 PATH를 준다(Windows 쪽 withWindowsPath와 같은 역할).
 */
function wslSpawnArgs(found, port) {
  const serve = [found.path, 'serve', '--port', String(port)];
  if (!found.pathEnv) return serve;
  return ['--exec', 'env', `PATH=${buildWslPath(found.path, found.pathEnv)}`, ...serve];
}

/** 서버가 뜨기 전에 프로세스가 끝났을 때의 오류 문구(stderr 마지막 줄을 붙여 원인이 보이게). */
function earlyExitMessage(code, signal, outputTail) {
  const last = String(outputTail || '').split('\n').map(l => l.trim()).filter(Boolean).pop() || '';
  const status = code !== null && code !== undefined ? `code=${code}` : `signal=${signal}`;
  return `opencode 프로세스가 시작 중에 종료됨 (${status})${last ? `: ${last.substring(0, 200)}` : ''}`;
}

/**
 * Windows에서 opencode를 실행할 spawn 인자. .cmd/.bat은 셸이 필요하고(최신 Node는 셸 없이
 * 띄우면 EINVAL), shell:true는 `cmd /d /s /c "<명령> <인자>"`로 이어 붙이기만 하므로
 * 경로에 공백이 있으면(C:\Users\홍 길동\...) 깨진다. 그래서 경로를 따옴표로 감싼다.
 */
function windowsSpawnCommand(filePath) {
  const isCmd = /\.(cmd|bat)$/i.test(filePath);
  return { command: isCmd ? `"${filePath}"` : filePath, shell: isCmd };
}

/** 레지스트리의 현재 Machine + User PATH(환경변수 확장 포함). 실패하면 ''. */
function readRegistryPath() {
  const ps = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " +
    "[Environment]::GetEnvironmentVariable('Path','Machine'); " +
    "[Environment]::GetEnvironmentVariable('Path','User')";
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 10000 });
  if (r.error) throw r.error;
  return parseRegistryPathOutput(r.stdout);
}

function findWindowsOpenCode(diagnostic) {
  diagnostic.windowsPath.checked = true;
  diagnostic.windowsPath.strategies = [];
  const which = require('which');
  const inheritedPath = process.env.PATH || process.env.Path || '';
  const errors = [];

  // 찾은 폴더를 앞에 두고 최신 PATH를 합친다. npm의 opencode.cmd는 PATH에서 node를 찾으므로
  // 찾기만 하고 옛 PATH로 실행하면 "찾았는데 시작 실패"가 된다.
  let freshPath = '';
  const strategies = [
    { id: 'inherited-path', getPath: () => inheritedPath },
    { id: 'registry-path', getPath: () => (freshPath = readRegistryPath()) },
    { id: 'known-dirs', getPath: () => windowsKnownOpenCodeDirs(process.env).join(';') },
  ];

  for (const s of strategies) {
    try {
      fileLog('DEBUG', `findOpenCodePath: Windows strategy ${s.id}...`);
      const searchPath = s.getPath();
      const found = searchPath ? which.sync('opencode', { path: searchPath, nothrow: true }) : null;
      diagnostic.windowsPath.strategies.push({ id: s.id, found: !!found });
      if (!found) continue;

      diagnostic.windowsPath.found = true;
      fileLog('INFO', `findOpenCodePath: Found on Windows (${s.id}): ${found}`);
      const result = { path: found, isWSL: false, diagnostic };
      if (s.id !== 'inherited-path') {
        result.pathEnv = mergeWindowsPath(path.win32.dirname(found), freshPath, inheritedPath);
      }
      return result;
    } catch (error) {
      errors.push(`${s.id}: ${error.message}`);
      diagnostic.windowsPath.strategies.push({ id: s.id, found: false, error: error.message });
      fileLog('WARN', `findOpenCodePath: Windows ${s.id} exception: ${error.message}`);
    }
  }

  diagnostic.windowsPath.error = errors.join('; ') || 'not found in inherited PATH, registry PATH, or known install dirs';
  fileLog('WARN', `findOpenCodePath: Not found on Windows - ${diagnostic.windowsPath.error}`);
  return null;
}

// wsl.exe 자신의 실패(배포판 없음, 서비스 오류 등)는 종료 코드 0xFFFFFFFF(-1)이고, 메시지를
// stderr가 아니라 **stdout에 UTF-16LE로** 쓴다(실측). 예전 코드는 stdout의 마지막 줄을 경로로
// 썼기 때문에, WSL이 실패하면 "\u0000" 같은 깨진 값을 "WSL에서 찾음"으로 오인해 Windows 쪽을
// 아예 찾지 않았다.
const WSL_EXE_FAILURE = new Set([4294967295, -1]);

// WSL2 콜드 부팅(커널 + 마운트 + systemd 10초 초과 대기)은 15초를 넘길 수 있다.
// 부팅 도중 spawnSync 타임아웃으로 wsl.exe를 강제 종료하면 WSL 내부 init(InteropServer)이
// Broken pipe(SIGABRT)로 크래시해 이후 모든 호출이 Wsl/Service/E_UNEXPECTED로 연쇄 실패한다.
// 그래서 WSL이 아직 응답하지 않은 첫 호출은 넉넉히 기다리고(45초), 한 번이라도 응답하면
// 이후 전략은 짧은 제한(15초)을 쓴다. 서비스/타임아웃 실패는 같은 회차의 다른 전략을 이어서
// 때리지 않고, 깨진 배포판이 자동 언마운트(idle ~8~12초)될 수 있게 12초 쉬고 1회만 재시도한다.
const WSL_COLD_TIMEOUT_MS = 45000;
const WSL_WARM_TIMEOUT_MS = 15000;
const WSL_RETRY_DELAY_MS = 2000;
const WSL_SERVICE_RETRY_DELAY_MS = 12000;

// wsl.exe 자체 실패일 때만 UTF-16LE로 읽는다. 성공한 실행에 wsl.exe 안내문(UTF-16LE)이 앞에
// 붙어도 리눅스 출력(UTF-8) 경로가 깨지지 않도록, 그 외에는 UTF-8로 읽고 NUL만 지운다.
function decodeWslOutput(buf, asUtf16) {
  if (buf == null) return '';
  const text = typeof buf === 'string' ? buf : buf.toString(asUtf16 && buf.includes(0) ? 'utf16le' : 'utf8');
  return text.replace(/^\uFEFF/, '').replace(/\u0000/g, '');
}

/**
 * wsl.exe로 opencode 경로를 물어본 결과를 해석한다. 반환 kind:
 * - 'found': stdout 마지막 줄이 절대 경로('/'로 시작)
 * - 'final': 리눅스 쪽이 정상 실행돼 "없음"(종료 코드 0이 아님)으로 답했다. 다시 해도 같다.
 * - 'no-wsl': wsl.exe가 없거나(ENOENT) 배포판이 없음. WSL 탐색 전체를 끝낸다.
 * - 'transient': 시간 초과·실행 오류·그 밖의 wsl.exe 자체 오류(serviceError=true), 또는 종료 코드 0인데 경로가
 *   없음(세 전략 모두 없으면 0이 아닌 코드로 끝나므로 출력이 유실된 것으로 본다. WSL 초기화 지연).
 */
function interpretWslResult(result) {
  const wslFailed = WSL_EXE_FAILURE.has(result.status);
  const stdout = decodeWslOutput(result.stdout, wslFailed);
  const stderr = decodeWslOutput(result.stderr, wslFailed);
  const message = `${stdout}\n${stderr}`.trim().substring(0, 300);
  if (result.error) {
    const noWsl = result.error.code === 'ENOENT';
    return { kind: noWsl ? 'no-wsl' : 'transient', serviceError: !noWsl, path: null, message: result.error.message };
  }
  if (result.status === null) return { kind: 'transient', serviceError: true, path: null, message };
  if (wslFailed) {
    const noDistro = /WSL_E_DEFAULT_DISTRO_NOT_FOUND|WSL_E_DISTRO_NOT_FOUND|no installed distributions/i.test(message);
    return { kind: noDistro ? 'no-wsl' : 'transient', serviceError: !noDistro, path: null, message };
  }
  const lines = stdout.split('\n').map(l => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1] || '';
  // 탐색 셸의 PATH(`env | grep ^PATH=`). nvm 등으로 찾은 opencode는 실행할 때도 이 PATH가 있어야 node를 찾는다.
  const pathLine = lines.filter(l => l.startsWith('PATH=')).pop();
  const pathEnv = pathLine ? pathLine.slice(5) : null;
  if (last.startsWith('/')) return { kind: 'found', serviceError: false, path: last, pathEnv, message };
  return { kind: result.status === 0 ? 'transient' : 'final', serviceError: false, path: null, message };
}

// WSL (3가지 전략). 일시적 실패가 있었을 때만 다시 시도한다.
// 예전에는 "opencode 없음"이라는 확실한 답에도 3회 × 3전략을 반복해, Windows에만 opencode가
// 있는 사용자는 Windows를 찾기 전에 수십 초를 기다렸다.
async function findWslOpenCode(diagnostic, opts = {}) {
  const run = opts.run || ((args, timeout) => spawnSync('wsl.exe', args, { timeout }));
  const sleep = opts.sleep || ((ms) => new Promise(resolve => setTimeout(resolve, ms)));
  const coldTimeoutMs = opts.coldTimeoutMs ?? WSL_COLD_TIMEOUT_MS;
  const warmTimeoutMs = opts.warmTimeoutMs ?? WSL_WARM_TIMEOUT_MS;
  const retryDelayMs = opts.retryDelayMs ?? WSL_RETRY_DELAY_MS;
  const serviceRetryDelayMs = opts.serviceRetryDelayMs ?? WSL_SERVICE_RETRY_DELAY_MS;

  diagnostic.wsl.checked = true;
  const wslStrategies = [
    ['bash', '-c', 'test -x "$HOME/.opencode/bin/opencode" && echo "$HOME/.opencode/bin/opencode"'],
    // 2·3은 셸 초기화(nvm·로그인 셸)를 거쳐야 보이는 opencode다. 그 PATH를 함께 출력해 실행에 쓴다
    // (wsl.exe <경로>로 띄우는 셸은 초기화를 하지 않아 npm opencode의 `#!/usr/bin/env node`가 exit 127로 죽었다).
    // `$PATH`는 wsl.exe 인자 전달 중 바깥 셸이 먼저 확장할 수 있어 쓰지 않고 env 출력에서 읽는다.
    ['bash', '-c', '. "$HOME/.nvm/nvm.sh" 2>/dev/null; command -v opencode >/dev/null 2>&1 && env | grep ^PATH=; which opencode 2>/dev/null'],
    ['bash', '-ilc', 'command -v opencode >/dev/null 2>&1 && env | grep ^PATH=; which opencode 2>/dev/null'],
  ];

  // 확실히 없다고 답한 전략은 다음 회차에서 건너뛴다.
  const pending = new Set(wslStrategies.map((_, i) => i));
  let wslWarmed = false;
  let serviceErrorCount = 0;

  for (let attempt = 1; attempt <= 3 && pending.size; attempt++) {
    let hitServiceError = false;

    for (const si of [...pending]) {
      const timeout = wslWarmed ? warmTimeoutMs : coldTimeoutMs;
      let kind;
      let serviceError = false;
      try {
        fileLog('DEBUG', `findOpenCodePath: WSL strategy ${si + 1}/${wslStrategies.length}, attempt ${attempt}/3 (timeout=${timeout}ms)...`);
        // encoding 없이 Buffer로 받아 UTF-8(리눅스 출력)/UTF-16LE(wsl.exe 오류)를 구분한다.
        const result = run(wslStrategies[si], timeout);
        const r = interpretWslResult(result);
        kind = r.kind;
        serviceError = !!r.serviceError;
        const wslPath = r.path;
        const stderr = r.message.substring(0, 200);

        diagnostic.wsl.strategies.push({ id: si + 1, attempt, found: !!wslPath, stderr, exitCode: result.status, kind });
        fileLog('DEBUG', `findOpenCodePath: WSL s${si + 1}/a${attempt}: path="${wslPath || ''}", exitCode=${result.status}, kind=${kind}, output="${stderr}"`);

        if (wslPath) {
          diagnostic.wsl.found = true;
          fileLog('INFO', `findOpenCodePath: Found in WSL: ${wslPath}`);
          return { path: wslPath, isWSL: true, pathEnv: r.pathEnv || null, diagnostic };
        }
      } catch (error) {
        kind = 'transient';
        serviceError = true;
        diagnostic.wsl.strategies.push({ id: si + 1, attempt, found: false, stderr: error.message, exitCode: null, kind });
        fileLog('WARN', `findOpenCodePath: WSL s${si + 1}/a${attempt} exception: ${error.message}`);
      }

      if (kind === 'no-wsl') {
        fileLog('INFO', 'findOpenCodePath: WSL not available - skipping WSL search');
        return null;
      }
      if (serviceError) {
        // wsl.exe 자체 오류(Wsl/Service/E_UNEXPECTED)나 시간 초과(ETIMEDOUT)는 같은 회차의
        // 다른 전략을 이어서 때려도 똑같이 실패하고 오히려 WSL 자동 복구(언마운트)를 방해한다.
        wslWarmed = false;
        hitServiceError = true;
        serviceErrorCount++;
        break;
      }
      // 리눅스 명령이 실제로 실행돼 응답했다 → WSL은 이미 깨어 있음
      wslWarmed = true;
      if (kind === 'final') pending.delete(si);
    }

    if (!pending.size) break;
    if (hitServiceError && serviceErrorCount >= 2) {
      fileLog('WARN', 'findOpenCodePath: WSL service/timeout error persisted after recovery retry - giving up WSL search');
      break;
    }
    if (attempt < 3) {
      const delay = hitServiceError ? serviceRetryDelayMs : retryDelayMs;
      fileLog('DEBUG', `findOpenCodePath: Retrying ${pending.size} WSL strategy(ies) in ${delay}ms...`);
      await sleep(delay);
    }
  }

  return null;
}

// preferredRuntime: 'auto'·'wsl'(WSL 우선) | 'windows'(Windows 우선)
async function findOpenCodePath(preferredRuntime = 'auto') {
  const diagnostic = {
    windowsPath: { checked: false, found: false, error: null },
    wsl: { checked: false, found: false, strategies: [] }
  };

  const order = preferredRuntime === 'windows' ? ['windows', 'wsl'] : ['wsl', 'windows'];
  fileLog('DEBUG', `findOpenCodePath: preferredRuntime=${preferredRuntime}, order=${order.join('>')}`);

  for (const side of order) {
    const found = side === 'wsl' ? await findWslOpenCode(diagnostic) : findWindowsOpenCode(diagnostic);
    if (found) return found;
  }

  fileLog('ERROR', 'findOpenCodePath: Not found in Windows PATH or WSL after all attempts');
  return { path: null, isWSL: false, diagnostic };
}

// ============================================
// Proxy 환경변수 (확장 설정 메뉴 → start/restart 메시지의 proxy 필드)
// ============================================

// Windows 환경변수는 대소문자를 구분하지 않아 HTTP_PROXY와 http_proxy가 같은 변수다.
// 그래서 대문자 이름 하나만 설정하고, 사용자가 이미 소문자(no_proxy 등)로 등록해 둔
// 같은 변수는 먼저 지워 중복·충돌을 막는다. (WSL은 WSLENV에 적힌 이름과 정확히 같은
// 대소문자의 변수만 받으므로, 소문자로 남아 있으면 대문자 WSLENV가 값을 못 찾는다.)
const PROXY_FIELDS = [
  ['http', 'HTTP_PROXY'],
  ['https', 'HTTPS_PROXY'],
  ['noProxy', 'NO_PROXY']
];

/** 메시지로 받은 proxy 값을 문자열 3개로 정규화한다(제어문자 제거, 빈 값은 ''). */
function normalizeProxy(proxy) {
  const out = { http: '', https: '', noProxy: '' };
  if (!proxy || typeof proxy !== 'object') return out;
  for (const [key] of PROXY_FIELDS) {
    const v = proxy[key];
    out[key] = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
  }
  return out;
}

/**
 * opencode 프로세스에 줄 환경변수를 만든다. 값이 빈 항목은 건드리지 않아 기존
 * 시스템 환경변수가 그대로 유지된다. WSL 쪽은 wsl.exe가 WSLENV에 등록된 변수만
 * 넘겨주므로 설정한 이름을 WSLENV에 추가한다.
 */
function buildProxyEnv(baseEnv, proxy) {
  const env = { ...baseEnv };
  const p = normalizeProxy(proxy);
  const names = [];
  for (const [key, name] of PROXY_FIELDS) {
    if (!p[key]) continue;
    for (const k of Object.keys(env)) {
      if (k.toUpperCase() === name) delete env[k];
    }
    env[name] = p[key];
    names.push(name);
  }
  if (names.length) {
    // 같은 변수를 다른 대소문자로 등록한 기존 항목은 값을 못 찾으므로 빼고 대문자로 다시 넣는다.
    const upper = new Set(names);
    const kept = (baseEnv.WSLENV || '').split(':').filter(Boolean)
      .filter(e => !upper.has(e.split('/')[0].toUpperCase()));
    env.WSLENV = kept.concat(names).join(':');
  }
  return env;
}

// ============================================
// 서버 비밀번호 (OPENCODE_SERVER_PASSWORD)
// ============================================
//
// 확장이 start/restart에 auth:true를 보내면 실행마다 무작위 비밀번호를 만들어 서버 환경변수로 넘긴다.
// opencode는 1.x·2.x 모두 이 변수로 모든 경로에 Basic Auth(사용자 'opencode')를 건다(1.19.6·2.3.2 실측).
// auth를 보내지 않는 예전 확장은 인증 헤더를 붙이지 못하므로 비밀번호를 걸지 않는다(호환).
// 비밀번호는 server.json에 남겨 server-info가 확장 서버(managed)일 때만 돌려준다 — 브라우저를 다시 켜
// 확장의 storage.session이 비었을 때 다시 연결하기 위해서다.

const SERVER_PASSWORD_ENV = 'OPENCODE_SERVER_PASSWORD';

function generateServerPassword() {
  return crypto.randomBytes(18).toString('base64url');
}

/** spawn env에 비밀번호를 넣는다. Windows 이름은 대소문자를 구분하지 않으므로 같은 이름의 기존 항목을 지운다.
 *  WSL은 wsl.exe가 WSLENV에 적힌 이름만 넘기므로 이름을 추가한다(값은 인자로 넘기지 않아 로그에 남지 않는다). */
function withServerPassword(env, password) {
  if (!password) return env;
  const out = { ...env };
  for (const k of Object.keys(out)) {
    if (k.toUpperCase() === SERVER_PASSWORD_ENV) delete out[k];
  }
  out[SERVER_PASSWORD_ENV] = password;
  const entries = (out.WSLENV || '').split(':').filter(Boolean)
    .filter(e => e.split('/')[0].toUpperCase() !== SERVER_PASSWORD_ENV);
  out.WSLENV = entries.concat(SERVER_PASSWORD_ENV).join(':');
  return out;
}

/** 로그에 남기기 전에 비밀번호를 가린다. env로 준 비밀번호는 opencode가 출력하지 않지만(실측), 2.x는 비밀번호를
 *  스스로 만들 때 `server password …`를 출력하므로 그 줄도 가린다. */
function maskServerSecret(text, password) {
  let out = String(text);
  if (password) out = out.split(password).join('***');
  return out.replace(/(server password\s*[:=]?\s*)\S+/gi, '$1***');
}

// ============================================
// OpenCode 서버 기동
// ============================================

/** 결과: { port, password } — password는 auth를 요청했을 때만 있다. */
async function startOpenCodeServer(preferredPort = 4096, preferredRuntime = 'auto', proxy = null, auth = false) {
  if (opencodeProcess) {
    fileLog('INFO', `startOpenCodeServer: Already running on port ${currentPort}`);
    return { port: currentPort, password: null };
  }

  fileLog('INFO', 'startOpenCodeServer: Starting...');

  try {
    const port = await findAvailablePort(preferredPort);
    if (!port) throw new Error('사용 가능한 포트를 찾을 수 없음');

    currentPort = port;
    fileLog('INFO', `startOpenCodeServer: Using port ${port}`);

    const found = await findOpenCodePath(preferredRuntime);

    if (!found.path) {
      const err = new Error('opencode를 찾을 수 없음 (Windows/WSL 모두 확인)');
      err.diagnostic = found.diagnostic;
      throw err;
    }

    isWSL = found.isWSL;

    const password = auth ? generateServerPassword() : null;
    const spawnEnv = withServerPassword(buildProxyEnv(process.env, proxy), password);
    const p = normalizeProxy(proxy);
    // 값(계정 포함 가능)은 로그에 남기지 않고 어떤 항목이 설정됐는지만 기록한다.
    fileLog('INFO', `startOpenCodeServer: proxy http=${!!p.http} https=${!!p.https} noProxy=${!!p.noProxy}, auth=${!!password}`);

    if (isWSL) {
      const args = wslSpawnArgs(found, port);
      fileLog('INFO', `startOpenCodeServer: Spawning via WSL: wsl.exe ${args.join(' ')}`);
      opencodeProcess = spawn('wsl.exe', args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: spawnEnv
      });
    } else {
      fileLog('INFO', `startOpenCodeServer: Spawning on Windows: ${found.path} serve --port ${port}`);
      const { command, shell } = windowsSpawnCommand(found.path);
      // PATH를 새로 읽어 찾았으면 실행 환경에도 그 PATH를 준다(.cmd 래퍼가 node를 찾도록).
      const env = found.pathEnv ? withWindowsPath(spawnEnv, found.pathEnv) : spawnEnv;
      opencodeProcess = spawn(command, ['serve', '--port', port.toString()], {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell,
        env
      });
    }

    // 서버가 뜨기 전에 프로세스가 끝나면(node 없음 등) 30초를 기다리지 않고 바로 실패한다.
    // 예전에는 exit 127로 즉사해도 "서버 시작 시간 초과"만 남았다.
    let outputTail = '';
    let exited = null;
    const keepTail = (data) => { outputTail = (outputTail + data.toString()).slice(-2000); };
    opencodeProcess.stdout.on('data', (data) => {
      keepTail(data);
      fileLog('INFO', `[opencode] ${maskServerSecret(data.toString().trimEnd(), password)}`);
    });
    opencodeProcess.stderr.on('data', (data) => {
      keepTail(data);
      fileLog('INFO', `[opencode] ${maskServerSecret(data.toString().trimEnd(), password)}`);
    });
    opencodeProcess.on('exit', (code, signal) => {
      fileLog(code === 0 ? 'INFO' : 'ERROR', `OpenCode process exited: code=${code}, signal=${signal}`);
      exited = exited || { code, signal };
      opencodeProcess = null;
    });
    opencodeProcess.on('error', (error) => {
      fileLog('ERROR', `OpenCode process spawn error: ${error.message}`);
      exited = exited || { code: null, signal: null, error: error.message };
      opencodeProcess = null;
    });

    let attempts = 0;
    const maxAttempts = 30;
    while (attempts < maxAttempts) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      const available = await checkOpenCodeServer(port);
      if (!available && exited) {
        // stdout/stderr의 마지막 조각이 exit 뒤에 도착할 수 있어 잠깐 기다린다.
        await new Promise(resolve => setTimeout(resolve, 200));
        throw new Error(exited.error
          ? `opencode 실행 실패: ${exited.error}`
          : earlyExitMessage(exited.code, exited.signal, maskServerSecret(outputTail, password)));
      }
      if (available) {
        fileLog('INFO', `startOpenCodeServer: Server ready on port ${port} after ${attempts + 1}s`);
        recordServerListener(port, spawnEnv, password);
        return { port, password };
      }
      attempts++;
      if (attempts % 5 === 0) fileLog('DEBUG', `startOpenCodeServer: Waiting... ${attempts}/${maxAttempts}s`);
    }

    throw new Error('서버 시작 시간 초과');
  } catch (error) {
    fileLog('ERROR', `startOpenCodeServer: Failed - ${error.message}`);
    throw error;
  }
}

// ============================================
// 서버 종료 / 재시작 (포트 점유 프로세스 기준)
// ============================================

// background.js는 chrome.runtime.sendNativeMessage(one-shot)만 사용하므로 메시지마다
// 이 호스트 프로세스가 새로 뜬다. 즉 종료/재시작 요청이 들어온 시점에는 모듈 전역
// opencodeProcess/isWSL이 항상 초기값이다. 따라서 프로세스 핸들이 아니라 "그 포트를
// 점유한 프로세스"를 찾아 종료해야 한다. 서버가 Windows 네이티브인지 WSL인지도 알 수
// 없으므로 양쪽을 모두 시도하고, 성공 판정은 "포트가 정말 죽었는지"로만 한다.

// WSL2 localhost forwarding에서 WSL 내부 리스너를 Windows 쪽에서 대리 점유하는
// 프로세스들. 이 이름이 나오면 실제 opencode는 WSL 안에 있다.
const WSL_RELAY_PROCESSES = /^(wslrelay|wslhost|wslservice|svchost|System|Idle)$/i;

// 포트 리스너 조회. relay는 WSL 포트 포워딩 대리 점유 프로세스(실제 서버는 WSL 안).
function findWindowsListener(port) {
  try {
    const ps = [
      `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1;`,
      'if ($c) {',
      '  $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue;',
      '  if ($p) { $p.Id; $p.ProcessName }',
      '}',
      'exit 0' // 리스너가 없을 때 Get-NetTCPConnection의 오류 때문에 종료 코드가 1이 되는 것을 막는다
    ].join(' ');
    const out = execSync(`powershell -NoProfile -Command "${ps}"`, { encoding: 'utf8', timeout: 15000 }).trim();
    const [pid, name] = out.split(/\r?\n/).map(s => s.trim());
    if (!pid) return null;
    return { pid: Number(pid), name: name || '', relay: WSL_RELAY_PROCESSES.test(name || '') };
  } catch (error) {
    fileLog('DEBUG', `findWindowsListener: ${error.message}`);
    return { error: error.message.substring(0, 120) };
  }
}

function killWindowsListener(port) {
  try {
    const l = findWindowsListener(port);
    if (l?.error) return { side: 'windows', killed: false, reason: l.error };
    if (!l) return { side: 'windows', killed: false, reason: 'no-listener' };
    if (l.relay) {
      fileLog('INFO', `killWindowsListener: port ${port} held by relay ${l.name} (pid=${l.pid}) -> listener is inside WSL`);
      return { side: 'windows', killed: false, reason: `relay:${l.name}` };
    }

    // opencode가 .cmd/.bat 래퍼로 설치된 경우 실제 리스너는 node/bun 자식이므로
    // /T로 프로세스 트리를 함께 종료한다.
    execSync(`taskkill /PID ${l.pid} /T /F`, { encoding: 'utf8', timeout: 15000 });
    fileLog('INFO', `killWindowsListener: killed pid=${l.pid} (${l.name}) on port ${port}`);
    return { side: 'windows', killed: true, pid: l.pid, name: l.name };
  } catch (error) {
    fileLog('DEBUG', `killWindowsListener: ${error.message}`);
    return { side: 'windows', killed: false, reason: error.message.substring(0, 120) };
  }
}

// wsl.exe에는 셸 스크립트가 아니라 argv만 넘긴다. `wsl.exe bash -c "<스크립트>"` 형태는
// 인자가 Windows 커맨드라인 파싱과 WSL interop을 거치는 동안 따옴표나 $ 확장이 깨질 수
// 있어서(실측으로 깨지는 조합을 확인함) 파싱은 전부 Node 쪽에서 처리한다.
// ss 출력 예: LISTEN 0 512 127.0.0.1:4096 0.0.0.0:* users:(("opencode",pid=1234,fd=19))
function parseSsListener(output, port) {
  for (const line of (output || '').split('\n')) {
    const localAddress = line.trim().split(/\s+/)[3] || '';
    if (!localAddress.endsWith(`:${port}`)) continue;
    const m = line.match(/\("([^"]*)",pid=(\d+)/);
    if (m) return { pid: Number(m[2]), name: m[1] };
  }
  return null;
}

/**
 * 리눅스 명령이 정상 종료(0)했을 때만 stdout을 돌려준다. wsl.exe 자체가 실패하면(종료 코드
 * 0xFFFFFFFF) stdout에 UTF-16LE 오류 메시지가 나오므로, 이를 결과로 읽으면 깨진 값이나
 * 오류 코드 속 숫자(0x8007...)를 pid로 오인한다.
 */
function wslStdout(result) {
  if (!result || result.error || result.status !== 0) return '';
  return String(result.stdout || '').replace(/\u0000/g, '');
}

function findWSLListener(port) {
  const ss = spawnSync('wsl.exe', ['ss', '-ltnpH'], { encoding: 'utf8', timeout: 15000 });
  const parsed = parseSsListener(wslStdout(ss), port);
  if (parsed) return parsed;

  // ss가 없거나 pid 정보를 못 얻은 경우 폴백. fuser는 pid를 stdout에,
  // "4096/tcp:" 헤더를 stderr에 쓰므로 stdout만 본다.
  const fuser = spawnSync('wsl.exe', ['fuser', `${port}/tcp`], { encoding: 'utf8', timeout: 15000 });
  // fuser는 리스너가 있을 때만 0으로 끝난다(없으면 1).
  const fuserMatch = wslStdout(fuser).match(/\d+/);
  return fuserMatch ? { pid: Number(fuserMatch[0]), name: '' } : null;
}

function findWSLListenerPid(port) {
  return findWSLListener(port)?.pid ?? null;
}

function killWSLListener(port, force) {
  try {
    const pid = findWSLListenerPid(port);
    if (!pid) return { side: 'wsl', killed: false, reason: 'no-listener' };

    const signal = force ? '-KILL' : '-TERM';
    const result = spawnSync('wsl.exe', ['kill', signal, String(pid)], { encoding: 'utf8', timeout: 15000 });
    if (result.status !== 0) {
      const stderr = (result.stderr || '').trim().substring(0, 120);
      return { side: 'wsl', killed: false, pid, reason: stderr || `kill exit=${result.status}` };
    }

    fileLog('INFO', `killWSLListener: sent ${signal} to WSL pid=${pid} on port ${port}`);
    return { side: 'wsl', killed: true, pid, force: !!force };
  } catch (error) {
    fileLog('DEBUG', `killWSLListener: ${error.message}`);
    return { side: 'wsl', killed: false, reason: error.message.substring(0, 120) };
  }
}

async function waitForPortFree(port, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (!(await checkOpenCodeServer(port))) return true;
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  return false;
}

/**
 * 포트를 점유한 opencode 서버를 종료한다.
 * WSL 우선(isWSLHint) → 반대편 → 강제(SIGKILL) 순으로 올라가며, 매 단계마다
 * 포트가 실제로 비었는지 health로 확인한다.
 */
async function stopOpenCodeServer(port = currentPort, isWSLHint = false) {
  const attempts = [];

  if (opencodeProcess) {
    try { opencodeProcess.kill(); } catch {}
    opencodeProcess = null;
  }

  if (!(await checkOpenCodeServer(port))) {
    fileLog('INFO', `stopOpenCodeServer: port ${port} already free`);
    return { stopped: true, attempts };
  }

  const order = isWSLHint ? ['wsl', 'windows'] : ['windows', 'wsl'];
  for (const force of [false, true]) {
    for (const side of order) {
      if (!(await checkOpenCodeServer(port))) break;
      const result = side === 'wsl' ? killWSLListener(port, force) : killWindowsListener(port);
      attempts.push({ ...result, force });
      if (result.killed) await waitForPortFree(port, 5000);
    }
    if (!(await checkOpenCodeServer(port))) break;
  }

  const stopped = !(await checkOpenCodeServer(port));
  fileLog(stopped ? 'INFO' : 'ERROR',
    `stopOpenCodeServer: port=${port}, stopped=${stopped}, attempts=${JSON.stringify(attempts)}`);
  isWSL = false;
  return { stopped, attempts };
}

// ============================================
// 확장이 띄운 서버 식별 (host는 요청마다 새 프로세스라 파일로 남긴다)
// ============================================

const SERVER_RECORD_FILE = path.join(path.dirname(LOG_DIR), 'server.json');

/** 포트의 실제 리스너(서버 프로세스) 조회. 결과: { side, pid, name } | null */
function getListener(port) {
  const win = findWindowsListener(port);
  if (win && !win.error && !win.relay) return { side: 'windows', pid: win.pid, name: win.name };
  const wsl = findWSLListener(port);
  return wsl ? { side: 'wsl', ...wsl } : null;
}

/**
 * 방금 띄운 서버의 리스너 pid와, 서버에 넘긴 프록시 환경변수(계정 마스킹)를 기록한다.
 * Windows는 다른 프로세스의 환경변수를 읽을 수 없어 이 기록이 유일한 조회 수단이다.
 * 실패해도 서버 기동은 막지 않는다.
 */
function recordServerListener(port, spawnEnv = null, password = null) {
  try {
    const l = getListener(port);
    if (!l) return;
    fs.mkdirSync(path.dirname(SERVER_RECORD_FILE), { recursive: true });
    const record = { port, side: l.side, pid: l.pid, startedAt: Date.now() };
    if (spawnEnv) record.proxyEnv = effectiveProxyEnv(spawnEnv);
    if (password) record.password = password;
    fs.writeFileSync(SERVER_RECORD_FILE, JSON.stringify(record), { mode: 0o600 });
    fileLog('INFO', `recordServerListener: port=${port} side=${l.side} pid=${l.pid}`);
  } catch (error) {
    fileLog('DEBUG', `recordServerListener: ${error.message}`);
  }
}

function readServerRecord() {
  try {
    return JSON.parse(fs.readFileSync(SERVER_RECORD_FILE, 'utf8'));
  } catch {
    return null;
  }
}

/** 기록과 현재 리스너를 대조: 같으면 확장이 띄운 서버. */
function isManagedListener(record, listener, port) {
  return !!(record && listener
    && record.port === port
    && record.side === listener.side
    && record.pid === listener.pid);
}

/** 프록시 URL의 계정 정보(user:pass@)를 가린다. 표시 전용이므로 원문은 밖으로 내보내지 않는다. */
function maskProxyValue(value) {
  return String(value).replace(/\/\/[^@/\s]*@/g, '//***@');
}

/**
 * /proc/<pid>/environ 원문(NUL 구분)에서 프록시 변수 3개만 뽑는다. 대소문자 변형은
 * 대문자 쪽을 우선한다. 다른 환경변수(API 키 등)는 버린다.
 */
function parseProxyEnviron(raw) {
  const out = { http: '', https: '', noProxy: '' };
  const lower = { http: '', https: '', noProxy: '' };
  for (const entry of String(raw || '').split('\0')) {
    const i = entry.indexOf('=');
    if (i < 1) continue;
    const name = entry.slice(0, i);
    const field = PROXY_FIELDS.find(([, n]) => n === name.toUpperCase())?.[0];
    if (!field) continue;
    const value = maskProxyValue(entry.slice(i + 1).replace(/[\u0000-\u001f\u007f]/g, '').trim());
    if (name === name.toUpperCase()) out[field] = value; else lower[field] = value;
  }
  for (const k of Object.keys(out)) if (!out[k]) out[k] = lower[k];
  return out;
}

/** spawn에 넘긴 환경변수에서 프록시 3종의 유효값을 뽑는다(계정 마스킹, 대문자 우선). */
function effectiveProxyEnv(env) {
  const out = { http: '', https: '', noProxy: '' };
  const lower = { http: '', https: '', noProxy: '' };
  for (const [key, value] of Object.entries(env || {})) {
    const field = PROXY_FIELDS.find(([, n]) => n === key.toUpperCase())?.[0];
    if (!field || typeof value !== 'string') continue;
    const v = maskProxyValue(value.replace(/[\u0000-\u001f\u007f]/g, '').trim());
    if (key === key.toUpperCase()) out[field] = v; else lower[field] = v;
  }
  for (const k of Object.keys(out)) if (!out[k]) out[k] = lower[k];
  return out;
}

/**
 * 서버가 실제로 가진 프록시를 조회한다. 결과: { env, source, reason }
 *  - env: { http, https, noProxy } | null
 *  - source: 'process'(/proc에서 직접 읽음) | 'record'(확장이 서버를 띄울 때 기록한 값)
 *  - reason: env가 null일 때 사유 코드
 *      no-listener      포트의 서버 프로세스를 찾지 못함
 *      wsl-read-failed  WSL 프로세스의 환경변수를 읽지 못함(권한·다른 배포판 등)
 *      unmanaged        확장이 시작하지 않은 Windows 서버(타 프로세스 환경변수 조회 불가)
 *      legacy-record    이 기능 이전 버전이 시작한 Windows 서버(기록에 프록시 없음)
 */
function readAppliedProxy(listener, record, managed) {
  if (!listener) return { env: null, source: null, reason: 'no-listener' };
  if (listener.side === 'wsl') {
    try {
      const r = spawnSync('wsl.exe', ['cat', `/proc/${listener.pid}/environ`], { encoding: 'utf8', timeout: 5000 });
      if (r.status === 0) return { env: parseProxyEnviron(r.stdout), source: 'process', reason: null };
    } catch (error) {
      fileLog('DEBUG', `readAppliedProxy: ${error.message}`);
    }
    return { env: null, source: null, reason: 'wsl-read-failed' };
  }
  if (!managed) return { env: null, source: null, reason: 'unmanaged' };
  if (!record?.proxyEnv) return { env: null, source: null, reason: 'legacy-record' };
  return { env: record.proxyEnv, source: 'record', reason: null };
}

function getServerInfo(port) {
  const listener = getListener(port);
  const record = readServerRecord();
  const managed = isManagedListener(record, listener, port);
  const applied = readAppliedProxy(listener, record, managed);
  return {
    listener: listener ? { side: listener.side, pid: listener.pid, name: listener.name } : null,
    managed,
    proxyEnv: applied.env,
    proxyEnvSource: applied.source,
    proxyEnvReason: applied.reason,
    // 확장이 띄운 서버일 때만 비밀번호를 돌려준다(다른 프로그램이 같은 포트를 쓰면 기록과 pid가 다르다).
    ...(managed && record?.password ? { password: record.password } : {})
  };
}

async function restartOpenCodeServer(port = currentPort, isWSLHint = false, preferredRuntime = 'auto', proxy = null, auth = false) {
  fileLog('INFO', `restartOpenCodeServer: port=${port}, isWSLHint=${isWSLHint}, preferredRuntime=${preferredRuntime}`);
  const { stopped, attempts } = await stopOpenCodeServer(port, isWSLHint);
  if (!stopped) {
    const error = new Error(`포트 ${port}의 서버를 종료할 수 없습니다`);
    error.attempts = attempts;
    throw error;
  }

  opencodeProcess = null;
  const started = await startOpenCodeServer(port, preferredRuntime, proxy, auth);
  return { port: started.port, password: started.password, attempts };
}

// 드라이브 문자가 네트워크 드라이브면 매핑 대상 UNC 경로를 반환, 로컬 고정 디스크면 null
function resolveNetworkDriveRoot(driveLetter) {
  try {
    const ps = `(Get-PSDrive -Name '${driveLetter}' -ErrorAction SilentlyContinue).DisplayRoot`;
    const out = execSync(`powershell -NoProfile -Command "${ps}"`, { encoding: 'utf8' }).trim();
    return out || null;
  } catch {
    return null;
  }
}

// 드라이브 문자 경로를 필요 시 WSL 절대경로로 치환. 변환 안 되면 원본 경로 그대로 반환하고 warning을 채움
// driveRootCache: 다중 파일 선택 시 같은 드라이브 문자에 대해 powershell을 반복 호출하지 않도록 호출자가 넘기는 캐시
function resolveDrivePath(rawPath, driveRootCache) {
  const driveMatch = rawPath.match(/^([A-Za-z]):[\\\/](.*)$/);
  if (!driveMatch) return { path: rawPath, warning: null };

  const driveLetter = driveMatch[1];
  const rest = driveMatch[2];
  let displayRoot;
  if (driveRootCache && driveRootCache.has(driveLetter)) {
    displayRoot = driveRootCache.get(driveLetter);
  } else {
    displayRoot = resolveNetworkDriveRoot(driveLetter);
    if (driveRootCache) driveRootCache.set(driveLetter, displayRoot);
  }
  if (!displayRoot) return { path: rawPath, warning: null };

  // 네트워크 드라이브가 WSL 파일시스템(\\wsl$\<distro>\... 또는 \\wsl.localhost\<distro>\...)을
  // 되돌아 가리키는 경우: 드라이브 문자 대신 실제 리눅스 절대경로로 치환
  const wslRootMatch = displayRoot.match(/^\\\\(?:wsl\$|wsl\.localhost)\\[^\\]+(\\.*)?$/i);
  if (wslRootMatch) {
    const basePath = (wslRootMatch[1] || '').replace(/\\/g, '/');
    const restPath = rest ? `/${rest.replace(/\\/g, '/')}` : '';
    return { path: (basePath + restPath) || '/', warning: null };
  }

  return {
    path: rawPath,
    warning: `선택한 항목(${driveLetter}:)은 네트워크 드라이브(${displayRoot})이며, opencode 서버(WSL)에서 접근하지 못할 수 있습니다.`
  };
}

// ============================================
// 작업 디렉터리 검증/변환 (resolve-directory)
// ============================================

const WSL_UNC_ROOT = /^\\\\(?:wsl\$|wsl\.localhost)\\[^\\]+(\\.*)?$/i;

/**
 * /mnt/<드라이브>/... 형태인데 WSL에 그 마운트가 없을 때, 해당 드라이브가 WSL 파일시스템을
 * 가리키는 네트워크 드라이브(\\wsl$\...)라면 리눅스 절대경로로 되돌린다. 아니면 null.
 * displayRoot: 해당 드라이브의 DisplayRoot (예: \\wsl.localhost\Ubuntu\)
 */
function mapMntToWslPath(posixPath, displayRoot) {
  const m = String(posixPath || '').match(/^\/mnt\/([A-Za-z])(\/.*)?$/);
  if (!m || !displayRoot) return null;
  const root = displayRoot.match(WSL_UNC_ROOT);
  if (!root) return null;
  const base = (root[1] || '').replace(/\\/g, '/').replace(/\/$/, '');
  const rest = (m[2] || '').replace(/\/$/, '');
  return (base + rest) || '/';
}

function wslDirExists(p) {
  // argv만 넘긴다(셸 따옴표 문제 회피). 종료 코드 0이면 존재.
  const r = spawnSync('wsl.exe', ['test', '-d', p], { encoding: 'utf8', timeout: 8000 });
  return r.status === 0;
}

/**
 * 사용자가 지정한 작업 디렉터리를 서버 환경에 맞게 변환하고 실제로 존재하는지 확인한다.
 * runtime: 'wsl' | 'windows'. 반환: { path, exists, converted, note }
 */
function resolveWorkingDirectory(rawPath, runtime) {
  const input = String(rawPath || '').trim();
  if (!input) return { path: '', exists: true, converted: false, note: null };

  if (runtime === 'windows') {
    let exists = false;
    try { exists = fs.statSync(input).isDirectory(); } catch {}
    return { path: input, exists, converted: false, note: null };
  }

  let candidate = input;
  if (/^[A-Za-z]:[\\\/]/.test(input)) {
    candidate = resolveDrivePath(input).path;
    if (/^[A-Za-z]:[\\\/]/.test(candidate)) {
      // 네트워크 드라이브가 아니라면 wslpath로 /mnt/<x>/... 변환
      const r = spawnSync('wsl.exe', ['wslpath', '-u', input], { encoding: 'utf8', timeout: 8000 });
      const out = (r.stdout || '').trim();
      if (r.status === 0 && out) candidate = out;
    }
  } else if (/^\\\\/.test(input)) {
    const unc = input.match(WSL_UNC_ROOT);
    if (unc) candidate = (unc[1] || '').replace(/\\/g, '/') || '/';
  } else {
    candidate = input.replace(/\\/g, '/');
  }
  candidate = candidate.length > 1 ? candidate.replace(/\/+$/, '') : candidate;

  let exists = wslDirExists(candidate);
  let note = null;
  if (!exists) {
    // /mnt/z/... 처럼 WSL에 없는 마운트: 드라이브가 WSL을 가리키면 리눅스 경로로 복구 시도
    const mnt = candidate.match(/^\/mnt\/([A-Za-z])(\/|$)/);
    if (mnt) {
      const alt = mapMntToWslPath(candidate, resolveNetworkDriveRoot(mnt[1].toUpperCase()));
      if (alt && wslDirExists(alt)) {
        candidate = alt;
        exists = true;
        note = 'mapped-drive';
      }
    }
  }
  return { path: candidate, exists, converted: candidate !== input, note };
}

// ============================================
// host 버전 (인스톨러가 설치 폴더에 version.txt로 기록한다. 개발 환경에는 없음 → null)
// ============================================

function readHostVersion() {
  try {
    return fs.readFileSync(path.join(__dirname, 'version.txt'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** 인스톨러가 config.private.json의 proxy 섹션만 남겨 둔 proxy.json. 없거나 비어 있으면 null. */
function readInstalledProxy() {
  try {
    const raw = fs.readFileSync(path.join(path.dirname(LOG_DIR), 'proxy.json'), 'utf8').replace(/^\uFEFF/, '');
    const p = normalizeProxy(JSON.parse(raw));
    return p.http || p.https || p.noProxy ? p : null;
  } catch {
    return null;
  }
}

// ============================================
// 읽기 전용 Git 조회 (git-check / git-status / git-log / git-commit-detail / git-diff)
// - 모든 명령은 로컬 .git만 읽으며 원격 네트워크 통신이나 쓰기를 수행하지 않는다.
// - 셸 문자열 조합 없이 spawnSync argv 배열만 사용한다.
// ============================================

const GIT_HASH_RE = /^[0-9a-f]{4,40}$/i;
const GIT_DIFF_MAX_BYTES = 150000;
const GIT_DIFF_MAX_LINES = 2000;
const GIT_STATUS_MAX_FILES = 500;
const GIT_COMMIT_MAX_FILES = 500;
const GIT_TIMEOUT_MS = 15000;

function isValidGitHash(hash) {
  return typeof hash === 'string' && GIT_HASH_RE.test(hash);
}

function isSafeGitRef(ref) {
  if (typeof ref !== 'string') return false;
  if (!ref || ref.length > 256 || ref.startsWith('-')) return false;
  if (/[\x00-\x1f\x7f\s~^:?*\[\\]/.test(ref)) return false;
  if (ref.includes('..') || ref.includes('@{')) return false;
  return true;
}

function isSafeGitPath(p) {
  return typeof p === 'string' && p.length > 0 && p.length <= 4096 && !p.includes('\0');
}

function windowsKnownGitDirs(env = process.env) {
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const localAppData = env.LOCALAPPDATA;
  return [
    path.win32.join(pf, 'Git', 'cmd'),
    path.win32.join(pf86, 'Git', 'cmd'),
    localAppData && path.win32.join(localAppData, 'Programs', 'Git', 'cmd'),
  ].filter(Boolean);
}

let cachedWindowsGitSpec = null;

function resolveWindowsGitExec() {
  if (cachedWindowsGitSpec) return cachedWindowsGitSpec;
  const which = require('which');
  const inheritedPath = process.env.PATH || process.env.Path || '';
  const foundInherited = inheritedPath ? which.sync('git', { path: inheritedPath, nothrow: true }) : null;
  if (foundInherited) {
    cachedWindowsGitSpec = { command: foundInherited, env: null };
    return cachedWindowsGitSpec;
  }
  let freshPath = '';
  try { freshPath = readRegistryPath(); } catch {}
  const searchPath = mergeWindowsPath(freshPath, windowsKnownGitDirs(process.env).join(';'));
  const found = searchPath ? which.sync('git', { path: searchPath, nothrow: true }) : null;
  if (found) {
    const merged = mergeWindowsPath(path.win32.dirname(found), freshPath, inheritedPath);
    cachedWindowsGitSpec = { command: found, env: withWindowsPath(process.env, merged) };
    return cachedWindowsGitSpec;
  }
  return { command: 'git', env: null };
}

/**
 * 실행 환경(wsl | windows)과 플랫폼에 맞는 git spawn 스펙을 만든다.
 * Windows에서 WSL 런타임이면 `wsl.exe --exec env ... git -C <dir>`로 셸 없이 실행한다.
 */
function buildGitSpawnSpec(dir, args, runtime = 'wsl', platform = process.platform) {
  const useWsl = platform === 'win32' && runtime !== 'windows';
  if (useWsl) {
    return {
      command: 'wsl.exe',
      args: ['--exec', 'env', 'GIT_TERMINAL_PROMPT=0', 'LC_ALL=C', 'git', '-C', dir, ...args],
      useWsl: true,
      env: process.env
    };
  }
  const baseEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' };
  if (platform === 'win32') {
    const resolved = resolveWindowsGitExec();
    return {
      command: resolved.command,
      args: ['-C', dir, ...args],
      useWsl: false,
      env: resolved.env ? { ...resolved.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' } : baseEnv
    };
  }
  return {
    command: 'git',
    args: ['-C', dir, ...args],
    useWsl: false,
    env: baseEnv
  };
}

function classifyGitError(stderr, stdout, errCode) {
  const combined = `${stderr || ''}\n${stdout || ''}`;
  if (errCode === 'ENOENT') {
    return { errorCode: 'git-not-found', error: 'git이 설치되어 있지 않습니다' };
  }
  if (/dubious ownership|safe\.directory/i.test(combined)) {
    const hintMatch = combined.match(/git config --global --add safe\.directory\s+[^\r\n]+/);
    return {
      errorCode: 'safe-directory',
      error: 'Git 소유권(safe.directory) 설정이 필요합니다',
      safeDirectoryHint: hintMatch ? hintMatch[0].trim() : null
    };
  }
  if (/not a git repository/i.test(combined)) {
    return { errorCode: 'not-git', error: 'Git 저장소가 아닙니다' };
  }
  if (/does not have any commits yet|bad default revision 'HEAD'|ambiguous argument 'HEAD'/i.test(combined)) {
    return { errorCode: 'empty-repo', error: '아직 커밋이 없는 저장소입니다' };
  }
  return { errorCode: 'git-error', error: (stderr || stdout || 'Git 명령 실행 실패').trim().slice(0, 300) };
}

function runGit(dir, args, runtime = 'wsl', opts = {}) {
  if (!isSafeGitPath(dir)) {
    return { ok: false, status: -1, stdout: '', stderr: '유효하지 않은 작업 디렉터리입니다', stdoutBuf: Buffer.alloc(0), errorCode: 'invalid-dir' };
  }
  if (typeof opts.execGit === 'function') {
    return opts.execGit(dir, args, runtime, opts);
  }
  const spec = buildGitSpawnSpec(dir, args, runtime, opts.platform || process.platform);
  const res = spawnSync(spec.command, spec.args, {
    env: spec.env,
    encoding: 'buffer',
    timeout: opts.timeout || GIT_TIMEOUT_MS,
    maxBuffer: opts.maxBuffer || 4 * 1024 * 1024
  });

  if (res.error) {
    const errCode = res.error.code || '';
    const msg = res.error.message || 'git 실행 실패';
    return { ok: false, status: -1, stdout: '', stderr: msg, stdoutBuf: Buffer.alloc(0), errCode };
  }

  const stdoutBuf = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout || '', 'utf8');
  const stderrBuf = Buffer.isBuffer(res.stderr) ? res.stderr : Buffer.from(res.stderr || '', 'utf8');

  if (spec.useWsl && res.status === WSL_EXE_FAILURE) {
    const msg = stdoutBuf.toString('utf16le').replace(/\0/g, '').trim() || 'wsl.exe 실행 오류';
    return { ok: false, status: res.status, stdout: '', stderr: msg, stdoutBuf: Buffer.alloc(0), errCode: 'WSL_FAILURE' };
  }

  return {
    ok: res.status === 0,
    status: res.status,
    stdout: stdoutBuf.toString('utf8'),
    stderr: stderrBuf.toString('utf8'),
    stdoutBuf,
    errCode: null
  };
}

function parseGitRefs(decorStr) {
  if (!decorStr || !decorStr.trim()) return [];
  const refs = [];
  for (const rawPart of decorStr.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    if (part.startsWith('HEAD -> ')) {
      const target = part.slice(8).trim().replace(/^refs\/heads\//, '');
      refs.push({ type: 'branch', name: target, current: true });
    } else if (part === 'HEAD') {
      refs.push({ type: 'head', name: 'HEAD', current: true });
    } else if (part.startsWith('tag: ')) {
      const tagName = part.slice(5).trim().replace(/^refs\/tags\//, '');
      refs.push({ type: 'tag', name: tagName, current: false });
    } else if (part.startsWith('refs/remotes/')) {
      refs.push({ type: 'remote', name: part.slice('refs/remotes/'.length), current: false });
    } else if (part.startsWith('refs/heads/')) {
      refs.push({ type: 'branch', name: part.slice('refs/heads/'.length), current: false });
    } else if (part.startsWith('refs/tags/')) {
      refs.push({ type: 'tag', name: part.slice('refs/tags/'.length), current: false });
    } else if (/^(origin|upstream)\//.test(part)) {
      refs.push({ type: 'remote', name: part, current: false });
    } else {
      refs.push({ type: 'branch', name: part, current: false });
    }
  }
  return refs;
}

function parseGitLogOutput(stdout) {
  if (!stdout) return [];
  const commits = [];
  const records = stdout.split('\x1e');
  for (const rec of records) {
    const cleaned = rec.replace(/^\r?\n/, '').replace(/\r?\n$/, '');
    if (!cleaned) continue;
    const fields = cleaned.split('\x1f');
    if (fields.length < 8) continue;
    const [hash, shortHash, parentStr, author, email, tsStr, decorStr, ...subjectParts] = fields;
    if (!isValidGitHash(hash.trim())) continue;
    commits.push({
      hash: hash.trim(),
      shortHash: shortHash.trim(),
      parents: parentStr.trim() ? parentStr.trim().split(/\s+/).filter(Boolean) : [],
      author: author || '',
      email: email || '',
      timestamp: parseInt(tsStr, 10) || 0,
      refs: parseGitRefs(decorStr),
      subject: subjectParts.join('\x1f').replace(/\r?\n/g, ' ')
    });
  }
  return commits;
}

function splitFirstNSpaces(str, n) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < n; i++) {
    const idx = str.indexOf(' ', start);
    if (idx === -1) return null;
    parts.push(str.slice(start, idx));
    start = idx + 1;
  }
  parts.push(str.slice(start));
  return parts;
}

function parseGitStatusPorcelainV2(stdout, maxEntries = GIT_STATUS_MAX_FILES) {
  const out = {
    branch: '',
    oid: '',
    detached: false,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    truncated: false
  };
  if (!stdout) return out;

  const tokens = stdout.split('\0');
  let count = 0;

  for (let i = 0; i < tokens.length; i++) {
    const entry = tokens[i];
    if (!entry) continue;

    if (entry.startsWith('# ')) {
      if (entry.startsWith('# branch.head ')) {
        const h = entry.slice('# branch.head '.length).trim();
        if (h === '(detached)') {
          out.detached = true;
        } else {
          out.branch = h;
        }
      } else if (entry.startsWith('# branch.oid ')) {
        const o = entry.slice('# branch.oid '.length).trim();
        out.oid = o === '(initial)' ? '' : o;
      } else if (entry.startsWith('# branch.ab ')) {
        const m = entry.match(/\+(\d+)\s+-(\d+)/);
        if (m) {
          out.ahead = parseInt(m[1], 10) || 0;
          out.behind = parseInt(m[2], 10) || 0;
        }
      }
      continue;
    }

    if (entry.startsWith('1 ')) {
      const parts = splitFirstNSpaces(entry, 8);
      if (!parts) continue;
      const xy = parts[1];
      const filePath = parts[8];
      if (count >= maxEntries) { out.truncated = true; continue; }
      if (xy[0] && xy[0] !== '.') {
        out.staged.push({ path: filePath, status: xy[0] });
        count++;
      }
      if (xy[1] && xy[1] !== '.') {
        out.unstaged.push({ path: filePath, status: xy[1] });
        count++;
      }
    } else if (entry.startsWith('2 ')) {
      const parts = splitFirstNSpaces(entry, 9);
      const origPath = tokens[++i] || '';
      if (!parts) continue;
      const xy = parts[1];
      const filePath = parts[9];
      if (count >= maxEntries) { out.truncated = true; continue; }
      if (xy[0] && xy[0] !== '.') {
        out.staged.push({ path: filePath, origPath, status: xy[0] });
        count++;
      }
      if (xy[1] && xy[1] !== '.') {
        out.unstaged.push({ path: filePath, origPath, status: xy[1] });
        count++;
      }
    } else if (entry.startsWith('u ')) {
      const parts = splitFirstNSpaces(entry, 10);
      if (!parts) continue;
      const filePath = parts[10];
      if (count >= maxEntries) { out.truncated = true; continue; }
      out.unstaged.push({ path: filePath, status: 'U' });
      count++;
    } else if (entry.startsWith('? ')) {
      const filePath = entry.slice(2);
      if (count >= maxEntries) { out.truncated = true; continue; }
      out.untracked.push({ path: filePath, status: '?' });
      count++;
    }
  }

  return out;
}

function parseGitDiffTree(nameStatusOut, numstatOut, maxFiles = GIT_COMMIT_MAX_FILES) {
  const statsMap = new Map();
  if (numstatOut) {
    const tokens = numstatOut.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) continue;
      const tab1 = tok.indexOf('\t');
      const tab2 = tab1 !== -1 ? tok.indexOf('\t', tab1 + 1) : -1;
      if (tab1 === -1 || tab2 === -1) continue;
      const addStr = tok.slice(0, tab1);
      const delStr = tok.slice(tab1 + 1, tab2);
      let filePath = tok.slice(tab2 + 1);
      if (filePath === '') {
        // -z rename/copy 형식: "<add>\t<del>\t\0<origPath>\0<newPath>\0"
        i++; // origPath
        filePath = tokens[++i] || '';
      }
      const binary = addStr === '-' && delStr === '-';
      statsMap.set(filePath, {
        additions: binary ? 0 : (parseInt(addStr, 10) || 0),
        deletions: binary ? 0 : (parseInt(delStr, 10) || 0),
        binary
      });
    }
  }

  const files = [];
  let truncated = false;
  if (nameStatusOut) {
    const tokens = nameStatusOut.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const statusRaw = tokens[i];
      if (!statusRaw) continue;
      const code = statusRaw[0];
      let filePath = '';
      let origPath = null;
      if (code === 'R' || code === 'C') {
        origPath = tokens[++i] || '';
        filePath = tokens[++i] || '';
      } else {
        filePath = tokens[++i] || '';
      }
      if (!filePath) continue;
      if (files.length >= maxFiles) {
        truncated = true;
        continue;
      }
      const st = statsMap.get(filePath) || { additions: 0, deletions: 0, binary: false };
      files.push({
        path: filePath,
        ...(origPath ? { origPath } : {}),
        status: code,
        additions: st.additions,
        deletions: st.deletions,
        binary: st.binary
      });
    }
  }
  return { files, truncated };
}

function truncateDiffOutput(rawBufOrStr, maxBytes = GIT_DIFF_MAX_BYTES, maxLines = GIT_DIFF_MAX_LINES) {
  const buf = Buffer.isBuffer(rawBufOrStr) ? rawBufOrStr : Buffer.from(String(rawBufOrStr || ''), 'utf8');
  if (buf.includes(0)) {
    return { diff: '', binary: true, truncated: false };
  }
  let truncated = false;
  let text;
  if (buf.length > maxBytes) {
    text = buf.subarray(0, maxBytes).toString('utf8');
    truncated = true;
  } else {
    text = buf.toString('utf8');
  }
  if (/^Binary files .* differ$/m.test(text) && !/^@@ /m.test(text)) {
    return { diff: '', binary: true, truncated: false };
  }
  const lines = text.split('\n');
  if (lines.length > maxLines) {
    text = lines.slice(0, maxLines).join('\n');
    truncated = true;
  }
  return { diff: text, binary: false, truncated };
}

function gitCheck(dir, runtime = 'wsl', opts = {}) {
  const rev = runGit(dir, ['rev-parse', '--is-inside-work-tree', '--show-toplevel'], runtime, opts);
  if (!rev.ok) {
    const info = classifyGitError(rev.stderr, rev.stdout, rev.errCode);
    if (info.errorCode === 'safe-directory') {
      return {
        status: 'success',
        isGit: true,
        errorCode: 'safe-directory',
        error: info.error,
        safeDirectoryHint: info.safeDirectoryHint
      };
    }
    return { status: 'success', isGit: false, errorCode: info.errorCode };
  }
  const lines = rev.stdout.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines[0] !== 'true') {
    return { status: 'success', isGit: false };
  }
  const root = lines[1] || dir;

  let branch = '';
  let detached = false;
  const sym = runGit(dir, ['symbolic-ref', '--short', 'HEAD'], runtime, opts);
  if (sym.ok && sym.stdout.trim()) {
    branch = sym.stdout.trim();
  } else {
    const shortHead = runGit(dir, ['rev-parse', '--short', 'HEAD'], runtime, opts);
    if (shortHead.ok && shortHead.stdout.trim()) {
      branch = shortHead.stdout.trim();
      detached = true;
    }
  }
  return { status: 'success', isGit: true, root, branch, detached };
}

function gitStatus(dir, runtime = 'wsl', opts = {}) {
  const res = runGit(dir, ['status', '--porcelain=v2', '--branch', '-z', '-uall'], runtime, opts);
  if (!res.ok) {
    const info = classifyGitError(res.stderr, res.stdout, res.errCode);
    return { status: 'error', ...info };
  }
  const parsed = parseGitStatusPorcelainV2(res.stdout);
  return { status: 'success', ...parsed };
}

const GIT_HASH_SCAN_MAX = 5000;

// 해시 부분 일치 + 메시지 검색 병합. 반환: 커밋 배열(limit+1까지, hasMore 판정용) 또는 null(폴백).
// - 해시 부분 일치는 rev-list 앞 hashScanMax개 범위에서만 찾는다.
// - 메시지 일치는 전체 기록을 대상으로 한다(수정 전 동작 유지).
// - 순서: rev-list 범위 안의 [해시 또는 메시지 일치] → 그 뒤 범위 밖의 메시지 일치(grep 순서).
function gitLogHashMerged(dir, runtime, opts, { query, skip, limit, all, branchFilter, format }) {
  const scope = all ? ['--all'] : [branchFilter || 'HEAD'];
  const scanMax = Math.max(1, parseInt(opts.hashScanMax, 10) || GIT_HASH_SCAN_MAX);
  const listRes = runGit(dir, ['rev-list', '--topo-order', `--max-count=${scanMax}`, ...scope, '--'], runtime, opts);
  if (!listRes.ok) return null;
  const order = listRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter((l) => isValidGitHash(l));
  const grepRes = runGit(dir, ['log', '--topo-order', '--format=%H', '--regexp-ignore-case', '--fixed-strings', `--grep=${query}`, ...scope, '--'], runtime, opts);
  if (!grepRes.ok) return null;
  const grepList = grepRes.stdout.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((l) => isValidGitHash(l));
  const byMessage = new Set(grepList);
  const needle = query.toLowerCase();
  const inScan = new Set(order.map((h) => h.toLowerCase()));
  const picked = order.filter((h) => h.toLowerCase().includes(needle) || byMessage.has(h.toLowerCase()));
  for (const h of grepList) {
    if (!inScan.has(h)) picked.push(h);
  }
  const page = picked.slice(skip, skip + limit + 1);
  if (page.length === 0) return [];
  const infoRes = runGit(dir, ['log', '--no-walk=unsorted', '--decorate=full', format, ...page, '--'], runtime, opts);
  if (!infoRes.ok) return null;
  return parseGitLogOutput(infoRes.stdout);
}

function gitLog(dir, runtime = 'wsl', opts = {}) {
  const limit = Math.max(1, Math.min(100, parseInt(opts.limit, 10) || 50));
  const skip = Math.max(0, Math.min(100000, parseInt(opts.skip, 10) || 0));
  const all = opts.all === true;
  const query = typeof opts.query === 'string' ? opts.query.trim().slice(0, 200) : '';
  const branchFilter = typeof opts.branch === 'string' && isSafeGitRef(opts.branch.trim()) ? opts.branch.trim() : '';

  const format = '--format=%x1e%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s';
  const args = ['log', '--topo-order', '--decorate=full', `--max-count=${limit + 1}`, `--skip=${skip}`, format];
  if (all) {
    args.push('--all');
  } else if (branchFilter) {
    args.push(branchFilter);
  }
  if (query) {
    args.push('--regexp-ignore-case', '--fixed-strings', `--grep=${query}`);
  }
  args.push('--');

  let commits = [];
  let isEmpty = false;
  let merged = null;

  // 검색어가 16진수 4~40자이면 메시지 검색과 해시 부분 일치(중간 글자 포함)를 합친다.
  // 같은 범위의 rev-list(최대 GIT_HASH_SCAN_MAX)에서 위상 순서를 받아 페이지 단위로 자른다.
  // 실패하면 merged=null로 두어 기존 경로(메시지 검색 + 앞자리 직접 조회)로 동작한다.
  if (query && isValidGitHash(query)) {
    merged = gitLogHashMerged(dir, runtime, opts, { query, skip, limit, all, branchFilter, format });
  }

  if (merged) {
    commits = merged;
  } else {
    const res = runGit(dir, args, runtime, opts);
    if (!res.ok) {
      const info = classifyGitError(res.stderr, res.stdout, res.errCode);
      if (info.errorCode === 'empty-repo') {
        isEmpty = true;
      } else {
        return { status: 'error', ...info };
      }
    } else {
      commits = parseGitLogOutput(res.stdout);
    }
  }

  // 검색어가 커밋 해시 형태이고 메시지 검색 결과가 없으면 해시 직접 조회를 한 번 시도한다.
  if (!isEmpty && query && skip === 0 && commits.length === 0 && isValidGitHash(query)) {
    const hashRes = runGit(dir, ['log', '-n', '1', '--decorate=full', format, query, '--'], runtime, opts);
    if (hashRes.ok) {
      commits = parseGitLogOutput(hashRes.stdout);
    }
  }

  const hasMore = commits.length > limit;
  if (hasMore) commits = commits.slice(0, limit);

  let branches = undefined;
  if (opts.includeBranches) {
    const brRes = runGit(dir, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%09%(HEAD)', 'refs/heads'], runtime, opts);
    if (brRes.ok) {
      branches = brRes.stdout.split(/\r?\n/).filter(Boolean).map((line) => {
        const [name, head] = line.split('\t');
        return { name, current: head === '*' };
      }).filter((b) => b.name).slice(0, 100);
    } else {
      branches = [];
    }
  }

  return { status: 'success', commits, hasMore, isEmpty, ...(branches !== undefined ? { branches } : {}) };
}

function gitCommitDetail(dir, runtime = 'wsl', hash, opts = {}) {
  if (!isValidGitHash(hash)) {
    return { status: 'error', errorCode: 'invalid-hash', error: '유효하지 않은 커밋 해시입니다' };
  }
  const metaRes = runGit(dir, [
    'show', '--no-patch', '--decorate=full',
    '--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%D%x1f%s%x1f%b',
    hash, '--'
  ], runtime, opts);
  if (!metaRes.ok) {
    const info = classifyGitError(metaRes.stderr, metaRes.stdout, metaRes.errCode);
    return { status: 'error', ...info };
  }
  const fields = metaRes.stdout.replace(/\r?\n$/, '').split('\x1f');
  if (fields.length < 9) {
    return { status: 'error', errorCode: 'parse-error', error: '커밋 정보를 해석할 수 없습니다' };
  }
  const [fullHash, shortHash, parentStr, author, email, tsStr, decorStr, subject, ...bodyParts] = fields;
  const commit = {
    hash: fullHash.trim(),
    shortHash: shortHash.trim(),
    parents: parentStr.trim() ? parentStr.trim().split(/\s+/).filter(Boolean) : [],
    author: author || '',
    email: email || '',
    timestamp: parseInt(tsStr, 10) || 0,
    refs: parseGitRefs(decorStr),
    subject: (subject || '').replace(/\r?\n/g, ' '),
    body: bodyParts.join('\x1f').trim()
  };

  const nsRes = runGit(dir, ['diff-tree', '--no-commit-id', '--root', '-r', '-m', '--first-parent', '--name-status', '-z', hash], runtime, opts);
  const numRes = runGit(dir, ['diff-tree', '--no-commit-id', '--root', '-r', '-m', '--first-parent', '--numstat', '-z', hash], runtime, opts);
  const { files, truncated } = parseGitDiffTree(nsRes.ok ? nsRes.stdout : '', numRes.ok ? numRes.stdout : '');

  return { status: 'success', commit, files, filesTruncated: truncated };
}

function gitDiff(dir, runtime = 'wsl', opts = {}) {
  const mode = opts.mode;
  const filePath = opts.filePath;
  const origPath = opts.origPath;
  if (!isSafeGitPath(filePath)) {
    return { status: 'error', errorCode: 'invalid-path', error: '유효하지 않은 파일 경로입니다' };
  }

  let args;
  let allowExitOne = false;

  if (mode === 'commit') {
    if (!isValidGitHash(opts.hash)) {
      return { status: 'error', errorCode: 'invalid-hash', error: '유효하지 않은 커밋 해시입니다' };
    }
    args = ['show', '--format=', '--first-parent', '-m', '--no-color', '--unified=3', opts.hash, '--', filePath];
    if (origPath && isSafeGitPath(origPath) && origPath !== filePath) args.push(origPath);
  } else if (mode === 'staged') {
    args = ['diff', '--cached', '--no-color', '--unified=3', '--', filePath];
  } else if (mode === 'unstaged') {
    args = ['diff', '--no-color', '--unified=3', '--', filePath];
  } else if (mode === 'untracked') {
    const useWinNull = (opts.platform || process.platform) === 'win32' && runtime === 'windows';
    args = ['diff', '--no-index', '--no-color', '--unified=3', '--', useWinNull ? 'NUL' : '/dev/null', filePath];
    allowExitOne = true;
  } else {
    return { status: 'error', errorCode: 'invalid-mode', error: '지원하지 않는 diff 모드입니다' };
  }

  const res = runGit(dir, args, runtime, opts);
  if (!res.ok && !(allowExitOne && res.status === 1)) {
    const info = classifyGitError(res.stderr, res.stdout, res.errCode);
    return { status: 'error', ...info };
  }

  const truncated = truncateDiffOutput(res.stdoutBuf && res.stdoutBuf.length ? res.stdoutBuf : res.stdout);
  return { status: 'success', ...truncated };
}

// ============================================
// 메시지 핸들러
// ============================================

async function handleMessage(message) {
  const { action, preferredPort } = message;
  const preferredRuntime = ['auto', 'wsl', 'windows'].includes(message.preferredRuntime) ? message.preferredRuntime : 'auto';
  // 종료/재시작 요청은 background.js가 실측한 포트와 WSL 여부 힌트를 함께 보낸다.
  const proxy = message.proxy || null;
  const targetPort = message.port || currentPort;
  const isWSLHint = message.isWSL === true;
  const auth = message.auth === true;
  fileLog('INFO', `handleMessage: action=${action}`);

  switch (action) {
    case 'start':
      try {
        const { port, password } = await startOpenCodeServer(preferredPort || 4096, preferredRuntime, proxy, auth);
        fileLog('INFO', `handleMessage: start success, port=${port}, isWSL=${isWSL}, auth=${!!password}`);
        return { status: 'success', port, isWSL, ...(password ? { password } : {}) };
      } catch (error) {
        fileLog('ERROR', `handleMessage: start failed - ${error.message}`);
        return { status: 'error', error: error.message, diagnostic: error.diagnostic || null };
      }

    case 'stop': {
      const { stopped, attempts } = await stopOpenCodeServer(targetPort, isWSLHint);
      return stopped
        ? { status: 'success', attempts }
        : { status: 'error', error: `포트 ${targetPort}의 서버를 종료할 수 없습니다`, attempts };
    }

    case 'restart':
      try {
        const result = await restartOpenCodeServer(targetPort, isWSLHint, preferredRuntime, proxy, auth);
        fileLog('INFO', `handleMessage: restart success, port=${result.port}, isWSL=${isWSL}, auth=${!!result.password}`);
        return { status: 'success', port: result.port, isWSL, attempts: result.attempts, ...(result.password ? { password: result.password } : {}) };
      } catch (error) {
        fileLog('ERROR', `handleMessage: restart failed - ${error.message}`);
        return {
          status: 'error',
          error: error.message,
          attempts: error.attempts || null,
          diagnostic: error.diagnostic || null
        };
      }

    case 'server-info':
      return { status: 'success', ...getServerInfo(targetPort) };

    case 'get-version':
      return { status: 'success', version: readHostVersion() };

    case 'get-installed-proxy':
      return { status: 'success', proxy: readInstalledProxy() };

    case 'status': {
      const available = await checkOpenCodeServer(currentPort);
      return { status: 'success', running: available, port: currentPort };
    }

    case 'check-port': {
      const portAvailable = await findAvailablePort(preferredPort || 4096);
      return { port: portAvailable };
    }

    case 'resolve-directory': {
      const runtime = message.runtime === 'windows' ? 'windows' : 'wsl';
      try {
        const r = resolveWorkingDirectory(message.path, runtime);
        fileLog('INFO', `resolve-directory: runtime=${runtime}, in=${message.path}, out=${r.path}, exists=${r.exists}${r.note ? ', ' + r.note : ''}`);
        return { status: 'success', ...r };
      } catch (e) {
        fileLog('ERROR', `resolve-directory: Failed - ${e.message}`);
        return { status: 'error', error: e.message };
      }
    }

    case 'get-home-dir': {
      try {
        const result = spawnSync('wsl.exe', ['sh', '-c', 'echo $HOME'], { encoding: 'utf8', timeout: 8000 });
        // 배포판이 없거나 WSL이 실패하면 깨진 오류 문자열이 작업 폴더 기본값이 되지 않도록 한다.
        const wslHome = wslStdout(result).trim();
        if (wslHome.startsWith('/')) return { status: 'success', directory: wslHome };
      } catch {}
      return { status: 'success', directory: os.homedir() };
    }

    case 'browse-for-folder': {
      fileLog('INFO', 'browse-for-folder: Opening FolderBrowserDialog...');
      try {
        const ps = [
          'Add-Type -AssemblyName System.Windows.Forms;',
          '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
          "$d.Description = 'Select working directory';",
          "if ($d.ShowDialog() -eq 'OK') { $d.SelectedPath } else { '' }"
        ].join(' ');
        let dir = execSync(`powershell -NoProfile -Command "${ps}"`, { encoding: 'utf8' }).trim();
        if (!dir) {
          fileLog('INFO', 'browse-for-folder: Cancelled by user');
          return { status: 'success', directory: null };
        }
        fileLog('INFO', `browse-for-folder: Selected - ${dir}`);

        const resolved = resolveDrivePath(dir);
        if (resolved.path !== dir) {
          fileLog('INFO', `browse-for-folder: network drive -> WSL path - ${resolved.path}`);
        } else if (resolved.warning) {
          fileLog('WARN', `browse-for-folder: ${resolved.warning}`);
        }

        return { status: 'success', directory: resolved.path, warning: resolved.warning };
      } catch (e) {
        fileLog('ERROR', `browse-for-folder: Failed - ${e.message}`);
        return { status: 'error', error: e.message, directory: null };
      }
    }

    case 'browse-for-file': {
      fileLog('INFO', 'browse-for-file: Opening OpenFileDialog...');
      try {
        const ps = [
          'Add-Type -AssemblyName System.Windows.Forms;',
          '$d = New-Object System.Windows.Forms.OpenFileDialog;',
          "$d.Title = 'Select file(s) to attach';",
          '$d.Multiselect = $true;',
          "if ($d.ShowDialog() -eq 'OK') { $d.FileNames -join [char]10 } else { '' }"
        ].join(' ');
        const out = execSync(`powershell -NoProfile -Command "${ps}"`, { encoding: 'utf8' }).trim();
        if (!out) {
          fileLog('INFO', 'browse-for-file: Cancelled by user');
          return { status: 'success', files: [] };
        }

        const rawFiles = out.split('\n').map(l => l.trim()).filter(Boolean);
        fileLog('INFO', `browse-for-file: Selected ${rawFiles.length} file(s)`);

        const files = [];
        const warnings = [];
        const driveRootCache = new Map();
        for (const rawPath of rawFiles) {
          const resolved = resolveDrivePath(rawPath, driveRootCache);
          if (resolved.path !== rawPath) {
            fileLog('INFO', `browse-for-file: network drive -> WSL path - ${resolved.path}`);
          } else if (resolved.warning) {
            fileLog('WARN', `browse-for-file: ${resolved.warning}`);
            warnings.push(resolved.warning);
          }
          files.push(resolved.path);
        }

        return { status: 'success', files, warnings };
      } catch (e) {
        fileLog('ERROR', `browse-for-file: Failed - ${e.message}`);
        return { status: 'error', error: e.message, files: [] };
      }
    }

    case 'read-log': {
      try {
        if (!fs.existsSync(LOG_FILE)) {
          return { status: 'success', content: '(로그 파일 없음)', path: LOG_FILE };
        }
        const content = fs.readFileSync(LOG_FILE, 'utf8');
        const lines = content.split('\n').filter(l => l.trim());
        const last100 = lines.slice(-100).join('\n');
        return { status: 'success', content: last100, path: LOG_FILE };
      } catch (error) {
        return { status: 'error', error: error.message };
      }
    }

    case 'git-check': {
      const runtime = message.runtime === 'windows' ? 'windows' : 'wsl';
      return gitCheck(message.directory, runtime);
    }

    case 'git-status': {
      const runtime = message.runtime === 'windows' ? 'windows' : 'wsl';
      return gitStatus(message.directory, runtime);
    }

    case 'git-log': {
      const runtime = message.runtime === 'windows' ? 'windows' : 'wsl';
      return gitLog(message.directory, runtime, {
        limit: message.limit,
        skip: message.skip,
        all: message.all === true,
        query: message.query,
        branch: message.branch,
        includeBranches: message.includeBranches === true
      });
    }

    case 'git-commit-detail': {
      const runtime = message.runtime === 'windows' ? 'windows' : 'wsl';
      return gitCommitDetail(message.directory, runtime, message.hash);
    }

    case 'git-diff': {
      const runtime = message.runtime === 'windows' ? 'windows' : 'wsl';
      return gitDiff(message.directory, runtime, {
        mode: message.mode,
        hash: message.hash,
        filePath: message.filePath,
        origPath: message.origPath
      });
    }

    default:
      fileLog('WARN', `handleMessage: Unknown action - ${action}`);
      return { status: 'error', error: 'Unknown action' };
  }
}

// ============================================
// Native Messaging 프로토콜 (stdin/stdout)
// ============================================

function readMessage() {
  return new Promise((resolve, reject) => {
    let headerBuf = Buffer.alloc(4);
    let headerBytes = 0;
    let msgBuf = null;
    let msgBytes = 0;

    const onData = (chunk) => {
      let offset = 0;

      while (offset < chunk.length && headerBytes < 4) {
        headerBuf[headerBytes++] = chunk[offset++];
      }
      if (headerBytes < 4) return;

      if (!msgBuf) {
        const length = headerBuf.readUInt32LE(0);
        if (length > 1024 * 1024) {
          process.stdin.removeListener('data', onData);
          return reject(new Error('메시지 너무 큼'));
        }
        msgBuf = Buffer.alloc(length);
      }

      while (offset < chunk.length && msgBytes < msgBuf.length) {
        msgBuf[msgBytes++] = chunk[offset++];
      }

      if (msgBytes === msgBuf.length) {
        process.stdin.removeListener('data', onData);
        try {
          resolve(JSON.parse(msgBuf.toString('utf8')));
        } catch {
          reject(new Error('잘못된 JSON'));
        }
      }
    };

    process.stdin.on('data', onData);
    process.stdin.resume();
  });
}

function writeMessage(message) {
  const jsonBuffer = Buffer.from(JSON.stringify(message), 'utf8');
  const lengthBuffer = Buffer.alloc(4);
  lengthBuffer.writeUInt32LE(jsonBuffer.length, 0);
  process.stdout.write(lengthBuffer);
  process.stdout.write(jsonBuffer);
}

async function main() {
  fileLog('INFO', `Native Messaging Host started - Node ${process.version}, platform=${process.platform}`);
  fileLog('INFO', `Log file: ${LOG_FILE}`);

  while (true) {
    try {
      const message = await readMessage();
      const response = await handleMessage(message);
      writeMessage(response);
    } catch (error) {
      fileLog('ERROR', `main loop error: ${error.message}`);
      writeMessage({ status: 'error', error: error.message });
    }
  }
}

if (require.main === module) {
  main();
} else {
  // 검증용(require로 불러올 때는 main 루프를 돌리지 않는다)
  module.exports = { normalizeProxy, buildProxyEnv, parseSsListener, isManagedListener, parseProxyEnviron, maskProxyValue, mapMntToWslPath, resolveWorkingDirectory, mergeWindowsPath, parseRegistryPathOutput, windowsKnownOpenCodeDirs, withWindowsPath, windowsSpawnCommand, interpretWslResult, findWslOpenCode, WSL_COLD_TIMEOUT_MS, WSL_WARM_TIMEOUT_MS, WSL_RETRY_DELAY_MS, WSL_SERVICE_RETRY_DELAY_MS, wslStdout, buildWslPath, wslSpawnArgs, earlyExitMessage, withServerPassword, maskServerSecret, generateServerPassword, getServerInfo, isValidGitHash, isSafeGitRef, isSafeGitPath, buildGitSpawnSpec, classifyGitError, parseGitRefs, parseGitLogOutput, parseGitStatusPorcelainV2, parseGitDiffTree, truncateDiffOutput, gitCheck, gitStatus, gitLog, gitCommitDetail, gitDiff };
}
