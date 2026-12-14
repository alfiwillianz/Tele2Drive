'use strict';
// Tele2Drive daemon (Linux): roda o Engine (Telegram + índice + servidor WebDAV) e serve
// a interface web em http://127.0.0.1:PORT. Substitui o main.js do Electron:
// sem janela e sem tray — a UI vive no navegador (renderer/ + /api por HTTP + SSE).
//
//   node daemon.js [--no-open] [--port N]
//   variáveis: TELEDISCO_DATA_DIR, TELEDISCO_PORT, TELEDISCO_RCLONE
const http = require('http');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');
const { Engine } = require('./src/engine');
const { validarChave } = require('./src/telegram');
const { which } = require('./src/mount');
const atualizacao = require('./src/atualizacao');

const pkg = require('./package.json');
const VERSAO = pkg.version;
const SERVICE = 'tele2drive.service';

// ---------- caminhos ----------
const dataDir = process.env.TELEDISCO_DATA_DIR ||
  path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'Tele2Drive', 'dados');
fs.mkdirSync(dataDir, { recursive: true });
const configFile = path.join(dataDir, 'config.json');

function resolveRclone() {
  if (process.env.TELEDISCO_RCLONE) return process.env.TELEDISCO_RCLONE;
  const local = path.join(__dirname, 'vendor', 'rclone');
  if (fs.existsSync(local)) return local;
  return which('rclone') || local; // se não existir, o Mounter explica o que falta
}
const rclonePath = resolveRclone();

const PORT = Number(process.env.TELEDISCO_PORT) || Number(process.argv.find((a) => a.startsWith('--port='))?.slice(7)) || 8765;

// ---------- Config com segredos cifrados (AES-256-GCM com chave local) ----------
// Sem Electron não há DPAPI/safeStorage: os segredos (apiHash, session, chaveCifra) são
// cifrados com uma chave aleatória guardada em dados/chave-local.bin (só este usuário lê).
// O formato dos arquivos continua o mesmo (valores com sufixo 'Enc'), então um config
// vindo do Windows é preservado: o que não abre (DPAPI) fica no arquivo, sem se perder.
const SECRET_KEYS = ['apiHash', 'session', 'chaveCifra'];
const naoLidos = {}; // segredos que não consegui decifrar: preservados como estavam
const arqRegistro = path.join(dataDir, 'registro.log');
function registrar(line) {
  try {
    const st = fs.statSync(arqRegistro);
    if (st.size > 1024 * 1024) fs.renameSync(arqRegistro, arqRegistro + '.1');
  } catch {}
  try { fs.appendFileSync(arqRegistro, line + '\n'); } catch {}
}

function chaveLocal() {
  const p = path.join(dataDir, 'chave-local.bin');
  try { const k = fs.readFileSync(p); if (k.length === 32) return k; } catch {}
  const k = crypto.randomBytes(32);
  fs.writeFileSync(p, k, { mode: 0o600 });
  return k;
}
function cifrarSegredo(v) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', chaveLocal(), iv);
  const d = Buffer.concat([c.update(v, 'utf8'), c.final()]);
  return 'l1:' + Buffer.concat([iv, c.getAuthTag(), d]).toString('base64');
}
function decifrarSegredo(enc) {
  if (!enc.startsWith('l1:')) throw new Error('not an l1: secret (Windows DPAPI value?)');
  const b = Buffer.from(enc.slice(3), 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', chaveLocal(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

function lerArquivoConfig() {
  for (const f of [configFile, configFile + '.bak']) {
    try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (f !== configFile) registrar('config.json unreadable: using the backup copy'); return j; }
    catch (e) { if (e.code !== 'ENOENT') registrar(`${path.basename(f)} unreadable: ${e.message}`); }
  }
  return {};
}

function loadConfig() {
  const raw = lerArquivoConfig();
  const cfg = { ...raw };
  registrar(`--- Starting v${VERSAO} data=${dataDir} encryption=l1 (AES-256-GCM)`);
  for (const k of SECRET_KEYS) {
    if (raw[k + 'Enc']) {
      try { cfg[k] = decifrarSegredo(raw[k + 'Enc']); registrar(`${k}: read (${cfg[k].length})`); }
      catch (e) { cfg[k] = ''; naoLidos[k] = raw[k + 'Enc']; registrar(`${k}: could NOT decrypt (kept in the file): ${e.message}`); }
      delete cfg[k + 'Enc'];
    } else if (raw[k]) registrar(`${k}: in plain text (will be encrypted)`);
  }
  return cfg;
}
function saveConfig(cfg) {
  const out = { ...cfg };
  for (const k of SECRET_KEYS) {
    if (out[k]) { out[k + 'Enc'] = cifrarSegredo(out[k]); delete naoLidos[k]; }
    else if (naoLidos[k]) out[k + 'Enc'] = naoLidos[k]; // não apaga o que não consegui ler
    delete out[k];
  }
  const txt = JSON.stringify(out, null, 2);
  const tmp = configFile + '.tmp';
  fs.writeFileSync(tmp, txt, { mode: 0o600 });
  fs.renameSync(tmp, configFile);
  try { fs.writeFileSync(configFile + '.bak', txt, { mode: 0o600 }); } catch {}
}

// ---------- estado ----------
let engine = null;
let quitting = false;
let config = {};
const clientesSSE = new Set();
let server = null;

function send(ch, data) {
  const msg = `event: ${ch}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clientesSSE) { try { res.write(msg); } catch {} }
}

function xdgOpen(alvo) {
  const xdg = which('xdg-open');
  if (xdg) { try { spawn(xdg, [alvo], { stdio: 'ignore', detached: true }).unref(); return; } catch {} }
  registrar('open: ' + alvo);
}

// ---------- systemd (iniciar com a sessão) ----------
function systemd(args) {
  return new Promise((resolve) => execFile('systemctl', ['--user', ...args], (err, stdout) => resolve({ ok: !err, out: String(stdout || '').trim(), err })));
}
async function autoStartLigado() { const r = await systemd(['is-enabled', SERVICE]); return r.ok && !/disabled|static|masked/.test(r.out); }
async function autoStartLigar(on) {
  const r = await systemd([on ? 'enable' : 'disable', SERVICE]);
  if (!r.ok) throw new Error('systemctl --user failed: ' + (r.out || r.err?.message || '?'));
}

// ---------- montagem ----------
async function doMount(point, modo) {
  if (engine.mounter.point) return engine.state();
  try { return await engine.mount({ point, modo }); }
  catch (e) { engine.log('Error mounting:', e.message); throw e; }
}

async function quitApp() {
  const busy = engine && engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando' || a.type === 'recebendo');
  if (busy) engine.log('Uploads/downloads still running — finishing before quitting...');
  quitting = true;
  try { await engine.shutdown(); } catch {}
  if (server) server.close(() => process.exit(0));
  else process.exit(0);
  setTimeout(() => process.exit(0), 5000).unref();
}

// ---------- HTTP: arquivos estáticos + API + SSE ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png', '.ico': 'image/x-icon', '.svg': 'image/svg+xml', '.json': 'application/json', '.woff2': 'font/woff2',
};

function servirArquivo(res, arquivo) {
  fs.readFile(arquivo, (e, buf) => {
    if (e) { res.writeHead(404, { 'Content-Type': 'text/plain' }); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(arquivo).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(buf);
  });
}

function traduz(e) {
  const m = e.errorMessage || e.message || String(e);
  const map = {
    PHONE_NUMBER_INVALID: 'Invalid phone number. Include the country code, e.g. +1 555 000 0000',
    PHONE_CODE_INVALID: 'Wrong code.',
    PHONE_CODE_EXPIRED: 'The code expired. Request another one.',
    PASSWORD_HASH_INVALID: 'Wrong two-step verification password.',
    API_ID_INVALID: 'This Telegram app key is not valid. Check the api_id and api_hash in Options.',
    FLOOD_WAIT: 'Too many attempts. Wait a few minutes.',
    PHONE_NUMBER_BANNED: 'This number is banned by Telegram.',
  };
  for (const k of Object.keys(map)) if (m.includes(k)) return map[k];
  return m;
}

const wrap = (fn) => async (args) => {
  try { return { ok: true, data: await fn(...(Array.isArray(args) ? args : [])) }; }
  catch (e) { const m = traduz(e); if (engine) engine.log('Error:', m); return { ok: false, error: m }; }
};

// Os mesmos canais do antigo IPC do Electron, agora por POST /api/<nome>.
const HANDLERS = {
  estado: wrap(async () => ({ ...(await engine.state()), variante: 'linux', versao: VERSAO })),
  enviarCodigo: wrap((phone) => engine.sendCode(phone)),
  entrar: wrap((code) => engine.signIn(code)),
  senha: wrap((pw) => engine.checkPassword(pw)),
  qrIniciar: wrap(() => { engine.startQr().catch((e) => send('erro', traduz(e))); return true; }),
  qrCancelar: wrap(() => engine.cancelQr()),
  pararReconexao: wrap(() => engine.pararReconexao()),
  limparPrevias: wrap(() => engine.limparPrevias()),
  montar: wrap((point, modo) => doMount(point, modo)),
  desmontar: wrap(() => engine.unmount()),
  abrirUnidade: wrap(() => { if (engine.mounter.point) xdgOpen(engine.mounter.point); }),
  backup: wrap(() => engine.backupNow()),
  conversas: wrap(() => engine.listarConversas()),
  salvarSync: wrap((o) => engine.salvarSync(o)),
  sincronizar: wrap(() => { engine.sincronizar().catch((e) => send('erro', traduz(e))); return true; }),
  buscarMudancas: wrap(() => engine.buscarMudancas()),
  reativarPasta: wrap((k) => engine.reativarPasta(k)),
  esquecerPasta: wrap((k) => engine.esquecerPasta(k)),
  sair: wrap(async () => { await engine.logout(); }),
  abrirDados: wrap(() => xdgOpen(dataDir)),
  validarChaveApi: wrap((id, hash) => validarChave(id, hash)),
  salvarChaveApi: wrap((id, hash) => engine.setApiKey(id, hash)),
  limparChaveApi: wrap(() => engine.clearApiKey()),
  opcoes: wrap(async () => ({
    autoMount: config.autoMount !== false,
    autoStart: await autoStartLigado().catch(() => false),
    cacheSizeGB: config.cacheSizeGB || 10,
    miniaturas: config.miniaturas !== false,
    modoEnvio: config.modoEnvio === 'cache' ? 'cache' : 'direto',
    cachePreviasMB: engine._limitePrevias(),
    pastaCache: engine._pastaCache(),
    pastaCachePadrao: !config.pastaCache,
    ext4: { sizeGB: config.imgGB || 8, syncMin: config.imgSyncMin === undefined || config.imgSyncMin === null ? 10 : config.imgSyncMin },
  })),
  salvarOpcoes: wrap(async (o) => {
    if ('autoMount' in o) config.autoMount = !!o.autoMount;
    if ('cacheSizeGB' in o) engine.setCacheSize(o.cacheSizeGB);
    if ('miniaturas' in o) engine.setMiniaturas(o.miniaturas);
    if ('autoStart' in o) { try { await autoStartLigar(!!o.autoStart); } catch (e) { engine.log('Autostart:', e.message); } }
    saveConfig(config);
    const remontar = engine.setOpcoesCache({ modoEnvio: o.modoEnvio, cachePreviasMB: o.cachePreviasMB, pastaCache: o.pastaCache });
    const remontarExt4 = engine.setOpcoesExt4({ imgGB: o.imgGB, imgSyncMin: o.imgSyncMin });
    if (remontar || remontarExt4) {
      const ocupado = engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando');
      if (ocupado) return { remontar: 'depois' };
      const P = engine.mounter.point;
      const M = engine.mounter.mode;
      await engine.unmount();
      await doMount(P, M);
      return { remontar: 'feito' };
    }
    return true;
  }),
  cifraLigar: wrap((senha) => engine.ligarCifra(senha)),
  cifraDesligar: wrap(() => engine.desligarCifra()),
  cifraDesbloquear: wrap((senha) => engine.desbloquearCifra(senha)),
  cifraTrocar: wrap((atual, nova) => engine.trocarSenhaCifra(atual, nova)),

  // --- update check (logic lives in src/atualizacao.js) ----------------------------------------
  verificarAtualizacao: wrap(async (forcar) => {
    const atual = VERSAO;
    if (forcar || atualizacao.precisaChecar(config.atualizacao)) {
      try {
        const r = await atualizacao.buscarRelease();
        config.atualizacao = { checadoEm: Date.now(), tag: r.tag, url: r.url };
      } catch (e) {
        registrar(`update check failed: ${e.message}`);
        config.atualizacao = { ...(config.atualizacao || {}), checadoEm: Date.now() };
        saveConfig(config);
        if (forcar) throw e;
      }
      saveConfig(config);
    }
    const nova = atualizacao.avaliar({
      atual,
      cache: config.atualizacao,
      ignorada: forcar ? null : config.atualizacaoIgnorada,
    });
    return nova ? { disponivel: true, atual, ...nova } : { disponivel: false, atual };
  }),
  ignorarAtualizacao: wrap(async (versao) => {
    if (!atualizacao.parseVersao(versao)) throw new Error('Unknown version.');
    config.atualizacaoIgnorada = String(versao);
    saveConfig(config);
    return true;
  }),
  abrirAtualizacao: wrap(async () => {
    const url = (config.atualizacao && config.atualizacao.url) || '';
    if (!url.startsWith(`https://github.com/${atualizacao.REPO}/releases/`)) throw new Error('No release page to open yet.');
    xdgOpen(url);
    return true;
  }),
};

async function lerCorpo(req) {
  return new Promise((resolve) => {
    const ch = []; let tam = 0;
    req.on('data', (c) => { ch.push(c); tam += c.length; if (tam > 4 * 1024 * 1024) req.destroy(); });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(ch).toString('utf8'))); } catch { resolve([]); }
    });
    req.on('error', () => resolve([]));
  });
}

function criarServer() {
  return http.createServer(async (req, res) => {
    try {
      const u = new URL(req.url, 'http://x');
      const p = u.pathname;

      // --- API -------------------------------------------------------------
      if (p.startsWith('/api/')) {
        const nome = p.slice(5);
        if (nome === 'events' && req.method === 'GET') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
          res.write('retry: 2000\n\n');
          clientesSSE.add(res);
          const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 30000);
          req.on('close', () => { clearInterval(ping); clientesSSE.delete(res); });
          return;
        }
        if (nome === 'estado' && req.method === 'GET') {
          const r = await HANDLERS.estado([]);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(r));
        }
        if (nome === 'shutdown' && req.method === 'POST') {
          await lerCorpo(req);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
          setTimeout(() => quitApp(), 100);
          return;
        }
        if (req.method === 'POST' && HANDLERS[nome]) {
          const corpo = await lerCorpo(req);
          const r = await HANDLERS[nome](corpo);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify(r));
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: false, error: 'Unknown API: ' + nome }));
      }

      // --- interface web -----------------------------------------------------
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
      if (p === '/' || p === '/index.html') return servirArquivo(res, path.join(__dirname, 'renderer', 'index.html'));
      if (p === '/style.css' || p === '/app.js' || p === '/client.js') return servirArquivo(res, path.join(__dirname, 'renderer', p.slice(1)));
      if (p.startsWith('/assets/')) {
        const rel = path.normalize(p.slice(8)).replace(/^(\.\.[\/\\])+/, '');
        const alvo = path.join(__dirname, 'assets', rel);
        if (alvo.startsWith(path.join(__dirname, 'assets'))) return servirArquivo(res, alvo);
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('not found');
    } catch (e) {
      registrar('HTTP error: ' + (e.stack || e.message));
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end(String(e.message || e));
    }
  });
}

// ---------- inicialização ----------
process.on('uncaughtException', (e) => { registrar('uncaught: ' + (e.stack || e.message)); console.error(e); });
process.on('unhandledRejection', (e) => { registrar('unhandled: ' + (e && (e.stack || e.message) || e)); });

async function main() {
  config = loadConfig();
  engine = new Engine({
    dataDir, rclonePath, config,
    saveConfig: (c) => { config = c; saveConfig(c); },
    log: (line) => { console.log(line); registrar(line); },
    onState: (s) => send('estado', s),
  });
  // depois de qualquer login (QR, telefone ou reconexão) monta a unidade sozinho
  engine.onLoggedIn = () => { if (config.autoMount !== false) doMount().catch(() => {}); };

  server = criarServer();
  server.on('error', (e) => {
    if (e.code === 'EADDRINUSE') {
      fetch(`http://127.0.0.1:${PORT}/api/estado`).then((r) => r.json()).then((j) => {
        if (j && j.ok && j.data && j.data.variante === 'linux') {
          console.log(`Tele2Drive is already running at http://127.0.0.1:${PORT}`);
          process.exit(0);
        }
        console.error(`Port ${PORT} is in use. Set TELEDISCO_PORT (or --port=) to change it.`);
        process.exit(1);
      }).catch(() => { console.error(`Port ${PORT} is in use. Set TELEDISCO_PORT (or --port=) to change it.`); process.exit(1); });
      return;
    }
    console.error(e);
    process.exit(1);
  });

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`Tele2Drive v${VERSAO} — web UI at http://127.0.0.1:${PORT}`);
    console.log(`Data folder: ${dataDir}`);
    if (!process.argv.includes('--no-open')) xdgOpen(`http://127.0.0.1:${PORT}`);
  });

  // reconecta sozinho e monta se estava configurado
  try { await engine.resume(); }
  catch (e) { engine.log('Did not reconnect:', e.message); }
}

process.on('SIGINT', () => { if (!quitting) quitApp(); });
process.on('SIGTERM', () => { if (!quitting) quitApp(); });

main().catch((e) => { console.error(e); process.exit(1); });