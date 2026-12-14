'use strict';
// Monta o servidor WebDAV local como uma pasta no Linux.
// Modo padrão "rclone": montagem FUSE via rclone (não precisa de root).
// Modo "ext4": uma imagem de disco guardada no Telegram, formatada ext4 e
// montada em loop (precisa de root — veja src/ext4img.js).
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { Ext4Image } = require('./ext4img');

function which(cmd) {
  for (const p of (process.env.PATH || '').split(':')) {
    if (!p) continue;
    const f = path.join(p, cmd);
    try { fs.accessSync(f, fs.constants.X_OK); return f; } catch {}
  }
  return null;
}

/** FUSE disponível? (/dev/fuse + fusermount3/fusermount no PATH) */
function fuseAvailable() {
  if (!fs.existsSync('/dev/fuse')) return false;
  return !!(which('fusermount3') || which('fusermount'));
}

/** Casa do usuário real: quando o daemon roda como root (serviço de sistema),
 *  TELEDISCO_USER (gravado na unidade pelo tele2d service install --system)
 *  aponta para o usuário que instalou; ~ passa a expandir para a casa dele. */
function homeReal() {
  const u = process.env.TELEDISCO_USER;
  if (u && typeof process.getuid === 'function' && process.getuid() === 0) {
    try {
      for (const l of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
        const [n, , , , , casa] = l.split(':');
        if (n === u && casa) return casa;
      }
    } catch {}
  }
  return os.homedir();
}

/** Expande ~ e torna o ponto de montagem absoluto. */
function expandPoint(p) {
  let s = String(p || '').trim();
  if (!s) s = '~/Tele2Drive';
  if (s.startsWith('~')) s = path.join(homeReal(), s.slice(1));
  return path.resolve(s);
}

// IMPORTANTE: nunca usar fs.*Sync no ponto de montagem — este mesmo processo serve
// os arquivos da unidade montada e uma chamada síncrona trava tudo (deadlock).
const _unescape = (s) => s.replace(/\\040/g, ' ').replace(/\\011/g, '\t').replace(/\\012/g, '\n').replace(/\\134/g, '\\');

/** true se 'point' está montado (lê /proc/mounts, sem tocar no ponto). */
async function mountedAt(point) {
  const alvo = expandPoint(point);
  const txt = await fsp.readFile('/proc/mounts', 'utf8').catch(() => '');
  return txt.split('\n').some((l) => {
    const c = l.split(' ');
    return c.length > 1 && (_unescape(c[1]) === alvo || c[1] === alvo);
  });
}

/** Ponto de montagem livre para criar (não montado e vazio ou inexistente). */
async function pointFree(point) {
  const alvo = expandPoint(point);
  if (await mountedAt(alvo)) return false;
  try { const st = await fsp.stat(alvo); return st.isDirectory() && (await fsp.readdir(alvo)).length === 0; }
  catch { return true; } // não existe: pode criar
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '') + String(stderr || ''), err })));

/**
 * O rclone cria uma pasta de cache por montagem (o endereço muda a cada vez), e as antigas nunca eram
 * reaproveitadas: em versões anteriores isso enchia o disco. Apaga as pastas antigas que não têm
 * nenhum envio pendente ("Dirty"). Devolve {apagados, bytes, mantidas}.
 */
async function limparCacheAntigo(cacheDir, manter) {
  const fsp = fs.promises;
  const r = { apagados: 0, bytes: 0, mantidas: 0 };
  const meta = path.join(cacheDir, 'vfsMeta'), dados = path.join(cacheDir, 'vfs');
  let pastas = [];
  try { pastas = await fsp.readdir(dados); } catch { return r; }
  const tamanho = async (d) => { let t = 0; try { for (const e of await fsp.readdir(d, { withFileTypes: true, recursive: true })) if (e.isFile()) { try { t += (await fsp.stat(path.join(e.parentPath || e.path, e.name))).size; } catch {} } } catch {} return t; };
  const temPendente = async (d) => {
    try {
      for (const e of await fsp.readdir(d, { withFileTypes: true, recursive: true })) {
        if (!e.isFile()) continue;
        const txt = await fsp.readFile(path.join(e.parentPath || e.path, e.name), 'utf8').catch(() => '');
        if (/"Dirty":\s*true/.test(txt)) return true;
      }
    } catch {}
    return false;
  };
  for (const p of pastas) {
    if (manter && p === manter) continue;
    if (await temPendente(path.join(meta, p))) { r.mantidas++; continue; }
    r.bytes += await tamanho(path.join(dados, p));
    await fsp.rm(path.join(dados, p), { recursive: true, force: true }).catch(() => {});
    await fsp.rm(path.join(meta, p), { recursive: true, force: true }).catch(() => {});
    r.apagados++;
  }
  return r;
}

class Mounter {
  /**
   * @param {object} o
   * @param {string} o.rclonePath
   * @param {string} o.cacheDir
   * @param {function} o.log
   * @param {()=>object} [o.makeExt4] cria a instância do modo imagem ext4 (lazy)
   */
  constructor({ rclonePath, cacheDir, log, makeExt4 }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    this.makeExt4 = makeExt4 || null;
    this.proc = null;
    this.mode = null;
    this.point = null;
    this.ext4 = null;
  }

  _emptyConf() { const p = path.join(this.cacheDir, 'rclone-vazio.conf'); fs.mkdirSync(this.cacheDir, { recursive: true }); if (!fs.existsSync(p)) fs.writeFileSync(p, ''); return p; }

  hasRclone() { return !!(this.rclonePath && fs.existsSync(this.rclonePath)); }

  async mount({ point, port, token, label, cacheSizeGB, comCache, modo }) {
    const alvo = expandPoint(point);
    if (await mountedAt(alvo)) throw new Error(`${alvo} is already mounted. Pick another folder.`);
    fs.mkdirSync(alvo, { recursive: true });
    if (String(modo || 'rclone') === 'ext4') return this._mountExt4({ point: alvo });
    if (!this.hasRclone()) throw new Error('rclone was not found. Install it (apt install rclone) or set TELEDISCO_RCLONE to the binary path.');
    if (!fuseAvailable()) throw new Error('FUSE is not available (/dev/fuse or fusermount3 missing). Install fuse3 or use the ext4 image mode (needs root).');
    return this._mountRclone({ point: alvo, port, token, label, cacheSizeGB, comCache });
  }

  async _mountRclone({ point, port, token, label, cacheSizeGB, comCache }) {
    fs.mkdirSync(this.cacheDir, { recursive: true });
    // rclone guarda uploads temporários aqui (--temp-dir), longe do disco do sistema.
    const tmpRclone = path.join(this.cacheDir, 'tmp');
    fs.mkdirSync(tmpRclone, { recursive: true });
    const args = [
      'mount', ':webdav:', point,
      `--webdav-url=http://127.0.0.1:${port}/`,
      `--webdav-bearer-token=${token}`,
      '--webdav-vendor=other',
      // Montando como root (serviço de sistema): permite a outros usuários
      // (ex.: Jellyfin) ler a unidade. Sem root, o allow_other exige
      // user_allow_other no /etc/fuse.conf, então só entra quando root.
      ...(typeof process.getuid === 'function' && process.getuid() === 0 ? ['--allow-other'] : []),
      `--temp-dir=${tmpRclone}`,
      // Padrão: envio direto (cache desligado). "Com cache" guarda cópias no disco e permite editar arquivos.
      ...(comCache ? ['--vfs-cache-mode=full', `--vfs-cache-max-size=${cacheSizeGB || 10}G`, '--vfs-cache-max-age=168h', '--vfs-write-back=3s'] : ['--vfs-cache-mode=off']),
      '--vfs-read-chunk-size=16M',
      '--vfs-read-chunk-size-limit=256M',
      '--buffer-size=1M', // leituras pequenas (listagens) não puxam 16 MB adiantados
      '--dir-cache-time=10s',
      '--poll-interval=0',
      '--timeout=2h',
      '--contimeout=30s',
      '--low-level-retries=20',
      '--transfers=2',
      `--cache-dir=${this.cacheDir}`,
      `--volname=${label || 'Tele2Drive'}`,
      '--log-level=NOTICE',
      '--no-checksum',
      `--config=${this._emptyConf()}`,
    ];
    this.log('Mounting with rclone at', point, comCache ? '(with disk cache)' : '(direct upload, no disk cache)');
    const proc = spawn(this.rclonePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TMPDIR: tmpRclone },
    });
    this.proc = proc;
    let lastErr = '';
    const RUIDO = /can't change size without --vfs-cache-mode|is recommended for this remote|symlinks not supported|have no hashes in common/i;
    const onData = (d) => { for (const s of d.toString().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) { if (RUIDO.test(s)) continue; lastErr = s; this.log('[rclone]', s); } };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    let exited = false;
    proc.on('exit', (code) => { exited = true; this.log('rclone exited with code', code); if (this.proc === proc) { this.proc = null; this.mode = null; this.point = null; if (this.onUnexpectedExit) this.onUnexpectedExit(code); } });
    for (let i = 0; i < 60; i++) {
      if (exited) throw new Error('rclone could not mount: ' + lastErr);
      if (await mountedAt(point)) { this.mode = 'rclone'; this.point = point; return { mode: 'rclone', point }; }
      await sleep(500);
    }
    this.unmount();
    throw new Error('Timed out waiting for the mount. ' + lastErr);
  }

  // ---------- modo imagem ext4 (precisa de root) ----------
  _ext4() {
    if (!this.ext4) {
      if (!this.makeExt4) throw new Error('ext4 image mode is not available (no Telegram storage attached).');
      this.ext4 = this.makeExt4();
    }
    return this.ext4;
  }

  async _mountExt4({ point }) {
    const img = this._ext4();
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      this.log('ext4 mode needs root (loop mount). If it fails, run the daemon as root or use FUSE mode.');
    }
    await img.prepare();              // baixa a imagem do Telegram ou cria a local
    await img.ensureExt4();           // mkfs.ext4 se ainda não tem sistema de arquivos
    await img.attach(point);          // losetup + mount (precisa de root)
    this.mode = 'ext4'; this.point = point;
    img.iniciarSync();
    this.log(`ext4 image mounted at ${point} (${img.sizeGB} GB).`);
    return { mode: 'ext4', point };
  }

  async unmount() {
    const point = this.point;
    if (this.mode === 'ext4' && this.ext4) {
      try { await this.ext4.unmount(); } catch (e) { this.log('ext4 unmount:', e.message); }
      this.ext4.pararSync();
    }
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      try { p.kill('SIGTERM'); } catch {}
      // espera o rclone sair (ele desmonta o FUSE); se travar, desmonta na força
      for (let i = 0; i < 20 && p.exitCode === null; i++) await sleep(250);
      if (p.exitCode === null) {
        try { p.kill('SIGKILL'); } catch {}
        if (point) await run(which('fusermount3') || 'fusermount3', ['-u', point]);
      }
    }
    this.mode = null; this.point = null;
  }
}

module.exports = { Mounter, fuseAvailable, mountedAt, pointFree, expandPoint, limparCacheAntigo, which };