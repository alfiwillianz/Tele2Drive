#!/usr/bin/env node
'use strict';
// Tele2Drive CLI (Linux): controla o daemon e mostra o estado.
//   tele2d start [--no-open] [--port N]   roda o daemon em primeiro plano
//   tele2d stop                           para o daemon
//   tele2d status                         estado resumido
//   tele2d mount [ponto] [--ext4]         monta a unidade
//   tele2d unmount                        desmonta
//   tele2d open                           abre o ponto de montagem no gerenciador de arquivos
//   tele2d url                            mostra o endereço da interface web
//   tele2d service install [--system]     instala o serviço systemd (usuário ou sistema)
//   tele2d service uninstall [--system]   remove o serviço
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile } = require('child_process');

const PORT = Number(process.env.TELEDISCO_PORT) || 8765;
const BASE = `http://127.0.0.1:${PORT}`;
const DAEMON = path.join(__dirname, '..', 'daemon.js');
const SERVICE = 'tele2drive.service';

const fmt = (b) => {
  if (!b) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  const i = Math.min(Math.floor(Math.log(b) / Math.log(1024)), u.length - 1);
  return (b / 1024 ** i).toFixed(i ? 1 : 0) + ' ' + u[i];
};

async function api(nome, args = []) {
  const r = await fetch(`${BASE}/api/${nome}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(args) });
  return r.json();
}

async function daemonAtivo() {
  try { const r = await fetch(`${BASE}/api/estado`, { signal: AbortSignal.timeout(2000) }); const j = await r.json(); return !!(j && j.ok); }
  catch { return false; }
}

async function precisaDaemon() {
  if (await daemonAtivo()) return true;
  console.error(`Tele2Drive is not running. Start it first:  tele2d start`);
  process.exit(1);
}

function systemd(args, system) {
  return new Promise((resolve) => execFile('systemctl', system ? args : ['--user', ...args], (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '').trim(), err: String(stderr || '').trim() })));
}

function unidade(system) {
  const node = process.execPath;
  // Serviço de sistema (root): faz o daemon agir como o usuário que o instalou —
  // HOME (dados e ~) e TELEDISCO_USER (expansão de ~ no mount.js).
  let env = '';
  if (system) {
    const u = process.env.SUDO_USER || os.userInfo().username;
    let h = null;
    try {
      for (const l of fs.readFileSync('/etc/passwd', 'utf8').split('\n')) {
        const [n, , , , , casa] = l.split(':');
        if (n === u && casa) { h = casa; break; }
      }
    } catch {}
    if (h) env = `Environment=HOME=${h}\nEnvironment=TELEDISCO_USER=${u}\n`;
  }
  return `[Unit]
Description=Tele2Drive — Telegram as a drive${system ? ' (system)' : ''}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
${env}ExecStart=${node} ${DAEMON} --no-open
Restart=on-failure
RestartSec=10

[Install]
WantedBy=${system ? 'multi-user.target' : 'default.target'}
`;
}

async function serviceInstall(system) {
  if (system && typeof process.getuid === 'function' && process.getuid() !== 0) {
    // precisa de root para escrever em /etc/systemd e montar o ext4.
    // Re-executa com node explícito: o shebang sozinho falha com o secure_path do sudo.
    const r = spawn('sudo', [process.execPath, path.resolve(process.argv[1]), 'service', 'install', '--system'], { stdio: 'inherit' });
    r.on('exit', (code) => process.exit(code || 0));
    return;
  }
  const dir = system ? '/etc/systemd/system' : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user');
  fs.mkdirSync(dir, { recursive: true });
  const alvo = path.join(dir, SERVICE);
  fs.writeFileSync(alvo, unidade(system));
  await systemd(['daemon-reload'], system);
  const ativo = await daemonAtivo();
  if (!ativo) await systemd(['enable', '--now', SERVICE], system);
  else await systemd(['enable', SERVICE], system);
  console.log(`Service installed: ${alvo}${ativo ? ' (enabled; the daemon is already running)' : ' (enabled and started)'}`);
  if (system) console.log('Running as root: both FUSE and ext4 image modes work.');
  else console.log('User service: FUSE mode works without root. The ext4 image mode needs root — use "tele2d service install --system" for it.');
}

async function serviceUninstall(system) {
  if (system && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const r = spawn('sudo', [process.execPath, path.resolve(process.argv[1]), 'service', 'uninstall', '--system'], { stdio: 'inherit' });
    r.on('exit', (code) => process.exit(code || 0));
    return;
  }
  const dir = system ? '/etc/systemd/system' : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user');
  await systemd(['stop', SERVICE], system); // para o daemon que o serviço iniciou
  await systemd(['disable', SERVICE], system);
  fs.rmSync(path.join(dir, SERVICE), { force: true });
  await systemd(['daemon-reload'], system);
  console.log('Service removed (and stopped).');
}

async function serviceStatus(system) {
  const r = await systemd(['status', SERVICE, '--no-pager', '--lines=0'], system);
  console.log(r.out || (r.ok ? 'enabled/running' : 'not running'));
}

async function main() {
  const cmd = process.argv[2];
  const resto = process.argv.slice(3);

  switch (cmd) {
    case 'start': {
      if (await daemonAtivo()) { console.log(`Tele2Drive is already running at ${BASE}`); return; }
      const r = spawn(process.execPath, [DAEMON, ...resto], { stdio: 'inherit' });
      r.on('exit', (code) => process.exit(code || 0));
      return;
    }
    case 'stop': {
      await precisaDaemon();
      await api('shutdown');
      console.log('Tele2Drive stopped.');
      return;
    }
    case 'status': {
      await precisaDaemon();
      const r = await api('estado');
      const s = r.data;
      console.log(`Tele2Drive v${s.versao || '?'}`);
      console.log(`Status:   ${s.status}${s.semRede ? ' (no network)' : ''}`);
      if (s.user) console.log(`Account:  ${s.user.name || s.user.phone}`);
      if (s.mounted) console.log(`Drive:    mounted at ${s.mounted.point} (${s.mounted.mode})`);
      else console.log('Drive:    unmounted');
      console.log(`Files:    ${s.stats.files} files, ${s.stats.dirs} folders, ${fmt(s.stats.bytes)} on Telegram`);
      console.log(`Web UI:   ${BASE}`);
      return;
    }
    case 'mount': {
      await precisaDaemon();
      const ponto = resto.find((a) => !a.startsWith('--'));
      const modo = resto.includes('--ext4') ? 'ext4' : 'rclone';
      const r = await api('montar', [ponto, modo]);
      if (!r.ok) { console.error('Failed:', r.error); process.exit(1); }
      console.log(`Mounted at ${r.data.mounted.point} (${r.data.mounted.mode}).`);
      return;
    }
    case 'unmount': {
      await precisaDaemon();
      const r = await api('desmontar');
      if (!r.ok) { console.error('Failed:', r.error); process.exit(1); }
      console.log('Unmounted.');
      return;
    }
    case 'open': {
      await precisaDaemon();
      const r = await api('estado');
      const m = r.data.mounted;
      if (!m) { console.error('The drive is not mounted.'); process.exit(1); }
      spawn(whichOpen(), [m.point], { stdio: 'ignore', detached: true }).unref();
      console.log(`Opening ${m.point}`);
      return;
    }
    case 'url':
      console.log(BASE);
      return;
    case 'service': {
      const sub = resto[0];
      const system = resto.includes('--system');
      if (sub === 'install') return serviceInstall(system);
      if (sub === 'uninstall') return serviceUninstall(system);
      if (sub === 'status') return serviceStatus(system);
      console.error('Usage: tele2d service install|uninstall|status [--system]');
      process.exit(1);
    }
    default:
      console.log(`Tele2Drive CLI

  tele2d start [--no-open] [--port N]   run the daemon (web UI at http://127.0.0.1:${PORT})
  tele2d stop                           stop the daemon
  tele2d status                         show status
  tele2d mount [point] [--ext4]         mount the drive (point, default ~/Tele2Drive)
  tele2d unmount                        unmount the drive
  tele2d open                           open the mount point in the file manager
  tele2d url                            print the web UI address
  tele2d service install [--system]     install the systemd service
  tele2d service uninstall [--system]   remove the systemd service
`);
  }
}

function whichOpen() {
  for (const p of (process.env.PATH || '').split(':')) {
    const f = path.join(p, 'xdg-open');
    try { fs.accessSync(f, fs.constants.X_OK); return f; } catch {}
  }
  return 'xdg-open';
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });