'use strict';
// Teste do modo imagem ext4 SEM Telegram e SEM root: armazenamento falso em memória,
// criação da imagem, mkfs.ext4, envio (syncUp) e download (prepare/syncDown) das partes.
// Uso: node test/test-ext4img.js
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { Ext4Image, PREFIX } = require('../src/ext4img');

// Armazenamento falso: documentos em memória com os mesmos métodos que o TelegramStorage usa.
class FakeStorage {
  constructor() { this.docs = new Map(); this.n = 1; this.peer = {}; this.deleted = []; }
  async findParts(prefix) {
    return [...this.docs.values()].filter((d) => d.name.startsWith(prefix)).map((d) => ({ msgId: d.msgId, name: d.name, size: d.buf.length }));
  }
  novoEnvio({ nome }) {
    const ch = [];
    return {
      escrever: async (b) => { ch.push(Buffer.from(b)); },
      concluir: async () => { const msgId = this.n++; const buf = Buffer.concat(ch); this.docs.set(msgId, { msgId, name: nome, buf }); return { msgId, size: buf.length }; },
      cancelar() {},
    };
  }
  async downloadDoc(msgId) { const d = this.docs.get(msgId); if (!d) throw new Error('not found'); return d.buf; }
  async deleteMessages(ids) { for (const id of ids) { this.docs.delete(id); this.deleted.push(id); } }
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdext4-'));
  const config = { imgGB: 1 }; // 1 GB (esparso: mkfs é rápido)
  const storage = new FakeStorage();
  const ext4 = new Ext4Image({ dataDir: tmp, config, getStorage: () => storage, saveConfig: (c) => Object.assign(config, c), log: (...a) => console.log(...a) });

  // 1) cria a imagem local (canal vazio)
  await ext4.prepare();
  assert.ok(fs.existsSync(ext4.imagePath), 'imagem não foi criada');
  assert.strictEqual((await fsp.stat(ext4.imagePath)).size, 1024 ** 3, 'imagem deve ter o tamanho configurado');
  console.log('OK: imagem criada com o tamanho configurado (espaço esparso)');

  // 2) formata como ext4 (mágica 0xEF53 no offset 1024+56)
  await ext4.ensureExt4();
  const fd = await fsp.open(ext4.imagePath, 'r');
  const magic = Buffer.alloc(2);
  await fd.read(magic, 0, 2, 1024 + 56);
  await fd.close();
  assert.strictEqual(magic.readUInt16LE(0), 0xEF53, 'imagem não ficou ext4');
  console.log('OK: imagem formatada como ext4');

  // 3) escreve um conteúdo marcante e sobe (syncUp): um documento por imagem de 1 GB
  const marca = crypto.randomBytes(4096);
  const fdw = await fsp.open(ext4.imagePath, 'r+');
  await fdw.write(marca, 0, marca.length, 512 * 1024 * 1024);
  await fdw.close();
  await ext4.syncUp();
  assert.strictEqual(storage.docs.size, 1, 'imagem de 1 GB deve subir em 1 parte');
  const parte = [...storage.docs.values()][0];
  assert.strictEqual(parte.name, `${PREFIX}000`, 'nome da parte incorreto');
  assert.strictEqual(parte.buf.length, 1024 ** 3, 'parte com tamanho errado');
  assert.ok(parte.buf.subarray(512 * 1024 * 1024, 512 * 1024 * 1024 + 4096).equals(marca), 'conteúdo da parte difere');
  console.log('OK: imagem enviada ao canal em partes (conteúdo confere)');

  // 4) apaga a local e baixa do canal (prepare): deve voltar idêntica
  await fsp.rm(ext4.imagePath);
  await ext4.prepare();
  const fd2 = await fsp.open(ext4.imagePath, 'r');
  const deVolta = Buffer.alloc(4096);
  await fd2.read(deVolta, 0, 4096, 512 * 1024 * 1024);
  await fd2.close();
  assert.ok(deVolta.equals(marca), 'imagem baixada difere da enviada');
  assert.strictEqual((await fsp.stat(ext4.imagePath)).size, 1024 ** 3, 'imagem baixada com tamanho errado');
  console.log('OK: imagem baixada do canal volta idêntica');

  // 5) mudar o conteúdo e reenviar: a parte antiga é apagada, só a nova fica
  const marca2 = crypto.randomBytes(4096);
  const fdw2 = await fsp.open(ext4.imagePath, 'r+');
  await fdw2.write(marca2, 0, marca2.length, 512 * 1024 * 1024);
  await fdw2.close();
  await ext4.syncUp();
  assert.strictEqual(storage.docs.size, 1, 'parte antiga deve ser apagada após reenvio');
  assert.strictEqual(storage.deleted.length, 1, 'apagou a parte antiga');
  console.log('OK: reenvio substitui a parte antiga no canal');

  // 6) crescer a imagem (truncate) e verificar o tamanho
  config.imgGB = 2;
  await ext4.crescer();
  assert.strictEqual((await fsp.stat(ext4.imagePath)).size, 2 * 1024 ** 3, 'crescer não aumentou a imagem');
  console.log('OK: imagem cresce pelo tamanho configurado');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('TUDO OK');
  process.exit(0);
})().catch((e) => { console.error('FALHOU:', e); process.exit(1); });