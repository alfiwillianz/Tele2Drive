// window.api por HTTP (WebUI): as mesmas funções do antigo preload.js do Electron,
// sobre fetch (POST /api/<nome>) + SSE (/api/events). Este arquivo roda antes do
// app.js (script clássico vs. module) e preenche window.api.
(() => {
  const METODOS = [
    'estado', 'enviarCodigo', 'entrar', 'senha', 'qrIniciar', 'qrCancelar', 'pararReconexao',
    'limparPrevias', 'montar', 'desmontar', 'abrirUnidade', 'backup', 'conversas', 'salvarSync',
    'sincronizar', 'buscarMudancas', 'reativarPasta', 'esquecerPasta', 'sair', 'abrirDados',
    'opcoes', 'salvarOpcoes', 'validarChaveApi', 'salvarChaveApi', 'limparChaveApi',
    'cifraLigar', 'cifraDesligar', 'cifraDesbloquear', 'cifraTrocar',
    'verificarAtualizacao', 'ignorarAtualizacao', 'abrirAtualizacao',
  ];

  const call = (ch) => (...a) =>
    fetch('/api/' + ch, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(a) })
      .then((r) => r.json())
      .catch(() => ({ ok: false, error: 'The daemon is not reachable. Is Tele2Drive running? (tele2d start)' }));

  const api = {};
  for (const n of METODOS) api[n] = call(n);

  const erroFns = [];
  const estadoFns = [];
  api.aoErro = (fn) => erroFns.push(fn);
  api.aoMudarEstado = (fn) => estadoFns.push(fn);

  // SSE: o daemon publica 'estado' (novo estado) e 'erro' (mensagem de erro).
  // EventSource reconecta sozinho se o daemon reiniciar.
  const ligar = () => {
    const es = new EventSource('/api/events');
    es.addEventListener('erro', (e) => { let m; try { m = JSON.parse(e.data); } catch { m = e.data; } for (const f of erroFns) f(m); });
    es.addEventListener('estado', (e) => { let s; try { s = JSON.parse(e.data); } catch { return; } for (const f of estadoFns) f(s); });
  };
  ligar();

  window.api = api;
})();