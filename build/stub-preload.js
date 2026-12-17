// Preload stub for build/verify-login-flow.js: the real UI without the engine behind it.
'use strict';
const { contextBridge } = require('electron');

const canais = [
  'estado', 'enviarCodigo', 'entrar', 'senha', 'qrIniciar', 'qrCancelar', 'pararReconexao',
  'limparPrevias', 'limparCacheDisco', 'montar', 'desmontar', 'instalarWinfsp', 'abrirUnidade', 'letras', 'backup',
  'conversas', 'salvarSync', 'sincronizar', 'buscarMudancas', 'reativarPasta', 'esquecerPasta',
  'sair', 'abrirDados', 'opcoes', 'salvarOpcoes', 'escolherPastaCache', 'validarChaveApi',
  'salvarChaveApi', 'limparChaveApi', 'cifraLigar', 'cifraDesligar', 'cifraDesbloquear', 'cifraTrocar',
  'listarItens', 'salvarThumb', 'criarPasta', 'apagarItem', 'abrirArquivo', 'abrirUrl', 'setTheme',
  'trocarContaPrincipal', 'backupQrIniciar', 'backupQrCancelar', 'backupEnviarCodigo',
  'backupEntrar', 'backupSenha', 'backupRemover', 'checarSaude',
  'renomearItem', 'moverItem', 'listarLixeira', 'restaurarLixeira', 'esvaziarLixeira',
  'setControleUpload', 'recuperarCanalPrincipal', 'recuperarCanalBackup',
  'criarPerfilDrive', 'trocarPerfilDrive', 'excluirPerfilDrive', 'escolherEEnviarArquivos', 'enviarCaminhos', 'baixarArquivo',
  'escolherParaApagar', 'inspecionarCaminhosApagar', 'listarAppsInstalados', 'apagarPermanente',
  'appUpdateState', 'appUpdateCheck', 'appUpdateDownload', 'appUpdateInstall', 'appUpdateDismiss', 'appUpdateOpenFolder',
];

let estadoAtual = {
  status: 'desconectado', hasApi: false, variante: 'public', user: null, qr: null,
  sync: { pastas: [] }, stats: { bytes: 0, files: 0, dirs: 0 }, categories: {},
  freeLetters: ['T', 'U'], letter: 'T', theme: 'dark', driveEnabled: true,
  miniaturas: null, previas: null, cifra: null, apiKey: null, winfsp: true,
  channel: null, activity: [], log: [], backup: { status: 'unconfigured', mainHealth: {}, backupHealth: {} },
};
const api = {};
const respostas = {};
const chamadas = [];
for (const k of canais) api[k] = async (...a) => { chamadas.push({ canal: k, args: a }); return (respostas[k] ? respostas[k] : { ok: true, data: {} }); };
api.__chamadas = () => chamadas.map((c) => ({ canal: c.canal, args: c.args.slice() }));
api.__limparChamadas = () => { chamadas.length = 0; };
api.estado = async () => { chamadas.push({ canal: 'estado', args: [] }); return { ok: true, data: estadoAtual }; };
api.__setEstado = (s) => { estadoAtual = s; };
api.__setResposta = (canal, r) => { respostas[canal] = r; };
api.aoMudarEstado = () => {};
api.aoAppUpdate = () => {};
api.aoErro = () => {};

contextBridge.exposeInMainWorld('api', api);
