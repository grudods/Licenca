import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = process.env.PORT || 3000;
const APP_API_KEY = process.env.APP_API_KEY || '';
const PRECO_LICENCA = Number(process.env.PRECO_LICENCA || 19.9);
const DIAS_TESTE_GRATIS = Number(process.env.DIAS_TESTE_GRATIS || 30);
const DIAS_VALIDADE_LICENCA = Number(process.env.DIAS_VALIDADE_LICENCA || 30);
const ASAAS_API_KEY = process.env.ASAAS_API_KEY || '';
const ASAAS_BASE = (process.env.ASAAS_AMBIENTE || 'producao') === 'sandbox' ? 'https://api-sandbox.asaas.com/v3' : 'https://api.asaas.com/v3';
const ASAAS_WEBHOOK_TOKEN = process.env.ASAAS_WEBHOOK_TOKEN || '';
const DESCRICAO_PIX = process.env.DESCRICAO_PIX || 'Licença mensal - DS Digital Solutions';
const MINUTOS_VALIDADE_PIX = Number(process.env.MINUTOS_VALIDADE_PIX || 60);
const STATUS_PAGO = ['RECEIVED', 'CONFIRMED', 'RECEIVED_IN_CASH'];

if (!ASAAS_API_KEY) {
    console.warn('[AVISO] ASAAS_API_KEY não definida: a geração de Pix vai falhar até você configurar.');
}
if (!ASAAS_WEBHOOK_TOKEN) {
    console.warn('[AVISO] ASAAS_WEBHOOK_TOKEN não definido: o aviso automático do Asaas será aceito sem conferir o token (o pagamento continua sendo conferido direto no Asaas).');
}
if (!process.env.UPSTASH_REDIS_REST_URL || !process.env.UPSTASH_REDIS_REST_TOKEN) {
    console.warn('[AVISO] UPSTASH_REDIS_REST_URL/TOKEN não definidos: sem isso os dados de licença NÃO persistem no plano free do Render (somem a cada hibernação/redeploy). Veja o README.');
}

async function asaas(metodo, caminho, corpo) {
    const resposta = await fetch(ASAAS_BASE + caminho, {
        method: metodo,
        headers: {
            access_token: ASAAS_API_KEY,
            'Content-Type': 'application/json',
            'User-Agent': 'DSLicenca/2.0 (Node.js; DS Digital Solutions)'
        },
        body: corpo ? JSON.stringify(corpo) : undefined
    });
    const texto = await resposta.text();
    let dados = null;
    try { dados = texto ? JSON.parse(texto) : null; } catch (_) { dados = { bruto: texto }; }
    if (!resposta.ok) {
        const msg = dados && Array.isArray(dados.errors) ? dados.errors.map(e => e.description || e.code).join(' | ') : texto.slice(0, 300);
        throw new Error(`Asaas ${resposta.status}: ${msg}`);
    }
    return dados;
}

let chavePixEmCache = process.env.ASAAS_CHAVE_PIX || '';
async function chavePix() {
    if (chavePixEmCache) return chavePixEmCache;
    const r = await asaas('GET', '/pix/addressKeys?status=ACTIVE&limit=10');
    const lista = (r && r.data) || [];
    const ativa = lista.find(k => k.status === 'ACTIVE') || lista[0];
    if (!ativa || !ativa.key) throw new Error('Nenhuma chave Pix ativa na conta do Asaas. Cadastre uma chave (pode ser aleatória) no Asaas.');
    chavePixEmCache = ativa.key;
    return chavePixEmCache;
}

async function pagamentoDoQr(qrId) {
    const r = await asaas('GET', `/payments?pixQrCodeId=${encodeURIComponent(qrId)}&limit=10`);
    const lista = (r && r.data) || [];
    return lista.find(p => STATUS_PAGO.includes(p.status)) || null;
}

function acharDonoDoQr(db, qrId) {
    for (const id of Object.keys(db.licencas)) {
        const l = db.licencas[id];
        if ((l.pagamentos_pendentes || []).includes(qrId)) return id;
        if ((l.historico_pagamentos || []).some(h => h.payment_id === qrId)) return id;
    }
    return null;
}

async function conferirQrELiberar(qrId) {
    const pagamento = await pagamentoDoQr(qrId);
    if (!pagamento) return null;
    const db = await lerDB();
    const dono = acharDonoDoQr(db, qrId);
    if (!dono) {
        console.warn(`Pagamento ${pagamento.id} do QR ${qrId} sem licença ligada.`);
        return pagamento;
    }
    await marcarComoPago(dono, qrId, pagamento);
    return pagamento;
}

/* ----------------------------- banco de dados (Upstash Redis) ----------------------------- */
const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL;
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

async function upstash(comando) {
    const resposta = await fetch(UPSTASH_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${UPSTASH_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(comando)
    });
    const dados = await resposta.json();
    if (dados.error) throw new Error('Upstash: ' + dados.error);
    return dados.result;
}

async function lerDB() {
    if (!UPSTASH_URL || !UPSTASH_TOKEN) return { licencas: {} };
    try {
        const bruto = await upstash(['GET', 'licencas_db']);
        return bruto ? JSON.parse(bruto) : { licencas: {} };
    } catch (e) {
        console.error('Erro lendo banco de dados:', e);
        return { licencas: {} };
    }
}
async function salvarDB(db) {
    if (!UPSTASH_URL || !UPSTASH_TOKEN) return;
    await upstash(['SET', 'licencas_db', JSON.stringify(db)]);
}

async function obterOuCriarLicenca(deviceId, nome, telefone, ip) {
    const db = await lerDB();
    const agora = new Date().toISOString();
    if (!db.licencas[deviceId]) {
        db.licencas[deviceId] = {
            device_id: deviceId,
            criado_em: agora,
            ultima_verificacao: agora,
            nome: nome || null,
            telefone: telefone || null,
            ip_criacao: ip || null,
            pago: false,
            pago_em: null,
            bloqueado: false,
            ultimo_pagamento_id: null,
            pagamentos_pendentes: [],
            dias_teste_customizado: null,
            dias_validade_customizado: null,
            preco_customizado: null,
            historico_pagamentos: [],
            modo_especial: null,
            titulo_personalizado: null,
            mensagem_personalizada: null
        };
    } else {
        db.licencas[deviceId].ultima_verificacao = agora;
        if (nome) db.licencas[deviceId].nome = nome;
        if (telefone) db.licencas[deviceId].telefone = telefone;
    }
    await salvarDB(db);
    return db.licencas[deviceId];
}

/* ----------------------------- regra de negócio: trial + validade ----------------------------- */
function calcularStatus(licenca) {
    const agora = new Date();
    const MS_DIA = 24 * 60 * 60 * 1000;
    const diasTesteEfetivo = licenca.dias_teste_customizado ?? DIAS_TESTE_GRATIS;
    const diasValidadeEfetivo = licenca.dias_validade_customizado ?? DIAS_VALIDADE_LICENCA;

    // Modo especial (manutenção ou bloqueio com mensagem própria) tem prioridade sobre
    // qualquer outra regra: vale mesmo se o cliente estiver com licença paga em dia.
    if (licenca.modo_especial === 'manutencao') {
        return {
            status: 'manutencao',
            dias_restantes: 0,
            titulo: licenca.titulo_personalizado || 'Em manutenção',
            mensagem: licenca.mensagem_personalizada || 'Estamos em manutenção. Voltamos em breve.'
        };
    }
    if (licenca.modo_especial === 'bloqueio_personalizado') {
        return {
            status: 'bloqueio_personalizado',
            dias_restantes: 0,
            titulo: licenca.titulo_personalizado || 'Acesso bloqueado',
            mensagem: licenca.mensagem_personalizada || 'Entre em contato para mais informações.'
        };
    }

    if (licenca.bloqueado) {
        return { status: 'expirado', dias_restantes: 0, motivo: 'bloqueado_pelo_admin' };
    }

    if (licenca.pago && licenca.pago_em) {
        const expiraEm = new Date(new Date(licenca.pago_em).getTime() + diasValidadeEfetivo * MS_DIA);
        const diasRestantes = Math.ceil((expiraEm - agora) / MS_DIA);
        if (diasRestantes > 0) {
            return { status: 'pago', dias_restantes: diasRestantes, expira_em: expiraEm.toISOString() };
        }
        return { status: 'expirado', dias_restantes: 0, expira_em: expiraEm.toISOString() };
    }

    const trialFim = new Date(new Date(licenca.criado_em).getTime() + diasTesteEfetivo * MS_DIA);
    const diasRestantes = Math.ceil((trialFim - agora) / MS_DIA);
    if (diasRestantes > 0) {
        return { status: 'trial', dias_restantes: diasRestantes, expira_em: trialFim.toISOString() };
    }
    return { status: 'expirado', dias_restantes: 0, expira_em: trialFim.toISOString() };
}

function obterIp(req) {
    const encaminhado = req.headers['x-forwarded-for'];
    if (encaminhado) return encaminhado.split(',')[0].trim();
    return req.socket?.remoteAddress || null;
}

/* ----------------------------- servidor ----------------------------- */
const app = express();
app.use(cors({ origin: true }));
app.use(express.json());

function exigirApiKey(req, res, next) {
    if (!APP_API_KEY) return next();
    const chave = req.header('x-api-key');
    if (chave !== APP_API_KEY) return res.status(401).json({ erro: 'API key inválida' });
    next();
}

app.get('/api/health', (req, res) => res.json({ ok: true, versao: 'asaas-1', banco: (UPSTASH_URL && UPSTASH_TOKEN) ? 'conectado' : 'NÃO CONFIGURADO', pix: ASAAS_API_KEY ? 'asaas configurado' : 'ASAAS_API_KEY NÃO CONFIGURADA', ambiente: ASAAS_BASE.includes('sandbox') ? 'sandbox' : 'producao' }));

app.post('/api/licenca/registrar', exigirApiKey, async (req, res) => {
    const { device_id, nome, telefone } = req.body || {};
    if (!device_id) return res.status(400).json({ erro: 'device_id é obrigatório' });
    const licenca = await obterOuCriarLicenca(device_id, nome, telefone, obterIp(req));
    res.json({ device_id, ...calcularStatus(licenca) });
});

app.get('/api/licenca/status/:device_id', exigirApiKey, async (req, res) => {
    const licenca = await obterOuCriarLicenca(req.params.device_id, null, null, obterIp(req));
    res.json({ device_id: req.params.device_id, ...calcularStatus(licenca) });
});

app.post('/api/pagamento/criar', exigirApiKey, async (req, res) => {
    const { device_id, email } = req.body || {};
    if (!device_id) return res.status(400).json({ erro: 'device_id é obrigatório' });
    const licenca = await obterOuCriarLicenca(device_id, null, null, obterIp(req));
    const valorCobrado = licenca.preco_customizado ?? PRECO_LICENCA;

    try {
        if (!ASAAS_API_KEY) throw new Error('ASAAS_API_KEY não configurada.');
        const qr = await asaas('POST', '/pix/qrCodes/static', {
            addressKey: await chavePix(),
            value: valorCobrado,
            description: DESCRICAO_PIX.slice(0, 37),
            format: 'ALL',
            expirationSeconds: Math.max(300, MINUTOS_VALIDADE_PIX * 60),
            allowsMultiplePayments: false,
            externalReference: String(device_id).slice(0, 100)
        });
        if (!qr || !qr.id || !qr.payload) throw new Error('Asaas não devolveu o Pix (payload).');
        const qrId = String(qr.id);

        const db = await lerDB();
        const lic = db.licencas[device_id];
        if (!lic.pagamentos_pendentes) lic.pagamentos_pendentes = [];
        lic.pagamentos_pendentes.push(qrId);
        if (lic.pagamentos_pendentes.length > 20) lic.pagamentos_pendentes = lic.pagamentos_pendentes.slice(-20);
        if (!lic.historico_pagamentos) lic.historico_pagamentos = [];
        lic.historico_pagamentos.push({
            payment_id: qrId,
            valor: valorCobrado,
            metodo: 'pix (Asaas)',
            status: 'pending',
            criado_em: new Date().toISOString(),
            expira_em: qr.expirationDate || new Date(Date.now() + MINUTOS_VALIDADE_PIX * 60000).toISOString(),
            aprovado_em: null
        });
        await salvarDB(db);

        res.json({
            payment_id: qrId,
            status: 'pending',
            qr_code: qr.payload,
            qr_code_base64: qr.encodedImage || null,
            ticket_url: null
        });
    } catch (erro) {
        console.error('Erro ao criar pagamento Pix:', erro);
        res.status(500).json({ erro: 'Falha ao gerar o Pix. Confira a ASAAS_API_KEY e a chave Pix no Asaas.' });
    }
});

app.get('/api/pagamento/status/:payment_id', exigirApiKey, async (req, res) => {
    try {
        const qrId = String(req.params.payment_id);
        const db = await lerDB();
        const dono = acharDonoDoQr(db, qrId);
        const entrada = dono ? (db.licencas[dono].historico_pagamentos || []).find(h => h.payment_id === qrId) : null;
        if (entrada && entrada.status === 'approved') return res.json({ status: 'approved' });
        const pagamento = await conferirQrELiberar(qrId);
        if (pagamento) return res.json({ status: 'approved' });
        if (entrada && entrada.expira_em && Date.now() > new Date(entrada.expira_em).getTime() + 5 * 60000) return res.json({ status: 'cancelled' });
        res.json({ status: 'pending' });
    } catch (erro) {
        console.error('Erro ao consultar pagamento:', erro);
        res.status(500).json({ erro: 'Falha ao consultar pagamento' });
    }
});

async function marcarComoPago(deviceId, paymentId, pagamento) {
    if (!deviceId) return;
    const db = await lerDB();
    const lic = db.licencas[deviceId];
    if (!lic) return;
    const id = String(paymentId);
    if (!lic.historico_pagamentos) lic.historico_pagamentos = [];
    const entrada = lic.historico_pagamentos.find(h => h.payment_id === id);
    if (entrada && entrada.status === 'approved') return;
    const agora = new Date();
    const MS_DIA = 24 * 60 * 60 * 1000;
    const diasValidade = lic.dias_validade_customizado ?? DIAS_VALIDADE_LICENCA;
    let inicio = agora;
    if (lic.pago && lic.pago_em && !lic.bloqueado) {
        const expiraAtual = new Date(new Date(lic.pago_em).getTime() + diasValidade * MS_DIA);
        if (expiraAtual > agora) inicio = expiraAtual;
    }
    lic.pago = true;
    lic.pago_em = inicio.toISOString();
    lic.ultimo_pagamento_id = id;
    lic.pagamentos_pendentes = (lic.pagamentos_pendentes || []).filter(p => p !== id);
    const extra = { asaas_payment_id: pagamento && pagamento.id ? pagamento.id : null, valor_pago: pagamento && pagamento.value != null ? pagamento.value : null };
    if (entrada) {
        entrada.status = 'approved';
        entrada.aprovado_em = agora.toISOString();
        Object.assign(entrada, extra);
    } else {
        lic.historico_pagamentos.push({
            payment_id: id, valor: extra.valor_pago, metodo: 'pix (Asaas)', status: 'approved',
            criado_em: agora.toISOString(), aprovado_em: agora.toISOString(), ...extra
        });
    }
    await salvarDB(db);
    console.log(`Licença liberada para ${deviceId} (Pix ${id}) até ${new Date(inicio.getTime() + diasValidade * MS_DIA).toISOString()}`);
}

function tokenConfere(recebido) {
    if (!ASAAS_WEBHOOK_TOKEN) return true;
    const a = Buffer.from(String(recebido || ''));
    const b = Buffer.from(ASAAS_WEBHOOK_TOKEN);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
}

app.post('/api/webhook/asaas', async (req, res) => {
    if (!tokenConfere(req.header('asaas-access-token'))) return res.sendStatus(401);
    try {
        const evento = req.body?.event;
        const pagamentoId = req.body?.payment?.id;
        if (pagamentoId && ['PAYMENT_RECEIVED', 'PAYMENT_CONFIRMED'].includes(evento)) {
            const pagamento = await asaas('GET', `/payments/${encodeURIComponent(pagamentoId)}`);
            if (pagamento && pagamento.pixQrCodeId && STATUS_PAGO.includes(pagamento.status)) {
                await conferirQrELiberar(String(pagamento.pixQrCodeId));
            }
        }
    } catch (erro) {
        console.error('Erro no webhook do Asaas:', erro);
    }
    res.sendStatus(200);
});

app.post('/api/webhook/mercadopago', (req, res) => res.sendStatus(200));

/* ----------------------------- Painel administrativo ----------------------------- */
function exigirAdmin(req, res, next) {
    if (!process.env.ADMIN_PASSWORD) {
        return res.status(500).send('Configure ADMIN_USER e ADMIN_PASSWORD no .env do servidor antes de acessar o painel.');
    }
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Basic ')) {
        res.set('WWW-Authenticate', 'Basic realm="Painel Admin"');
        return res.status(401).send('Autenticação necessária');
    }
    const [usuario, senha] = Buffer.from(auth.slice(6), 'base64').toString().split(':');
    const usuarioValido = crypto.timingSafeEqual(
        Buffer.from(String(usuario).padEnd(64)), Buffer.from(String(process.env.ADMIN_USER || 'admin').padEnd(64))
    );
    const senhaValida = crypto.timingSafeEqual(
        Buffer.from(String(senha).padEnd(64)), Buffer.from(String(process.env.ADMIN_PASSWORD).padEnd(64))
    );
    if (!usuarioValido || !senhaValida) {
        res.set('WWW-Authenticate', 'Basic realm="Painel Admin"');
        return res.status(401).send('Credenciais inválidas');
    }
    next();
}

app.get('/admin', exigirAdmin, (req, res) => {
    res.sendFile(path.join(__dirname, 'admin.html'));
});

app.get('/api/admin/licencas', exigirAdmin, async (req, res) => {
    const db = await lerDB();
    const todas = Object.values(db.licencas);
    const contagemPorIp = {};
    todas.forEach(l => { if (l.ip_criacao) contagemPorIp[l.ip_criacao] = (contagemPorIp[l.ip_criacao] || 0) + 1; });
    const agora = Date.now();
    const MS_DIA = 24 * 60 * 60 * 1000;

    const prioridadeStatus = { manutencao: -1, bloqueio_personalizado: -1, pago: 0, trial: 1, expirado: 2 };

    const lista = todas
        .map(l => {
            const status = calcularStatus(l);
            const ultimaVez = l.ultima_verificacao || l.criado_em;
            const diasInativo = Math.floor((agora - new Date(ultimaVez).getTime()) / MS_DIA);
            return {
                ...l,
                ...status,
                mesmo_ip_outros: l.ip_criacao ? (contagemPorIp[l.ip_criacao] - 1) : 0,
                dias_inativo: diasInativo
            };
        })
        .sort((a, b) => {
            const p = prioridadeStatus[a.status] - prioridadeStatus[b.status];
            if (p !== 0) return p;
            return a.dias_inativo - b.dias_inativo;
        });
    const resumo = {
        total: lista.length,
        pagos: lista.filter(l => l.status === 'pago').length,
        em_teste: lista.filter(l => l.status === 'trial').length,
        expirados: lista.filter(l => l.status === 'expirado').length,
        modo_especial: lista.filter(l => l.status === 'manutencao' || l.status === 'bloqueio_personalizado').length
    };
    res.json({ resumo, licencas: lista, banco_conectado: !!(UPSTASH_URL && UPSTASH_TOKEN) });
});

app.post('/api/admin/licencas/:device_id/liberar', exigirAdmin, async (req, res) => {
    const db = await lerDB();
    const licenca = db.licencas[req.params.device_id];
    if (!licenca) return res.status(404).json({ erro: 'Licença não encontrada' });
    licenca.pago = true;
    licenca.pago_em = new Date().toISOString();
    licenca.bloqueado = false;
    licenca.ultimo_pagamento_id = 'liberado-manualmente-pelo-admin';
    if (!licenca.historico_pagamentos) licenca.historico_pagamentos = [];
    licenca.historico_pagamentos.push({
        payment_id: 'manual-' + Date.now(),
        valor: licenca.preco_customizado ?? PRECO_LICENCA,
        metodo: 'manual (dinheiro/outro)',
        status: 'approved',
        criado_em: new Date().toISOString(),
        aprovado_em: new Date().toISOString()
    });
    await salvarDB(db);
    res.json({ ok: true, ...calcularStatus(licenca) });
});

app.post('/api/admin/licencas/:device_id/bloquear', exigirAdmin, async (req, res) => {
    const db = await lerDB();
    const licenca = db.licencas[req.params.device_id];
    if (!licenca) return res.status(404).json({ erro: 'Licença não encontrada' });
    licenca.bloqueado = true;
    await salvarDB(db);
    res.json({ ok: true, ...calcularStatus(licenca) });
});

app.post('/api/admin/licencas/:device_id/desbloquear', exigirAdmin, async (req, res) => {
    const db = await lerDB();
    const licenca = db.licencas[req.params.device_id];
    if (!licenca) return res.status(404).json({ erro: 'Licença não encontrada' });
    licenca.bloqueado = false;
    await salvarDB(db);
    res.json({ ok: true, ...calcularStatus(licenca) });
});

app.post('/api/admin/licencas/:device_id/config', exigirAdmin, async (req, res) => {
    const db = await lerDB();
    const licenca = db.licencas[req.params.device_id];
    if (!licenca) return res.status(404).json({ erro: 'Licença não encontrada' });
    const { dias_teste, dias_validade, preco } = req.body || {};
    licenca.dias_teste_customizado = (dias_teste === '' || dias_teste === null || dias_teste === undefined) ? null : Number(dias_teste);
    licenca.dias_validade_customizado = (dias_validade === '' || dias_validade === null || dias_validade === undefined) ? null : Number(dias_validade);
    licenca.preco_customizado = (preco === '' || preco === null || preco === undefined) ? null : Number(preco);
    await salvarDB(db);
    res.json({ ok: true, ...calcularStatus(licenca) });
});

// Define (ou remove) o modo especial de UM cliente: manutenção, bloqueio com mensagem
// própria, ou volta ao normal (segue as regras padrão de teste/pagamento).
app.post('/api/admin/licencas/:device_id/modo-especial', exigirAdmin, async (req, res) => {
    const db = await lerDB();
    const licenca = db.licencas[req.params.device_id];
    if (!licenca) return res.status(404).json({ erro: 'Licença não encontrada' });
    const { modo, titulo, mensagem } = req.body || {};
    licenca.modo_especial = (!modo || modo === 'normal') ? null : modo;
    licenca.titulo_personalizado = titulo || null;
    licenca.mensagem_personalizada = mensagem || null;
    await salvarDB(db);
    res.json({ ok: true, ...calcularStatus(licenca) });
});

// Mesma coisa, mas aplica pra TODOS os clientes de uma vez, útil pra manutenção geral
// do sistema (tira todo mundo do ar com a mesma mensagem, de um jeito só).
app.post('/api/admin/licencas/modo-especial-todos', exigirAdmin, async (req, res) => {
    const { modo, titulo, mensagem } = req.body || {};
    const db = await lerDB();
    const modoFinal = (!modo || modo === 'normal') ? null : modo;
    const ids = Object.keys(db.licencas);
    for (const id of ids) {
        db.licencas[id].modo_especial = modoFinal;
        db.licencas[id].titulo_personalizado = titulo || null;
        db.licencas[id].mensagem_personalizada = mensagem || null;
    }
    await salvarDB(db);
    res.json({ ok: true, afetados: ids.length });
});

app.delete('/api/admin/licencas/:device_id', exigirAdmin, async (req, res) => {
    const db = await lerDB();
    if (!db.licencas[req.params.device_id]) return res.status(404).json({ erro: 'Licença não encontrada' });
    delete db.licencas[req.params.device_id];
    await salvarDB(db);
    res.json({ ok: true });
});

app.post('/api/admin/licencas/limpar-inativos', exigirAdmin, async (req, res) => {
    const diasLimite = Number(req.body?.dias) || 3;
    const db = await lerDB();
    const agora = Date.now();
    const MS_DIA = 24 * 60 * 60 * 1000;
    let apagados = 0;
    for (const id of Object.keys(db.licencas)) {
        const l = db.licencas[id];
        if (l.pago) continue;
        const ultimaVez = l.ultima_verificacao || l.criado_em;
        const diasInativo = Math.floor((agora - new Date(ultimaVez).getTime()) / MS_DIA);
        if (diasInativo >= diasLimite) {
            delete db.licencas[id];
            apagados++;
        }
    }
    if (apagados > 0) await salvarDB(db);
    res.json({ ok: true, apagados });
});

// ✅ AJUSTE OBRIGATÓRIO PARA O RENDER: escutar na porta dinâmica e IP '0.0.0.0'
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Backend de licença rodando na porta ${PORT}`);
});
