// Integração com serviço externo DESATIVADA na versão para alunos.
// Mantido como stub para o painel funcionar 100% em modo local (chave própria ou botão "Sem API").
export const DEFAULT_VS_URL = '';
export async function getConn() { return { url: '', token: '', name: '' }; }
export async function setConn() { return { url: '', token: '', name: '' }; }
export const isConnected = async () => false;
const off = () => { throw new Error('Integração desativada nesta versão.'); };
export const vs = async () => off();
export const pairStart = async () => off();
export const pairPoll = async () => off();
export const uploadBlob = async () => off();
export const uploadPhoto = async () => off();
export const downloadKey = async () => off();
export const siteLink = () => '#';
