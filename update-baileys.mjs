import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const NODE_BIN_DIR = path.dirname(process.execPath);
const PKG_FILE = path.join(APP_DIR, 'package.json');
const LOCK_FILE = path.join(APP_DIR, 'package-lock.json');
const CFG_FILE = path.join(APP_DIR, 'config.json');
const PKG_NAME = '@whiskeysockets/baileys';
const SERVICE = process.env.SERVICE_NAME || 'whatsapp-summarizer';

const env = { ...process.env, PATH: `${NODE_BIN_DIR}:${process.env.PATH || ''}` };

function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim().replace(/^[\^~]/, ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function cmpSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

async function notify(title, body, priority = 'default') {
  try {
    const cfg = JSON.parse(fs.readFileSync(CFG_FILE, 'utf8'));
    const topic = cfg?.alerts?.ntfyTopic;
    if (!topic) return;
    await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
      method: 'POST',
      headers: { Title: title, Priority: priority },
      body,
      signal: AbortSignal.timeout(10000)
    });
  } catch (e) {
    console.error('[ntfy] failed:', e.message);
  }
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { cwd: APP_DIR, env, encoding: 'utf8', stdio: 'pipe', ...opts });
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

async function main() {
  const pkg = JSON.parse(fs.readFileSync(PKG_FILE, 'utf8'));
  const currentRaw = pkg.dependencies?.[PKG_NAME];
  const current = parseSemver(currentRaw);
  if (!current) throw new Error(`Cannot parse current ${PKG_NAME} version: ${currentRaw}`);
  const currentStr = current.join('.');
  const major = current[0];

  const res = await fetch(`https://registry.npmjs.org/${encodeURIComponent(PKG_NAME)}`, {
    headers: { Accept: 'application/vnd.npm.install-v1+json' },
    signal: AbortSignal.timeout(20000)
  });
  if (!res.ok) throw new Error(`npm registry HTTP ${res.status}`);
  const meta = await res.json();

  let best = current;
  let bestStr = currentStr;
  for (const v of Object.keys(meta.versions || {})) {
    const parsed = parseSemver(v);
    if (!parsed || parsed[0] !== major) continue;
    if (cmpSemver(parsed, best) > 0) {
      best = parsed;
      bestStr = v;
    }
  }

  if (bestStr === currentStr) {
    console.log(`[autoupdate] ${PKG_NAME} is up to date (${currentStr}, major ${major}.x).`);
    return;
  }

  console.log(`[autoupdate] Updating ${PKG_NAME}: ${currentStr} -> ${bestStr}`);
  fs.copyFileSync(PKG_FILE, `${PKG_FILE}.bak-autoupdate`);
  if (fs.existsSync(LOCK_FILE)) fs.copyFileSync(LOCK_FILE, `${LOCK_FILE}.bak-autoupdate`);

  run('sudo', ['systemctl', 'stop', SERVICE]);

  let installOk = false;
  try {
    run(path.join(NODE_BIN_DIR, 'npm'), ['install', `${PKG_NAME}@${bestStr}`, '--save-exact', '--no-audit', '--no-fund'], { timeout: 300000 });
    installOk = true;
  } catch (e) {
    console.error('[autoupdate] npm install failed:', e.stderr || e.message);
  }

  if (!installOk) {
    console.log(`[autoupdate] Rolling back to ${currentStr}...`);
    try {
      run(path.join(NODE_BIN_DIR, 'npm'), ['install', `${PKG_NAME}@${currentStr}`, '--save-exact', '--no-audit', '--no-fund'], { timeout: 300000 });
    } catch (e) {
      console.error('[autoupdate] rollback install failed:', e.message);
    }
    run('sudo', ['systemctl', 'start', SERVICE]);
    await notify('WhatsApp Summarizer: Baileys update failed', `התקנת ${bestStr} נכשלה. נשאר על ${currentStr}.`, 'high');
    process.exit(1);
  }

  run('sudo', ['systemctl', 'start', SERVICE]);
  await sleep(35000);

  let healthy = false;
  try {
    const active = run('systemctl', ['is-active', SERVICE]).trim();
    const restarts = Number(run('systemctl', ['show', '-p', 'NRestarts', '--value', SERVICE]).trim());
    healthy = active === 'active' && restarts === 0;
    console.log(`[autoupdate] health check: active=${active}, restarts=${restarts}`);
  } catch (e) {
    console.error('[autoupdate] health check failed:', e.message);
  }

  if (!healthy) {
    console.error(`[autoupdate] Service unhealthy after ${bestStr}. Rolling back to ${currentStr}...`);
    run('sudo', ['systemctl', 'stop', SERVICE]);
    run(path.join(NODE_BIN_DIR, 'npm'), ['install', `${PKG_NAME}@${currentStr}`, '--save-exact', '--no-audit', '--no-fund'], { timeout: 300000 });
    run('sudo', ['systemctl', 'start', SERVICE]);
    await notify('WhatsApp Summarizer: Baileys auto-rollback', `השירות לא עלה תקין עם Baileys ${bestStr}. הוחזר לגרסה ${currentStr}.`, 'high');
    process.exit(1);
  }

  console.log(`[autoupdate] Successfully updated ${PKG_NAME} to ${bestStr}`);
  await notify('WhatsApp Summarizer: Baileys updated', `עודכן אוטומטית מגרסה ${currentStr} ל-${bestStr}. השירות פעיל ותקין.`);
}

main().catch(async (e) => {
  console.error('[autoupdate] fatal:', e);
  try { run('sudo', ['systemctl', 'start', SERVICE]); } catch {}
  await notify('WhatsApp Summarizer: Baileys update error', String(e.message || e), 'high');
  process.exit(1);
});
