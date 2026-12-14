'use strict';
// Modo "imagem ext4": um disco de arquivo guardado no canal do Telegram.
// - A imagem fica em dataDir/tele2drive.img (espaço reservado na hora, padrão 8 GB).
// - Ao montar: baixa as partes do canal (se existirem) ou cria a imagem local;
//   formata com mkfs.ext4 se preciso; attach com losetup + mount (precisa de root).
// - Ao desmontar (e periodicamente enquanto montado): sobe a imagem em partes de
//   PART_SIZE como documentos 'tele2drive.img.partNNN' no canal principal.
// - Vários computadores: a última pessoa a desmontar ganha (canal = fonte da verdade).
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');
const { PART_SIZE } = require('./webdav');

const PREFIX = 'tele2drive.img.part';

const run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout || '') + String(stderr || '') })));

class Ext4Image {
  /**
   * @param {object} o
   * @param {string} o.dataDir
   * @param {object} o.config       config ao vivo (imgGB, imgPath, imgSyncMin, imgUltimoSync)
   * @param {()=>object} o.getStorage  TelegramStorage (null se deslogado)
   * @param {(cfg:object)=>void} o.saveConfig
   * @param {function} o.log
   */
  constructor({ dataDir, config, getStorage, saveConfig, log }) {
    this.dataDir = dataDir;
    this.config = config;
    this.getStorage = getStorage;
    this.saveConfig = saveConfig || (() => {});
    this.log = log || (() => {});
    this.loop = null;        // dispositivo de loop enquanto montado
    this.mounted = false;
    this.point = null;
    this._sincronizando = false;
    this._mtimeSync = 0;
    this._syncT = null;
  }

  get imagePath() { return this.config.imgPath || path.join(this.dataDir, 'tele2drive.img'); }
  get sizeGB() { return Math.max(1, Math.min(2048, Number(this.config.imgGB) || 8)); }
  get syncMin() { const m = this.config.imgSyncMin; return m === undefined || m === null ? 10 : Math.max(0, Math.min(1440, Number(m) || 0)); }

  info() {
    return { sizeGB: this.sizeGB, syncMin: this.syncMin, ultimo: this.config.imgUltimoSync || null, montado: this.mounted, imagePath: this.imagePath };
  }

  storage() {
    const s = this.getStorage && this.getStorage();
    if (!s || !s.peer) throw new Error('Sign in to Telegram first.');
    return s;
  }

  // ---------- preparação antes da montagem ----------
  /** Garante a imagem local: baixa do canal se houver, senão cria/cresce a local. */
  async prepare() {
    fs.mkdirSync(path.dirname(this.imagePath), { recursive: true });
    let remotas = [];
    try { remotas = await this.storage().findParts(PREFIX); }
    catch (e) { this.log('Could not check the channel for the disk image:', e.message); }
    if (remotas.length) { await this._download(remotas); await this.crescer(); this._marcarLimpo(); return; }
    if (!fs.existsSync(this.imagePath)) await this._criar();
    else await this.crescer();
    this._marcarLimpo();
  }

  async _criar() {
    const r = await run('truncate', ['-s', `${this.sizeGB}G`, this.imagePath]);
    if (!r.ok) throw new Error('Could not create the disk image: ' + r.out.trim());
    this.log(`Created a ${this.sizeGB} GB disk image at ${this.imagePath}.`);
  }

  /** Aumenta a imagem se o tamanho configurado cresceu (funciona com ela montada). */
  async crescer() {
    const st = await fsp.stat(this.imagePath);
    const alvo = this.sizeGB * 1024 ** 3;
    if (st.size >= alvo) return false;
    const r = await run('truncate', ['-s', String(alvo), this.imagePath]);
    if (!r.ok) throw new Error('Could not grow the disk image: ' + r.out.trim());
    if (this.mounted && this.loop) await run('resize2fs', [this.loop]);
    this.log(`Disk image grown to ${this.sizeGB} GB.`);
    return true;
  }

  /** Formata com ext4 se a imagem ainda não tem sistema de arquivos. */
  async ensureExt4() {
    const fd = await fsp.open(this.imagePath, 'r');
    try {
      const b = Buffer.alloc(2);
      await fd.read(b, 0, 2, 1024 + 56); // mágica do superbloco ext2/3/4: 0xEF53
      if (b.length === 2 && b.readUInt16LE(0) === 0xEF53) return;
    } finally { await fd.close(); }
    const r = await run('mkfs.ext4', ['-q', '-F', this.imagePath]);
    if (!r.ok) throw new Error('mkfs.ext4 failed: ' + r.out.trim());
    this.log('Formatted the disk image as ext4.');
  }

  /** losetup + mount no ponto (precisa de root). */
  async attach(point) {
    this.point = point;
    const l = await run('losetup', ['-f', '--show', this.imagePath]);
    if (!l.ok) throw new Error('losetup failed (ext4 mode needs root): ' + l.out.trim());
    this.loop = l.out.trim().split('\n')[0];
    const m = await run('mount', [this.loop, point]);
    if (!m.ok) {
      const err = m.out.trim();
      await run('losetup', ['-d', this.loop]);
      this.loop = null;
      throw new Error('mount failed: ' + err + (typeof process.getuid === 'function' && process.getuid() !== 0 ? ' (needs root)' : ''));
    }
    this.mounted = true;
  }

  /** Desmonta, solta o loop e sobe o que mudou para o Telegram. */
  async unmount() {
    if (!this.mounted) return;
    await run('sync', []);
    const r = await run('umount', [this.point]);
    if (!r.ok) throw new Error('umount failed: ' + r.out.trim());
    if (this.loop) await run('losetup', ['-d', this.loop]);
    this.loop = null; this.mounted = false; this.point = null;
    await this.syncUp().catch((e) => this.log('Image upload failed:', e.message));
  }

  // ---------- envio / download ----------
  /** Sobe a imagem inteira em partes. Retorna false se não há imagem local. */
  async syncUp() {
    const st = this.storage();
    if (!fs.existsSync(this.imagePath)) return false;
    const size = (await fsp.stat(this.imagePath)).size;
    const antigos = await st.findParts(PREFIX).catch(() => []);
    const nPartes = Math.max(1, Math.ceil(size / PART_SIZE));
    const fd = await fsp.open(this.imagePath, 'r');
    const novos = [];
    try {
      for (let i = 0; i < nPartes; i++) {
        const start = i * PART_SIZE;
        const tam = Math.min(PART_SIZE, size - start);
        const envio = st.novoEnvio({ nome: `${PREFIX}${String(i).padStart(3, '0')}`, tamanho: tam });
        const buf = Buffer.allocUnsafe(Math.min(tam, 8 * 1024 * 1024));
        let pos = start;
        while (pos < start + tam) {
          const n = Math.min(buf.length, start + tam - pos);
          const { bytesRead } = await fd.read(buf, 0, n, pos);
          if (!bytesRead) break;
          await envio.escrever(buf.subarray(0, bytesRead));
          pos += bytesRead;
        }
        const r = await envio.concluir(`📁 Tele2Drive ext4 image — part ${i + 1}/${nPartes}`);
        novos.push(r.msgId);
      }
    } finally { await fd.close(); }
    const velhos = antigos.filter((p) => !novos.includes(p.msgId)).map((p) => p.msgId);
    if (velhos.length) await st.deleteMessages(velhos).catch(() => {});
    this._marcarLimpo();
    this.config.imgUltimoSync = Date.now();
    this.saveConfig(this.config);
    this.log(`ext4 image uploaded to Telegram (${nPartes} part(s), ${(size / 2 ** 30).toFixed(1)} GB).`);
    return true;
  }

  async _download(parts) {
    const st = this.storage();
    const tmp = this.imagePath + '.download';
    const fd = await fsp.open(tmp, 'w');
    try {
      for (const p of parts) {
        const idx = Number(String(p.name).replace(/^.*?part(\d+)$/, '$1'));
        const buf = await st.downloadDoc(p.msgId);
        await fd.write(Buffer.from(buf), 0, buf.length, idx * PART_SIZE);
      }
    } finally { await fd.close(); }
    await fsp.rename(tmp, this.imagePath);
    this.log(`Disk image downloaded from Telegram (${parts.length} part(s)).`);
  }

  _marcarLimpo() {
    try { this._mtimeSync = fs.statSync(this.imagePath).mtimeMs; } catch { this._mtimeSync = 0; }
  }

  // ---------- sincronização periódica enquanto montado ----------
  iniciarSync() {
    this.pararSync();
    const min = this.syncMin;
    if (!min) return;
    this._syncT = setInterval(() => {
      if (!this.mounted || this._sincronizando) return;
      fsp.stat(this.imagePath).then((st) => {
        if (st.mtimeMs === this._mtimeSync) return; // nada mudou desde o último envio
        this._sincronizando = true;
        this.syncUp().catch((e) => this.log('Image sync failed:', e.message)).finally(() => { this._sincronizando = false; });
      }).catch(() => {});
    }, min * 60 * 1000);
    if (this._syncT.unref) this._syncT.unref();
  }

  pararSync() {
    if (this._syncT) { clearInterval(this._syncT); this._syncT = null; }
  }
}

module.exports = { Ext4Image, PREFIX };