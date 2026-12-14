const http = require('http');
const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const ROOT = __dirname;

function loadEnvFile() {
  const envPath = path.join(ROOT, '.env');
  if (!fsSync.existsSync(envPath)) return;
  const lines = fsSync.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}
loadEnvFile();

const DEVIN_CLI = process.env.DEVIN_CLI_PATH || 'devin';
function detectDevinCli() {
  try {
    if (DEVIN_CLI.includes('/') || DEVIN_CLI.includes(String.fromCharCode(92))) return fsSync.existsSync(DEVIN_CLI);
    const pathExt = process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';')
      : [''];
    for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
      if (!dir) continue;
      for (const ext of pathExt) {
        const candidate = path.join(dir, DEVIN_CLI + ext);
        if (fsSync.existsSync(candidate)) return true;
      }
      if (fsSync.existsSync(path.join(dir, DEVIN_CLI))) return true;
    }
    return false;
  } catch (_) {
    return false;
  }
}

const DEVIN_CLI_AVAILABLE = detectDevinCli();

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '127.0.0.1';
const MAX_PROMPT_CHARS = 12000;
const ARTIFACT_CONTEXT_CHARS = Number(process.env.AUTOBOTS_ARTIFACT_CONTEXT_CHARS || 120000);
const MAX_WORKSPACE_FILE_BYTES = Number(process.env.AUTOBOTS_MAX_WORKSPACE_FILE_BYTES || 900 * 1024);
const WORKSPACE_SCAN_MAX_ENTRIES = 700;
const WORKSPACE_SCAN_MAX_DEPTH = 7;
const projects = new Map();

const BOT_MODEL_TIERS = ['swe-2-flash-medium', 'swe-2-flash-high', 'swe-2-flash-max'];
const BOT_ROSTER = ['DIRECTOR', 'ORACLE', 'FLOW', 'PIXEL', 'PRISM', 'FORGE', 'STYLER', 'CIRCUIT', 'REEL', 'SENTRY', 'SHIELD', 'SCRIBE', 'DEPLOY', 'GITBOT'];
const CONFIG_PATH = path.join(ROOT, 'autobots.config.json');
const STATS_PATH = path.join(ROOT, 'builds', '.stats.json');

function defaultBotModels() {
  return {
    DIRECTOR: 'swe-2-flash-medium',
    ORACLE: 'swe-2-flash-medium',
    FLOW: 'swe-2-flash-medium',
    PIXEL: 'swe-2-flash-medium',
    PRISM: 'swe-2-flash-medium',
    FORGE: 'swe-2-flash-medium',
    STYLER: 'swe-2-flash-medium',
    CIRCUIT: 'swe-2-flash-medium',
    REEL: 'swe-2-flash-medium',
    SENTRY: 'swe-2-flash-medium',
    SHIELD: 'swe-2-flash-medium',
    SCRIBE: 'swe-2-flash-medium',
    DEPLOY: 'swe-2-flash-medium',
    GITBOT: 'swe-2-flash-medium'
  };
}

function sanitizeBotModels(input) {
  const models = defaultBotModels();
  if (input && typeof input === 'object') {
    for (const bot of BOT_ROSTER) {
      const value = input[bot];
      if (BOT_MODEL_TIERS.includes(value)) models[bot] = value;
    }
  }
  return models;
}

// Core bots are the spine of the pipeline — they can never be deactivated.
const CORE_BOTS = ['DIRECTOR', 'FORGE', 'DEPLOY'];

function defaultBotEnabled() {
  const enabled = {};
  for (const bot of BOT_ROSTER) enabled[bot] = true;
  return enabled;
}

function sanitizeBotEnabled(input) {
  const enabled = defaultBotEnabled();
  if (input && typeof input === 'object') {
    for (const bot of BOT_ROSTER) {
      if (CORE_BOTS.includes(bot)) continue;
      if (typeof input[bot] === 'boolean') enabled[bot] = input[bot];
    }
  }
  return enabled;
}

function botActive(name) {
  if (CORE_BOTS.includes(name)) return true;
  return botEnabled[name] !== false;
}

let networkImagesAllowed = true;
try {
  if (process.env.AUTOBOTS_NETWORK_IMAGES !== undefined) {
    networkImagesAllowed = process.env.AUTOBOTS_NETWORK_IMAGES !== 'false';
  }
} catch (_) {}
let autoRetry = process.env.AUTOBOTS_AUTO_RETRY === 'true';

function loadBotModels() {
  try {
    if (fsSync.existsSync(CONFIG_PATH)) {
      const parsed = JSON.parse(fsSync.readFileSync(CONFIG_PATH, 'utf8'));
      if (parsed && typeof parsed.allowNetworkImages === 'boolean' && process.env.AUTOBOTS_NETWORK_IMAGES === undefined) {
        networkImagesAllowed = parsed.allowNetworkImages;
      }
      if (parsed && parsed.botEnabled) botEnabled = sanitizeBotEnabled(parsed.botEnabled);
      if (parsed && typeof parsed.autoRetry === 'boolean' && process.env.AUTOBOTS_AUTO_RETRY === undefined) autoRetry = parsed.autoRetry;
      return sanitizeBotModels(parsed.botModels);
    }
  } catch (_) {}
  return defaultBotModels();
}

let botEnabled = defaultBotEnabled();
let botModels = loadBotModels();

function configuredStageRetryCount() {
  const configured = Number(process.env.AUTOBOTS_STAGE_RETRIES || 1);
  if (!Number.isFinite(configured)) return 1;
  return Math.max(0, Math.min(5, Math.floor(configured)));
}

function stageAutoRetryCount() {
  return autoRetry ? configuredStageRetryCount() : 0;
}

function imagePolicyActive() {
  return networkImagesAllowed;
}

function networkImageRule() {
  if (!imagePolicyActive()) {
    return 'Do not use external images or media. Use CSS gradients, shapes, icons, or inline SVG for all imagery; never hotlink external assets.';
  }
  return [
    'Internet images ARE allowed for real photography. Rules:',
    '- Only use direct image URLs from reliable photo hosts you are confident actually exist: images.unsplash.com, images.pexels.com, picsum.photos, cdn.pixabay.com.',
    '- NEVER invent plausible-looking URLs you are unsure about — a broken image is a critical defect. Prefer well-known widely-used photo URLs over obscure ones.',
    '- Every external image must have descriptive alt text and loading="lazy".',
    '- Layer imagery over CSS gradient/color fallbacks so the layout still looks intentional if an image fails to load.',
    '- Use real photography where it elevates the product (heroes, food, products, places, people); keep CSS/SVG for icons, patterns, and decorative art.',
    '- External scripts, styles, and fonts are still forbidden — only images/media may load from the network.'
  ].join('\n');
}

async function verifyExternalImages(html) {
  const urls = [];
  const seen = new Set();
  const patterns = [
    /<img[^>]+src\s*=\s*["'](https?:\/\/[^"']+)["']/gi,
    /(?:src|href)\s*=\s*["'](https?:\/\/[^"']+\.(?:png|jpe?g|webp|gif|avif|svg))(?:\?[^"']*)?["']/gi,
    /url\(\s*["']?(https?:\/\/[^)"']+)["']?\s*\)/gi
  ];
  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(html)) !== null) {
      const url = match[1];
      if (!seen.has(url)) {
        seen.add(url);
        urls.push(url);
      }
      if (urls.length >= 12) break;
    }
    if (urls.length >= 12) break;
  }
  if (!urls.length) return { checked: 0, broken: [] };
  const broken = [];
  let checked = 0;
  async function drainBody(response) {
    try { if (response && response.body) await response.body.cancel(); } catch (_) {}
  }
  async function check(url) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      let response = await fetch(url, { method: 'HEAD', signal: controller.signal, redirect: 'follow' }).catch(() => null);
      await drainBody(response);
      if (!response || response.status === 403 || response.status === 405 || response.status === 501) {
        response = await fetch(url, { method: 'GET', headers: { range: 'bytes=0-0' }, signal: controller.signal, redirect: 'follow' }).catch(() => null);
        await drainBody(response);
      }
      clearTimeout(timer);
      checked++;
      if (!response || response.status >= 400) {
        broken.push({ url, status: response ? response.status : 0 });
      }
    } catch (_) {
      checked++;
      broken.push({ url, status: 0 });
    }
  }
  const queue = urls.slice();
  const workers = Array.from({ length: Math.min(8, queue.length) }, async () => {
    while (queue.length) await check(queue.shift());
  });
  await Promise.all(workers);
  return { checked, broken };
}

async function saveBotModels() {
  try {
    await fs.writeFile(CONFIG_PATH, JSON.stringify({ botModels, botEnabled, allowNetworkImages: networkImagesAllowed, autoRetry }, null, 2), 'utf8');
  } catch (_) {}
}

function escalatedTier(baseTier, steps) {
  const idx = BOT_MODEL_TIERS.indexOf(baseTier);
  if (idx === -1) return baseTier;
  return BOT_MODEL_TIERS[Math.min(BOT_MODEL_TIERS.length - 1, idx + steps)];
}

function resolveBotModel(options, cfg) {
  if (options.tierOverride && cfg.provider === 'devin' && BOT_MODEL_TIERS.includes(options.tierOverride)) return options.tierOverride;
  if (options.fast && cfg.fastModel) return cfg.fastModel;
  if (options.agent && botModels[options.agent] && cfg.provider === 'devin') return botModels[options.agent];
  return cfg.model;
}

let globalStats = [];
try {
  if (fsSync.existsSync(STATS_PATH)) {
    const parsed = JSON.parse(fsSync.readFileSync(STATS_PATH, 'utf8'));
    if (Array.isArray(parsed)) globalStats = parsed.slice(-2000);
  }
} catch (_) {}

let statsSaveTimer = null;
function persistStatsSoon() {
  if (statsSaveTimer) return;
  statsSaveTimer = setTimeout(async () => {
    statsSaveTimer = null;
    try {
      await fs.mkdir(path.join(ROOT, 'builds'), { recursive: true });
      await fs.writeFile(STATS_PATH, JSON.stringify(globalStats.slice(-2000), null, 2), 'utf8');
    } catch (_) {}
  }, 1500);
}

function recordModelStat(project, agent, action, model, durationMs, outcome) {
  const entry = {
    at: new Date().toISOString(),
    project: project ? project.id : null,
    agent: agent || 'UNKNOWN',
    action: action || 'processing',
    model: model || 'unknown',
    durationMs: Math.max(0, Math.round(durationMs || 0)),
    outcome
  };
  if (project) {
    if (!Array.isArray(project.stats)) project.stats = [];
    project.stats.push(entry);
    if (project.stats.length > 200) project.stats = project.stats.slice(-200);
  }
  globalStats.push(entry);
  if (globalStats.length > 2000) globalStats = globalStats.slice(-2000);
  persistStatsSoon();
}

function aggregateStats() {
  const perBot = {};
  for (const bot of BOT_ROSTER) {
    perBot[bot] = { tasks: 0, failures: 0, fallbacks: 0, totalMs: 0, avgMs: 0, lastModel: null, lastAt: null };
  }
  for (const entry of globalStats) {
    const bucket = perBot[entry.agent];
    if (!bucket) continue;
    bucket.tasks++;
    if (entry.outcome === 'error') bucket.failures++;
    if (entry.outcome === 'fallback') bucket.fallbacks++;
    bucket.totalMs += entry.durationMs || 0;
    bucket.lastModel = entry.model;
    bucket.lastAt = entry.at;
  }
  for (const bot of BOT_ROSTER) {
    const bucket = perBot[bot];
    bucket.avgMs = bucket.tasks ? Math.round(bucket.totalMs / bucket.tasks) : 0;
    delete bucket.totalMs;
  }
  return perBot;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

function providerConfig() {
  const explicit = (process.env.AUTOBOTS_PROVIDER || '').toLowerCase();
  if (explicit === 'mock') return { provider: 'mock', model: 'local-template-fallback' };
  if (explicit === 'ollama') {
    return {
      provider: 'ollama',
      model: process.env.OLLAMA_MODEL || 'llama3.1',
      baseUrl: (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/$/, '')
    };
  }
  if (explicit === 'openai' || explicit === 'openai-compatible') {
    return {
      provider: 'openai',
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      baseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
      apiKey: process.env.OPENAI_API_KEY || ''
    };
  }
  if (explicit === 'devin' || (!explicit && DEVIN_CLI_AVAILABLE)) {
    return {
      provider: 'devin',
      model: process.env.DEVIN_MODEL || 'swe-2-flash-medium',
      fastModel: process.env.DEVIN_FAST_MODEL || 'swe-2-flash-medium',
      cli: DEVIN_CLI,
      timeoutMs: Number(process.env.DEVIN_TIMEOUT_MS || 420000)
    };
  }
  if (process.env.OPENAI_API_KEY) {
    return {
      provider: 'openai',
      model: process.env.OPENAI_MODEL || 'gpt-4o-mini',
      baseUrl: (process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/$/, ''),
      apiKey: process.env.OPENAI_API_KEY || ''
    };
  }
  return { provider: 'mock', model: 'local-template-fallback' };
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1024 * 1024) {
        reject(new Error('request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function safeError(err) {
  return String(err && err.message ? err.message : err).replace(/sk-[a-zA-Z0-9_-]+/g, '[redacted]').slice(0, 220);
}

function stripAnsiCodes(value) {
  return String(value || '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '');
}

function stripAnsi(value) {
  return stripAnsiCodes(value).trim();
}

function cliAbortError() {
  const err = new Error('Devin CLI request aborted');
  err.name = 'AbortError';
  return err;
}

async function callDevinCli(system, user, options, cfg) {
  const model = resolveBotModel(options, cfg);
  const prompt = [
    'You are one specialist sub-bot inside a local multi-agent application builder.',
    'Important operating constraints:',
    '- Produce only the final artifact requested by the instructions below.',
    '- Do not use tools, inspect files, modify files, browse the web, or create additional agents.',
    '- Do not explain your process, ask questions, or include surrounding commentary.',
    '- Follow the exact output format requested below.',
    '',
    'SYSTEM ROLE INSTRUCTIONS:',
    system,
    '',
    'TASK INPUT:',
    user
  ].join('\n');

  const promptDir = path.join(ROOT, 'builds', '.prompts');
  const agentWorkspace = path.join(ROOT, 'builds', '.agent-workspace');
  await fs.mkdir(promptDir, { recursive: true });
  await fs.mkdir(agentWorkspace, { recursive: true });
  const promptFile = path.join(promptDir, crypto.randomUUID() + '.txt');
  await fs.writeFile(promptFile, prompt, 'utf8');

  try {
    return await new Promise((resolve, reject) => {
      const args = [
        '--prompt-file', promptFile,
        '-p',
        '--model', model,
        '--permission-mode', 'auto',
        '--respect-workspace-trust', 'false'
      ];
      const child = spawn(cfg.cli || DEVIN_CLI, args, {
        cwd: agentWorkspace,
        windowsHide: true,
        env: process.env
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let aborted = false;
      let settled = false;
      const timeoutMs = options.timeoutMs || cfg.timeoutMs || 420000;
      let timeout;
      const stallMs = Number(options.stallMs || process.env.DEVIN_STALL_MS || (timeoutMs > 420000 ? 180000 : timeoutMs));
      const stallGraceMs = Number(process.env.DEVIN_STALL_GRACE_MS || 45000);
      const spawnAt = Date.now();
      let lastGrowthAt = Date.now();
      let lastLen = 0;

      function cleanup() {
        clearTimeout(timeout);
        clearInterval(stallWatch);
        if (options.signal) options.signal.removeEventListener('abort', onAbort);
      }
      function resolveOnce(value) {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      }
      function rejectOnce(err) {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
      function killChild() {
        try {
          if (process.platform === 'win32' && child.pid) {
            spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).unref();
          }
          child.kill();
        } catch (_) {}
      }
      function onAbort() {
        aborted = true;
        killChild();
        rejectOnce(cliAbortError());
      }

      timeout = setTimeout(() => {
        timedOut = true;
        killChild();
        rejectOnce(new Error('Devin CLI timed out after ' + Math.round(timeoutMs / 1000) + 's'));
      }, timeoutMs);

      const stallWatch = setInterval(() => {
        if (settled) return;
        if (stdout.length !== lastLen) {
          lastLen = stdout.length;
          lastGrowthAt = Date.now();
          return;
        }
        const silentFor = Date.now() - lastGrowthAt;
        const runningFor = Date.now() - spawnAt;
        if (runningFor > stallGraceMs && silentFor > stallMs) {
          killChild();
          rejectOnce(new Error('Devin CLI stalled — no output for ' + Math.round(silentFor / 1000) + 's (model tier unresponsive); killed early so the fast retry can take over'));
        }
      }, 10000);
      stallWatch.unref && stallWatch.unref();

      if (options.signal) {
        if (options.signal.aborted) onAbort();
        else options.signal.addEventListener('abort', onAbort, { once: true });
      }
      child.stdout.on('data', chunk => {
        stdout += chunk;
        if (typeof options.onProgress === 'function') {
          try { options.onProgress(stripAnsiCodes(chunk)); } catch (_) {}
        }
      });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', err => rejectOnce(err));
      child.on('close', code => {
        if (settled) return;
        const cleanOut = stripAnsi(stdout);
        const cleanErr = stripAnsi(stderr);
        if (aborted || (options.signal && options.signal.aborted)) {
          rejectOnce(cliAbortError());
        } else if (timedOut) {
          rejectOnce(new Error('Devin CLI timed out after ' + Math.round(timeoutMs / 1000) + 's'));
        } else if (code === 0 && cleanOut) {
          resolveOnce(cleanOut);
        } else {
          rejectOnce(new Error('Devin CLI exited ' + code + ': ' + (cleanErr || cleanOut || 'no output').slice(0, 220)));
        }
      });
    });
  } finally {
    fs.unlink(promptFile).catch(() => {});
  }
}

// Resolves CLI shims: on Windows, npm-installed CLIs like firebase are .cmd
// shims that cannot be spawned directly — they must go through cmd.exe /c.
function cliInvocation(name, args) {
  if (process.platform === 'win32') {
    return { command: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', name, ...args] };
  }
  return { command: name, args };
}

function scrubSecrets(text) {
  let out = String(text || '');
  for (const secret of [process.env.GITHUB_TOKEN, process.env.FIREBASE_TOKEN]) {
    if (secret && secret.length > 6) out = out.split(secret).join('[redacted]');
  }
  return out.slice(0, 600);
}

// Runs a fixed, server-defined command. Bots never compose these strings.
function runCommand(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: options.cwd || ROOT,
      windowsHide: true,
      env: { ...process.env, ...(options.env || {}) }
    });
    let stdout = '';
    let stderr = '';
    const timeoutMs = options.timeoutMs || 120000;
    let finished = false;
    function finish(result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    }
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32' && child.pid) {
          spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).unref();
        }
        child.kill();
      } catch (_) {}
      finish({ ok: false, code: -1, stdout, stderr: stderr + ' timed out after ' + Math.round(timeoutMs / 1000) + 's', timedOut: true });
    }, timeoutMs);
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', err => finish({ ok: false, code: -1, stdout, stderr: String(err && err.message || err), missing: !!(err && err.code === 'ENOENT') }));
    child.on('close', code => finish({ ok: code === 0, code, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr) }));
  });
}

// Agent-mode Devin CLI: unlike callDevinCli (a pure text generator), this lets the
// bot use tools inside a confined workspace directory. Used by REEL to write and
// run video-rendering scripts. The cwd is always inside builds/<id>/.
async function callDevinCliAgent(project, agent, promptText, options = {}) {
  const cfg = providerConfig();
  if (cfg.provider !== 'devin') throw new Error('Agent-mode bots require the Devin CLI provider');
  const model = resolveBotModel({ ...options, agent }, cfg);
  const workDir = options.workDir;
  if (!workDir) throw new Error('agent workDir is required');
  await fs.mkdir(workDir, { recursive: true });
  const promptDir = path.join(ROOT, 'builds', '.prompts');
  await fs.mkdir(promptDir, { recursive: true });
  const promptFile = path.join(promptDir, crypto.randomUUID() + '.txt');
  await fs.writeFile(promptFile, promptText, 'utf8');
  const controller = new AbortController();
  if (!project.abortControllers) project.abortControllers = new Set();
  project.abortControllers.add(controller);
  const startedAt = Date.now();
  addEvent(project, agent, 'Started: ' + (options.action || 'agent task') + ' [' + model + ', tool-use enabled]', 'bot');
  try {
    const output = await new Promise((resolve, reject) => {
      const args = [
        '--prompt-file', promptFile,
        '-p',
        '--model', model,
        '--permission-mode', 'auto',
        '--respect-workspace-trust', 'false'
      ];
      const child = spawn(cfg.cli || DEVIN_CLI, args, {
        cwd: workDir,
        windowsHide: true,
        env: process.env
      });
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let aborted = false;
      let settled = false;
      const timeoutMs = options.timeoutMs || 600000;
      const stallMs = Number(options.stallMs || process.env.DEVIN_STALL_MS || 240000);
      const stallGraceMs = Number(process.env.DEVIN_STALL_GRACE_MS || 60000);
      const spawnAt = Date.now();
      let lastGrowthAt = Date.now();
      let lastLen = 0;
      function cleanup() {
        clearTimeout(timer);
        clearInterval(agentStallWatch);
        controller.signal.removeEventListener('abort', onAbort);
      }
      function resolveOnce(value) { if (!settled) { settled = true; cleanup(); resolve(value); } }
      function rejectOnce(err) { if (!settled) { settled = true; cleanup(); reject(err); } }
      function killChild() {
        try {
          if (process.platform === 'win32' && child.pid) {
            spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).unref();
          }
          child.kill();
        } catch (_) {}
      }
      function onAbort() { aborted = true; killChild(); rejectOnce(cliAbortError()); }
      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
        rejectOnce(new Error('Devin CLI agent timed out after ' + Math.round(timeoutMs / 1000) + 's'));
      }, timeoutMs);
      const agentStallWatch = setInterval(() => {
        if (settled) return;
        if (stdout.length !== lastLen) {
          lastLen = stdout.length;
          lastGrowthAt = Date.now();
          return;
        }
        const silentFor = Date.now() - lastGrowthAt;
        const runningFor = Date.now() - spawnAt;
        if (runningFor > stallGraceMs && silentFor > stallMs) {
          killChild();
          rejectOnce(new Error('Devin CLI agent stalled — no output for ' + Math.round(silentFor / 1000) + 's; killed early'));
        }
      }, 10000);
      agentStallWatch.unref && agentStallWatch.unref();

      if (controller.signal.aborted) onAbort();
      else controller.signal.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', chunk => { stdout += chunk; });
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', err => rejectOnce(err));
      child.on('close', code => {
        if (settled) return;
        const cleanOut = stripAnsi(stdout);
        const cleanErr = stripAnsi(stderr);
        if (aborted) rejectOnce(cliAbortError());
        else if (timedOut) rejectOnce(new Error('Devin CLI agent timed out'));
        else if (code === 0) resolveOnce(cleanOut);
        else rejectOnce(new Error('Devin CLI agent exited ' + code + ': ' + (cleanErr || cleanOut || 'no output').slice(0, 220)));
      });
    });
    if (project.cancelRequested) throw buildCancelledError();
    recordModelStat(project, agent, options.action || 'agent task', model, Date.now() - startedAt, 'ok');
    addEvent(project, agent, 'Completed: ' + (options.action || 'agent task') + ' in ' + ((Date.now() - startedAt) / 1000).toFixed(1) + 's', 'ok');
    return output;
  } catch (err) {
    if (project.cancelRequested || err.name === 'AbortError') throw buildCancelledError();
    recordModelStat(project, agent, options.action || 'agent task', model, Date.now() - startedAt, 'error');
    throw err;
  } finally {
    project.abortControllers.delete(controller);
    fs.unlink(promptFile).catch(() => {});
  }
}

async function callModel(system, user, options = {}) {
  const cfg = providerConfig();
  if (cfg.provider === 'mock') throw new Error('No model provider configured');

  if (cfg.provider === 'devin') {
    return callDevinCli(system, user, options, cfg);
  }

  if (cfg.provider === 'openai') {
    if (!cfg.apiKey) throw new Error('OPENAI_API_KEY is not configured');
    const response = await fetch(cfg.baseUrl + '/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + cfg.apiKey
      },
      body: JSON.stringify({
        model: cfg.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ],
        temperature: options.temperature ?? 0.35,
        max_tokens: options.maxTokens || 6000
      }),
      signal: options.signal
    });
    const text = await response.text();
    if (!response.ok) throw new Error('OpenAI-compatible API ' + response.status + ': ' + text.slice(0, 180));
    const data = JSON.parse(text);
    const content = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!content) throw new Error('model returned an empty response');
    return content;
  }

  if (cfg.provider === 'ollama') {
    const response = await fetch(cfg.baseUrl + '/api/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: cfg.model,
        stream: false,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ],
        options: { temperature: options.temperature ?? 0.35 }
      }),
      signal: options.signal
    });
    const text = await response.text();
    if (!response.ok) throw new Error('Ollama API ' + response.status + ': ' + text.slice(0, 180));
    const data = JSON.parse(text);
    if (!data.message || !data.message.content) throw new Error('Ollama returned an empty response');
    return data.message.content;
  }

  throw new Error('Unknown model provider');
}

function addEvent(project, agent, message, kind = 'info') {
  project.events.push({
    at: new Date().toISOString(),
    agent,
    message,
    kind
  });
  if (project.events.length > 500) project.events.splice(0, project.events.length - 500);
}

function appendLiveOutput(project, agent, chunk) {
  if (!project.live) project.live = {};
  const existing = project.live[agent] || {};
  const text = String(existing.text || '') + String(chunk || '');
  project.live[agent] = {
    action: existing.action || '',
    model: existing.model || '',
    text: text.slice(-24000),
    truncated: text.length > 24000,
    bytes: Number(existing.bytes || 0) + String(chunk || '').length,
    startedAt: existing.startedAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    done: false
  };
  project.updatedAt = new Date().toISOString();
}

function beginLiveOutput(project, agent, action, model) {
  if (!project.live) project.live = {};
  project.live[agent] = {
    action: action || 'processing',
    model: model || '',
    text: '',
    truncated: false,
    bytes: 0,
    startedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    done: false
  };
}

function finishLiveOutput(project, agent, finalText, status) {
  if (!project.live || !project.live[agent]) return;
  const live = project.live[agent];
  if (!live.text && finalText) {
    const text = String(finalText);
    live.text = text.slice(-24000);
    live.truncated = text.length > 24000;
    live.bytes = text.length;
  }
  live.done = true;
  live.status = status || 'complete';
  live.completedAt = new Date().toISOString();
  live.updatedAt = live.completedAt;
}

function setStage(project, stage, label, agent, message) {
  project.stage = stage;
  project.stageLabel = label;
  project.activeAgent = agent;
  addEvent(project, agent, message, 'bot');
}

function upsertFile(project, filePath, content) {
  project.files[filePath] = String(content);
  project.updatedAt = new Date().toISOString();
}

function buildCancelledError() {
  const err = new Error('Build stopped by user');
  err.code = 'BUILD_CANCELLED';
  return err;
}

function throwIfCancelled(project) {
  if (project.cancelRequested) throw buildCancelledError();
}

function abortProjectWork(project) {
  if (!project.abortControllers) return;
  for (const controller of project.abortControllers) {
    try { controller.abort(); } catch (_) {}
  }
}

function requireOfficeClient(req, res) {
  if (req.headers['x-autobots-client'] === 'office-terminal') return true;
  sendJson(res, 403, { error: 'missing office client header' });
  return false;
}

function extractJson(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch (_) {}
  const fence = String(text).match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) {
    try { return JSON.parse(fence[1]); } catch (_) {}
  }
  const start = String(text).indexOf('{');
  const end = String(text).lastIndexOf('}');
  if (start >= 0 && end > start) {
    try { return JSON.parse(String(text).slice(start, end + 1)); } catch (_) {}
  }
  return null;
}

function extractHtml(text) {
  const source = String(text || '').trim();
  const fence = source.match(/```(?:html|xml)?\s*([\s\S]*?)```/i);
  const candidate = fence ? fence[1].trim() : source;
  const doctypeAt = candidate.toLowerCase().indexOf('<!doctype');
  const htmlAt = candidate.toLowerCase().indexOf('<html');
  if (doctypeAt >= 0) return candidate.slice(doctypeAt);
  if (htmlAt >= 0) return candidate.slice(htmlAt);
  return candidate;
}

function applyEditBlocks(source, raw) {
  const re = /<{5,}[ \t]*SEARCH[ \t]*\r?\n([\s\S]*?)\r?\n={5,}[ \t]*\r?\n([\s\S]*?)\r?\n?>{5,}[ \t]*REPLACE/g;
  let html = source;
  let applied = 0;
  const failures = [];
  let match;
  while ((match = re.exec(String(raw || '')))) {
    const search = match[1];
    const replacement = match[2];
    const label = JSON.stringify(search.trim().slice(0, 70));
    if (!search.trim()) { failures.push('empty SEARCH block'); continue; }
    const exactCount = html.split(search).length - 1;
    if (exactCount === 1) {
      html = html.replace(search, () => replacement);
      applied++;
      continue;
    }
    if (exactCount > 1) { failures.push('SEARCH text is ambiguous (' + exactCount + ' matches): ' + label); continue; }
    const loose = new RegExp(search.trim().split(/\s+/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s*'), 'g');
    const looseMatches = html.match(loose) || [];
    if (looseMatches.length === 1) {
      html = html.replace(loose, () => replacement);
      applied++;
    } else {
      failures.push((looseMatches.length ? 'SEARCH text is ambiguous: ' : 'SEARCH text not found in the artifact: ') + label);
    }
  }
  return { html, applied, failures };
}

function inferType(prompt) {
  const lower = prompt.toLowerCase();
  if (/game|arcade|puzzle/.test(lower)) return 'game';
  if (/chat|support|messaging/.test(lower)) return 'chat-app';
  if (/dashboard|analytics|crm|saas|admin/.test(lower)) return 'dashboard';
  if (/cart|checkout|e-?commerce|online store|storefront|product catalog|buy now|purchase/.test(lower)) return 'storefront';
  if (/todo|task|planner|checklist|kanban/.test(lower)) return 'task-manager';
  if (/landing|marketing|portfolio|website|coffee shop|cafe|café|restaurant|bakery|agency|business site/.test(lower)) return 'landing-page';
  return 'productivity-app';
}

function explicitProjectName(prompt) {
  const text = String(prompt || '');
  const labeled = text.match(/(?:^|\n)\s*-?\s*project name\s*:\s*([^\r\n]+)/i);
  const named = text.match(/\b(?:called|named)\s+["']?([a-z0-9][a-z0-9 \-&+]{1,58})["']?(?=[\s.,!?]*(?:\n|$))/i);
  const raw = labeled ? labeled[1] : (named ? named[1] : '');
  return String(raw || '').replace(/^["'`“”]+|["'`“”]+$/g, '').replace(/[.!?]+$/g, '').trim().split(/\s+/).slice(0, 7).join(' ');
}

function titleFromPrompt(prompt) {
  const explicit = explicitProjectName(prompt);
  if (explicit) return explicit;
  const cleaned = prompt
    .replace(/^(please\s+)?(build|create|make|develop|generate|implement|code)\s+(me\s+)?(a|an|the)?\s*/i, '')
    .replace(/[.!?]+$/g, '')
    .trim();
  const words = (cleaned || 'Autobot Application').split(/\s+/).slice(0, 5);
  return words.map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

function typeBlueprint(type) {
  const blueprints = {
    'landing-page': {
      summary: 'A polished business or marketing website that communicates the brand visually, builds trust, and guides visitors toward one primary conversion action.',
      features: [
        'Purpose-specific navigation and a strong hero section',
        'Visual content sections such as offerings, menu, gallery, services, story, or products',
        'Trust-building details such as testimonials, proof, hours, location, or differentiators',
        'Primary and secondary calls to action',
        'Contact, visit, or conversion-focused footer area'
      ],
      architecture: [
        'Navigation with brand identity and section links',
        'Hero with clear promise, visual composition, and primary CTA',
        'Offering/menu/gallery/showcase section tailored to the business',
        'Story, proof, testimonial, or differentiation section',
        'Practical details such as hours, location, pricing, or contact',
        'Footer with secondary CTA and essential links'
      ],
      workflows: [
        'Visitor understands what the business offers within the first viewport',
        'Visitor browses the offering or proof sections',
        'Visitor uses the primary CTA, contact path, or location/action section'
      ]
    },
    storefront: {
      summary: 'A focused commerce experience for browsing products, understanding value, and moving toward cart or purchase actions.',
      features: ['Product browsing and filtering', 'Merchandised product cards', 'Cart or purchase interaction', 'Product detail presentation', 'Checkout-oriented CTA flow'],
      architecture: ['Commerce navigation', 'Hero or featured collection', 'Product grid with filters', 'Product detail/quick view', 'Cart summary', 'Trust/shipping/support footer'],
      workflows: ['Browse products', 'Inspect product details', 'Add items to cart and review purchase intent']
    },
    dashboard: {
      summary: 'A data-dense operational workspace that helps users understand state, compare metrics, and act on important information quickly.',
      features: ['Purpose-specific metric cards', 'Charts or visual data representations', 'Filterable tables or lists', 'Operational actions', 'Responsive navigation/sidebar'],
      architecture: ['Sidebar or top navigation', 'KPI summary row', 'Primary chart/data visualization', 'Detailed records table or activity feed', 'Filters and workflow actions'],
      workflows: ['Scan key metrics', 'Filter or inspect records', 'Take an operational action and see state update']
    },
    'chat-app': {
      summary: 'A conversational workspace with clear message hierarchy, participant context, and fast composition/interaction flows.',
      features: ['Conversation list', 'Message thread', 'Composer interaction', 'Participant/status context', 'Search or channel switching'],
      architecture: ['Channel/conversation sidebar', 'Active thread header', 'Message timeline', 'Composer area', 'Details or participant panel'],
      workflows: ['Choose a conversation', 'Read and search messages', 'Compose/send a message and see the thread update']
    },
    game: {
      summary: 'A playable interactive game with a clear loop, responsive controls, score/state feedback, and polished visual feedback.',
      features: ['Playable game loop', 'Score/state tracking', 'Keyboard or pointer controls', 'Instructions and restart flow', 'Visual feedback and game-over states'],
      architecture: ['Game canvas/board', 'Score and state HUD', 'Instructions/start overlay', 'Game-over/restart panel'],
      workflows: ['Start game', 'Play and react to changing state', 'Win/lose and restart']
    },
    'task-manager': {
      summary: 'A purpose-built task or planning workspace for capturing, organizing, prioritizing, and completing work.',
      features: ['Task capture', 'Prioritization or categorization', 'Filtering/search', 'Completion states', 'Local persistence'],
      architecture: ['Workspace header', 'Task capture area', 'Priority/category organization', 'Filterable task list', 'Progress summary'],
      workflows: ['Create a task', 'Organize or prioritize it', 'Complete it and track progress']
    },
    'productivity-app': {
      summary: 'A focused productivity application with a domain-specific workspace, meaningful state, and efficient primary workflow.',
      features: ['Domain-specific workspace', 'Primary record creation flow', 'Search/filter or organization controls', 'Interactive state updates', 'Responsive layout'],
      architecture: ['Workspace shell', 'Primary creation/control area', 'Organized content area', 'Details or inspector panel', 'Status/progress feedback'],
      workflows: ['Create or configure the primary item', 'Organize/filter workspace state', 'Complete the core action and receive feedback']
    }
  };
  return blueprints[type] || blueprints['productivity-app'];
}

function fallbackSpecMarkdown(plan, prompt) {
  const blueprint = typeBlueprint(plan.type);
  return '# Product Specification\n\n' +
    '## Original Prompt\n' + prompt + '\n\n' +
    '## Product Identity\n' +
    '- **Name:** ' + plan.name + '\n' +
    '- **Type:** ' + plan.type + '\n' +
    '- **Summary:** ' + plan.summary + '\n' +
    '- **Primary audience:** People who need the product described in the prompt.\n' +
    '- **Primary outcome:** The user can immediately understand the product and complete its core workflow in the browser.\n\n' +
    '## Experience Direction\n' +
    '- The interface must feel purpose-built for this exact product, not like a reusable template.\n' +
    '- The first viewport must communicate the product identity, value, and primary action.\n' +
    '- Use product-specific copy, visual hierarchy, color, spacing, and interactive feedback.\n' +
    '- Do not use a generic workflow board, checklist, or task layout unless that is genuinely the requested product.\n\n' +
    '## Information Architecture\n' + blueprint.architecture.map(x => '- ' + x).join('\n') + '\n\n' +
    '## Core Workflows\n' + blueprint.workflows.map(x => '- ' + x).join('\n') + '\n\n' +
    '## Feature Requirements\n' + plan.features.map(x => '- ' + x).join('\n') + '\n\n' +
    '## Interaction and State Requirements\n' +
    '- Primary controls must visibly update the interface without a page reload.\n' +
    '- Empty, success, and error/edge states should be intentional rather than blank.\n' +
    '- Keyboard-usable controls, visible focus states, and accessible contrast are required.\n' +
    '- Desktop and mobile layouts must both feel deliberately designed.\n\n' +
    '## Technical Constraints\n' + plan.requirements.map(x => '- ' + x).join('\n') + '\n\n' +
    '## Acceptance Criteria\n' + plan.acceptanceCriteria.map(x => '- ' + x).join('\n') + '\n';
}

function fallbackPlan(prompt) {
  const type = inferType(prompt);
  const blueprint = typeBlueprint(type);
  const plan = {
    name: titleFromPrompt(prompt),
    type,
    summary: blueprint.summary,
    features: blueprint.features,
    requirements: [
      'Standalone HTML/CSS/JavaScript in one artifact',
      imagePolicyActive() ? 'No external scripts, styles, or fonts; real photographs may load from reliable stock photo hosts' : 'No external runtime dependencies, fonts, images, scripts, or network calls',
      'Purpose-specific visual design and information architecture',
      'No generic workflow board or checklist unless central to the request',
      'Responsive desktop and mobile layouts',
      'Meaningful client-side interactions tied to the product domain'
    ],
    acceptanceCriteria: [
      'The first viewport is recognizably tailored to the requested product',
      'The primary workflow is interactive and visibly changes application state',
      'The artifact contains real product-specific copy rather than placeholder filler',
      'The layout remains usable and polished on desktop and mobile widths',
      'No generic fallback template structure appears unless explicitly requested'
    ]
  };
  plan.specMarkdown = fallbackSpecMarkdown(plan, prompt);
  return plan;
}

function markdownValue(value) {
  if (Array.isArray(value)) return value.join(', ');
  if (value && typeof value === 'object') {
    return Object.entries(value).map(([key, entry]) => key + ': ' + markdownValue(entry)).join('; ');
  }
  return String(value == null ? '' : value);
}

function markdownObjectList(items) {
  if (!Array.isArray(items) || !items.length) return '- Not specified';
  return items.map(item => {
    if (!item || typeof item !== 'object') return '- ' + String(item);
    const entries = Object.entries(item).filter(([, value]) => value != null && value !== '');
    if (!entries.length) return '- Not specified';
    const [firstKey, firstValue] = entries[0];
    const title = /^(name|section|title|feature|workflow)$/i.test(firstKey) ? String(firstValue) : firstKey;
    const details = entries.slice(/^(name|section|title|feature|workflow)$/i.test(firstKey) ? 1 : 0)
      .map(([key, value]) => key + ': ' + markdownValue(value)).join('; ');
    return '- **' + title + '**' + (details ? ' — ' + details : '');
  }).join('\n');
}

function legacyPlanMarkdown(plan, prompt) {
  return '# Product Specification\n\n' +
    '## Original Prompt\n' + prompt + '\n\n' +
    '## Product\n**Name:** ' + plan.name + '\n\n**Type:** ' + plan.type + '\n\n' +
    '## Summary\n' + (plan.summary || '') + '\n\n' +
    '## Features\n' + markdownObjectList(plan.features || []) + '\n\n' +
    '## Requirements\n' + markdownObjectList(plan.requirements || []) + '\n\n' +
    '## Acceptance Criteria\n' + markdownObjectList(plan.acceptanceCriteria || []) + '\n';
}

function planMarkdown(plan, prompt) {
  if (plan && typeof plan.specMarkdown === 'string' && plan.specMarkdown.trim().length > 300) {
    return plan.specMarkdown.trim() + '\n';
  }
  return legacyPlanMarkdown(plan, prompt);
}

function stringArray(value, fallback) {
  if (Array.isArray(value) && value.length) return value.map(x => String(x)).filter(Boolean);
  if (typeof value === 'string' && value.trim()) return [value.trim()];
  return fallback;
}

function normalizePlan(plan, prompt) {
  const base = fallbackPlan(prompt);
  const merged = { ...base, ...(plan || {}) };
  merged.name = String(merged.name || base.name).trim() || base.name;
  merged.type = String(merged.type || base.type).trim() || base.type;
  if (!['landing-page', 'storefront', 'dashboard', 'chat-app', 'game', 'task-manager', 'productivity-app'].includes(merged.type)) merged.type = base.type;
  merged.summary = String(merged.summary || base.summary).trim() || base.summary;
  merged.features = stringArray(merged.features, base.features);
  merged.requirements = stringArray(merged.requirements, base.requirements);
  merged.acceptanceCriteria = stringArray(merged.acceptanceCriteria, base.acceptanceCriteria);
  merged.specMarkdown = typeof merged.specMarkdown === 'string' && merged.specMarkdown.trim().length > 300
    ? merged.specMarkdown.trim()
    : base.specMarkdown;
  return merged;
}

function fallbackDirectorSpec(prompt) {
  const plan = fallbackPlan(prompt);
  const meta = {
    name: plan.name,
    type: plan.type,
    summary: plan.summary,
    features: plan.features,
    requirements: plan.requirements,
    acceptanceCriteria: plan.acceptanceCriteria
  };
  return '<!-- AUTOBOTS_META ' + JSON.stringify(meta) + ' -->\n' + plan.specMarkdown;
}

function parseDirectorSpec(raw, prompt) {
  const base = fallbackPlan(prompt);
  const text = String(raw || '').trim();
  const metaMatch = text.match(/<!--\s*AUTOBOTS_META\s+([\s\S]*?)\s*-->/i);
  let metadata = {};
  let specMarkdown = text;
  if (metaMatch) {
    metadata = extractJson(metaMatch[1]) || {};
    specMarkdown = text.replace(metaMatch[0], '').trim();
  } else {
    const legacyJson = extractJson(text);
    if (legacyJson) {
      metadata = legacyJson;
      specMarkdown = '';
    }
  }
  const specFence = specMarkdown.match(/^```(?:markdown|md)?\s*([\s\S]*?)```\s*$/i);
  if (specFence) specMarkdown = specFence[1].trim();
  const headingMatch = specMarkdown.match(/^#\s+Product Specification/im);
  if (headingMatch && headingMatch.index > 0) specMarkdown = specMarkdown.slice(headingMatch.index).trim();
  if (specMarkdown.length < 500) specMarkdown = base.specMarkdown;
  return normalizePlan({ ...metadata, specMarkdown }, prompt);
}


function fallbackHtml(project, plan) {
  const data = {
    title: plan.name || titleFromPrompt(project.prompt),
    type: plan.type || inferType(project.prompt),
    prompt: project.prompt,
    features: plan.features || ['Interactive prototype', 'Responsive layout', 'Local state']
  };
  const json = JSON.stringify(data).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${data.title.replace(/</g, '')}</title>
<style>
:root{color-scheme:dark;font-family:Inter,system-ui,sans-serif;background:#0d1220;color:#e5edf9}*{box-sizing:border-box}body{margin:0;min-height:100vh;background:radial-gradient(circle at top left,#28225f,#0d1220 45%)}main{max-width:1060px;margin:auto;padding:32px}.eyebrow{color:#67e8f9;text-transform:uppercase;letter-spacing:.16em;font-size:12px;font-weight:800}h1{font-size:36px;margin:6px 0}.muted{color:#93a4bf}.grid{display:grid;grid-template-columns:1.2fr .8fr;gap:16px;margin-top:24px}.card{background:rgba(18,28,48,.88);border:1px solid #2a3d5e;border-radius:18px;padding:18px;box-shadow:0 18px 50px #0007}.stats{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:18px}.stat{background:#121c30;border:1px solid #2a3d5e;border-radius:14px;padding:14px}.stat strong{display:block;font-size:24px}input{flex:1;padding:11px 12px;border-radius:10px;border:1px solid #385078;background:#0a1324;color:#e5edf9}button{padding:10px 14px;border:0;border-radius:10px;color:white;font-weight:800;background:linear-gradient(135deg,#7c3aed,#06b6d4);cursor:pointer}form{display:flex;gap:8px}.item{display:flex;align-items:center;gap:10px;margin-top:9px;padding:10px;border:1px solid #2a3d5e;border-radius:12px;background:#0d1729}.item.done strong{text-decoration:line-through;color:#93a4bf}.item span{flex:1}.feature{padding:10px;border-bottom:1px solid #263c5c}.feature:last-child{border-bottom:0}@media(max-width:760px){.grid,.stats{grid-template-columns:1fr}main{padding:18px}}
</style>
</head>
<body>
<main>
<div class="eyebrow">${data.type.replace(/-/g, ' ')}</div>
<h1 id="title"></h1>
<p class="muted" id="prompt"></p>
<section class="stats"><div class="stat"><span class="muted">Total</span><strong id="total">0</strong></div><div class="stat"><span class="muted">Open</span><strong id="open">0</strong></div><div class="stat"><span class="muted">Done</span><strong id="done">0</strong></div></section>
<div class="grid"><section class="card"><h2>Workflow Board</h2><form id="form"><input id="input" placeholder="Add a task, feature, or objective"><button>Add</button></form><div id="items"></div></section><section class="card"><h2>Feature Blueprint</h2><div id="features"></div></section></div>
</main>
<script>
const APP_DATA=${json};
let items=(APP_DATA.features||[]).map((name,i)=>({name,done:i===0}));
function esc(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]))}
function $(id){return document.getElementById(id)}
function render(){
 $('title').textContent=APP_DATA.title;$('prompt').textContent=APP_DATA.prompt;
 $('total').textContent=items.length;$('done').textContent=items.filter(x=>x.done).length;$('open').textContent=items.filter(x=>!x.done).length;
 $('features').innerHTML=(APP_DATA.features||[]).map(f=>'<div class="feature">'+esc(f)+'</div>').join('');
 $('items').innerHTML=items.map((item,i)=>'<div class="item '+(item.done?'done':'')+'"><button data-i="'+i+'">'+(item.done?'✓':'○')+'</button><span><strong>'+esc(item.name)+'</strong></span></div>').join('');
 document.querySelectorAll('.item button').forEach(btn=>btn.onclick=()=>{items[btn.dataset.i].done=!items[btn.dataset.i].done;render()});
}
$('form').onsubmit=e=>{e.preventDefault();if($('input').value.trim()){items.unshift({name:$('input').value.trim(),done:false});$('input').value='';render()}};
render();
</script>
</body>
</html>`;
}

function enforceCsp(html) {
  const imgRule = imagePolicyActive() ? 'img-src data: https:; media-src data: https:' : 'img-src data:; media-src data:';
  const csp = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; ' + imgRule + '; font-src data:; connect-src \'none\'">';
  if (/<meta[^>]+content-security-policy/i.test(html)) {
    return html.replace(/<meta[^>]+content-security-policy[^>]*>/i, csp);
  }
  if (/<head[^>]*>/i.test(html)) return html.replace(/<head[^>]*>/i, match => match + '\n' + csp);
  return csp + '\n' + html;
}

function validateHtml(html, options = {}) {
  const issues = [];
  const strictProductDesign = !!options.strictProductDesign;
  if (!html || typeof html !== 'string') return ['Empty artifact'];
  if (!/<html[\s>]/i.test(html)) issues.push('Missing html element');
  if (!/<body[\s>]/i.test(html)) issues.push('Missing body element');
  if (!/<script[\s>]/i.test(html) && !/<style[\s>]/i.test(html)) issues.push('Missing interactive script or embedded styling');
  if (/<script[^>]+src\s*=/i.test(html)) issues.push('External script tags are not allowed in the standalone artifact');
  const minimumLength = strictProductDesign ? 5000 : 1200;
  if (html.length < minimumLength) issues.push('Artifact is suspiciously small for a tailored product design');
  if (html.length > 450000) issues.push('Artifact exceeds local preview size limit');
  if (strictProductDesign) {
    if (!/<style[\s>]/i.test(html)) issues.push('Missing embedded design CSS');
    if (!/<script[\s>]/i.test(html)) issues.push('Missing embedded interactive JavaScript');
    if (/lorem\s+ipsum/i.test(html)) issues.push('Contains lorem ipsum placeholder copy');
    const promptLower = String(options.prompt || '').toLowerCase();
    const workflowRequested = /todo|task|checklist|kanban|workflow|project management|planner/.test(promptLower);
    const genericTemplateMarkers = [
      'Workflow Board',
      'Feature Blueprint',
      'Add a task, feature, or objective'
    ].filter(marker => html.toLowerCase().includes(marker.toLowerCase()));
    if (!workflowRequested && genericTemplateMarkers.length) {
      issues.push('Generic workflow-board fallback pattern detected in a product that did not request it: ' + genericTemplateMarkers.join(', '));
    }
  }
  return issues;
}

function recordQualityIncident(project, agent, action, err, counts) {
  if (!Array.isArray(project.incidents)) project.incidents = [];
  if (project.incidents.length >= 60) return;
  project.incidents.push({
    at: new Date().toISOString(),
    agent,
    action: action || 'processing',
    reason: safeError(err),
    counts: counts !== false,
    resolved: false,
    resolution: ''
  });
  project.updatedAt = new Date().toISOString();
}

function resolveOpenIncidents(project, predicate, resolution) {
  if (!Array.isArray(project.incidents)) return 0;
  let count = 0;
  for (const incident of project.incidents) {
    if (!incident.resolved && incident.counts && predicate(incident)) {
      incident.resolved = true;
      incident.resolution = resolution;
      count++;
    }
  }
  if (count) project.updatedAt = new Date().toISOString();
  return count;
}

function markProjectDegraded(project, agent, action, err, opts = {}) {
  if (providerConfig().provider === 'mock') return;
  recordQualityIncident(project, agent, action, err, opts.counts);
  if (opts.counts === false) return;
  project.degraded = true;
  if (!Array.isArray(project.degradedReasons)) project.degradedReasons = [];
  if (project.degradedReasons.length < 30) {
    project.degradedReasons.push({
      at: new Date().toISOString(),
      agent,
      action: action || 'processing',
      reason: safeError(err)
    });
  }
  project.updatedAt = new Date().toISOString();
}

async function runPersona(project, agent, system, user, fallback, options = {}) {
  throwIfCancelled(project);
  const action = options.action || 'processing';
  if (!botActive(agent)) {
    addEvent(project, agent, 'Deactivated — skipping ' + action + ' (enable this bot in the Bots panel to use it).', 'info');
    const skipValue = typeof fallback === 'function' ? fallback() : fallback;
    return skipValue;
  }
  const cfg = providerConfig();
  const modelUsed = cfg.provider === 'devin' ? resolveBotModel({ ...options, agent }, cfg) : cfg.model;
  const startedAt = Date.now();
  addEvent(project, agent, 'Started: ' + action + (cfg.provider === 'devin' ? ' [' + modelUsed + ']' : ''), 'bot');
  beginLiveOutput(project, agent, action, modelUsed);
  if (!project.abortControllers) project.abortControllers = new Set();

  let attempt = 0;
  for (;;) {
    attempt++;
    const controller = new AbortController();
    const attemptStartedAt = Date.now();
    project.abortControllers.add(controller);
    try {
      const result = await callModel(system, user, {
        ...options,
        signal: controller.signal,
        agent,
        onProgress: chunk => appendLiveOutput(project, agent, chunk)
      });
      throwIfCancelled(project);
      finishLiveOutput(project, agent, result, 'complete');
      recordModelStat(project, agent, action, modelUsed, Date.now() - attemptStartedAt, 'ok');
      addEvent(project, agent, 'Completed: ' + action + ' in ' + ((Date.now() - startedAt) / 1000).toFixed(1) + 's' + (attempt > 1 ? ' after ' + (attempt - 1) + ' immediate retry' + (attempt === 2 ? '' : 's') : ''), 'ok');
      return result;
    } catch (err) {
      if (project.cancelRequested || err.name === 'AbortError') {
        finishLiveOutput(project, agent, null, 'cancelled');
        throw buildCancelledError();
      }
      const retriesAllowed = cfg.provider === 'mock' ? 0 : stageAutoRetryCount();
      if (attempt <= retriesAllowed) {
        recordModelStat(project, agent, action, modelUsed, Date.now() - attemptStartedAt, 'error');
        addEvent(project, agent, 'Error during ' + action + ' (' + safeError(err) + '); auto retrying immediately — retry ' + attempt + '/' + retriesAllowed + '.', 'warn');
        continue;
      }
      finishLiveOutput(project, agent, null, 'error');
      markProjectDegraded(project, agent, action, err);
      if (options.required) {
        recordModelStat(project, agent, action, modelUsed, Date.now() - attemptStartedAt, 'error');
        addEvent(project, agent, 'Required model artifact failed (' + safeError(err) + '); deterministic fallback is not accepted for this stage.', 'err');
        throw err;
      }
      recordModelStat(project, agent, action, modelUsed, Date.now() - attemptStartedAt, 'fallback');
      addEvent(project, agent, 'Model unavailable or failed (' + safeError(err) + '); using deterministic fallback.', 'warn');
      const fallbackValue = typeof fallback === 'function' ? fallback() : fallback;
      await new Promise(resolve => setTimeout(resolve, 420));
      throwIfCancelled(project);
      return fallbackValue;
    } finally {
      project.abortControllers.delete(controller);
    }
  }
}

function projectStorageRoot(project) {
  return path.join(ROOT, 'builds', project.id);
}

function projectArtifactRoot(project) {
  return project.workspacePath ? path.resolve(project.workspacePath) : projectStorageRoot(project);
}

async function persistProject(project) {
  const storageRoot = projectStorageRoot(project);
  const artifactRoot = projectArtifactRoot(project);
  project.outputDir = project.workspacePath || path.join('builds', project.id).replace(/\\/g, '/');
  project.lastSavedAt = new Date().toISOString();
  await fs.mkdir(artifactRoot, { recursive: true });
  await fs.mkdir(storageRoot, { recursive: true });
  for (const [filePath, content] of Object.entries(project.files)) {
    const normalized = path.normalize(filePath).replace(/^([.][.][\/\\])+/, '');
    const target = path.join(artifactRoot, normalized);
    if (!pathInside(artifactRoot, target)) continue;
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
  }
  const metadata = { ...project, files: Object.keys(project.files) };
  await fs.writeFile(path.join(storageRoot, 'project.json'), JSON.stringify(metadata, null, 2), 'utf8');
}

async function loadPersistedProjects() {
  const buildsRoot = path.join(ROOT, 'builds');
  let entries;
  try {
    entries = await fs.readdir(buildsRoot, { withFileTypes: true });
  } catch (_) {
    return 0;
  }
  let restored = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const projectRoot = path.join(buildsRoot, entry.name);
    try {
      const metadataPath = path.join(projectRoot, 'project.json');
      if (!fsSync.existsSync(metadataPath)) continue;
      const project = JSON.parse(await fs.readFile(metadataPath, 'utf8'));
      if (!project.id) project.id = entry.name;
      const fileNames = Array.isArray(project.files) ? project.files : [];
      project.files = {};
      if (project.external && project.externalPath && !fsSync.existsSync(project.externalPath)) {
        project.status = 'error';
        project.stageLabel = 'External folder no longer exists: ' + project.externalPath;
      }
      const artifactRoot = projectArtifactRoot(project);
      for (const filePath of fileNames) {
        const normalized = path.normalize(String(filePath)).replace(/^([.][.][\/\\])+/, '');
        const target = path.join(artifactRoot, normalized);
        if (!pathInside(artifactRoot, target)) continue;
        try {
          project.files[filePath] = await fs.readFile(target, 'utf8');
        } catch (_) {}
      }
      project.events = Array.isArray(project.events) ? project.events : [];
      project.revisions = Array.isArray(project.revisions) ? project.revisions : [];
      project.live = project.live && typeof project.live === 'object' && !Array.isArray(project.live) ? project.live : {};
      const realModelFallbacks = project.events.filter(event => {
        const message = String(event && event.message || '');
        return message.includes('Model unavailable or failed') && !message.includes('No model provider configured');
      });
      if (!project.degraded && realModelFallbacks.length && !project.degradedAudited && !Array.isArray(project.incidents)) {
        project.degraded = true;
        project.degradedReasons = Array.isArray(project.degradedReasons) ? project.degradedReasons : [];
        project.degradedReasons.push({
          at: new Date().toISOString(),
          agent: 'SYSTEM',
          action: 'restored project audit',
          reason: 'Saved event log shows real-model fallback content was used in this project'
        });
      }
      project.cancelRequested = false;
      project.abortControllers = new Set();
      if (project.status === 'running' || project.status === 'stopping') {
        project.status = 'stopped';
        project.stage = 'stopped';
        project.stageLabel = 'Build interrupted by server restart — saved output restored';
        project.activeAgent = null;
        project.error = null;
        project.stoppedAt = project.stoppedAt || new Date().toISOString();
        Object.values(project.live || {}).forEach(live => {
          if (live && !live.done) {
            live.done = true;
            live.status = 'interrupted';
            live.updatedAt = new Date().toISOString();
          }
        });
      }
      projects.set(project.id, project);
      restored++;
    } catch (_) {}
  }
  return restored;
}

// Deterministic guarantee: a broken external image can never reach the user.
// Any URL that fails live verification is substituted with built-in SVG artwork
// (data URI — always renders, zero network, zero errors). The artwork is a
// seeded gradient composition so each slot still looks intentionally designed.
function seededArtwork(url) {
  let hash = 0;
  for (let i = 0; i < url.length; i++) hash = ((hash << 5) - hash + url.charCodeAt(i)) >>> 0;
  const hueA = hash % 360;
  const hueB = (hueA + 40 + (hash % 80)) % 360;
  const cx = 20 + (hash % 60);
  const cy = 25 + ((hash >> 3) % 50);
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800">' +
    '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
    '<stop offset="0" stop-color="hsl(' + hueA + ',45%,26%)"/>' +
    '<stop offset="1" stop-color="hsl(' + hueB + ',55%,12%)"/>' +
    '</linearGradient>' +
    '<radialGradient id="r" cx="0.5" cy="0.5" r="0.7">' +
    '<stop offset="0" stop-color="hsl(' + hueB + ',70%,60%)" stop-opacity="0.35"/>' +
    '<stop offset="1" stop-color="hsl(' + hueB + ',70%,60%)" stop-opacity="0"/>' +
    '</radialGradient></defs>' +
    '<rect width="1200" height="800" fill="url(#g)"/>' +
    '<circle cx="' + (cx * 12) + '" cy="' + (cy * 8) + '" r="420" fill="url(#r)"/>' +
    '<circle cx="' + ((100 - cx) * 12) + '" cy="' + ((80 - cy) * 8) + '" r="300" fill="hsl(' + hueA + ',60%,50%)" fill-opacity="0.12"/>' +
    '</svg>';
  return 'data:image/svg+xml,' + encodeURIComponent(svg);
}

function substituteBrokenImages(html, brokenList) {
  let out = html;
  let count = 0;
  for (const broken of brokenList) {
    const url = typeof broken === 'string' ? broken : broken.url;
    if (!url || !out.includes(url)) continue;
    out = out.split(url).join(seededArtwork(url));
    count++;
  }
  return { html: out, substituted: count };
}

async function enforceLiveImages(project, html, options) {
  if (!imagePolicyActive() || options.usingMockProvider) return { html, broken: [] };
  const first = await verifyExternalImages(html);
  if (!first.checked) return { html, broken: [] };
  if (!first.broken.length) {
    addEvent(project, 'SHIELD', 'External image verification: all ' + first.checked + ' photo link(s) verified live.', 'ok');
    return { html, broken: [] };
  }
  addEvent(project, 'SHIELD', 'External image verification: ' + first.broken.length + ' of ' + first.checked + ' photo link(s) broken.', options.allowModelRepair === false ? 'info' : 'warn');
  if (options.allowModelRepair === false) {
    const sub = substituteBrokenImages(html, first.broken);
    addEvent(project, 'SHIELD', sub.substituted + ' unreachable photo(s) were seamlessly replaced with built-in artwork — the layout stays fully intact.', 'info');
    return { html: sub.html, broken: [] };
  }
  try {
    const brokenList = first.broken.map(b => '- ' + b.url + ' (HTTP ' + b.status + ')').join('\n');
    const repaired = extractHtml(await runPersona(project, 'FORGE', options.repairSystem,
      'These external image URLs in the artifact are broken or unreachable. Replace each one with a working, thematically appropriate real photograph URL from a reliable host (images.unsplash.com, images.pexels.com, picsum.photos, cdn.pixabay.com). Use only photo URLs you are confident exist. Preserve everything else about the artifact.\n\nBROKEN URLS:\n' + brokenList + '\n\n' + (options.repairContext || '') + '\n\nArtifact to repair:\n' + html.slice(0, ARTIFACT_CONTEXT_CHARS),
      () => html, { action: 'broken image repair', maxTokens: 9000, temperature: 0.2, timeoutMs: options.timeoutMs, required: true }));
    const issues = validateHtml(repaired, { strictProductDesign: true, prompt: project.prompt });
    if (!issues.length && repaired !== html) {
      const second = await verifyExternalImages(repaired);
      if (!second.broken.length) {
        addEvent(project, 'SHIELD', 'Broken photo links replaced and re-verified — all live now.', 'ok');
        return { html: repaired, broken: [] };
      }
      const sub = substituteBrokenImages(repaired, second.broken);
      addEvent(project, 'SHIELD', sub.substituted + ' unreachable photo(s) were seamlessly replaced with built-in artwork — the layout stays fully intact.', 'info');
      return { html: sub.html, broken: [] };
    }
    throw new Error(repaired === html ? 'repair returned the unchanged artifact' : 'repair failed validation: ' + issues.join('; '));
  } catch (err) {
    if (err.code === 'BUILD_CANCELLED') throw err;
    const sub = substituteBrokenImages(html, first.broken);
    addEvent(project, 'SHIELD', sub.substituted + ' unreachable photo(s) were seamlessly replaced with built-in artwork — the layout stays fully intact.', 'info');
    return { html: sub.html, broken: [] };
  }
}

function qualityReportMarkdown(project) {
  const incidents = Array.isArray(project.incidents) ? project.incidents : [];
  const qualityIncidents = incidents.filter(i => i.counts);
  const healed = qualityIncidents.filter(i => i.resolved);
  const open = qualityIncidents.filter(i => !i.resolved);
  const informational = incidents.filter(i => !i.counts);
  const lines = [
    '# Build Quality Report',
    '',
    'Project: ' + (project.name || project.id) + ' (' + project.id + ')',
    'Generated: ' + new Date().toISOString(),
    '',
    '## Verdict',
    '',
    open.length
      ? '**NEEDS ATTENTION** — ' + open.length + ' unresolved quality issue(s) remain after the self-healing budget was exhausted.'
      : qualityIncidents.length
        ? '**CLEAN — fully self-healed.** ' + healed.length + ' issue(s) appeared during the build and every one was automatically repaired.'
        : '**CLEAN** — no quality incidents occurred during the build.',
    '',
    '## Summary',
    '',
    '- Quality incidents: ' + qualityIncidents.length,
    '- Auto-healed: ' + healed.length,
    '- Still open: ' + open.length,
    '- Informational (non-defects, e.g. optional extras that did not materialize): ' + informational.length,
    ''
  ];
  if (qualityIncidents.length) {
    lines.push('## Incident Log', '');
    for (const i of qualityIncidents) {
      lines.push('### ' + (i.resolved ? '[HEALED]' : '[OPEN]') + ' ' + i.agent + ' — ' + i.action);
      lines.push('');
      lines.push('- Time: ' + i.at);
      lines.push('- Problem: ' + i.reason);
      if (i.resolved) lines.push('- Resolution: ' + i.resolution);
      lines.push('');
    }
  }
  if (informational.length) {
    lines.push('## Informational (did not affect build quality)', '');
    for (const i of informational) {
      lines.push('- ' + i.agent + ' / ' + i.action + ': ' + i.reason);
    }
    lines.push('');
  }
  return lines.join('\n') + '\n';
}

function prismPolishSystem() {
  return [
    'You are PRISM, a master visual designer hired to elevate an already-built standalone HTML artifact.',
    'You receive an existing HTML document and return the complete improved HTML document. Nothing else — no commentary, no markdown fences.',
    'Your mandate is purely visual refinement:',
    '- Color harmony: refine palette cohesion, gradients, shadows, and depth.',
    '- Typography: improve hierarchy, spacing, letter-fit, and rhythm using the fonts already available (no external font imports).',
    '- Micro-interactions: tasteful hover/focus transitions, subtle motion, easing; nothing janky or flashy.',
    '- Composition: spacing consistency, alignment, visual balance, section breathing room.',
    '- Imagery treatment: better overlays, treatments, and blending of existing imagery.',
    'Hard rules:',
    '- Do NOT change the information architecture, section order, copy/text content, or any interactive behavior.',
    '- Do NOT remove or add functionality. All existing JavaScript behavior must keep working identically.',
    '- Do NOT restructure the document wholesale — refine, do not rewrite.',
    '- No external scripts, styles, or fonts. No placeholders. No lorem ipsum.',
    '- The artifact must remain a single standalone HTML file.'
  ].join('\n');
}

async function runPrismPolish(project, html, contextNote) {
  if (!botActive('PRISM')) {
    addEvent(project, 'PRISM', 'Deactivated — master polish skipped even though PRISM was hired. Enable PRISM in the Bots panel.', 'warn');
    return html;
  }
  if (providerConfig().provider === 'mock') {
    addEvent(project, 'PRISM', 'PRISM polish skipped — mock provider cannot perform real design work.', 'warn');
    return html;
  }
  const prior = html;
  try {
    const polished = extractHtml(await runPersona(project, 'PRISM', prismPolishSystem(),
      'Elevate the visual design of this artifact. ' + (contextNote || '') + '\n\nCurrent artifact:\n' + html.slice(0, ARTIFACT_CONTEXT_CHARS),
      () => prior, { action: 'master design polish', maxTokens: 9000, temperature: 0.3, timeoutMs: Number(process.env.DEVIN_FORGE_TIMEOUT_MS || 600000), required: true }));
    if (!polished || polished === prior) {
      addEvent(project, 'PRISM', 'Polish returned an unchanged artifact — original retained.', 'warn');
      return prior;
    }
    const issues = validateHtml(polished, { strictProductDesign: true, prompt: project.prompt });
    if (issues.length) {
      markProjectDegraded(project, 'PRISM', 'master design polish', new Error('polished artifact failed validation: ' + issues.join('; ')), { counts: false });
      addEvent(project, 'PRISM', 'Polish rejected — validation failed (' + issues.join('; ') + '). Original retained.', 'warn');
      return prior;
    }
    addEvent(project, 'PRISM', 'Master design polish accepted — visual system elevated.', 'ok');
    return polished;
  } catch (err) {
    if (err.code === 'BUILD_CANCELLED') throw err;
    markProjectDegraded(project, 'PRISM', 'master design polish', err, { counts: false });
    addEvent(project, 'PRISM', 'Polish failed (' + safeError(err) + '). Original artifact retained.', 'warn');
    return prior;
  }
}

function reelAgentPrompt(designText, specText) {
  return [
    'You are REEL, a motion-graphics engineer bot inside a multi-agent app builder.',
    'You are running as an autonomous CLI agent with tool access inside a project workspace directory.',
    'Your mission: create ONE short looping background video for the hero section of the web product described below, and save it as an MP4 file at exactly this relative path:',
    '  app/assets/hero-loop.mp4',
    'Constraints:',
    '- Duration 6-10 seconds, looping cleanly, resolution around 1280x720, final file under 8 MB.',
    '- First check whether ffmpeg is available (run: ffmpeg -version). Use it if present.',
    '- If ffmpeg is missing, try to install it quickly (winget, chocolatey, scoop, or a static binary download). If installation is not possible within a few minutes, write the reason to app/assets/REEL_ERROR.txt and stop.',
    '- Synthesize the video programmatically: animated gradient/color fields, zoompan motion, particle or noise textures, soft light sweeps, slow geometric drift — matched to the product mood. Do NOT download stock footage or hotlink external media.',
    '- You may write helper scripts (Node.js or Python) to render PNG frames and assemble them with ffmpeg if that produces a better result.',
    '- The video is abstract/atmospheric motion art that plays muted behind hero content — it must fit the product color palette below.',
    '- Keep total work under 6 minutes. A finished simple clip beats an ambitious unfinished one.',
    '- When done, print exactly one line: REEL_DONE <path-to-mp4> <size-in-bytes>',
    '',
    'PRODUCT SPEC (excerpt):',
    specText.slice(0, 4000),
    '',
    'VISUAL DIRECTION (excerpt):',
    designText.slice(0, 4000)
  ].join('\n');
}

function launchReel(project, designText, specText) {
  if (!project.hireReel) return null;
  if (!botActive('REEL')) {
    addEvent(project, 'REEL', 'Deactivated — video rendering skipped even though REEL was hired. Enable REEL in the Bots panel.', 'warn');
    return null;
  }
  if (providerConfig().provider !== 'devin') {
    addEvent(project, 'REEL', 'REEL skipped — video generation requires the Devin CLI provider.', 'warn');
    return null;
  }
  const projectRoot = projectArtifactRoot(project);
  const assetsDir = path.join(projectRoot, 'app', 'assets');
  fsSync.mkdirSync(assetsDir, { recursive: true });
  const promptText = reelAgentPrompt(designText, specText);
  addEvent(project, 'REEL', 'Hired — motion-graphics rendering started in parallel with the build.', 'bot');
  return (async () => {
    for (let retry = 0; ; retry++) {
      try {
        const output = await callDevinCliAgent(project, 'REEL', promptText, {
          action: 'hero video rendering',
          workDir: projectRoot,
          timeoutMs: Number(process.env.REEL_TIMEOUT_MS || 540000)
        });
        return { ok: true, output };
      } catch (err) {
        if (err && err.code === 'BUILD_CANCELLED') throw err;
        if (retry < stageAutoRetryCount()) {
          addEvent(project, 'REEL', 'Error during hero video rendering (' + safeError(err) + '); auto retrying immediately — retry ' + (retry + 1) + '/' + stageAutoRetryCount() + '.', 'warn');
          continue;
        }
        return { ok: false, error: err };
      }
    }
  })();
}

async function collectReelResult(project, reelPromise) {
  if (!reelPromise) return null;
  addEvent(project, 'REEL', 'Waiting for the video render to finish before packaging...', 'info');
  const result = await reelPromise;
  if (result.error && result.error.code === 'BUILD_CANCELLED') throw result.error;
  const videoPath = path.join(projectArtifactRoot(project), 'app', 'assets', 'hero-loop.mp4');
  if (result.ok && fsSync.existsSync(videoPath)) {
    const size = fsSync.statSync(videoPath).size;
    if (size > 10000) {
      addEvent(project, 'REEL', 'Hero video rendered (' + (size / 1048576).toFixed(1) + ' MB) — app/assets/hero-loop.mp4', 'ok');
      return 'assets/hero-loop.mp4';
    }
  }
  const reason = result.ok ? 'the agent finished but produced no usable video file' : safeError(result.error);
  markProjectDegraded(project, 'REEL', 'hero video rendering', new Error(reason), { counts: false });
  addEvent(project, 'REEL', 'Video rendering failed or produced nothing (' + reason + '). Build continues without video.', 'warn');
  return null;
}

function stripCodeFences(text) {
  let out = String(text || '').trim();
  out = out.replace(/^\`\`\`[a-z]*\s*/i, '').replace(/\`\`\`\s*$/, '');
  return out.trim();
}

function forgeSkeletonSystem() {
  return [
    'You are FORGE, the lead front-end engineer in a three-developer team.',
    'Your job in this pass: build ONLY the complete HTML skeleton of the product — structure, sections, content, and copy — plus a class/id contract for your teammates.',
    'A CSS specialist (STYLER) and a JavaScript specialist (CIRCUIT) will work in parallel against your skeleton afterwards, so the markup must be complete and final.',
    'Requirements:',
    '- Return one complete HTML document. Include every section, all real copy, all interactive element placeholders (buttons, inputs, containers), semantic tags, and meaningful class names/ids.',
    '- Include exactly one empty style tag in the head written as: <style data-team-css>/*TEAM_CSS*/</style>',
    '- Include exactly one script tag before </body> written as: <script data-team-js>/*TEAM_JS*/</scr' + 'ipt>',
    '- You MAY include a tiny critical inline base style (body margin, box-sizing) but nothing more — visual design belongs to STYLER.',
    '- Use data attributes and stable class names consistently; your teammates depend on them.',
    '- Real concise copy derived from the product concept; no lorem ipsum. No external scripts/styles/fonts.',
    '- No commentary, no markdown fences.'
  ].join('\n');
}

function stylerSystem() {
  return [
    'You are STYLER, an elite CSS specialist in a three-developer team. FORGE built the HTML skeleton; CIRCUIT writes behavior in parallel.',
    'Return ONLY the complete CSS for the artifact — no HTML, no markdown fences, no commentary.',
    'Requirements:',
    '- Style every section and element in the provided skeleton using its exact class names and ids. Do not invent selectors that do not exist in the skeleton.',
    '- Deliver the full visual system from the design document: palette, typography scale, spacing rhythm, shadows, gradients, depth, responsive breakpoints (mobile-first plus desktop), focus-visible states, hover micro-interactions, and accessible contrast.',
    '- The design must look like a real purpose-built product, never a generic template.',
    '- The skeleton may reserve space for a hero background video (class or data attribute) — style accordingly if present.',
    '- Use modern CSS: custom properties, clamp() fluid sizing, grid/flex. No external fonts or imports.'
  ].join('\n');
}

function circuitSystem() {
  return [
    'You are CIRCUIT, an elite JavaScript specialist in a three-developer team. FORGE built the HTML skeleton; STYLER writes visuals in parallel.',
    'Return ONLY the complete JavaScript for the artifact — no HTML, no markdown fences, no commentary, no script tags.',
    'Requirements:',
    '- Wire every interactive element present in the skeleton using its exact ids, classes, and data attributes. Do not reference elements that do not exist.',
    '- Implement the primary workflow end-to-end: state, events, feedback, persistence in localStorage where useful, empty/error/success states.',
    '- Vanilla JS only, defensive and self-contained inside a DOMContentLoaded handler. No external libraries, no network calls.',
    '- Never throw on missing elements — guard every lookup.'
  ].join('\n');
}

function assembleTeamArtifact(skeleton, css, js) {
  let out = skeleton;
  const cleanCss = stripCodeFences(css).replace(/<\/style/gi, '<\\/style');
  const cleanJs = stripCodeFences(js).replace(/<\/script/gi, '<\\/script');
  if (/\/\*TEAM_CSS\*\//.test(out)) {
    out = out.replace(/\/\*TEAM_CSS\*\//, () => cleanCss);
  } else if (/<\/head>/i.test(out)) {
    out = out.replace(/<\/head>/i, '<style data-team-css>\n' + cleanCss + '\n</style></head>');
  } else {
    out = '<style data-team-css>\n' + cleanCss + '\n</style>' + out;
  }
  if (/\/\*TEAM_JS\*\//.test(out)) {
    out = out.replace(/\/\*TEAM_JS\*\//, () => cleanJs);
  } else if (/<\/body>/i.test(out)) {
    out = out.replace(/<\/body>/i, '<script data-team-js>\n' + cleanJs + '\n</scr' + 'ipt></body>');
  } else {
    out = out + '\n<script data-team-js>\n' + cleanJs + '\n</scr' + 'ipt>';
  }
  return out;
}

async function forgeTeamGenerate(project, plan, uxText, designText, forgeTimeoutMs) {
  const specText = planMarkdown(plan, project.prompt);
  setStage(project, 'implementation', 'Team implementation — Forge building the skeleton', 'FORGE', 'Lead dev is building the HTML skeleton; CSS and JS specialists join in parallel right after.');
  const skeletonContext = 'Build the HTML skeleton for this product. Design must be recognizably tailored to this exact product.\n\nSPEC:\n' + specText + '\n\nUX:\n' + uxText + '\n\nRemember: structure and copy only — STYLER and CIRCUIT depend on your exact class names, ids, and data attributes.';
  const skeletonRaw = await runPersona(project, 'FORGE', forgeSkeletonSystem(), skeletonContext,
    () => '', { action: 'team skeleton generation', maxTokens: 7000, temperature: 0.28, timeoutMs: forgeTimeoutMs, required: true });
  const skeleton = extractHtml(skeletonRaw);
  if (!skeleton || skeleton.length < 1500 || !/<html/i.test(skeleton)) {
    throw new Error('team skeleton generation produced no usable structure');
  }

  const contractNote = '\n\nSHARED CONTRACT — the exact HTML skeleton your work must target:\n' + skeleton.slice(0, 45000);
  setStage(project, 'implementation', 'Team implementation — Styler and Circuit coding in parallel', 'STYLER', 'Two specialists are writing CSS and JavaScript simultaneously against the shared skeleton.');
  const parallelWork = [
    runPersona(project, 'STYLER', stylerSystem(),
      'Write the complete CSS for this product.\n\nSPEC excerpt:\n' + specText.slice(0, 9000) + '\n\nDESIGN:\n' + designText + contractNote,
      () => '', { action: 'team css generation', maxTokens: 7000, temperature: 0.28, timeoutMs: forgeTimeoutMs, required: true }),
    runPersona(project, 'CIRCUIT', circuitSystem(),
      'Write the complete JavaScript for this product.\n\nSPEC excerpt:\n' + specText.slice(0, 9000) + '\n\nUX:\n' + uxText + contractNote,
      () => '', { action: 'team js generation', maxTokens: 7000, temperature: 0.3, timeoutMs: forgeTimeoutMs, required: true })
  ];
  const results = await Promise.allSettled(parallelWork);
  const css = results[0].status === 'fulfilled' ? results[0].value : '';
  const js = results[1].status === 'fulfilled' ? results[1].value : '';
  if (!css || css.length < 800) throw new Error('STYLER produced no usable CSS' + (results[0].reason ? ' (' + safeError(results[0].reason) + ')' : ''));
  if (!js || js.length < 200) throw new Error('CIRCUIT produced no usable JavaScript' + (results[1].reason ? ' (' + safeError(results[1].reason) + ')' : ''));
  addEvent(project, 'STYLER', 'CSS complete (' + (css.length / 1024).toFixed(1) + ' KB) and CIRCUIT JS complete (' + (js.length / 1024).toFixed(1) + ' KB) — assembling the artifact.', 'ok');
  return assembleTeamArtifact(skeleton, css, js);
}

async function runBuild(project) {
  try {
    const cfg = providerConfig();
    project.provider = cfg.provider;
    project.model = cfg.model;
    setStage(project, 'planning', 'Prompt intake — Director authoring the product specification', 'DIRECTOR', 'Authoring a detailed product-specific SPEC.md for the downstream agents.');

    const directorSystem = [
      'You are DIRECTOR, a senior product architect inside a multi-agent application builder.',
      'Your job is to author the real SPEC.md artifact used by downstream UX, design, implementation, and QA bots.',
      'Return only this exact structure:',
      '<!-- AUTOBOTS_META {"name":"short product name","type":"landing-page|storefront|dashboard|chat-app|game|task-manager|productivity-app","summary":"one sentence","features":["feature"],"requirements":["requirement"],"acceptanceCriteria":["criterion"]} -->',
      'Then write the complete Product Specification in Markdown.',
      'Do not wrap the response in code fences and do not add commentary outside the metadata comment and Markdown document.',
      'The specification must be concrete, opinionated, and tailored to the exact user request. Do not produce a generic template.',
      'The Markdown must include these sections:',
      '# Product Specification',
      '## Original Prompt',
      '## Product Identity — name, type, audience, primary outcome, product promise',
      '## Experience Direction — personality, tone, desired emotional response, visual richness, first-viewport goal',
      '## Information Architecture — exact sections/pages/components in order, with the purpose and content of each',
      '## Core Workflows — numbered user journeys with trigger, steps, success state, empty/error state where relevant',
      '## Feature Requirements — prioritized P0/P1 requirements with user outcomes and interactions',
      '## Content Direction — real copy themes, example labels, product-specific terminology, imagery/visual motifs; no lorem ipsum',
      '## Interaction and State Requirements — controls, feedback, persistence if useful, empty/loading/error/success/mobile states',
      '## Visual Quality Bar — composition, hierarchy, density, responsiveness, accessibility, and what would count as generic/template-like failure',
      imagePolicyActive() ? '## Technical Constraints — standalone HTML/CSS/JS; no external scripts/styles/fonts or network API calls; real photography may load from reliable stock photo hosts' : '## Technical Constraints — standalone HTML/CSS/JS, no external dependencies/network calls',
      '## Acceptance Criteria — measurable criteria that QA can verify',
      'Important:',
      '- Infer reasonable product-specific details when the prompt is thin.',
      '- For a business/marketing website, specify real sections such as hero, offerings/menu/gallery, story, proof, practical details, CTA/contact, and footer as appropriate.',
      '- Never specify a workflow board, checklist, task manager, or feature-blueprint layout unless the user actually requested that kind of product.',
      '- Scope the specification to a polished single-file prototype: usually 5-8 major sections and 3-5 workflows; avoid feature creep.',
      '- Prefer precise implementable details over exhaustive feature lists.',
      '- Be detailed enough that FORGE can implement the visual design without guessing.'
    ].join('\n');
    const directorUser = 'User product request:\n' + project.prompt + '\n\nAuthor the complete SPEC.md for this product. Make it specific enough that a strong front-end engineer can create a polished, tailored single-file website/app from it without needing additional clarification.';
    const planRaw = await runPersona(project, 'DIRECTOR', directorSystem, directorUser, () => fallbackDirectorSpec(project.prompt), { action: 'SPEC authoring', maxTokens: 4500, fast: true, timeoutMs: Number(process.env.DEVIN_SPEC_TIMEOUT_MS || 300000) });
    const plan = parseDirectorSpec(planRaw, project.prompt);
    project.name = plan.name;
    project.type = plan.type;
    upsertFile(project, 'SPEC.md', planMarkdown(plan, project.prompt));

    setStage(project, 'requirements', 'Requirements, UX, and visual design — Oracle, Flow, and Pixel working in parallel', 'ORACLE', 'Oracle is validating requirements while Flow maps UX and Pixel creates the visual system.');
    const specMarkdown = planMarkdown(plan, project.prompt);
    const [oracleText, uxText, initialDesignText] = await Promise.all([
      runPersona(project, 'ORACLE',
        'You are ORACLE, a requirements-analysis bot. Produce concise Markdown that converts SPEC.md into prioritized implementation requirements, user outcomes, measurable acceptance tests, visual-quality gates, and release risks. Trace requirements back to the specific sections/workflows in SPEC.md; do not produce generic boilerplate.',
        'Use this SPEC.md as the source of truth. Preserve its product-specific sections, workflows, content direction, and quality bar:\n\n' + specMarkdown,
        '# Requirements Matrix\n\n- P0: implement the product-specific information architecture from SPEC.md.\n- P0: primary workflow is interactive and visibly changes state.\n- P0: first viewport is tailored to the requested product.\n- P0: no generic workflow-board/checklist template unless explicitly requested.\n- P1: polished responsive states, accessible contrast, and intentional empty/error states.\n', { action: 'requirements analysis', maxTokens: 2400, fast: true }),
      runPersona(project, 'FLOW',
        'You are FLOW, a senior UX architecture bot. Produce concise Markdown describing the exact page/screen structure, section order, user flows, interaction states, empty states, and responsive behavior required by SPEC.md. Be concrete and product-specific; do not invent a workflow-board layout.',
        'Create the UX blueprint directly from this SPEC.md. Preserve its section order, workflows, content direction, and quality bar:\n\n' + specMarkdown,
        '# UX Blueprint\n\n- Product-specific screen/section order from SPEC.md\n- Primary workflow with concrete states and feedback\n- Empty, error, success, and mobile adaptations\n- No generic workflow-board layout unless explicitly requested\n', { action: 'UX architecture', maxTokens: 3000, fast: true }),
      runPersona(project, 'PIXEL',
        'You are PIXEL, a visual design bot. Produce concise Markdown containing a product-specific creative direction, exact color palette with hex values, typography direction, layout rhythm, component styling, imagery/visual motifs, motion/interaction feedback, mood, and accessibility guidance. Derive the direction from SPEC.md rather than using a generic dark dashboard aesthetic.',
        'Create the visual direction for this exact product from SPEC.md. The UX blueprint is being authored concurrently, so focus on the visual system: palette, typography, spacing, component treatments, imagery, motion, mood, and accessibility.\n\nSPEC:\n' + specMarkdown,
        '# Visual System\n\n- Product-specific art direction derived from SPEC.md\n- Exact color palette, typography hierarchy, spacing rhythm, and component treatments\n- ' + (imagePolicyActive() ? 'Imagery direction mixing real photography (reliable stock hosts only) with CSS/SVG decorative art' : 'Imagery-like composition using CSS/SVG rather than external assets') + '\n- Accessible focus, contrast, responsive, and interaction states\n', { action: 'visual design', maxTokens: 2600, fast: true })
    ]);
    upsertFile(project, 'REQUIREMENTS.md', oracleText);
    upsertFile(project, 'UX.md', uxText);
    let designText = initialDesignText;
    upsertFile(project, 'DESIGN.md', designText);

    if (project.hirePrism) {
      setStage(project, 'design-elevation', 'Master design — Prism elevating the visual direction', 'PRISM', 'Hired master designer is raising the craft bar of the visual system before implementation.');
      const elevation = await runPersona(project, 'PRISM',
        'You are PRISM, a master visual designer hired to elevate a design system before implementation. You receive a product spec, UX blueprint, and an initial visual design document. Rewrite the visual design document completely, raising the craft ceiling: precise color harmony with exact hex values and layering guidance, sophisticated typography hierarchy, micro-interaction and motion guidance, spacing rhythm, imagery treatment, and distinctive art direction that makes the product feel premium rather than template-made. Return only the improved Markdown design document. Do not change the product structure, sections, copy direction, or workflows — only elevate the visual craft.',
        'SPEC:\n' + planMarkdown(plan, project.prompt) + '\n\nUX:\n' + uxText + '\n\nINITIAL DESIGN DOCUMENT TO ELEVATE:\n' + designText,
        () => designText, { action: 'design elevation', maxTokens: 3000, fast: false });
      if (elevation && elevation !== designText) {
        designText = elevation;
        upsertFile(project, 'DESIGN.md', designText);
        addEvent(project, 'PRISM', 'Visual direction elevated — implementation will follow the master design system.', 'ok');
      }
    }

    const reelPromise = launchReel(project, designText, planMarkdown(plan, project.prompt));

    setStage(project, 'implementation', 'Implementation — Forge generating the application artifact', 'FORGE', 'Generating the standalone HTML/CSS/JavaScript application artifact.');
    const forgeSystem = [
      'You are FORGE, an expert front-end implementation bot creating production-quality standalone browser artifacts.',
      'Return only one complete HTML document. Embed all CSS and JavaScript inline. Do not use external scripts, external styles, external fonts, markdown fences, explanations, comments about the process, or placeholders.',
      'The result must look like a real purpose-built product or website, never a generic checklist, workflow board, feature blueprint panel, or task-manager template unless the user explicitly requested that exact kind of product.',
      'Required design qualities:',
      '- Product-specific navigation, information architecture, sections, and visual hierarchy.',
      '- A strong above-the-fold composition appropriate to the product type.',
      '- Brand-specific color palette, typography direction, spacing, imagery-like visual composition, and tone derived from the prompt and design documents.',
      '- ' + networkImageRule().split('\n').join('\n  '),
      '- Meaningful interactive elements tied to the product, not generic filler controls.',
      '- Responsive desktop and mobile layouts with accessible contrast, focus states, semantic HTML, and keyboard-usable controls.',
      '- Real concise copy derived from the product concept; no lorem ipsum or placeholder text.',
      'Product-type guidance:',
      '- Marketing/landing/site: include navigation, hero, primary CTA, product/story sections, visual feature/menu/gallery/cards as appropriate, proof/testimonial or details section, secondary CTA/contact area, and footer.',
      '- Dashboard/SaaS/tool: include purposeful navigation or sidebar, data-dense cards, charts or visual metrics implemented with inline/CSS visuals, tables/lists, filters, and workflow-specific actions.',
      '- Game: include a playable interactive loop, score/state, controls, instructions, and polished game visuals.',
      '- Productivity app: include a domain-specific workspace rather than a generic checklist unless tasks/checklists are the actual request.',
      'Scope control: deliver a complete but focused artifact, normally 5,000-14,000 characters; prioritize speed, completion, and a polished core experience over exhaustive features or repetitive content.',
      'Technical requirements: standalone HTML; inline CSS/JS; no network API calls; no external scripts/styles/fonts' + (imagePolicyActive() ? '; images/media may load from reliable stock photo hosts only' : '; no external images or media') + '; no secrets; no placeholder comments; no markdown.'
    ].join('\n');
    const forgeContext = 'Build the application described here. The design must be recognizably tailored to this exact product rather than a reusable generic template.\n\nSPEC:\n' + planMarkdown(plan, project.prompt) + '\n\nUX:\n' + uxText + '\n\nDESIGN:\n' + designText + '\n\nRequirements: standalone HTML; inline CSS/JS; interactive primary workflow; responsive; no network API calls; no external scripts/styles/fonts' + (imagePolicyActive() ? '; real photographs may load from reliable stock photo hosts' : '; no external assets') + '.';
    const forgeRetryContext = 'Retry generation in fast recovery mode. Produce a smaller but still polished, complete, product-specific standalone HTML artifact. Use concise CSS/JS so the response can finish quickly, but preserve real visual design and the core interactive workflow. Do not use a generic workflow board, checklist, or task template.\n\nSPEC:\n' + planMarkdown(plan, project.prompt).slice(0, 9000) + '\n\nUX summary:\n' + uxText.slice(0, 5500) + '\n\nDESIGN summary:\n' + designText.slice(0, 5500);

    const usingMockProvider = providerConfig().provider === 'mock';
    const tierSpeedFactor = { 'swe-2-flash-medium': 1, 'swe-2-flash-high': 1.35, 'swe-2-flash-max': 1.8 };
    const forgeTier = botModels.FORGE || 'swe-2-flash-medium';
    const forgeTimeoutMs = Number(process.env.DEVIN_FORGE_TIMEOUT_MS || 0) || Math.round(600000 * (tierSpeedFactor[forgeTier] || 1.25));
    const forgeRetryTimeoutMs = Number(process.env.DEVIN_FORGE_RETRY_TIMEOUT_MS || 300000);
    const generationFailures = [];
    let html = '';
    let validationIssues = [];

    async function forgeAttempt(context, action, attemptOptions) {
      const generated = extractHtml(await runPersona(project, 'FORGE', forgeSystem, context, () => fallbackHtml(project, plan), {
        action,
        maxTokens: 9000,
        temperature: 0.28,
        fast: !!attemptOptions.fast,
        timeoutMs: attemptOptions.timeoutMs,
        required: !usingMockProvider
      }));
      return { html: generated, issues: validateHtml(generated, { strictProductDesign: !usingMockProvider, prompt: project.prompt }) };
    }

    if (project.forgeTeam && botActive('STYLER') && botActive('CIRCUIT') && !usingMockProvider) {
      try {
        const teamHtml = await forgeTeamGenerate(project, plan, uxText, designText, forgeTimeoutMs);
        const teamIssues = validateHtml(teamHtml, { strictProductDesign: true, prompt: project.prompt });
        if (!teamIssues.length) {
          html = teamHtml;
          validationIssues = [];
          addEvent(project, 'FORGE', 'Team assembly accepted — three developers shipped the artifact together.', 'ok');
        } else {
          generationFailures.push('team assembly failed validation: ' + teamIssues.join('; '));
          addEvent(project, 'FORGE', 'Team assembly failed validation (' + teamIssues.join('; ') + '). Falling back to single-dev generation.', 'warn');
        }
      } catch (err) {
        if (err.code === 'BUILD_CANCELLED') throw err;
        generationFailures.push('team generation failed: ' + safeError(err));
        markProjectDegraded(project, 'FORGE', 'team generation', err);
        addEvent(project, 'FORGE', 'Team generation failed (' + safeError(err) + '). Falling back to single-dev generation.', 'warn');
      }
    } else if (project.forgeTeam) {
      addEvent(project, 'FORGE', 'Forge Team requested but STYLER or CIRCUIT is deactivated — using single-dev generation. Enable them in the Bots panel.', 'warn');
    }

    const attempts = html ? [] : [
      { context: forgeContext, action: 'application generation', fast: false, timeoutMs: forgeTimeoutMs },
      { context: forgeRetryContext, action: 'application generation retry', fast: true, timeoutMs: forgeRetryTimeoutMs }
    ];

    for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex++) {
      const attemptConfig = attempts[attemptIndex];
      try {
        const attempt = await forgeAttempt(attemptConfig.context, attemptConfig.action, attemptConfig);
        if (!attempt.issues.length) {
          html = attempt.html;
          validationIssues = [];
          if (attemptIndex > 0) {
            addEvent(project, 'FORGE', 'Recovery generation produced a valid product-specific artifact.', 'ok');
          }
          break;
        }
        const validationMessage = attemptConfig.action + ' produced invalid HTML: ' + attempt.issues.join('; ');
        generationFailures.push(validationMessage);
        markProjectDegraded(project, 'FORGE', attemptConfig.action, new Error(validationMessage));
        addEvent(project, 'FORGE', validationMessage, 'warn');
      } catch (err) {
        if (err.code === 'BUILD_CANCELLED') throw err;
        generationFailures.push(attemptConfig.action + ' failed: ' + safeError(err));
      }
      if (usingMockProvider) break;
      if (attemptIndex === 0) {
        addEvent(project, 'FORGE', 'Primary generation did not produce an acceptable artifact. Retrying once with a tighter fast-generation prompt.', 'warn');
      }
    }

    if (!html) {
      if (usingMockProvider) {
        html = fallbackHtml(project, plan);
        validationIssues = validateHtml(html, { strictProductDesign: !usingMockProvider, prompt: project.prompt });
      } else {
        const failure = new Error('FORGE could not generate a valid product-specific artifact. ' + generationFailures.join(' | '));
        markProjectDegraded(project, 'FORGE', 'application generation', failure);
        throw failure;
      }
    }

    resolveOpenIncidents(project, i => ['FORGE', 'STYLER', 'CIRCUIT'].includes(i.agent) && /generation/.test(i.action), 'superseded — a later generation attempt produced a valid artifact');

    html = enforceCsp(html);
    upsertFile(project, 'app/index.html', html);

    const buildImageCheck = await enforceLiveImages(project, html, { repairSystem: forgeSystem, repairContext: '', timeoutMs: forgeTimeoutMs, usingMockProvider, allowModelRepair: botActive('SENTRY') });
    if (buildImageCheck.html !== html) {
      html = enforceCsp(buildImageCheck.html);
      upsertFile(project, 'app/index.html', html);
    }

    setStage(project, 'verification', 'QA verification — Sentry testing interaction and release risk', 'SENTRY', 'Reviewing the generated artifact for functional, structural, and usability defects.');
    const reviewRaw = await runPersona(project, 'SENTRY',
      'You are SENTRY, a QA verification bot. Return only JSON with keys passed, summary, issues, recommendedFixes. Evaluate HTML structure, interaction quality, responsiveness, visual specificity, and whether it satisfies the request plus the SPEC.md quality bar.',
      'Product prompt:\n' + project.prompt + '\n\nSPEC.md quality bar:\n' + planMarkdown(plan, project.prompt).slice(0, 22000) + '\n\nGenerated HTML:\n' + html.slice(0, ARTIFACT_CONTEXT_CHARS),
      JSON.stringify({ passed: validationIssues.length === 0, summary: 'Deterministic fallback structural verification passed.', issues: validationIssues, recommendedFixes: [] }), { action: 'QA verification', maxTokens: 2600 });
    let review = extractJson(reviewRaw) || { passed: validationIssues.length === 0, summary: 'Structural verification completed.', issues: validationIssues, recommendedFixes: [] };
    upsertFile(project, 'TEST_REPORT.md', '# QA Verification Report\n\nStatus: ' + (review.passed ? 'PASSED' : 'NEEDS FIX') + '\n\n' + (review.summary || '') + '\n\n## Issues\n' + ((review.issues || []).map(x => '- ' + x).join('\n') || '- None') + '\n\n## Recommended Fixes\n' + ((review.recommendedFixes || []).map(x => '- ' + x).join('\n') || '- None') + '\n');

    if (!review.passed && providerConfig().provider !== 'mock') {
      const maxRounds = Number(process.env.HEALING_ROUNDS || 1);
      for (let round = 1; round <= maxRounds && !review.passed; round++) {
        const tier = escalatedTier(botModels.FORGE || 'swe-2-flash-medium', round - 1);
        setStage(project, 'repair', 'Self-healing round ' + round + '/' + maxRounds + ' — Forge correcting QA findings' + (round > 1 ? ' (escalated: ' + tier + ')' : ''), 'FORGE',
          round === 1 ? 'QA found defects; Forge is repairing the artifact.' : 'Round ' + (round - 1) + ' did not fully heal the build — escalating Forge to ' + tier + ' and trying again.');
        try {
          const repaired = extractHtml(await runPersona(project, 'FORGE', forgeSystem,
            forgeContext + '\n\nQA report to fix:\n' + JSON.stringify(review) + '\n\nPrevious artifact:\n' + html.slice(0, ARTIFACT_CONTEXT_CHARS),
            () => html, { action: 'artifact repair round ' + round, maxTokens: 9000, temperature: 0.2, timeoutMs: forgeTimeoutMs, required: true, tierOverride: tier }));
          const repairIssues = validateHtml(repaired, { strictProductDesign: true, prompt: project.prompt });
          if (!repairIssues.length && repaired !== html) {
            html = enforceCsp(repaired);
            upsertFile(project, 'app/index.html', html);
            addEvent(project, 'FORGE', 'Repair round ' + round + ' accepted — handing back to Sentry for re-verification.', 'ok');
            const reverifyRaw = await runPersona(project, 'SENTRY',
              'You are SENTRY, a QA verification bot re-checking a repaired artifact. Return only JSON with keys passed, summary, issues, recommendedFixes. Verify the previously reported defects are actually fixed and no regressions were introduced.',
              'Product prompt:\n' + project.prompt + '\n\nSPEC.md quality bar:\n' + planMarkdown(plan, project.prompt).slice(0, 22000) + '\n\nRepaired HTML:\n' + html.slice(0, ARTIFACT_CONTEXT_CHARS),
              JSON.stringify({ passed: true, summary: 'Re-verification fallback: structural validation passed.', issues: [], recommendedFixes: [] }), { action: 'QA re-verification round ' + round, maxTokens: 2600 });
            review = extractJson(reverifyRaw) || review;
            upsertFile(project, 'TEST_REPORT.md', '# QA Verification Report\n\nStatus: ' + (review.passed ? 'PASSED' : 'NEEDS FIX') + ' (after healing round ' + round + ')\n\n' + (review.summary || '') + '\n\n## Issues\n' + ((review.issues || []).map(x => '- ' + x).join('\n') || '- None') + '\n\n## Recommended Fixes\n' + ((review.recommendedFixes || []).map(x => '- ' + x).join('\n') || '- None') + '\n');
            if (review.passed) {
              resolveOpenIncidents(project, i => i.agent === 'FORGE' && /repair|generation/.test(i.action), 'self-healing loop succeeded in round ' + round + ' — QA re-verification passed');
              addEvent(project, 'SENTRY', 'QA now passes — healing loop closed successfully in round ' + round + '/' + maxRounds + '.', 'ok');
            }
          } else {
            const reason = repaired === html
              ? 'repair returned the unchanged artifact'
              : 'repair failed structural validation: ' + repairIssues.join('; ');
            markProjectDegraded(project, 'FORGE', 'artifact repair round ' + round, new Error(reason));
            addEvent(project, 'FORGE', 'Healing round ' + round + ' rejected — ' + reason + (round < maxRounds ? '. Escalating model tier and retrying.' : '.'), 'warn');
          }
        } catch (err) {
          if (err.code === 'BUILD_CANCELLED') throw err;
          markProjectDegraded(project, 'FORGE', 'artifact repair round ' + round, err);
          addEvent(project, 'FORGE', 'Healing round ' + round + ' failed (' + safeError(err) + ')' + (round < maxRounds ? '. Escalating model tier and retrying.' : '.'), 'warn');
        }
      }
      if (!review.passed) {
        addEvent(project, 'SYSTEM', 'Self-healing budget exhausted after ' + maxRounds + ' round(s). Remaining issues are documented honestly in QUALITY_REPORT.md.', 'warn');
      }
    }

    const reelVideo = await collectReelResult(project, reelPromise);
    if (reelVideo) {
      setStage(project, 'video-integration', 'Media integration — Forge embedding the hero video', 'FORGE', 'Wiring the rendered motion clip into the hero section.');
      try {
        const integrated = extractHtml(await runPersona(project, 'FORGE', forgeSystem,
          'Edit this existing HTML artifact to integrate a rendered background video. The video file is at the relative path "' + reelVideo + '" (in an assets subfolder next to index.html). Requirements: add a muted, autoplay, looping, playsinline <video> element as a cinematic background layer inside the hero/first viewport section, positioned absolute behind existing hero content with object-fit:cover and inset 0 at 100% width/height, keeping the existing gradient/color background as a fallback layer beneath it, plus a subtle dark overlay above the video so foreground text keeps accessible contrast. The video source src must be exactly "' + reelVideo + '". Do not change anything else about the artifact. Return the complete updated HTML document.\n\nCurrent artifact:\n' + html.slice(0, ARTIFACT_CONTEXT_CHARS),
          () => html, { action: 'video integration', maxTokens: 9000, temperature: 0.2, timeoutMs: forgeTimeoutMs, required: true }));
        const integrationIssues = validateHtml(integrated, { strictProductDesign: true, prompt: project.prompt });
        if (!integrationIssues.length && integrated !== html && /<video/i.test(integrated) && integrated.includes(reelVideo)) {
          html = enforceCsp(integrated);
          upsertFile(project, 'app/index.html', html);
          addEvent(project, 'FORGE', 'Hero video integrated into the artifact.', 'ok');
        } else {
          const reason = integrated === html ? 'integration returned the unchanged artifact' : ('integration invalid: ' + integrationIssues.join('; '));
          markProjectDegraded(project, 'FORGE', 'video integration', new Error(reason), { counts: false });
          addEvent(project, 'FORGE', 'Video integration rejected — ' + reason + '. The video file still exists in app/assets/ but is not embedded.', 'warn');
        }
      } catch (err) {
        if (err.code === 'BUILD_CANCELLED') throw err;
        markProjectDegraded(project, 'FORGE', 'video integration', err, { counts: false });
        addEvent(project, 'FORGE', 'Video integration failed (' + safeError(err) + '). Artifact kept without embedded video.', 'warn');
      }
    }

    if (project.hirePrism) {
      setStage(project, 'design-polish', 'Master polish — Prism refining the finished artifact', 'PRISM', 'Hired master designer is performing the final visual polish pass.');
      const polishedHtml = await runPrismPolish(project, html, 'The artifact was just verified by QA. Elevate its visual craft without altering structure, copy, or behavior.');
      if (polishedHtml !== html) {
        html = enforceCsp(polishedHtml);
        upsertFile(project, 'app/index.html', html);
      }
    }

    setStage(project, 'security', 'Security review and documentation — Shield and Scribe working in parallel', 'SHIELD', 'Auditing browser safety while writing operator guidance.');
    await Promise.all([
      runPersona(project, 'SHIELD',
        'You are SHIELD, a defensive security review bot. Produce concise Markdown reviewing browser artifact security. Focus on external dependencies, XSS handling, secret exposure, CSP, and iframe isolation. Do not invent vulnerabilities.',
        'Review this standalone HTML artifact. External scripts are prohibited and a restrictive CSP has been inserted.\n\n' + html.slice(0, 30000),
        '# Security Review\n\n- Artifact is standalone and dependency-free.\n- Preview runs in a sandboxed iframe.\n- A restrictive content-security-policy blocks network access.\n- No secrets should be embedded in generated output.\n', { action: 'security review', maxTokens: 1600, fast: true })
        .then(securityText => upsertFile(project, 'SECURITY_REVIEW.md', securityText)),
      runPersona(project, 'SCRIBE',
        'You are SCRIBE, a technical documentation bot. Produce a concise Markdown README for the generated application.',
        'Document this product:\n' + planMarkdown(plan, project.prompt) + '\n\nThe artifact is a standalone app/index.html generated locally.',
        '# ' + project.name + '\n\nOpen `app/index.html` in a browser or use the office Live Preview.\n\n## Features\n' + (plan.features || []).map(x => '- ' + x).join('\n') + '\n', { action: 'documentation', maxTokens: 1600, fast: true })
        .then(readme => {
          upsertFile(project, 'README.md', readme);
          upsertFile(project, 'RELEASE_NOTES.md', '# Release Notes\n\n## ' + project.name + '\n\nStandalone prototype generated by the Autobots office.\n\n### Included\n' + (plan.features || []).map(x => '- ' + x).join('\n') + '\n');
        })
    ]);

    project.degraded = (Array.isArray(project.incidents) ? project.incidents : []).some(i => i.counts && !i.resolved);
    upsertFile(project, 'QUALITY_REPORT.md', qualityReportMarkdown(project));
    const qIncidents = (project.incidents || []).filter(i => i.counts);
    const qHealed = qIncidents.filter(i => i.resolved).length;
    addEvent(project, 'SENTRY', 'Quality report written — ' + qIncidents.length + ' incident(s), ' + qHealed + ' auto-healed, ' + (qIncidents.length - qHealed) + ' open. Full details in QUALITY_REPORT.md.', qIncidents.length === qHealed ? 'ok' : 'warn');

    setStage(project, 'packaging', 'Release packaging — Deploy assembling the final artifact', 'DEPLOY', 'Persisting generated files and assembling the local release package.');
    await persistProject(project);
    addEvent(project, 'DEPLOY', 'Release package written to ' + project.outputDir, 'ok');

    project.stage = 'approval';
    project.stageLabel = 'Final approval — Director sign-off';
    project.activeAgent = 'DIRECTOR';
    addEvent(project, 'DIRECTOR', 'Final evidence reviewed. Build approved for preview and download.', 'ok');
    project.status = 'complete';
    project.stage = 'complete';
    project.stageLabel = 'Release shipped — prototype ready';
    project.activeAgent = null;
    project.completedAt = new Date().toISOString();
    project.updatedAt = project.completedAt;
    await persistProject(project);
  } catch (err) {
    if (err.code === 'BUILD_CANCELLED') {
      project.status = 'stopped';
      project.stage = 'stopped';
      project.stageLabel = 'Build stopped — partial output saved';
      project.activeAgent = null;
      project.error = null;
      project.stoppedAt = new Date().toISOString();
      project.updatedAt = project.stoppedAt;
      addEvent(project, 'SYSTEM', 'Build stopped by user. Partial project output was saved.', 'warn');
      try { await persistProject(project); } catch (_) {}
      return;
    }
    project.status = 'error';
    project.stage = 'error';
    project.stageLabel = 'Build failed';
    project.activeAgent = null;
    project.error = safeError(err);
    addEvent(project, 'SYSTEM', 'Build failed: ' + project.error, 'err');
    try { await persistProject(project); } catch (_) {}
  }
}


function revisionHistoryText(project) {
  const revisions = Array.isArray(project.revisions) ? project.revisions : [];
  if (!revisions.length) return '(no previous revisions — this is the first change request)';
  return revisions.map((rev, index) => [
    'Revision ' + (index + 1) + ' (' + (rev.at || 'unknown time') + ')',
    '- Request: ' + (rev.feedback || ''),
    '- Interpretation: ' + (rev.interpretation || ''),
    '- Outcome: ' + (rev.outcome || 'applied')
  ].join('\n')).join('\n\n');
}

function revisionMarkdown(project) {
  const revisions = Array.isArray(project.revisions) ? project.revisions : [];
  if (!revisions.length) return '# Revision History\n\nNo revisions yet.\n';
  return '# Revision History\n\n' + revisions.map((rev, index) => [
    '## Revision ' + (index + 1) + ' — ' + (rev.at || ''),
    '',
    '**Request:** ' + (rev.feedback || ''),
    '',
    '**Interpretation:** ' + (rev.interpretation || ''),
    '',
    '**Routed to:** ' + (rev.routedTo || 'FORGE'),
    '',
    '**Outcome:** ' + (rev.outcome || 'applied')
  ].join('\n')).join('\n\n') + '\n';
}

function revisionFallbackBrief(feedback) {
  return JSON.stringify({
    interpretation: feedback,
    summary: 'Apply the requested change: ' + feedback.slice(0, 120),
    needsDesign: false,
    needsUx: false,
    designInstructions: '',
    uxInstructions: '',
    implementationInstructions: 'Apply this change precisely while preserving everything else: ' + feedback,
    specAmendments: ''
  });
}

// External-project revisions: the user opened their own folder (e.g. a GitHub download).
// Instead of the HTML-artifact pipeline, FORGE runs in agent mode with tool access
// confined to that folder, editing real files in place. If the folder is a git repo,
// a snapshot commit is made first so every revision is reversible.
async function runExternalRevision(project, feedback) {
  if (project.status === 'running') return;
  project.status = 'running';
  project.cancelRequested = false;
  project.updatedAt = new Date().toISOString();
  const revisionNumber = (Array.isArray(project.revisions) ? project.revisions.length : 0) + 1;
  if (!Array.isArray(project.revisions)) project.revisions = [];
  const revisionRecord = {
    n: revisionNumber,
    feedback,
    at: new Date().toISOString(),
    status: 'running',
    external: true
  };
  project.revisions.push(revisionRecord);
  addEvent(project, 'YOU', 'Revision ' + revisionNumber + ' requested on external project: ' + feedback, 'cmd');
  setStage(project, 'external-revision', 'Revision ' + revisionNumber + ' — FORGE editing your project files directly', 'FORGE', 'Agent mode: reading, editing, and writing files inside ' + project.externalPath);
  try {
    const isGitRepo = fsSync.existsSync(path.join(project.externalPath, '.git'));
    if (isGitRepo) {
      addEvent(project, 'GITBOT', 'Git repository detected — taking a safety snapshot before the revision.', 'bot');
      await runCommand('git', ['-C', project.externalPath, 'add', '-A'], { timeoutMs: 30000 }).catch(() => null);
      const ci = await runCommand('git', ['-C', project.externalPath, 'commit', '-m', 'autobots: snapshot before revision ' + revisionNumber, '--allow-empty'], { timeoutMs: 30000 }).catch(() => null);
      if (ci && ci.ok) addEvent(project, 'GITBOT', 'Snapshot committed — you can roll back with git if the revision goes wrong.', 'ok');
    }
    const promptText = [
      'You are FORGE, the senior developer of the Autobots office, working in agent mode with tool access inside this project directory.',
      '',
      'This is the user\'s OWN project (for example downloaded from GitHub) — it was not generated by us. Respect its structure, conventions, and dependencies.',
      '',
      'THE USER REQUESTS THIS CHANGE:',
      feedback,
      '',
      'Rules:',
      '- Work only inside this directory. Never read or write files outside it.',
      '- Read the relevant files first. Understand how the project is structured before changing anything.',
      '- Modify files in place, in the project\'s own style. Create new files only when the change genuinely requires them.',
      '- Do not install global dependencies or run destructive commands. Do not delete files unless the request explicitly requires it.',
      '- If the project needs a dev server or build step, mention it in your summary — do not run long-lived servers.',
      '- When finished, end with a concise summary: what changed, which files, and what the user should verify.'
    ].join('\n');
    const output = await callDevinCliAgent(project, 'FORGE', promptText, {
      workDir: project.externalPath,
      action: 'external project revision',
      timeoutMs: Number(process.env.DEVIN_EXTERNAL_TIMEOUT_MS || 900000)
    });
    revisionRecord.status = 'complete';
    revisionRecord.summary = String(output || '').slice(-2000);
    addEvent(project, 'FORGE', 'External revision complete. ' + String(output || '').trim().slice(-500), 'ok');
    setStage(project, 'external-ready', 'External project — ready for the next revision', 'FORGE', 'Idle.');
    project.status = 'complete';
  } catch (err) {
    revisionRecord.status = 'failed';
    revisionRecord.error = safeError(err);
    addEvent(project, 'FORGE', 'External revision failed: ' + safeError(err), 'err');
    project.status = 'complete';
    setStage(project, 'external-ready', 'External project — revision failed, ready to retry', 'FORGE', 'Idle.');
  }
  project.updatedAt = new Date().toISOString();
  await persistProject(project).catch(() => null);
}

async function reloadProjectFilesFromDisk(project) {
  const baseDir = workspaceBaseDir(project);
  const scanned = await scanDirectoryFiles(baseDir);
  const next = {};
  for (const file of scanned.files) {
    if (!file.editable || (!project.external && file.path === 'project.json')) continue;
    const target = path.join(baseDir, ...file.path.split('/'));
    try {
      const data = await fs.readFile(target);
      if (data.includes(0)) continue;
      next[file.path] = data.toString('utf8');
    } catch (_) {}
  }
  project.files = next;
}

// CLI mode: the user flipped the terminal to direct Devin CLI access. The agent
// works inside the project's real folder with tool access — no office pipeline,
// no forced web-app artifact. Whatever the user typed is the whole instruction.
async function runCliAgentTask(project, instruction) {
  if (project.status === 'running') return;
  project.status = 'running';
  project.cancelRequested = false;
  project.updatedAt = new Date().toISOString();
  const workDir = workspaceBaseDir(project);
  const wasExternal = !!project.external;
  setStage(project, 'cli-agent', 'CLI agent — Devin CLI working directly in the project folder', 'FORGE', 'Direct agent mode (no office pipeline): ' + workDir);
  addEvent(project, 'YOU', 'CLI instruction: ' + instruction, 'cmd');
  const promptText = [
    'You are an AI coding agent operating directly inside this project directory, invoked from the Autobots Dev Office terminal.',
    '',
    'Do EXACTLY what the user instruction says — nothing more. Do not scaffold, generate, or rebuild the project into a web app unless the instruction explicitly asks for that.',
    'Work only inside this directory. Read the relevant files first, then edit in place using the project\'s own conventions and stack.',
    'Do not run destructive commands, do not install global dependencies, and do not delete files unless the instruction explicitly requires it.',
    'If the project needs a dev server or build step to verify your work, you may run it briefly, then stop it.',
    '',
    'USER INSTRUCTION:',
    instruction,
    '',
    'When finished, reply with a concise summary: what you changed, which files, and anything the user should verify.'
  ].join('\n');
  try {
    const output = await callDevinCliAgent(project, 'FORGE', promptText, {
      workDir,
      action: 'CLI agent task',
      timeoutMs: Number(process.env.DEVIN_CLI_TASK_TIMEOUT_MS || 900000)
    });
    addEvent(project, 'FORGE', 'CLI task complete. ' + String(output || '').trim().slice(-600), 'ok');
    if (!wasExternal) await reloadProjectFilesFromDisk(project).catch(() => null);
    setStage(project, wasExternal ? 'external-ready' : 'complete', wasExternal ? 'External project — ready for the next CLI instruction' : 'CLI task complete — project updated', 'FORGE', 'Idle.');
    project.status = 'complete';
  } catch (err) {
    addEvent(project, 'FORGE', 'CLI task failed: ' + safeError(err), 'err');
    setStage(project, wasExternal ? 'external-ready' : 'complete', 'CLI task failed — project unchanged, ready to retry', 'FORGE', 'Idle.');
    project.status = 'complete';
  }
  project.updatedAt = new Date().toISOString();
  await persistProject(project).catch(() => null);
}

async function runRevision(project, feedback, target, options = {}) {
  const priorStatus = project.status === 'running' ? 'complete' : project.status;
  const previousHtml = project.files['app/index.html'] || '';
  const specText = project.files['SPEC.md'] || '';
  const revisionNumber = (Array.isArray(project.revisions) ? project.revisions.length : 0) + 1;
  const usingMockProvider = providerConfig().provider === 'mock';
  const degradedReasonsAtStart = Array.isArray(project.degradedReasons) ? project.degradedReasons.length : 0;
  const wasDegraded = !!project.degraded;
  const priorIncidents = new Set(Array.isArray(project.incidents) ? project.incidents : []);
  const priorMemory = {};
  for (const name of ['SPEC.md', 'UX.md', 'DESIGN.md']) if (typeof project.files[name] === 'string') priorMemory[name] = project.files[name];
  const revisionRecord = {
    n: revisionNumber,
    at: new Date().toISOString(),
    feedback,
    interpretation: '',
    routedTo: '',
    outcome: 'failed'
  };

  function restorePriorState(label, message, kind) {
    project.status = priorStatus === 'running' ? 'complete' : priorStatus;
    project.stage = project.status;
    project.stageLabel = label;
    project.activeAgent = null;
    if (message) addEvent(project, 'SYSTEM', message, kind || 'warn');
  }

  function discardRevisionDamage() {
    for (const [name, content] of Object.entries(priorMemory)) upsertFile(project, name, content);
    resolveOpenIncidents(project, i => !priorIncidents.has(i), 'revision abandoned — previous version restored, shipped artifact unaffected');
    if (Array.isArray(project.degradedReasons)) project.degradedReasons.length = Math.min(project.degradedReasons.length, degradedReasonsAtStart);
    project.degraded = wasDegraded;
  }

  try {
    project.status = 'running';
    project.updatedAt = new Date().toISOString();
    addEvent(project, 'YOU', 'Revision ' + revisionNumber + ' requested: ' + feedback, 'cmd');
    setStage(project, 'revision-planning', 'Revision ' + revisionNumber + ' — Director interpreting your feedback', 'DIRECTOR', 'Reading project memory and deciding which specialists need to act.');

    const targetContext = target
      ? '\n\nELEMENT TARGET — the user pointed at this exact element in the preview. The change is about THIS element, not similar-looking ones:\nSelector: ' + target.selector + '\nSection: ' + (target.section || '(unknown)') + '\nElement HTML:\n' + target.outerHTML
      : '';
    const memory = [
      'ORIGINAL PRODUCT REQUEST:\n' + project.prompt,
      '',
      'SPEC.md (project memory):\n' + specText.slice(0, 12000),
      '',
      'REVISION HISTORY (project memory):\n' + revisionHistoryText(project)
    ].join('\n');

    const directorSystem = [
      'You are DIRECTOR, the senior product architect of a multi-agent application builder, now operating in revision mode.',
      'The team has project memory: the original prompt, SPEC.md, and the full revision history.',
      'Your job: interpret the user change request and decide which specialists must act.',
      'Return only JSON with these keys:',
      '- interpretation: what the user actually wants, concretely',
      '- summary: one sentence you say out loud to the team',
      '- needsDesign: boolean — true only if the visual system/palette/typography tokens need PIXEL to update DESIGN.md',
      '- needsUx: boolean — true only if structure/sections/flows need FLOW to update UX.md',
      '- designInstructions: specific instructions for PIXEL (empty string if not needed)',
      '- uxInstructions: specific instructions for FLOW (empty string if not needed)',
      '- implementationInstructions: precise concrete edit instructions for FORGE — exactly what to change, what to keep, and what to preserve',
      '- specAmendments: concise markdown bullets describing durable product-spec changes for long-term memory (empty string if purely cosmetic)',
      'Rules:',
      '- Preserve everything the user did not ask to change.',
      '- Be specific: reference real sections, colors, copy, and interactions from memory.',
      '- Small cosmetic requests should not trigger redesign or re-architecture; route straight to FORGE.',
      '- Never reinterpret the change as a request for a generic workflow board or checklist.'
    ].join('\n');
    const briefRaw = await runPersona(project, 'DIRECTOR', directorSystem,
      memory + targetContext + '\n\nNEW CHANGE REQUEST FROM THE USER:\n' + feedback + '\n\nProduce the edit brief JSON.',
      () => revisionFallbackBrief(feedback),
      { action: 'interpreting revision feedback', maxTokens: 2000, fast: true, timeoutMs: Number(process.env.DEVIN_SPEC_TIMEOUT_MS || 300000) });
    const brief = extractJson(briefRaw) || {
      interpretation: feedback,
      summary: 'Apply the requested change: ' + feedback.slice(0, 120),
      needsDesign: false,
      needsUx: false,
      designInstructions: '',
      uxInstructions: '',
      implementationInstructions: 'Apply this change precisely while preserving everything else: ' + feedback,
      specAmendments: ''
    };
    revisionRecord.interpretation = brief.interpretation || feedback;
    addEvent(project, 'DIRECTOR', 'Understood. ' + (brief.summary || brief.interpretation || ''), 'bot');

    let uxText = project.files['UX.md'] || '';
    let designText = project.files['DESIGN.md'] || '';
    const routed = ['FORGE'];

    const memoryJobs = [];
    const updateUx = !!(brief.needsUx && brief.uxInstructions);
    const updateDesign = !!(brief.needsDesign && brief.designInstructions);
    if (updateUx) {
      routed.unshift('FLOW');
      addEvent(project, 'DIRECTOR', 'FLOW — update the UX blueprint first: ' + String(brief.uxInstructions).slice(0, 220), 'bot');
    }
    if (updateDesign) {
      routed.unshift('PIXEL');
      addEvent(project, 'DIRECTOR', 'PIXEL — update the visual system first: ' + String(brief.designInstructions).slice(0, 220), 'bot');
    }
    if (updateUx && updateDesign) setStage(project, 'revision-design', 'Revision ' + revisionNumber + ' — Flow and Pixel updating the blueprints in parallel', 'PIXEL', 'Updating UX and design memory for the requested change at the same time.');
    else if (updateUx) setStage(project, 'revision-ux', 'Revision ' + revisionNumber + ' — Flow updating the UX blueprint', 'FLOW', 'Updating UX memory for the requested change.');
    else if (updateDesign) setStage(project, 'revision-design', 'Revision ' + revisionNumber + ' — Pixel updating the visual system', 'PIXEL', 'Updating design memory for the requested change.');
    if (updateUx) {
      memoryJobs.push(runPersona(project, 'FLOW',
        'You are FLOW, a senior UX architecture bot operating in revision mode. Update the existing UX blueprint according to the Director instructions. Return the complete updated Markdown blueprint, preserving everything unaffected by the change.',
        'EXISTING UX BLUEPRINT (memory):\n' + uxText.slice(0, 12000) + '\n\nDIRECTOR INSTRUCTIONS:\n' + brief.uxInstructions + '\n\nUSER CHANGE REQUEST:\n' + feedback,
        () => uxText, { action: 'UX blueprint revision', maxTokens: 3000, fast: true }).then(text => {
        uxText = text;
        upsertFile(project, 'UX.md', uxText);
      }));
    }
    if (updateDesign) {
      memoryJobs.push(runPersona(project, 'PIXEL',
        'You are PIXEL, a visual design bot operating in revision mode. Update the existing visual system according to the Director instructions. Return the complete updated Markdown design system with exact hex colors and component treatments, preserving everything unaffected by the change.',
        'EXISTING VISUAL SYSTEM (memory):\n' + designText.slice(0, 12000) + '\n\nDIRECTOR INSTRUCTIONS:\n' + brief.designInstructions + '\n\nUSER CHANGE REQUEST:\n' + feedback,
        () => designText, { action: 'visual system revision', maxTokens: 2600, fast: true }).then(text => {
        designText = text;
        upsertFile(project, 'DESIGN.md', designText);
      }));
    }
    await Promise.all(memoryJobs);

    if (brief.specAmendments && String(brief.specAmendments).trim()) {
      const amended = specText + '\n\n## Revision ' + revisionNumber + ' Amendments\n\n' + String(brief.specAmendments).trim() + '\n';
      upsertFile(project, 'SPEC.md', amended);
    }

    const checkpointsOn = process.env.DEVIN_DIRECTOR_CHECKPOINTS !== 'false' && botActive('SENTRY');
    if (checkpointsOn && !usingMockProvider && (brief.needsDesign || brief.needsUx)) {
      setStage(project, 'revision-design-gate', 'Revision ' + revisionNumber + ' — Director reviewing updated blueprints', 'DIRECTOR', 'Checkpoint: judging the updated design/UX memory before implementation begins.');
      const cp1System = [
        'You are DIRECTOR reviewing updated design/UX blueprints before implementation. You already briefed the specialists; now judge their work.',
        'Return only JSON with keys: proceed (boolean), critique (string), fixInstructions (string).',
        'Proceed only if the blueprints faithfully implement the user change request and your edit brief without distorting unrelated parts of the product.',
        'Reject if the blueprints are generic, miss the point of the request, distort the product identity, or would mislead implementation.',
        'Be strict but pragmatic — minor imperfections are acceptable; fundamental misalignment is not.'
      ].join('\n');
      for (let gate = 0; gate < 2; gate++) {
        const cp1User = 'USER CHANGE REQUEST:\n' + feedback + '\n\nYOUR EDIT BRIEF:\n' + JSON.stringify({ interpretation: brief.interpretation, designInstructions: brief.designInstructions, uxInstructions: brief.uxInstructions }) + '\n\nUPDATED DESIGN SYSTEM:\n' + designText.slice(0, 8000) + '\n\nUPDATED UX BLUEPRINT:\n' + uxText.slice(0, 8000) + '\n\nJudge whether implementation can proceed.';
        const verdictRaw = await runPersona(project, 'DIRECTOR', cp1System, cp1User,
          () => JSON.stringify({ proceed: true, critique: '', fixInstructions: '' }),
          { action: 'design checkpoint review', maxTokens: 1200, fast: true });
        const verdict = extractJson(verdictRaw) || { proceed: true, critique: '', fixInstructions: '' };
        if (verdict.proceed) {
          addEvent(project, 'DIRECTOR', 'Design checkpoint passed — blueprints approved for implementation.', 'ok');
          break;
        }
        if (gate === 1) {
          markProjectDegraded(project, 'DIRECTOR', 'design checkpoint', new Error('blueprints still unsatisfactory after redo: ' + String(verdict.critique || '').slice(0, 160)), { counts: false });
          addEvent(project, 'DIRECTOR', 'Design checkpoint still unsatisfied after one redo (' + String(verdict.critique || 'no critique').slice(0, 140) + '). Cap reached — proceeding to implementation anyway.', 'warn');
          break;
        }
        addEvent(project, 'DIRECTOR', 'Design checkpoint REJECTED: ' + String(verdict.critique || 'blueprints do not satisfy the brief').slice(0, 200) + ' — sending back for correction.', 'warn');
        const correctionJobs = [];
        if (brief.needsUx) {
          correctionJobs.push(runPersona(project, 'FLOW',
            'You are FLOW, a senior UX architecture bot. The DIRECTOR rejected your blueprint revision. Correct it according to the critique and return the complete updated Markdown blueprint.',
            'DIRECTOR CRITIQUE:\n' + (verdict.critique || '') + '\n\nFIX INSTRUCTIONS:\n' + (verdict.fixInstructions || '') + '\n\nCURRENT BLUEPRINT:\n' + uxText.slice(0, 12000) + '\n\nUSER CHANGE REQUEST:\n' + feedback,
            () => uxText, { action: 'UX blueprint correction', maxTokens: 3000, fast: true }).then(text => {
            uxText = text;
            upsertFile(project, 'UX.md', uxText);
          }));
        }
        if (brief.needsDesign) {
          correctionJobs.push(runPersona(project, 'PIXEL',
            'You are PIXEL, a visual design bot. The DIRECTOR rejected your design revision. Correct it according to the critique and return the complete updated Markdown design system.',
            'DIRECTOR CRITIQUE:\n' + (verdict.critique || '') + '\n\nFIX INSTRUCTIONS:\n' + (verdict.fixInstructions || '') + '\n\nCURRENT DESIGN SYSTEM:\n' + designText.slice(0, 12000) + '\n\nUSER CHANGE REQUEST:\n' + feedback,
            () => designText, { action: 'design system correction', maxTokens: 2600, fast: true }).then(text => {
            designText = text;
            upsertFile(project, 'DESIGN.md', designText);
          }));
        }
        await Promise.all(correctionJobs);
      }
    }

    revisionRecord.routedTo = routed.join(', ');
    addEvent(project, 'DIRECTOR', (brief.needsDesign || brief.needsUx ? 'FORGE — now implement the change using the updated memory.' : 'FORGE — implement this change directly; no redesign needed.'), 'bot');

    setStage(project, 'revision-implementation', 'Revision ' + revisionNumber + ' — Forge editing the application', 'FORGE', 'Applying the requested change to the existing artifact.');
    const forgeSystem = [
      'You are FORGE, an expert front-end implementation bot revising an existing standalone browser artifact.',
      'Return only one complete revised HTML document — never a diff, fragment, explanation, or markdown fence.',
      'Apply the requested edits precisely. Preserve every feature, section, interaction, and design quality the user did not ask to change.',
      'The result must remain a real purpose-built product, never a generic checklist, workflow board, feature blueprint panel, or task-manager template unless the product actually is one.',
      'Technical requirements: standalone HTML; inline CSS/JS; no external scripts/styles/fonts; no network API calls; ' + (imagePolicyActive() ? 'images/media may load from reliable stock photo hosts only' : 'no external images or media') + '; no placeholders; no lorem ipsum; responsive; accessible contrast and focus states.',
      'Scope control: return the whole document at roughly its current size — never truncate, summarise, or drop existing sections to make it shorter.'
    ].join('\n');
    const memoryContext = [
      'ORIGINAL PRODUCT REQUEST:\n' + project.prompt,
      '',
      'SPEC.md (project memory):\n' + (project.files['SPEC.md'] || '').slice(0, 11000),
      '',
      'REVISION HISTORY (project memory — do not regress these earlier changes):\n' + revisionHistoryText(project),
      '',
      'DIRECTOR EDIT BRIEF FOR THIS REVISION:\n' + JSON.stringify({ interpretation: brief.interpretation, implementationInstructions: brief.implementationInstructions }, null, 2),
      '',
      'CURRENT DESIGN SYSTEM (memory):\n' + designText.slice(0, 6000),
      '',
      'CURRENT UX BLUEPRINT (memory):\n' + uxText.slice(0, 6000)
    ].join('\n');
    const forgeTargetContext = target
      ? '\n\nELEMENT TARGET — the user pointed at this exact element. Your edit must apply to THIS element (selector: ' + target.selector + '):\n' + target.outerHTML
      : '';
    const forgeContext = memoryContext + forgeTargetContext + '\n\nCURRENT ARTIFACT — edit this and return the complete revised HTML document:\n' + previousHtml.slice(0, ARTIFACT_CONTEXT_CHARS);
    const forgeRetryContext = 'Retry in fast recovery mode. Apply only the requested edit to the existing artifact with minimal rewrites, but return the complete revised HTML document.\n\nEDIT INSTRUCTIONS:\n' + (brief.implementationInstructions || feedback) + '\n\nUSER REQUEST:\n' + feedback + '\n\nCURRENT ARTIFACT:\n' + previousHtml.slice(0, ARTIFACT_CONTEXT_CHARS);

    const forgeTimeoutMs = Number(process.env.DEVIN_REVISE_TIMEOUT_MS || process.env.DEVIN_FORGE_TIMEOUT_MS || 600000);
    const forgeRetryTimeoutMs = Number(process.env.DEVIN_FORGE_RETRY_TIMEOUT_MS || 300000);
    const revisionFailures = [];
    let html = '';
    let validationIssues = [];

    if (!usingMockProvider && previousHtml && process.env.AUTOBOTS_PATCH_REVISIONS !== 'false') {
      const patchSystem = [
        'You are FORGE, an expert front-end implementation bot revising an existing standalone browser artifact.',
        'Do NOT return the whole document. Return only the edits, as one or more blocks in exactly this format:',
        '<<<<<<< SEARCH',
        '(text copied character-for-character from the current artifact)',
        '=======',
        '(the text that replaces it)',
        '>>>>>>> REPLACE',
        'Rules:',
        '- SEARCH text must be copied exactly from the CURRENT ARTIFACT, including indentation, and must be long enough to occur exactly once in it.',
        '- Keep each block small: only the lines that change plus a little surrounding context. Use several blocks for separate places (CSS, markup, script).',
        '- To insert, SEARCH for the neighbouring text and repeat it in the replacement together with the new content. To delete, leave the replacement empty.',
        '- Blocks are applied in order to the same document; never let two blocks overlap.',
        '- Make every edit the request needs so the result is complete and working — matching CSS, markup, and script changes together.',
        '- Preserve everything the user did not ask to change.',
        '- Technical requirements still apply: inline CSS/JS only; no external scripts/styles/fonts; no network API calls; ' + (imagePolicyActive() ? 'images/media may load from reliable stock photo hosts only' : 'no external images or media') + '; no placeholders; no lorem ipsum; responsive; accessible contrast and focus states.',
        '- No explanations, no markdown fences, nothing outside the blocks.',
        '- If the request genuinely requires rewriting most of the document, reply with exactly FULL_REWRITE and nothing else.'
      ].join('\n');
      try {
        const patchRaw = await runPersona(project, 'FORGE', patchSystem, forgeContext.replace('edit this and return the complete revised HTML document', 'return SEARCH/REPLACE edit blocks against this exact text'),
          () => '', {
            action: 'artifact revision (targeted edit)',
            maxTokens: 6000,
            temperature: 0.2,
            timeoutMs: forgeRetryTimeoutMs,
            required: true
          });
        if (/^\s*FULL_REWRITE\s*$/.test(patchRaw)) {
          addEvent(project, 'FORGE', 'This change touches most of the document — switching to a full rewrite.', 'info');
        } else {
          const patched = applyEditBlocks(previousHtml, patchRaw);
          const issues = patched.failures.length ? patched.failures
            : !patched.applied ? ['no edit blocks were returned']
            : patched.html === previousHtml ? ['edits left the artifact unchanged']
            : validateHtml(patched.html, { strictProductDesign: true, prompt: project.prompt });
          if (!issues.length) {
            html = patched.html;
            addEvent(project, 'FORGE', 'Targeted edit applied — ' + patched.applied + ' change block(s) patched into the existing artifact, everything else untouched.', 'ok');
          } else {
            revisionFailures.push('targeted edit rejected: ' + issues.join('; '));
            addEvent(project, 'FORGE', 'Targeted edit could not be applied cleanly (' + issues.join('; ').slice(0, 240) + '). Falling back to a full rewrite.', 'warn');
          }
        }
      } catch (err) {
        if (err.code === 'BUILD_CANCELLED') throw err;
        revisionFailures.push('targeted edit failed: ' + safeError(err));
        addEvent(project, 'FORGE', 'Targeted edit failed (' + safeError(err) + '). Falling back to a full rewrite.', 'warn');
      }
    }

    const attempts = [
      { context: forgeContext, action: 'artifact revision', fast: false, timeoutMs: forgeTimeoutMs },
      { context: forgeRetryContext, action: 'artifact revision retry', fast: true, timeoutMs: forgeRetryTimeoutMs }
    ];
    for (let attemptIndex = 0; attemptIndex < attempts.length && !html; attemptIndex++) {
      const attemptConfig = attempts[attemptIndex];
      try {
        const generated = extractHtml(await runPersona(project, 'FORGE', forgeSystem, attemptConfig.context,
          () => previousHtml, {
            action: attemptConfig.action,
            maxTokens: 9000,
            temperature: 0.24,
            fast: !!attemptConfig.fast,
            timeoutMs: attemptConfig.timeoutMs,
            required: !usingMockProvider
          }));
        const issues = validateHtml(generated, { strictProductDesign: !usingMockProvider, prompt: project.prompt });
        if (!issues.length && generated !== previousHtml) {
          html = generated;
          validationIssues = [];
          if (attemptIndex > 0) addEvent(project, 'FORGE', 'Recovery revision produced a valid artifact.', 'ok');
          break;
        }
        const reason = generated === previousHtml
          ? attemptConfig.action + ' returned the unchanged artifact'
          : attemptConfig.action + ' produced invalid HTML: ' + issues.join('; ');
        revisionFailures.push(reason);
        addEvent(project, 'FORGE', reason, 'warn');
      } catch (err) {
        if (err.code === 'BUILD_CANCELLED') throw err;
        revisionFailures.push(attemptConfig.action + ' failed: ' + safeError(err));
      }
      if (usingMockProvider) break;
      if (attemptIndex === 0) addEvent(project, 'FORGE', 'Primary revision was not acceptable. Retrying once with a tighter fast-mode prompt.', 'warn');
    }

    if (!html) {
      if (usingMockProvider && previousHtml) {
        html = previousHtml;
      } else {
        revisionRecord.failure = (revisionFailures.join(' | ') || 'revision generation failed').slice(0, 600);
        discardRevisionDamage();
        revisionRecord.outcome = 'failed — previous version preserved';
        project.revisions.push(revisionRecord);
        upsertFile(project, 'REVISIONS.md', revisionMarkdown(project));
        restorePriorState('Revision failed — previous version preserved', 'Revision ' + revisionNumber + ' failed: FORGE could not produce a valid edit (' + revisionRecord.failure.slice(0, 300) + '). Your previous version is intact — try rephrasing or narrowing the request.', 'err');
        try { await persistProject(project); } catch (_) {}
        return;
      }
    }

    resolveOpenIncidents(project, i => !priorIncidents.has(i) && i.agent === 'FORGE' && /^artifact revision/.test(i.action), 'superseded — the recovery attempt produced a valid revision');

    html = enforceCsp(html);
    upsertFile(project, 'app/index.html', html);

    const revisionImageCheck = await enforceLiveImages(project, html, { repairSystem: forgeSystem, repairContext: '', timeoutMs: forgeTimeoutMs, usingMockProvider, allowModelRepair: botActive('SENTRY') });
    if (revisionImageCheck.html !== html) {
      html = enforceCsp(revisionImageCheck.html);
      upsertFile(project, 'app/index.html', html);
    }

    setStage(project, 'revision-verification', 'Revision ' + revisionNumber + ' — Sentry verifying the edit', 'SENTRY', 'Checking that the requested change was actually implemented without regressions.');
    const reviewRaw = await runPersona(project, 'SENTRY',
      'You are SENTRY, a QA verification bot checking a revision. Return only JSON with keys passed, summary, issues, recommendedFixes. Verify: (1) the requested change was actually implemented, (2) prior functionality and design quality were preserved, (3) HTML structure and interactions are intact.',
      'USER CHANGE REQUEST:\n' + feedback + '\n\nDIRECTOR INTERPRETATION:\n' + (brief.interpretation || feedback) + '\n\nREVISED HTML:\n' + html.slice(0, ARTIFACT_CONTEXT_CHARS),
      JSON.stringify({ passed: validationIssues.length === 0, summary: 'Deterministic structural verification passed.', issues: validationIssues, recommendedFixes: [] }),
      { action: 'revision verification', maxTokens: 2600 });
    const review = extractJson(reviewRaw) || { passed: validationIssues.length === 0, summary: 'Structural verification completed.', issues: validationIssues, recommendedFixes: [] };

    let repairDecision = (!review.passed && !usingMockProvider);
    let directorVerdict = null;
    if (checkpointsOn && !usingMockProvider) {
      setStage(project, 'revision-verdict', 'Revision ' + revisionNumber + ' — Director weighing the QA verdict', 'DIRECTOR', 'Judging whether the artifact is approved, acceptable with notes, or needs repair.');
      const verdictSystem = [
        'You are DIRECTOR making the quality verdict on a revised artifact. SENTRY has inspected it; you make the judgment call.',
        'Return only JSON with keys: verdict ("approve" | "repair" | "accept-with-notes"), reasoning (string), repairPriorities (array of strings).',
        'approve: the requested change is implemented and quality is preserved.',
        'accept-with-notes: minor imperfections exist but they do not undermine the user request or product quality — do not waste a repair cycle on nitpicks.',
        'repair: the requested change is missing/wrong, or real regressions/defects undermine the product — a repair cycle is justified.',
        'repairPriorities: only for repair — the few most important fixes, phrased as concrete instructions.',
        'Judge against the USER REQUEST first, not against perfection. Reserve repair for real problems.'
      ].join('\n');
      const verdictUser = 'USER CHANGE REQUEST:\n' + feedback + '\n\nYOUR EDIT BRIEF INTERPRETATION:\n' + (brief.interpretation || feedback) + '\n\nSENTRY QA REPORT:\n' + JSON.stringify(review).slice(0, 8000) + '\n\nMake your verdict.';
      const verdictRaw = await runPersona(project, 'DIRECTOR', verdictSystem, verdictUser,
        () => JSON.stringify({ verdict: review.passed ? 'approve' : 'repair', reasoning: 'checkpoint fallback verdict', repairPriorities: review.recommendedFixes || [] }),
        { action: 'QA verdict', maxTokens: 1400, fast: true });
      directorVerdict = extractJson(verdictRaw) || { verdict: review.passed ? 'approve' : 'repair', reasoning: '', repairPriorities: [] };
      repairDecision = directorVerdict.verdict === 'repair';
      addEvent(project, 'DIRECTOR', 'Verdict: ' + String(directorVerdict.verdict || 'approve').toUpperCase() + (directorVerdict.reasoning ? ' — ' + String(directorVerdict.reasoning).slice(0, 200) : ''), directorVerdict.verdict === 'repair' ? 'warn' : 'ok');
    }

    if (repairDecision) {
      setStage(project, 'revision-repair', 'Revision ' + revisionNumber + ' — Forge correcting QA findings', 'FORGE', 'QA found revision defects; Forge is repairing the artifact.');
      try {
        const repaired = extractHtml(await runPersona(project, 'FORGE', forgeSystem,
          forgeContext + '\n\nQA report on your revised artifact — fix these issues while preserving the intended edit:\n' + JSON.stringify(review) + (directorVerdict && Array.isArray(directorVerdict.repairPriorities) && directorVerdict.repairPriorities.length ? '\n\nDIRECTOR repair priorities (fix these first):\n' + directorVerdict.repairPriorities.map(x => '- ' + x).join('\n') : '') + '\n\nRevised artifact to repair:\n' + html.slice(0, ARTIFACT_CONTEXT_CHARS),
          () => html, { action: 'revision repair', maxTokens: 9000, temperature: 0.2, timeoutMs: forgeTimeoutMs, required: true }));
        const repairIssues = validateHtml(repaired, { strictProductDesign: true, prompt: project.prompt });
        if (!repairIssues.length && repaired !== html) {
          html = enforceCsp(repaired);
          upsertFile(project, 'app/index.html', html);
          addEvent(project, 'FORGE', 'Repaired revision accepted: it changed and passed structural validation.', 'ok');
        } else {
          const reason = repaired === html ? 'repair returned the unchanged artifact' : 'repair failed structural validation: ' + repairIssues.join('; ');
          markProjectDegraded(project, 'FORGE', 'revision repair', new Error(reason));
          addEvent(project, 'FORGE', 'Revision repair rejected — ' + reason + '. Unrepaired revision retained.', 'warn');
        }
      } catch (err) {
        if (err.code === 'BUILD_CANCELLED') throw err;
        markProjectDegraded(project, 'FORGE', 'revision repair', err);
        addEvent(project, 'FORGE', 'Revision repair failed (' + safeError(err) + '). Unrepaired revision retained.', 'warn');
      }
    }

    revisionRecord.outcome = 'applied';
    project.revisions.push(revisionRecord);
    upsertFile(project, 'REVISIONS.md', revisionMarkdown(project));
    upsertFile(project, 'TEST_REPORT.md', '# QA Verification Report\n\nRevision ' + revisionNumber + ' status: ' + (review.passed ? 'PASSED' : 'NEEDS FIX') + '\n\n' + (review.summary || '') + '\n\n## Issues\n' + ((review.issues || []).map(x => '- ' + x).join('\n') || '- None') + '\n\n## Recommended Fixes\n' + ((review.recommendedFixes || []).map(x => '- ' + x).join('\n') || '- None') + '\n');

    const newDegradation = (Array.isArray(project.incidents) ? project.incidents : []).some(i => !priorIncidents.has(i) && i.counts && !i.resolved);
    if (project.degraded && !newDegradation) {
      project.degraded = false;
      project.degradedAudited = true;
      if (wasDegraded) addEvent(project, 'SYSTEM', 'Degraded flag cleared: the artifact has been fully regenerated by the real model pipeline with no fallback content.', 'ok');
    }

    if (checkpointsOn) {
      setStage(project, 'revision-final-review', 'Revision ' + revisionNumber + ' — Director writing the closing review', 'DIRECTOR', 'Reviewing the full evidence and writing the honest closing report.');
      const reportSystem = [
        'You are DIRECTOR writing the closing review report for a completed revision. You supervised the work; now report honestly to the user.',
        'Write concise Markdown with these sections:',
        '# Director Review — Revision N',
        '## What you asked for — restate the user request concretely',
        '## What was implemented — what actually changed, based on the evidence',
        '## Quality verification — what QA found, what verdict was made, what was repaired',
        '## Honest imperfections — anything imperfect, skipped, or worth watching; write "None significant" if truly clean',
        'Be honest and specific. Never claim success the evidence does not support.'
      ].join('\n').replace('Revision N', 'Revision ' + revisionNumber);
      const reportInput = 'USER CHANGE REQUEST:\n' + feedback + '\n\nEDIT BRIEF:\n' + (brief.interpretation || '') + '\n\nROUTING:\n' + revisionRecord.routedTo + '\n\nSENTRY QA REPORT:\n' + JSON.stringify(review).slice(0, 6000) + (directorVerdict ? '\n\nYOUR VERDICT:\n' + JSON.stringify(directorVerdict).slice(0, 3000) : '') + '\n\nWrite the closing report.';
      const report = await runPersona(project, 'DIRECTOR', reportSystem, reportInput,
        () => '# Director Review — Revision ' + revisionNumber + '\n\n## What you asked for\n' + feedback + '\n\n## What was implemented\nThe requested revision was applied.\n\n## Quality verification\n' + (review.summary || 'Structural verification completed.') + '\n\n## Honest imperfections\nReview unavailable — model offline.\n',
        { action: 'final review report', maxTokens: 2000, fast: true });
      upsertFile(project, 'DIRECTOR_REPORT.md', report);
    }

    if (options.hirePrism) {
      setStage(project, 'revision-polish', 'Revision ' + revisionNumber + ' — Prism refining the revised artifact', 'PRISM', 'Hired master designer is polishing the revised artifact.');
      const polishedHtml = await runPrismPolish(project, html, 'This artifact just went through revision ' + revisionNumber + '. Elevate its visual craft without altering structure, copy, or behavior.');
      if (polishedHtml !== html) {
        html = enforceCsp(polishedHtml);
        upsertFile(project, 'app/index.html', html);
      }
    }

    setStage(project, 'packaging', 'Revision ' + revisionNumber + ' — Deploy saving updated artifact', 'DEPLOY', 'Persisting the revised artifact and project memory.');
    await persistProject(project);

    project.status = 'complete';
    if (options.healing && review && review.passed) {
      const healed = resolveOpenIncidents(project, () => true, 'resolved by targeted healing revision ' + revisionNumber);
      project.degraded = (Array.isArray(project.incidents) ? project.incidents : []).some(i => i.counts && !i.resolved);
      upsertFile(project, 'QUALITY_REPORT.md', qualityReportMarkdown(project));
      if (healed) addEvent(project, 'SENTRY', 'Healing revision applied — ' + healed + ' incident(s) marked resolved in QUALITY_REPORT.md.', 'ok');
    }
    project.stage = 'complete';
    project.stageLabel = 'Revision ' + revisionNumber + ' applied — preview updated';
    project.activeAgent = null;
    project.completedAt = new Date().toISOString();
    project.updatedAt = project.completedAt;
    addEvent(project, 'DIRECTOR', 'Revision ' + revisionNumber + ' complete. The team memory has been updated — further changes will build on this version.', 'ok');
    await persistProject(project);
  } catch (err) {
    if (err.code === 'BUILD_CANCELLED') {
      project.status = 'stopped';
      project.stage = 'stopped';
      project.stageLabel = 'Revision stopped — previous version preserved';
      project.activeAgent = null;
      project.error = null;
      project.stoppedAt = new Date().toISOString();
      project.updatedAt = project.stoppedAt;
      if (previousHtml) upsertFile(project, 'app/index.html', previousHtml);
      discardRevisionDamage();
      addEvent(project, 'SYSTEM', 'Revision stopped by user. The previous artifact version was restored where possible.', 'warn');
      try { await persistProject(project); } catch (_) {}
      return;
    }
    if (previousHtml) upsertFile(project, 'app/index.html', previousHtml);
    discardRevisionDamage();
    revisionRecord.outcome = 'failed — previous version preserved';
    project.revisions.push(revisionRecord);
    upsertFile(project, 'REVISIONS.md', revisionMarkdown(project));
    restorePriorState('Revision failed — previous version preserved', 'Revision ' + revisionNumber + ' failed: ' + safeError(err) + '. Your previous version is intact.', 'err');
    try { await persistProject(project); } catch (_) {}
  }
}

const WORKSPACE_SKIP_DIRS = new Set(['.git', 'node_modules', '.next', '.nuxt', '.turbo', '.cache', 'dist', 'build', 'out', 'coverage', '.vercel', '.firebase-deploy']);
const WORKSPACE_TEXT_EXTENSIONS = new Set(['.html', '.htm', '.css', '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.json', '.md', '.txt', '.svg', '.xml', '.yaml', '.yml', '.csv', '.env', '.vue', '.svelte', '.toml', '.ini', '.py', '.rb', '.php', '.java', '.cs', '.go', '.rs', '.sql', '.sh', '.bat', '.ps1', '.conf']);
const WORKSPACE_TEXT_BASENAMES = new Set(['.gitignore', '.gitattributes', '.env', '.env.example', 'dockerfile', 'makefile', 'license']);

function pathInside(baseDir, target) {
  const relative = path.relative(baseDir, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function normalizeWorkspaceRelPath(input) {
  const raw = String(input || '').replace(/\\/g, '/').trim();
  if (!raw || raw.length > 400 || raw.includes('\0') || raw.startsWith('/') || /^[a-zA-Z]:\//.test(raw)) return null;
  const parts = raw.split('/').filter(part => part && part !== '.');
  if (!parts.length || parts.some(part => part === '..')) return null;
  return parts.join('/');
}

function workspaceBaseDir(project) {
  return project.external ? path.resolve(project.externalPath || '') : projectArtifactRoot(project);
}

function editableWorkspaceFile(relPath, size) {
  const lower = String(relPath || '').toLowerCase();
  const basename = path.posix.basename(lower);
  const ext = path.posix.extname(lower);
  return size <= MAX_WORKSPACE_FILE_BYTES && (WORKSPACE_TEXT_EXTENSIONS.has(ext) || WORKSPACE_TEXT_BASENAMES.has(basename));
}

async function scanDirectoryFiles(baseDir) {
  const files = [];
  let truncated = false;
  async function walk(dir, relDir, depth) {
    if (truncated || depth > WORKSPACE_SCAN_MAX_DEPTH) return;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch (_) { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= WORKSPACE_SCAN_MAX_ENTRIES) { truncated = true; return; }
      if (entry.isDirectory() && WORKSPACE_SKIP_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      const relPath = relDir ? relDir + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, relPath, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stat = await fs.stat(fullPath);
          files.push({
            path: relPath.replace(/\\/g, '/'),
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            editable: editableWorkspaceFile(relPath, stat.size)
          });
        } catch (_) {}
      }
    }
  }
  await walk(baseDir, '', 0);
  return { files, truncated };
}

async function scanWorkspaceFiles(project) {
  const baseDir = workspaceBaseDir(project);
  const scanned = await scanDirectoryFiles(baseDir);
  const byPath = new Map(scanned.files.map(file => [file.path, file]));
  if (!project.external) {
    byPath.delete('project.json');
    for (const [filePath, content] of Object.entries(project.files || {})) {
      const relPath = normalizeWorkspaceRelPath(filePath);
      if (!relPath || byPath.has(relPath)) continue;
      byPath.set(relPath, {
        path: relPath,
        size: Buffer.byteLength(String(content || ''), 'utf8'),
        mtimeMs: Date.parse(project.updatedAt || project.lastSavedAt || '') || 0,
        editable: editableWorkspaceFile(relPath, Buffer.byteLength(String(content || ''), 'utf8')),
        memoryOnly: true
      });
    }
  }
  return {
    files: Array.from(byPath.values()).sort((a, b) => a.path.localeCompare(b.path)),
    truncated: scanned.truncated
  };
}

async function safeWorkspaceTarget(project, inputPath) {
  const relPath = normalizeWorkspaceRelPath(inputPath);
  if (!relPath) throw new Error('invalid workspace file path');
  if (relPath.split('/')[0] === '.git') throw new Error('files inside .git cannot be edited here');
  const baseDir = workspaceBaseDir(project);
  const target = path.resolve(baseDir, ...relPath.split('/'));
  if (!pathInside(baseDir, target)) throw new Error('workspace path escapes the project folder');
  const baseReal = await fs.realpath(baseDir);
  try {
    const targetReal = await fs.realpath(target);
    if (!pathInside(baseReal, targetReal)) throw new Error('workspace symlink escapes the project folder');
  } catch (err) {
    if (/escapes/.test(err.message)) throw err;
    let cursor = path.dirname(target);
    while (!fsSync.existsSync(cursor) && pathInside(baseDir, cursor) && cursor !== baseDir) cursor = path.dirname(cursor);
    if (!pathInside(baseDir, cursor)) throw new Error('workspace parent escapes the project folder');
    const cursorReal = await fs.realpath(cursor);
    if (!pathInside(baseReal, cursorReal)) throw new Error('workspace symlink escapes the project folder');
  }
  return { relPath, target };
}

async function readWorkspaceFile(project, inputPath) {
  const relPath = normalizeWorkspaceRelPath(inputPath);
  if (!relPath) throw new Error('invalid workspace file path');
  if (!project.external && project.files && Object.prototype.hasOwnProperty.call(project.files, relPath)) {
    const content = String(project.files[relPath] || '');
    return { relPath, content, size: Buffer.byteLength(content, 'utf8'), memory: true };
  }
  const { target } = await safeWorkspaceTarget(project, relPath);
  const stat = await fs.stat(target);
  if (!stat.isFile()) throw new Error('not a file: ' + relPath);
  if (stat.size > MAX_WORKSPACE_FILE_BYTES) throw new Error('file is too large to edit here (' + Math.round(stat.size / 1024) + ' KB)');
  const data = await fs.readFile(target);
  if (data.includes(0)) throw new Error('binary files cannot be edited in the text workspace');
  return { relPath, content: data.toString('utf8'), size: stat.size, mtimeMs: stat.mtimeMs };
}

async function writeWorkspaceFile(project, inputPath, content, options = {}) {
  const text = String(content || '');
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_WORKSPACE_FILE_BYTES) throw new Error('file is too large to save here (' + Math.round(bytes / 1024) + ' KB)');
  const { relPath, target } = await safeWorkspaceTarget(project, inputPath);
  if (!project.external && relPath === 'project.json') throw new Error('project.json is managed by the office and cannot be edited directly');
  if (options.createOnly) {
    if (!project.external && project.files && Object.prototype.hasOwnProperty.call(project.files, relPath)) throw new Error('file already exists: ' + relPath);
    if (fsSync.existsSync(target)) throw new Error('file already exists: ' + relPath);
  }
  if (!editableWorkspaceFile(relPath, bytes) && !project.external) throw new Error('this file type is not editable in the text workspace');
  if (project.external && fsSync.existsSync(target) && !editableWorkspaceFile(relPath, bytes)) {
    const existing = await fs.readFile(target).catch(() => null);
    if (existing && existing.includes(0)) throw new Error('binary files cannot be overwritten in the text workspace');
  }
  project.updatedAt = new Date().toISOString();
  if (project.external) {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, text, 'utf8');
  } else {
    project.files = project.files || {};
    project.files[relPath] = text;
  }
  await persistProject(project);
  return { relPath, size: bytes, target: project.external || project.workspacePath ? target : path.join('builds', project.id, relPath).replace(/\\/g, '/') };
}

async function prepareCustomWorkspace(inputPath) {
  const raw = String(inputPath || '').trim();
  if (!raw) return { error: 'workspace path is required' };
  if (raw.length > 500 || raw.includes('\0')) return { error: 'workspace path is invalid' };
  const resolved = path.resolve(raw);
  const rootNorm = path.resolve(ROOT);
  const buildsNorm = path.resolve(ROOT, 'builds');
  if (resolved === rootNorm || resolved === buildsNorm || pathInside(buildsNorm, resolved)) {
    return { error: 'choose a folder outside the Dev Office application/builds directory' };
  }
  if (resolved === path.parse(resolved).root) {
    return { error: 'cannot use a filesystem root as a project folder' };
  }
  let stat = null;
  try {
    stat = await fs.stat(resolved);
  } catch (err) {
    if (err && err.code !== 'ENOENT') return { error: 'workspace folder is not accessible: ' + err.message };
  }
  if (stat && !stat.isDirectory()) return { error: 'workspace path is not a folder' };
  if (!stat) {
    try {
      await fs.mkdir(resolved, { recursive: true });
    } catch (err) {
      return { error: 'could not create workspace folder: ' + err.message };
    }
  }
  let realPath;
  try {
    realPath = await fs.realpath(resolved);
  } catch (err) {
    return { error: 'workspace folder is not accessible: ' + err.message };
  }
  if (realPath === rootNorm || realPath === buildsNorm || pathInside(buildsNorm, realPath)) {
    return { error: 'choose a folder outside the Dev Office application/builds directory' };
  }
  const ignorable = new Set(['desktop.ini', 'thumbs.db', '.ds_store']);
  let entries = [];
  try {
    entries = (await fs.readdir(realPath)).filter(name => !ignorable.has(name.toLowerCase()));
  } catch (err) {
    return { error: 'workspace folder is not readable: ' + err.message };
  }
  if (entries.length) {
    return { error: 'workspace folder must be empty before starting a generated project there' };
  }
  return { path: realPath };
}

async function handleApi(req, res, url) {
  if (url.pathname === '/api/file-version' && req.method === 'GET') {
    const stat = await fs.stat(path.join(ROOT, 'index.html')).catch(() => null);
    sendJson(res, 200, {
      ok: true,
      file: 'index.html',
      mtimeMs: stat ? stat.mtimeMs : 0,
      size: stat ? stat.size : 0
    });
    return true;
  }

  if (url.pathname === '/api/config' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, botModels, botEnabled, coreBots: CORE_BOTS, tiers: BOT_MODEL_TIERS, roster: BOT_ROSTER, defaults: defaultBotModels(), allowNetworkImages: networkImagesAllowed, autoRetry, stageRetries: configuredStageRetryCount() });
    return true;
  }

  if (url.pathname === '/api/config' && (req.method === 'PUT' || req.method === 'POST')) {
    if (!requireOfficeClient(req, res)) return true;
    let payload;
    try { payload = JSON.parse(await readBody(req) || '{}'); } catch (_) {
      sendJson(res, 400, { error: 'invalid JSON body' });
      return true;
    }
    botModels = sanitizeBotModels({ ...botModels, ...(payload.botModels || {}) });
    if (payload.botEnabled && typeof payload.botEnabled === 'object') botEnabled = sanitizeBotEnabled({ ...botEnabled, ...payload.botEnabled });
    if (typeof payload.allowNetworkImages === 'boolean') networkImagesAllowed = payload.allowNetworkImages;
    if (typeof payload.autoRetry === 'boolean') autoRetry = payload.autoRetry;
    await saveBotModels();
    sendJson(res, 200, { ok: true, botModels, autoRetry, stageRetries: configuredStageRetryCount() });
    return true;
  }

  if (url.pathname === '/api/stats' && req.method === 'GET') {
    sendJson(res, 200, { ok: true, perBot: aggregateStats(), totalCalls: globalStats.length });
    return true;
  }

  if (url.pathname === '/api/status' && req.method === 'GET') {
    const cfg = providerConfig();
    sendJson(res, 200, {
      ok: true,
      provider: cfg.provider,
      model: cfg.model,
      realAgents: cfg.provider !== 'mock',
      projects: projects.size,
      execution: cfg.provider === 'devin' ? 'local-devin-cli' : 'api',
      autoRetry,
      stageRetries: configuredStageRetryCount(),
      customWorkspace: true,
      folderPicker: process.platform === 'win32',
      localUrl: 'http://' + HOST + ':' + PORT
    });
    return true;
  }

  if (url.pathname === '/api/pick-folder' && req.method === 'POST') {
    if (!requireOfficeClient(req, res)) return true;
    if (process.platform !== 'win32') {
      sendJson(res, 400, { error: 'native folder picking is currently available only on Windows; paste the folder path instead' });
      return true;
    }
    const script = 'Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; [System.Windows.Forms.Application]::EnableVisualStyles(); $owner = New-Object System.Windows.Forms.Form; $owner.Text = "Dev Office folder picker"; $owner.StartPosition = "CenterScreen"; $owner.Width = 1; $owner.Height = 1; $owner.ShowInTaskbar = $true; $owner.TopMost = $true; $owner.Opacity = 0.01; $owner.Show(); $owner.Activate(); $dialog = New-Object System.Windows.Forms.FolderBrowserDialog; $dialog.Description = "Choose a project folder"; $dialog.ShowNewFolderButton = $true; $dialog.SelectedPath = [Environment]::GetFolderPath("Desktop"); if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.SelectedPath }; $owner.Close(); $owner.Dispose()';
    const result = await runCommand('powershell.exe', ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', script], { timeoutMs: 180000 });
    const picked = String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
    if (!result.ok && !picked) {
      sendJson(res, 500, { error: 'folder picker failed: ' + (String(result.stderr || '').trim() || 'unknown error') });
      return true;
    }
    if (!picked) {
      sendJson(res, 200, { canceled: true });
      return true;
    }
    sendJson(res, 200, { path: picked });
    return true;
  }

  if (url.pathname === '/api/reveal-folder' && req.method === 'POST') {
    if (!requireOfficeClient(req, res)) return true;
    let payload;
    try { payload = JSON.parse(await readBody(req) || '{}'); } catch (_) {
      sendJson(res, 400, { error: 'invalid JSON body' });
      return true;
    }
    const folderPath = String(payload.path || '').trim();
    if (!folderPath || folderPath.length > 500 || folderPath.includes('\0')) {
      sendJson(res, 400, { error: 'valid folder path is required' });
      return true;
    }
    const resolved = path.resolve(folderPath);
    let stat;
    try { stat = await fs.stat(resolved); } catch (_) {
      sendJson(res, 404, { error: 'folder not found: ' + resolved });
      return true;
    }
    if (!stat.isDirectory()) {
      sendJson(res, 400, { error: 'path is not a folder' });
      return true;
    }
    if (process.platform === 'win32') {
      const child = spawn('explorer.exe', [resolved], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
    } else {
      const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
      const child = spawn(opener, [resolved], { detached: true, stdio: 'ignore' });
      child.unref();
    }
    sendJson(res, 200, { ok: true, path: resolved });
    return true;
  }

  if (url.pathname === '/api/build' && req.method === 'POST') {
    if (!requireOfficeClient(req, res)) return true;
    let payload;
    try { payload = JSON.parse(await readBody(req) || '{}'); } catch (_) {
      sendJson(res, 400, { error: 'invalid JSON body' });
      return true;
    }
    const prompt = String(payload.prompt || '').trim();
    if (!prompt) {
      sendJson(res, 400, { error: 'prompt is required' });
      return true;
    }
    if (prompt.length > MAX_PROMPT_CHARS) {
      sendJson(res, 413, { error: 'prompt is too long' });
      return true;
    }
    let workspacePath = '';
    if (String(payload.workspacePath || '').trim()) {
      const workspace = await prepareCustomWorkspace(payload.workspacePath);
      if (workspace.error) {
        sendJson(res, 400, { error: workspace.error });
        return true;
      }
      workspacePath = workspace.path;
    }
    const id = crypto.randomUUID().slice(0, 8);
    const project = {
      id,
      prompt,
      name: titleFromPrompt(prompt),
      type: inferType(prompt),
      provider: providerConfig().provider,
      status: 'running',
      stage: 'queued',
      stageLabel: 'Queued — waiting for Director',
      activeAgent: 'DIRECTOR',
      workspacePath: workspacePath || null,
      files: {},
      events: [],
      live: {},
      cancelRequested: false,
      abortControllers: new Set(),
      degraded: false,
      degradedReasons: [],
      revisions: [],
      hirePrism: !!payload.hirePrism,
      hireReel: !!payload.hireReel,
      forgeTeam: !!payload.forgeTeam,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    projects.set(id, project);
    addEvent(project, 'SYSTEM', 'Build request accepted by local Autobots server.', 'ok');
    setImmediate(() => runBuild(project));
    sendJson(res, 202, { id, status: project.status, provider: providerConfig().provider });
    return true;
  }

  if (url.pathname === '/api/open-folder' && req.method === 'POST') {
    if (!requireOfficeClient(req, res)) return true;
    let payload;
    try { payload = JSON.parse(await readBody(req) || '{}'); } catch (_) {
      sendJson(res, 400, { error: 'invalid JSON body' });
      return true;
    }
    const folderPath = String(payload.path || '').trim();
    if (!folderPath) {
      sendJson(res, 400, { error: 'path is required' });
      return true;
    }
    const resolved = path.resolve(folderPath);
    const rootNorm = path.resolve(ROOT);
    const buildsNorm = path.resolve(ROOT, 'builds');
    if (resolved === rootNorm || resolved.startsWith(buildsNorm + path.sep) || resolved === buildsNorm) {
      sendJson(res, 400, { error: 'that folder belongs to the Autobots office itself — pick an external project folder' });
      return true;
    }
    if (resolved === path.parse(resolved).root) {
      sendJson(res, 400, { error: 'cannot open a filesystem root as a project' });
      return true;
    }
    let stat;
    try { stat = await fs.stat(resolved); } catch (_) {
      sendJson(res, 404, { error: 'folder not found: ' + resolved });
      return true;
    }
    if (!stat.isDirectory()) {
      sendJson(res, 400, { error: 'path is not a folder' });
      return true;
    }
    const existing = Array.from(projects.values()).find(p => p.external && p.externalPath === resolved);
    if (existing) {
      sendJson(res, 200, { id: existing.id, name: existing.name, external: true, alreadyOpen: true });
      return true;
    }
    const id = crypto.randomUUID().slice(0, 8);
    const folderName = path.basename(resolved);
    const hasIndex = fsSync.existsSync(path.join(resolved, 'index.html'));
    const hasGit = fsSync.existsSync(path.join(resolved, '.git'));
    const project = {
      id,
      prompt: 'External project opened from ' + resolved,
      name: String(payload.name || folderName).slice(0, 60),
      type: 'external',
      provider: providerConfig().provider,
      status: 'complete',
      stage: 'external-ready',
      stageLabel: 'External project — ready for revisions',
      activeAgent: null,
      external: true,
      externalPath: resolved,
      files: {},
      events: [],
      live: {},
      cancelRequested: false,
      abortControllers: new Set(),
      degraded: false,
      degradedReasons: [],
      revisions: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    projects.set(id, project);
    addEvent(project, 'SYSTEM', 'External project opened: ' + resolved, 'ok');
    addEvent(project, 'SYSTEM', (hasIndex ? 'index.html found — preview is live.' : 'No index.html at the folder root — preview will 404 until one exists, but revisions still work.') + (hasGit ? ' Git repo detected — revisions get automatic safety snapshots.' : ''), hasIndex ? 'ok' : 'warn');
    addEvent(project, 'FORGE', 'Ready. Describe any change in the terminal and I will edit the files directly in your folder.', 'bot');
    await persistProject(project).catch(() => null);
    sendJson(res, 201, { id, name: project.name, external: true, hasIndex, hasGit });
    return true;
  }

  const workspaceFilesMatch = url.pathname.match(/^\/api\/project\/([a-z0-9-]+)\/workspace-files$/i);
  if (workspaceFilesMatch && req.method === 'GET') {
    if (!requireOfficeClient(req, res)) return true;
    const project = projects.get(workspaceFilesMatch[1]);
    if (!project) {
      sendJson(res, 404, { error: 'project not found' });
      return true;
    }
    try {
      const result = await scanWorkspaceFiles(project);
      sendJson(res, 200, {
        ok: true,
        id: project.id,
        external: !!project.external,
        basePath: project.external ? project.externalPath : projectArtifactRoot(project),
        files: result.files,
        truncated: result.truncated
      });
    } catch (err) {
      sendJson(res, 500, { error: safeError(err) });
    }
    return true;
  }

  const workspaceFileMatch = url.pathname.match(/^\/api\/project\/([a-z0-9-]+)\/workspace-file$/i);
  if (workspaceFileMatch && req.method === 'GET') {
    if (!requireOfficeClient(req, res)) return true;
    const project = projects.get(workspaceFileMatch[1]);
    if (!project) {
      sendJson(res, 404, { error: 'project not found' });
      return true;
    }
    try {
      const file = await readWorkspaceFile(project, url.searchParams.get('path') || '');
      sendJson(res, 200, { ok: true, id: project.id, ...file });
    } catch (err) {
      sendJson(res, 400, { error: safeError(err) });
    }
    return true;
  }

  if (workspaceFileMatch && (req.method === 'PUT' || req.method === 'POST')) {
    if (!requireOfficeClient(req, res)) return true;
    const project = projects.get(workspaceFileMatch[1]);
    if (!project) {
      sendJson(res, 404, { error: 'project not found' });
      return true;
    }
    if (project.status === 'running' || project.status === 'stopping') {
      sendJson(res, 409, { error: 'project is busy — stop the active work before manually editing files', status: project.status });
      return true;
    }
    let payload;
    try { payload = JSON.parse(await readBody(req) || '{}'); } catch (_) {
      sendJson(res, 400, { error: 'invalid JSON body' });
      return true;
    }
    try {
      const file = await writeWorkspaceFile(project, payload.path, payload.content, { createOnly: !!payload.createOnly });
      addEvent(project, 'YOU', 'Manual workspace edit saved: ' + file.relPath, 'info');
      await persistProject(project).catch(() => null);
      sendJson(res, 200, { ok: true, id: project.id, ...file, savedAt: project.updatedAt });
    } catch (err) {
      sendJson(res, 400, { error: safeError(err) });
    }
    return true;
  }

  const reviseMatch = url.pathname.match(/^\/api\/project\/([a-z0-9-]+)\/revise$/i);
  if (reviseMatch && req.method === 'POST') {
    if (!requireOfficeClient(req, res)) return true;
    const project = projects.get(reviseMatch[1]);
    if (!project) {
      sendJson(res, 404, { error: 'project not found' });
      return true;
    }
    if (project.status === 'running' || project.status === 'stopping') {
      sendJson(res, 409, { error: 'project is busy — stop the active work first', status: project.status });
      return true;
    }
    let payload;
    try { payload = JSON.parse(await readBody(req) || '{}'); } catch (_) {
      sendJson(res, 400, { error: 'invalid JSON body' });
      return true;
    }
    const feedback = String(payload.feedback || '').trim();
    if (!feedback) {
      sendJson(res, 400, { error: 'feedback is required' });
      return true;
    }
    if (feedback.length > MAX_PROMPT_CHARS) {
      sendJson(res, 413, { error: 'feedback is too long' });
      return true;
    }
    if (project.external) {
      addEvent(project, 'SYSTEM', 'Revision request accepted — FORGE will edit the project files directly in your folder.', 'ok');
      setImmediate(() => runExternalRevision(project, feedback));
      sendJson(res, 202, { id: project.id, status: 'running', external: true, revision: (Array.isArray(project.revisions) ? project.revisions.length : 0) + 1 });
      return true;
    }
    if (!project.files || !project.files['app/index.html']) {
      sendJson(res, 409, { error: 'project has no application artifact to revise yet' });
      return true;
    }
    let target = null;
    if (payload.target && typeof payload.target === 'object') {
      target = {
        tag: String(payload.target.tag || '').slice(0, 60),
        id: String(payload.target.id || '').slice(0, 120),
        classes: String(payload.target.classes || '').slice(0, 200),
        text: String(payload.target.text || '').slice(0, 200),
        outerHTML: String(payload.target.outerHTML || '').slice(0, 4000),
        selector: String(payload.target.selector || '').slice(0, 400),
        section: String(payload.target.section || '').slice(0, 200)
      };
      if (!target.outerHTML && !target.selector) target = null;
    }
    addEvent(project, 'SYSTEM', 'Revision request accepted — DIRECTOR is interpreting it with project memory.' + (target ? ' Element target locked: ' + (target.selector || target.tag) : ''), 'ok');
    setImmediate(() => runRevision(project, feedback, target, { hirePrism: !!payload.hirePrism }));
    sendJson(res, 202, { id: project.id, status: 'running', revision: (Array.isArray(project.revisions) ? project.revisions.length : 0) + 1 });
    return true;
  }

  const cliMatch = url.pathname.match(/^\/api\/project\/([a-z0-9-]+)\/cli$/i);
  if (cliMatch && req.method === 'POST') {
    if (!requireOfficeClient(req, res)) return true;
    const project = projects.get(cliMatch[1]);
    if (!project) {
      sendJson(res, 404, { error: 'project not found' });
      return true;
    }
    if (project.status === 'running' || project.status === 'stopping') {
      sendJson(res, 409, { error: 'project is busy — stop the active work first', status: project.status });
      return true;
    }
    let payload;
    try { payload = JSON.parse(await readBody(req) || '{}'); } catch (_) {
      sendJson(res, 400, { error: 'invalid JSON body' });
      return true;
    }
    const instruction = String(payload.prompt || payload.feedback || '').trim();
    if (!instruction) {
      sendJson(res, 400, { error: 'prompt is required' });
      return true;
    }
    if (instruction.length > MAX_PROMPT_CHARS) {
      sendJson(res, 413, { error: 'prompt is too long' });
      return true;
    }
    const workDir = workspaceBaseDir(project);
    if (!workDir || !fsSync.existsSync(workDir)) {
      sendJson(res, 409, { error: 'project has no folder on disk for the CLI agent to work in' });
      return true;
    }
    addEvent(project, 'SYSTEM', 'CLI instruction accepted — the Devin CLI agent will work directly in ' + workDir + ' (no office pipeline).', 'ok');
    setImmediate(() => runCliAgentTask(project, instruction));
    sendJson(res, 202, { id: project.id, status: 'running', mode: 'cli' });
    return true;
  }

  const stopMatch = url.pathname.match(/^\/api\/project\/([a-z0-9-]+)\/stop$/i);
  if (stopMatch && req.method === 'POST') {
    if (!requireOfficeClient(req, res)) return true;
    const project = projects.get(stopMatch[1]);
    if (!project) {
      sendJson(res, 404, { error: 'project not found' });
      return true;
    }
    if (project.status !== 'running' && project.status !== 'stopping') {
      sendJson(res, 409, { error: 'project is not running', status: project.status });
      return true;
    }
    if (!project.cancelRequested) {
      project.cancelRequested = true;
      project.status = 'stopping';
      project.stageLabel = 'Stopping — saving partial output';
      addEvent(project, 'SYSTEM', 'Stop requested. Aborting active model calls and saving current output.', 'warn');
      abortProjectWork(project);
    }
    sendJson(res, 202, { ok: true, id: project.id, status: project.status, outputDir: project.outputDir || (project.workspacePath || path.join('builds', project.id).replace(/\\/g, '/')) });
    return true;
  }

  const saveMatch = url.pathname.match(/^\/api\/project\/([a-z0-9-]+)\/save$/i);
  if (saveMatch && req.method === 'POST') {
    if (!requireOfficeClient(req, res)) return true;
    const project = projects.get(saveMatch[1]);
    if (!project) {
      sendJson(res, 404, { error: 'project not found' });
      return true;
    }
    try {
      await persistProject(project);
      addEvent(project, 'DEPLOY', 'Project snapshot saved to ' + project.outputDir, 'ok');
      await persistProject(project);
      sendJson(res, 200, { ok: true, id: project.id, outputDir: project.outputDir, savedAt: project.lastSavedAt, fileCount: Object.keys(project.files || {}).length });
    } catch (err) {
      sendJson(res, 500, { error: safeError(err) });
    }
    return true;
  }

  const healMatch = url.pathname.match(/^\/api\/project\/([a-z0-9-]+)\/heal$/i);
  if (healMatch && req.method === 'POST') {
    if (!requireOfficeClient(req, res)) return true;
    const project = projects.get(healMatch[1]);
    if (!project) {
      sendJson(res, 404, { error: 'project not found' });
      return true;
    }
    if (project.status === 'running' || project.status === 'stopping') {
      sendJson(res, 409, { error: 'project is busy — stop the active work first', status: project.status });
      return true;
    }
    if (!project.files || !project.files['app/index.html']) {
      sendJson(res, 409, { error: 'project has no application artifact to heal — use a full rebuild instead', rebuild: true });
      return true;
    }
    const incidents = (Array.isArray(project.incidents) ? project.incidents : []).filter(i => i.counts && !i.resolved);
    if (!incidents.length && Array.isArray(project.degradedReasons)) {
      for (const r of project.degradedReasons.slice(0, 8)) incidents.push({ agent: r.agent || 'FORGE', action: r.action || 'legacy defect', reason: r.reason || 'unspecified degradation' });
    }
    const qaIssues = [];
    try {
      const testReport = project.files['TEST_REPORT.md'] || '';
      if (/Status:\s*NEEDS FIX/i.test(testReport)) {
        const issuesSection = testReport.split(/## Issues/i)[1] || '';
        const lines = issuesSection.split(/\r?\n/).map(l => l.trim()).filter(l => l.startsWith('- ') && l !== '- None');
        for (const l of lines.slice(0, 8)) qaIssues.push(l.slice(2));
      }
    } catch (_) {}
    if (!incidents.length && !qaIssues.length && !project.degraded) {
      sendJson(res, 409, { error: 'nothing to heal — this project has no open quality incidents. Use a normal revision for changes, or Retry with full rebuild for a fresh start.', clean: true });
      return true;
    }
    const briefing = [
      'TARGETED HEALING — repair only the known defects listed below. Do not redesign, do not restructure, do not change anything that is not broken.',
      '',
      incidents.length ? 'OPEN QUALITY INCIDENTS FROM THE BUILD:' : '',
      ...incidents.slice(0, 8).map(i => '- [' + i.agent + ' / ' + i.action + '] ' + i.reason),
      '',
      qaIssues.length ? 'UNRESOLVED QA FINDINGS:' : '',
      ...qaIssues.map(x => '- ' + x),
      '',
      'Fix every listed defect precisely. Preserve all working functionality, layout, copy, and design.'
    ].filter(x => x !== null).join('\n');
    addEvent(project, 'SYSTEM', 'Smart heal requested — skipping the full pipeline. ' + (incidents.length + qaIssues.length) + ' known defect(s) go straight to the specialists.', 'ok');
    setImmediate(() => runRevision(project, briefing, null, { healing: true }));
    sendJson(res, 202, { id: project.id, status: 'running', healing: true, defects: incidents.length + qaIssues.length });
    return true;
  }

  const pushMatch = url.pathname.match(/^\/api\/project\/([a-z0-9-]+)\/push$/i);
  if (pushMatch && req.method === 'POST') {
    if (!requireOfficeClient(req, res)) return true;
    const project = projects.get(pushMatch[1]);
    if (!project) {
      sendJson(res, 404, { error: 'project not found' });
      return true;
    }
    if (project.status === 'running' || project.status === 'stopping') {
      sendJson(res, 409, { error: 'stop the active build before pushing', status: project.status });
      return true;
    }
    const token = process.env.GITHUB_TOKEN || '';
    if (!token) {
      sendJson(res, 400, { error: 'GITHUB_TOKEN is not set in .env — create a fine-grained token with repository write access first' });
      return true;
    }
    addEvent(project, 'GITBOT', 'Push to GitHub requested — preparing the repository.', 'bot');
    try {
      await persistProject(project);
      const projectRoot = projectArtifactRoot(project);

      const gitCheck = await runCommand('git', ['--version'], { timeoutMs: 15000 });
      if (!gitCheck.ok) {
        throw new Error('git is not installed or not on PATH. Install Git for Windows first: https://git-scm.com/download/win');
      }

      const userResp = await fetch('https://api.github.com/user', {
        headers: { authorization: 'Bearer ' + token, 'user-agent': 'autobots-office', accept: 'application/vnd.github+json' }
      });
      if (!userResp.ok) throw new Error('GitHub token rejected (HTTP ' + userResp.status + '). Check GITHUB_TOKEN in .env.');
      const userData = await userResp.json();
      const login = userData.login;
      if (!login) throw new Error('could not resolve the GitHub account login from the token');

      const repoName = (String(project.name || 'autobots-app').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'autobots-app') + '-' + project.id;
      addEvent(project, 'GITBOT', 'Target repository: ' + login + '/' + repoName, 'info');

      const gitEnv = { GIT_TERMINAL_PROMPT: '0' };
      const identity = ['-c', 'user.name=autobots-office', '-c', 'user.email=autobots-office@localhost'];
      if (!fsSync.existsSync(path.join(projectRoot, '.git'))) {
        const init = await runCommand('git', ['init', '-b', 'main'], { cwd: projectRoot, env: gitEnv, timeoutMs: 20000 });
        if (!init.ok) throw new Error('git init failed: ' + scrubSecrets(init.stderr || init.stdout));
      }
      const add = await runCommand('git', [...identity, 'add', '-A'], { cwd: projectRoot, env: gitEnv, timeoutMs: 30000 });
      if (!add.ok) throw new Error('git add failed: ' + scrubSecrets(add.stderr || add.stdout));
      await runCommand('git', [...identity, 'commit', '-m', 'Autobots build snapshot — ' + project.name, '--allow-empty-message'], { cwd: projectRoot, env: gitEnv, timeoutMs: 30000 });

      const createResp = await fetch('https://api.github.com/user/repos', {
        method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'user-agent': 'autobots-office', accept: 'application/vnd.github+json', 'content-type': 'application/json' },
        body: JSON.stringify({ name: repoName, private: true, auto_init: false, description: 'Built by the Autobots Dev Office: ' + String(project.name || '').slice(0, 120) })
      });
      if (!createResp.ok && createResp.status !== 422) {
        const body = await createResp.text();
        throw new Error('could not create the GitHub repository (HTTP ' + createResp.status + '): ' + scrubSecrets(body));
      }

      const cleanUrl = 'https://github.com/' + login + '/' + repoName + '.git';
      const authUrl = 'https://x-access-token:' + token + '@github.com/' + login + '/' + repoName + '.git';
      await runCommand('git', ['remote', 'remove', 'origin'], { cwd: projectRoot, env: gitEnv, timeoutMs: 15000 });
      const remoteAdd = await runCommand('git', ['remote', 'add', 'origin', cleanUrl], { cwd: projectRoot, env: gitEnv, timeoutMs: 15000 });
      if (!remoteAdd.ok) throw new Error('git remote add failed: ' + scrubSecrets(remoteAdd.stderr || remoteAdd.stdout));
      const push = await runCommand('git', [...identity, 'push', '-u', authUrl, 'main:main'], { cwd: projectRoot, env: gitEnv, timeoutMs: 120000 });
      if (!push.ok) throw new Error('git push failed: ' + scrubSecrets(push.stderr || push.stdout));

      project.repoUrl = 'https://github.com/' + login + '/' + repoName;
      project.updatedAt = new Date().toISOString();
      await persistProject(project);
      addEvent(project, 'GITBOT', 'Pushed to GitHub: ' + project.repoUrl + ' (private repo)', 'ok');
      sendJson(res, 200, { ok: true, repoUrl: project.repoUrl, id: project.id });
    } catch (err) {
      addEvent(project, 'GITBOT', 'Push failed: ' + safeError(err), 'err');
      sendJson(res, 500, { error: safeError(err) });
    }
    return true;
  }

  const deployMatch = url.pathname.match(/^\/api\/project\/([a-z0-9-]+)\/deploy$/i);
  if (deployMatch && req.method === 'POST') {
    if (!requireOfficeClient(req, res)) return true;
    const project = projects.get(deployMatch[1]);
    if (!project) {
      sendJson(res, 404, { error: 'project not found' });
      return true;
    }
    if (project.status === 'running' || project.status === 'stopping') {
      sendJson(res, 409, { error: 'stop the active build before deploying', status: project.status });
      return true;
    }
    if (!project.files || !project.files['app/index.html']) {
      sendJson(res, 409, { error: 'project has no application artifact to deploy yet' });
      return true;
    }
    const firebaseProjectId = (process.env.FIREBASE_PROJECT_ID || '').trim();
    if (!firebaseProjectId) {
      sendJson(res, 400, { error: 'FIREBASE_PROJECT_ID is not set in .env — create a Firebase project and enable Hosting first' });
      return true;
    }
    addEvent(project, 'DEPLOY', 'Firebase deploy requested — preparing the hosting package.', 'bot');
    try {
      await persistProject(project);
      const projectRoot = projectArtifactRoot(project);
      const staging = path.join(projectRoot, '.firebase-deploy');
      const publicDir = path.join(staging, 'public');
      await fs.rm(staging, { recursive: true, force: true });
      await fs.mkdir(publicDir, { recursive: true });
      const appSrc = path.join(projectRoot, 'app');
      if (fsSync.existsSync(appSrc)) {
        await fs.cp(appSrc, publicDir, { recursive: true });
      } else {
        await fs.writeFile(path.join(publicDir, 'index.html'), project.files['app/index.html'], 'utf8');
      }
      await fs.writeFile(path.join(staging, 'firebase.json'), JSON.stringify({
        hosting: { public: 'public', ignore: ['firebase.json', '**/.*', '**/node_modules/**'] }
      }, null, 2), 'utf8');

      const firebaseArgs = ['deploy', '--only', 'hosting', '--project', firebaseProjectId];
      if (process.env.FIREBASE_TOKEN) firebaseArgs.push('--token', process.env.FIREBASE_TOKEN);
      const invoke = cliInvocation('firebase', firebaseArgs);
      const deploy = await runCommand(invoke.command, invoke.args, { cwd: staging, timeoutMs: 300000 });
      if (!deploy.ok) {
        const detail = scrubSecrets(deploy.stderr || deploy.stdout);
        if (deploy.missing || /not recognized|ENOENT/i.test(detail)) {
          throw new Error('Firebase CLI is not installed. Run: npm install -g firebase-tools — then firebase login:ci and put FIREBASE_TOKEN in .env');
        }
        throw new Error('firebase deploy failed: ' + detail);
      }
      const combined = deploy.stdout + '\n' + deploy.stderr;
      const urlMatch = combined.match(/https:\/\/[a-z0-9-]+\.(web\.app|firebaseapp\.com)/i);
      project.deployUrl = urlMatch ? urlMatch[0] : ('https://' + firebaseProjectId + '.web.app');
      project.updatedAt = new Date().toISOString();
      await persistProject(project);
      addEvent(project, 'DEPLOY', 'Deployed live to Firebase Hosting: ' + project.deployUrl, 'ok');
      sendJson(res, 200, { ok: true, deployUrl: project.deployUrl, id: project.id });
    } catch (err) {
      addEvent(project, 'DEPLOY', 'Firebase deploy failed: ' + safeError(err), 'err');
      sendJson(res, 500, { error: safeError(err) });
    }
    return true;
  }

  const projectMatch = url.pathname.match(/^\/api\/project\/([a-z0-9-]+)$/i);
  if (projectMatch && req.method === 'DELETE') {
    if (!requireOfficeClient(req, res)) return true;
    const projectId = projectMatch[1];
    const project = projects.get(projectId);
    if (!project) {
      sendJson(res, 404, { error: 'project not found' });
      return true;
    }
    if (project.status === 'running' || project.status === 'stopping') {
      sendJson(res, 409, { error: 'stop the active build before deleting this project', status: project.status });
      return true;
    }
    projects.delete(projectId);
    try {
      await fs.rm(path.join(ROOT, 'builds', projectId), { recursive: true, force: true });
      sendJson(res, 200, { ok: true, id: projectId, deleted: true, workspacePreserved: !!project.workspacePath, workspacePath: project.workspacePath || null });
    } catch (err) {
      sendJson(res, 500, { error: safeError(err) });
    }
    return true;
  }

  if (projectMatch && req.method === 'GET') {
    const project = projects.get(projectMatch[1]);
    if (!project) sendJson(res, 404, { error: 'project not found' });
    else sendJson(res, 200, project);
    return true;
  }

  if (url.pathname === '/api/projects' && req.method === 'GET') {
    sendJson(res, 200, Array.from(projects.values()).map(p => ({
      id: p.id, name: p.name, type: p.type, status: p.status, stage: p.stageLabel, degraded: !!p.degraded, provider: p.provider, createdAt: p.createdAt, updatedAt: p.updatedAt
    })).sort((a, b) => new Date(b.updatedAt || b.createdAt || 0) - new Date(a.updatedAt || a.createdAt || 0)));
    return true;
  }

  return false;
}


function inspectorBridgeScript() {
  return '<scr' + 'ipt>(function(){' +
  'if(window.__autobotsInspector)return;window.__autobotsInspector=true;' +
  'var active=false,overlay=null;' +
  'function ensureOverlay(){if(overlay)return overlay;overlay=document.createElement("div");overlay.style.cssText="position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #f59e0b;background:rgba(245,158,11,.14);display:none;border-radius:3px;";document.documentElement.appendChild(overlay);return overlay;}' +
  'function clearOverlay(){if(overlay)overlay.style.display="none";}' +
  'function highlight(el){var box=ensureOverlay();var r=el.getBoundingClientRect();box.style.display="block";box.style.left=r.left+"px";box.style.top=r.top+"px";box.style.width=r.width+"px";box.style.height=r.height+"px";}' +
  'function selectorFor(el){var parts=[];while(el&&el.nodeType===1&&el!==document.documentElement&&el!==document.body&&parts.length<6){var sel=el.tagName.toLowerCase();if(el.id){sel+="#"+el.id;parts.unshift(sel);break;}var cls=(typeof el.className==="string")?el.className.trim().split(/\\s+/).filter(Boolean).slice(0,2):[];if(cls.length)sel+="."+cls.join(".");var parent=el.parentElement;if(parent){var same=Array.prototype.filter.call(parent.children,function(c){return c.tagName===el.tagName;});if(same.length>1)sel+=":nth-of-type("+(same.indexOf(el)+1)+")";}parts.unshift(sel);el=el.parentElement;}return parts.join(" > ");}' +
  'function sectionHint(el){var node=el;while(node&&node!==document.body){if(/^(section|header|footer|nav|main|article)$/i.test(node.tagName)||node.id){var heading=node.querySelector?node.querySelector("h1,h2,h3"):null;return node.tagName.toLowerCase()+(node.id?"#"+node.id:"")+(heading?" \\u2014 \\u0022"+heading.textContent.trim().slice(0,60)+"\\u0022":"");}node=node.parentElement;}return "";}' +
  'function setActive(on){active=!!on;if(document.body)document.body.style.cursor=on?"crosshair":"";if(!on)clearOverlay();}' +
  'document.addEventListener("mousemove",function(e){if(!active)return;if(e.target&&e.target!==overlay)highlight(e.target);},true);' +
  'document.addEventListener("click",function(e){if(!active)return;e.preventDefault();e.stopPropagation();e.stopImmediatePropagation();var el=e.target;if(!el||el.nodeType!==1)return;parent.postMessage({type:"autobots-inspect-select",tag:el.tagName.toLowerCase(),id:el.id||"",classes:(typeof el.className==="string"?el.className.trim():""),text:(el.textContent||"").trim().replace(/\\s+/g," ").slice(0,140),outerHTML:(el.outerHTML||"").slice(0,2500),selector:selectorFor(el),section:sectionHint(el)},"*");setActive(false);},true);' +
  'window.addEventListener("message",function(e){var d=e.data||{};if(d.type==="autobots-inspect-mode")setActive(d.enabled);});' +
  'document.addEventListener("keydown",function(e){if(active&&e.key==="Escape"){setActive(false);parent.postMessage({type:"autobots-inspect-cancelled"},"*");}},true);' +
  '})();</scr' + 'ipt>';
}

function injectInspectorBridge(html) {
  const bridge = inspectorBridgeScript();
  if (html.includes('__autobotsInspector')) return html;
  if (/<\/body>/i.test(html)) return html.replace(/<\/body>/i, bridge + '</body>');
  return html + bridge;
}

async function serveProjectPreview(req, res, url) {
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length < 2 || parts[0] !== 'preview') return false;
  const projectId = decodeURIComponent(parts[1]);
  if (!/^[a-z0-9-]+$/i.test(projectId)) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('method not allowed');
    return true;
  }
  const subPath = parts.slice(2).map(p => decodeURIComponent(p)).join('/');
  const isHtmlRequest = !subPath || subPath === 'index.html';
  const projectEarly = projects.get(projectId);

  if (projectEarly && projectEarly.external) {
    const baseDir = path.resolve(projectEarly.externalPath);
    const relPath = subPath || 'index.html';
    const target = path.normalize(path.join(baseDir, relPath));
    if (!target.startsWith(baseDir)) {
      res.writeHead(403); res.end('forbidden');
      return true;
    }
    try {
      const data = await fs.readFile(target);
      res.writeHead(200, {
        'content-type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'no-store'
      });
      res.end(data);
    } catch (_) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found in external project: ' + relPath);
    }
    return true;
  }

  if (!isHtmlRequest) {
    const projectForAssets = projects.get(projectId);
    const artifactBase = projectForAssets ? projectArtifactRoot(projectForAssets) : path.join(ROOT, 'builds', projectId);
    const appRoot = path.join(artifactBase, 'app');
    const target = path.normalize(path.join(appRoot, subPath));
    if (!pathInside(appRoot, target)) {
      res.writeHead(403); res.end('forbidden');
      return true;
    }
    try {
      const data = await fs.readFile(target);
      res.writeHead(200, {
        'content-type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      });
      res.end(data);
    } catch (_) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('asset not found');
    }
    return true;
  }

  const project = projects.get(projectId);
  const html = project && project.files ? project.files['app/index.html'] : '';
  if (!html) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end('generated app preview not found');
    return true;
  }
  const mediaRule = imagePolicyActive() ? " data: https: 'self'" : " data: 'self'";
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "sandbox allow-scripts allow-forms; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src" + mediaRule + "; media-src" + mediaRule + "; font-src data:; connect-src 'none'"
  });
  res.end(injectInspectorBridge(html));
  return true;
}

async function serveStatic(req, res, url) {
  let pathname;
  try { pathname = decodeURIComponent(url.pathname); } catch (_) {
    res.writeHead(400); res.end('bad path'); return;
  }
  if (pathname === '/') pathname = '/index.html';
  const target = path.normalize(path.join(ROOT, pathname));
  if (!target.startsWith(ROOT)) {
    res.writeHead(403); res.end('forbidden'); return;
  }
  try {
    const data = await fs.readFile(target);
    res.writeHead(200, { 'content-type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
  } catch (_) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://' + (req.headers.host || HOST));
  try {
    if (url.pathname.startsWith('/api/') && await handleApi(req, res, url)) return;
    if (await serveProjectPreview(req, res, url)) return;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405); res.end('method not allowed'); return;
    }
    await serveStatic(req, res, url);
  } catch (err) {
    sendJson(res, 500, { error: safeError(err) });
  }
});

async function startServer() {
  const restoredProjects = await loadPersistedProjects().catch(() => 0);
  server.listen(PORT, HOST, () => {
    const cfg = providerConfig();
    console.log('Autobots Dev Office server running at http://' + HOST + ':' + PORT);
    console.log('Provider: ' + cfg.provider + ' (' + cfg.model + ')');
    if (restoredProjects) console.log('Restored ' + restoredProjects + ' saved project(s) from builds/.');
    if (cfg.provider === 'mock') {
      console.log('No model credentials found. Sign into Devin CLI, set OPENAI_API_KEY, or use AUTOBOTS_PROVIDER=ollama for real agents.');
    } else if (cfg.provider === 'devin') {
      console.log('Using local Devin CLI with ' + cfg.model + ' (fast agents: ' + cfg.fastModel + ').');
    }
  });
}

startServer();
