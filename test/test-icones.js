'use strict';
// Ícones/miniaturas: leitura "preguiçosa", região de ícones do .exe e o pré-carregador.
// No Linux não há regedit.exe/electron.exe: o teste usa um PE sintético.
const assert = require('assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { TelegramStorage, regiaoIconesPE } = require('../src/telegram');
const { Miniaturas } = require('../src/miniaturas');

const MB = 1024 * 1024;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdicones-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// PE mínimo (PE32+) com uma seção cujos dados "raw" ficam em ptrRaw no arquivo.
// regiaoIconesPE lê: MZ, e_lfanew, PE\0\0, nSec, SizeOfOptionalHeader, magic,
// data directory de recursos (rva/tam) e a tabela de seções (va/vtam/ptrRaw).
function cabecalhoPE({ ptrRaw, rvaTam }) {
  const buf = Buffer.alloc(512);
  buf.write('MZ', 0);
  buf.writeUInt32LE(128, 0x3c);            // e_lfanew
  buf.write('PE\0\0', 128);
  buf.writeUInt16LE(1, 128 + 6);           // número de seções
  buf.writeUInt16LE(240, 128 + 20);        // SizeOfOptionalHeader (PE32+)
  buf.writeUInt16LE(0x20b, 152);           // magic PE32+
  buf.writeUInt32LE(0x1000, 280);          // rva do diretório de recursos (dirs+16)
  buf.writeUInt32LE(rvaTam, 284);          // tamanho do diretório de recursos (dirs+20)
  const s = 152 + 240;                     // tabela de seções (opt + optTam)
  buf.writeUInt32LE(0x2000, s + 8);        // VirtualSize
  buf.writeUInt32LE(0x1000, s + 12);       // VirtualAddress
  buf.writeUInt32LE(ptrRaw, s + 20);       // PointerToRawData
  return buf;
}

(async () => {
  // ---------- leitura: abrir o começo de um arquivo não baixa 16 MB ----------
  const tg = new TelegramStorage({ apiId: 1, apiHash: 'a'.repeat(32), session: '' });
  let pedidos = [], simult = 0, maxSimult = 0;
  tg._getChunk = async (part, o) => { pedidos.push(o); simult++; maxSimult = Math.max(maxSimult, simult); await sleep(30); simult--; return Buffer.alloc(MB, 1); };
  const part = { msgId: 1, size: 64 * MB };
  for await (const b of tg.readRange(part, 0, 16 * MB - 1)) { assert.ok(b.length); break; } // leu o começo e fechou
  await sleep(100);
  assert.ok(pedidos.length <= 2, `miniatura baixou ${pedidos.length} pedaços (esperado <= 2)`);
  pedidos = []; maxSimult = 0;
  let total = 0;
  for await (const b of tg.readRange(part, 0, 16 * MB - 1)) total += b.length;
  assert.strictEqual(total, 16 * MB);
  assert.strictEqual(maxSimult, 4, 'leitura contínua (cópia) acelera para 4 em paralelo');
  console.log('OK: ler o começo baixa 1-2 pedaços; cópia continua em 4 paralelos');

  // ---------- região dos ícones de um .exe de verdade (PE sintético pequeno) ----------
  const exePath = path.join(tmp, 'pequeno.exe');
  {
    const fd = fs.openSync(exePath, 'w');
    fs.writeSync(fd, cabecalhoPE({ ptrRaw: 4096, rvaTam: 512 }), 0, 512, 0);
    fs.writeSync(fd, Buffer.alloc(512, 0x52), 0, 512, 4096); // bytes "de recursos"
    fs.closeSync(fd);
  }
  const exe = fs.readFileSync(exePath);
  const r = regiaoIconesPE(exe.subarray(0, MB));
  assert.ok(r && r.inicio > 0 && r.inicio + r.tam <= exe.length, 'achou a seção de recursos do .exe');
  assert.strictEqual(r.inicio, 4096, 'inicio deve ser o offset raw da seção');
  assert.strictEqual(regiaoIconesPE(Buffer.from('não é exe')), null);
  console.log(`OK: ícones do PE sintético ficam em ${r.inicio}..${r.inicio + r.tam} (${exe.length} bytes)`);

  // .exe grande (ícones no fim): ao abrir a pasta, busca o começo E o pedaço dos ícones; depois vem do disco
  const tamGrande = 150 * MB;
  const ptrRaw = tamGrande - 2 * MB;
  const ELECTRON = path.join(tmp, 'grande.exe');
  {
    const fd = fs.openSync(ELECTRON, 'w');
    fs.ftruncateSync(fd, tamGrande); // esparso: só o cabeçalho e o fim ocupam disco
    fs.writeSync(fd, cabecalhoPE({ ptrRaw, rvaTam: MB }), 0, 512, 0);
    fs.writeSync(fd, Buffer.alloc(MB, 0x45), 0, MB, ptrRaw);
    fs.closeSync(fd);
  }
  const fd = fs.openSync(ELECTRON, 'r');
  const lerArq = (o, n) => { const b = Buffer.alloc(Math.min(n, tamGrande - o)); fs.readSync(fd, b, 0, b.length, o); return b; };
  const grande = { subarray: (s, e) => lerArq(s, e - s) };
  const pe = regiaoIconesPE(lerArq(0, MB));
  assert.ok(pe.inicio > 100 * MB, 'no .exe grande os ícones ficam lá no fim');
  const dir = path.join(tmp, 'previas');
  const falso = () => {
    const t = new TelegramStorage({ apiId: 1, apiHash: 'a'.repeat(32), session: '', cacheDir: dir });
    t._aquecerMensagens = async () => {};
    t._getChunk = async (pt, o) => { baixados.push(o); return lerArq(o, MB); };
    return t;
  };
  let baixados = [];
  const pexe = { msgId: 7, size: tamGrande, chat: { type: 'self' } };
  const t1 = falso();
  t1.preaquecer([{ path: '/Programas/app.exe', parts: [pexe] }]);
  for (let i = 0; i < 100 && (t1._trabalhando || t1._filaPrev.length); i++) await sleep(20);
  await sleep(100);
  const esperado = [0];
  for (let o = Math.floor(pe.inicio / MB) * MB; o < pe.inicio + pe.tam; o += MB) if (o > 0) esperado.push(o);
  assert.deepStrictEqual([...new Set(baixados)].sort((a, b) => a - b), esperado);
  const t2 = falso(); baixados = [];
  const ler = async (s, e) => { const out = []; for await (const b of t2.readRange(pexe, s, e)) out.push(b); return Buffer.concat(out); };
  assert.ok((await ler(0, 4095)).equals(grande.subarray(0, 4096)));
  assert.ok((await ler(pe.inicio, pe.inicio + 999)).equals(grande.subarray(pe.inicio, pe.inicio + 1000)));
  assert.deepStrictEqual(baixados, [], 'cabeçalho e ícones vieram do cache em disco');
  console.log('OK: .exe — começo e pedaço dos ícones pré-carregados e guardados');

  // ---------- pré-carregador (PowerShell: só no Windows) ----------
  const nodes = new Map();
  nodes.set('foto.jpg', { type: 'file', path: `\\unidade/foto.jpg`, size: 10, mtime: 1 });
  nodes.set('programa.exe', { type: 'file', path: `\\unidade/programa.exe`, size: 10, mtime: 1 });
  nodes.set('nota.txt', { type: 'file', path: `\\unidade/nota.txt`, size: 10, mtime: 1 });
  const m = new Miniaturas({ dir: tmp, index: { nodes }, letra: () => 'C' });
  m.iniciar(0);
  if (process.platform === 'win32') {
    for (let i = 0; i < 900 && (m.info().feitos < 2); i++) await sleep(100);
  }
  const inf = m.info();
  m.parar();
  if (process.platform === 'win32') {
    assert.strictEqual(inf.total, 2, 'só arquivos com ícone/miniatura entram');
    assert.strictEqual(inf.feitos, 2, 'gerou ícones/miniaturas');
    console.log(`OK: pré-carregador gerou ${inf.feitos} ícones/miniaturas pelo Windows`);
  } else {
    assert.strictEqual(inf.suportado, false, 'no Linux não há PowerShell: pré-carregador desligado');
    assert.strictEqual(inf.feitos, 0);
    console.log('OK: pré-carregador desligado no Linux (suportado=false)');
  }

  fs.closeSync(fd);
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('TUDO OK');
  process.exit(0);
})().catch((e) => { console.error('FALHOU:', e); process.exit(1); });