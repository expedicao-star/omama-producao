// OMAMA ERP (antes OMAMA Produção) v2 – servidor (Cloudflare Worker + D1 "DB"), no modelo do Sensio.
// Segredo: CODIGO (código de acesso do líder/admin).

const ORIGENS = ['https://expedicao-star.github.io', 'https://erp.omama.design', 'https://omama-erp.pages.dev'];
const cors = (req) => {
  const o = req.headers.get('Origin') || '';
  return {
    'Access-Control-Allow-Origin': ORIGENS.includes(o) || o.startsWith('http://localhost') ? o : ORIGENS[0],
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,X-Codigo,X-Token',
    'Vary': 'Origin',
  };
};
const json = (req, data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors(req) } });
const agora = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const minDesde = (s) => Math.max(0, (Date.now() - Date.parse(s.replace(' ', 'T') + 'Z')) / 60000);
// fim do expediente (Manaus, UTC-4): seg–qui 17h, sex 16h, sáb/dom 17h. Quem esquecer o cronômetro ligado é pausado nesse horário.
const fimExpediente = (iniMs) => {
  const l = new Date(iniMs - 4 * 3600e3), dia = [l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate()];
  let lim = Date.UTC(...dia, l.getUTCDay() === 5 ? 16 : 17) + 4 * 3600e3;
  if (iniMs >= lim) lim = Date.UTC(dia[0], dia[1], dia[2] + 1) + 4 * 3600e3; // começou depois do horário (hora extra): vale até meia-noite
  return lim;
};
// almoço: 11h (Manaus) todo dia. O sistema só pausa; quem retoma é o apontador (Emanuel, 02/12/2026)
const almoco = (iniMs) => { const l = new Date(iniMs - 4 * 3600e3), a = Date.UTC(l.getUTCFullYear(), l.getUTCMonth(), l.getUTCDate(), 11) + 4 * 3600e3; return iniMs < a ? a : null; };
let ultAutoPausa = 0;
async function autoPausa(DB) {
  if (Date.now() - ultAutoPausa < 60000) return; ultAutoPausa = Date.now();
  const rs = await all(DB, `select oo.id, oo.op_id, oo.inicio_atual, oo.funcionario_id, t.nome from op_operacao oo join operacao_tipo t on t.id=oo.operacao_tipo_id
    where oo.status='produzindo' and oo.inicio_atual is not null and t.espera=0`); // espera (aguardando estufa, estufa) continua contando de noite
  const st = [];
  for (const r of rs) {
    const ini = Date.parse(r.inicio_atual.replace(' ', 'T') + 'Z'), fimDia = fimExpediente(ini), alm = almoco(ini);
    const ehAlm = alm !== null && alm < fimDia, lim = ehAlm ? alm : fimDia;
    if (!(Date.now() >= lim)) continue;
    const fim = new Date(lim).toISOString().slice(0, 19).replace('T', ' ');
    st.push(DB.prepare("update op_operacao set status='pausado', minutos=minutos+?, inicio_atual=null where id=? and status='produzindo'").bind((lim - ini) / 60000, r.id),
      DB.prepare('insert into op_pausa(op_operacao_id, motivo, obs, funcionario_id, inicio) values(?,?,?,?,?)').bind(r.id, ehAlm ? 'Almoço / intervalo' : 'Fim do expediente', 'pausa automática do sistema', r.funcionario_id || null, fim),
      evento(DB, r.op_id, ehAlm ? `Sistema pausou ${r.nome} no almoço (11h). Quem retoma é o apontador` : `Sistema pausou ${r.nome} no fim do expediente (cronômetro tinha ficado ligado)`));
  }
  if (st.length) await DB.batch(st);
}
// ---------- sincronização com a v.8 (Google Sheets manda os dados por um Apps Script)
const norm = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/-/g, ' ').replace(/\s+/g, ' ').trim();
const dataBR = s => { const m = String(s || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : null; };
const ORDEM_ST = { 'em producao': 1, 'pronto / embalagem': 2, 'transportadora': 3, 'entregue': 4, 'cancelada': 5, 'cancelado': 5 };
const SAIU = ['enviada', 'entregue', 'cancelado', 'cancelada'];
const tokensOk = (nome, prod, mad) => { const n = norm(nome), M = norm(mad), P = norm(prod).split(' ').filter(Boolean);
  return !!M && n.endsWith(' ' + M) && P.every(t => (' ' + n.slice(0, -M.length) + ' ').includes(' ' + t + ' ')); };
async function syncV8(DB, body) {
  const simular = !!body.simular;
  const prods = await all(DB, "select id, nome from item where tipo='Produto'");
  const acha = (prod, mad) => { const c = prods.filter(i => tokensOk(i.nome, prod, mad)); c.sort((a, b) => a.nome.split(' ').length - b.nome.split(' ').length); return c[0] || null; };
  const r = { pedidos_novos: [], pedidos_atualizados: [], pecas_novas: [], sem_cadastro: [] };
  // peças pendentes (não enviadas) por pedido + produto + madeira
  const grupos = new Map(), todas = new Map();
  for (const pc of body.pecas || []) {
    const num = String(pc.pedido || '').trim(); if (!num || !pc.produto) continue;
    { const k = num + '|' + norm(pc.produto) + '|' + norm(pc.madeira), t = todas.get(k) || { num, produto: String(pc.produto).trim(), madeira: String(pc.madeira || '').trim(), un: [] };
      const e = etapaV8(pc.etapa) || 'Aguardando madeira', q = Number(String(pc.qtd || '1').replace(',', '.')) || 1; for (let i = 0; i < q; i++) t.un.push(e); todas.set(k, t); }
    if (SAIU.includes(norm(pc.etapa))) continue;
    const k = num + '|' + norm(pc.produto) + '|' + norm(pc.madeira);
    const g = grupos.get(k) || { num, produto: String(pc.produto).trim(), madeira: String(pc.madeira || '').trim(), pend: 0, etapas: {} };
    const q = Number(String(pc.qtd || '1').replace(',', '.')) || 1;
    g.pend += q; g.etapas[pc.etapa || ''] = (g.etapas[pc.etapa || ''] || 0) + q; grupos.set(k, g);
  }
  const pendPorPedido = {}; for (const g of grupos.values()) pendPorPedido[g.num] = (pendPorPedido[g.num] || 0) + g.pend;
  // pedidos
  const existentes = new Map((await all(DB, 'select * from pedido')).map(x => [String(x.numero), x]));
  const st = [];
  for (const pv of body.pedidos || []) {
    const num = String(pv.numero || '').trim(); if (!/^\d+$/.test(num)) continue;
    const stt = String(pv.status || '').trim(), ex = existentes.get(num);
    const cliente = String(pv.cliente || '').trim() || null, prazo = dataBR(pv.prazo), pag = dataBR(pv.data_pagamento);
    if (!ex) {
      if (!pendPorPedido[num] || (ORDEM_ST[norm(stt)] || 1) >= 4) continue;
      st.push(DB.prepare('insert into pedido(numero, cliente, prazo, data_pagamento, status, obs, tipo) values(?,?,?,?,?,?,?)').bind(num, cliente, prazo, pag, stt || 'Em produção', pv.tipo ? 'Tipo: ' + pv.tipo : null, tipoPedido(pv.tipo)));
      r.pedidos_novos.push(num + ' · ' + (cliente || ''));
    } else {
      const novoSt = (ORDEM_ST[norm(stt)] || 0) > (ORDEM_ST[norm(ex.status)] || 0) ? stt : ex.status;
      if (ex.cliente !== cliente || ex.prazo !== prazo || ex.data_pagamento !== pag || novoSt !== ex.status) {
        st.push(DB.prepare('update pedido set cliente=?, prazo=?, data_pagamento=?, status=? where id=?').bind(cliente, prazo, pag, novoSt, ex.id));
        r.pedidos_atualizados.push(num + (novoSt !== ex.status ? ' → ' + novoSt : ''));
      }
    }
  }
  if (st.length && !simular) await DB.batch(st);
  // peças novas (só aumenta: o que a v.8 tem pendente além do que já está aqui)
  const abertos = new Map((await all(DB, "select id, numero from pedido where status not in ('Entregue','Cancelado','Cancelada')")).map(x => [String(x.numero), x.id]));
  const pis = await all(DB, 'select pedido_id, item_id, descricao, qtd from pedido_item');
  const st2 = [];
  for (const g of grupos.values()) {
    const pid = abertos.get(g.num); if (!pid && !(simular && r.pedidos_novos.some(x => x.startsWith(g.num + ' ')))) continue;
    const it = acha(g.produto, g.madeira);
    const desc = it ? it.nome : `${g.produto} ${g.madeira}`.trim();
    const aqui = pis.filter(x => x.pedido_id === pid && (it ? x.item_id === it.id : !x.item_id && tokensOk(x.descricao, g.produto, g.madeira))).reduce((s, x) => s + x.qtd, 0);
    const novo = g.pend - aqui; if (novo <= 0) continue;
    const etapa = Object.entries(g.etapas).sort((a, b) => b[1] - a[1])[0][0] || null;
    const conf = ['controle de qualidade', 'prontas'].includes(norm(etapa)) ? novo : 0;
    if (!simular) st2.push(DB.prepare('insert into pedido_item(pedido_id, item_id, descricao, qtd, etapa_v8, conferida) values(?,?,?,?,?,?)').bind(pid, it ? it.id : null, desc, novo, etapa, conf));
    r.pecas_novas.push(`${g.num}: ${novo} × ${desc}`);
    if (!it) r.sem_cadastro.push(`${g.num}: ${desc}`);
  }
  if (!simular) {
    st2.push(DB.prepare('insert into sync_log(origem, resumo) values(?,?)').bind('v8', JSON.stringify(r)));
    await DB.batch(st2);
    // etapa de cada peça segue a v.8 (só vale para peça sem OP no sistema; com OP manda o sistema)
    const its = await all(DB, `select pi.id, pi.pedido_id, pi.item_id, pi.descricao, pi.qtd, pi.etapa_v8, p.numero from pedido_item pi join pedido p on p.id=pi.pedido_id
      where p.status not in ('Entregue','Cancelado','Cancelada') order by pi.id`);
    const st3 = []; r.etapas_atualizadas = 0;
    for (const t of todas.values()) {
      const it = acha(t.produto, t.madeira);
      const meus = its.filter(x => x.numero === t.num && (it ? x.item_id === it.id : !x.item_id && tokensOk(x.descricao, t.produto, t.madeira)));
      if (!meus.length) continue;
      const tot = meus.reduce((s, x) => s + x.qtd, 0);
      let un = t.un.slice();
      un.sort((a, b) => (SAIU.includes(norm(a)) ? 1 : 0) - (SAIU.includes(norm(b)) ? 1 : 0));
      un = un.slice(0, tot);
      let i = 0;
      for (const x of meus) {
        const c = {}; for (let k = 0; k < x.qtd && i < un.length; k++, i++) c[un[i]] = (c[un[i]] || 0) + 1;
        const ks = Object.keys(c); const v = !ks.length ? x.etapa_v8 : ks.length === 1 && c[ks[0]] === x.qtd ? ks[0] : JSON.stringify(c);
        if (v !== x.etapa_v8) { st3.push(DB.prepare('update pedido_item set etapa_v8=? where id=?').bind(v, x.id)); r.etapas_atualizadas++; }
      }
    }
    for (let k = 0; k < st3.length; k += 50) await DB.batch(st3.slice(k, k + 50));
  }
  return r;
}

const RT_BASE = 100000, ESTAGIO_RT = 13;
// lançamentos a receber de um pedido (ligados pelo pedido_id, pela descrição "Pedido N…" ou pela NF de um envio do pedido)
async function finDoPedido(DB, ped) {
  const n = String(ped.numero);
  const lancs = await all(DB, `select l.id, l.descricao, l.pessoa, l.vencimento, l.quitacao, l.parcela, l.nf, l.valor, l.pago, l.status, round(l.valor-l.pago,2) aberto,
      (l.status='aberto' and l.vencimento < date('now','-4 hours')) vencido from fin_lancamento l
    where l.tipo='R' and l.status!='cancelado' and (l.pedido_id=? or l.descricao like 'Pedido ' || ? || ' %' or l.descricao = 'Pedido ' || ? or l.descricao like 'Pedido ' || ? || '-%'
      or (l.nf is not null and l.nf in (select e.nf from envio e where e.pedido_id=? and e.nf is not null))) order by l.vencimento`, ped.id, n, n, n, ped.id);
  const s = k => Math.round(lancs.reduce((a, l) => a + (k(l) || 0), 0) * 100) / 100;
  return { lancs, total: s(l => l.valor), pago: s(l => l.pago), aberto: s(l => l.status === 'aberto' ? l.aberto : 0), vencido: s(l => l.vencido ? l.aberto : 0) };
}
// ---------- relógio de ponto (01/12/2026): batida no tablet com PIN + foto, jornada por dia da semana, banco de horas, espelho, assiduidade automática
const PONTO_DDL = ["create table if not exists ponto (id integer primary key, funcionario_id int not null, data text not null, hora text not null, origem text not null default 'tablet', obs text, anulado int not null default 0, anulado_obs text, usuario_nome text, criado_em text default (datetime('now')))",
  "create index if not exists ponto_func_data on ponto(funcionario_id, data)", "create index if not exists ponto_data on ponto(data)",
  "create table if not exists ponto_foto (ponto_id int primary key, foto text not null)",
  "create table if not exists ponto_jornada (dia int primary key, entrada text, saida_almoco text, volta_almoco text, saida text)",
  "insert or ignore into ponto_jornada values(0,null,null,null,null),(1,'07:00','11:00','12:00','17:00'),(2,'07:00','11:00','12:00','17:00'),(3,'07:00','11:00','12:00','17:00'),(4,'07:00','11:00','12:00','17:00'),(5,'07:00','11:00','12:00','16:00'),(6,null,null,null,null)",
  "create table if not exists ponto_param (k text primary key, v text)",
  "insert or ignore into ponto_param values('tolerancia','10'),('trava','0'),('inicio',date('now','-4 hours'))",
  "alter table funcionario add column pin_hash text", "create table if not exists ponto_rosto (id integer primary key, funcionario_id int not null, descritor text not null, foto text, criado_em text default (datetime('now')))", "create index if not exists ponto_rosto_func on ponto_rosto(funcionario_id)", "alter table presenca add column auto int not null default 0", "alter table funcionario add column ponto_livre int not null default 0",
  "insert into funcionario(nome, setor_id, ativo, ponto_livre) select 'Emanuel', null, 1, 1 where not exists (select 1 from migracao where nome='ponto_emanuel') and not exists (select 1 from funcionario where nome like 'Emanuel%')", "insert or ignore into migracao values('ponto_emanuel')",
  "create table if not exists ponto_codigo (id integer primary key, funcionario_id int not null, data text not null, codigo_hash text not null, motivo text, criado_por text, criado_em text default (datetime('now')), usado_em text, ponto_id int)",
  "update ponto_param set v='1' where k='trava' and not exists (select 1 from migracao where nome='ponto_trava1')", "insert or ignore into migracao values('ponto_trava1')",
  // teste do Emanuel (01/12): vira funcionário normal no ponto, com entrada 07:00 e saída do almoço 11:00 de hoje
  "update funcionario set ponto_livre=0 where nome='Emanuel' and not exists (select 1 from migracao where nome='teste_emanuel1')",
  "insert into ponto(funcionario_id, data, hora, origem, obs, usuario_nome) select f.id, date('now','-4 hours'), date('now','-4 hours') || ' 11:00:00', 'ajuste', 'teste pedido pelo Emanuel', 'Claude' from funcionario f where f.nome='Emanuel' and not exists (select 1 from migracao where nome='teste_emanuel1')",
  "insert into ponto(funcionario_id, data, hora, origem, obs, usuario_nome) select f.id, date('now','-4 hours'), date('now','-4 hours') || ' 15:00:00', 'ajuste', 'teste pedido pelo Emanuel', 'Claude' from funcionario f where f.nome='Emanuel' and not exists (select 1 from migracao where nome='teste_emanuel1')",
  "insert or ignore into migracao values('teste_emanuel1')",
  // as batidas de teste do Emanuel de 01/12 (10:46, 10:48, 10:55, 12:19) ficam anuladas, sobra entrada 07:00 + saída almoço 11:00
  "update ponto set anulado=1, anulado_obs='batida de teste, anulada a pedido do Emanuel' where id in (1,3,4,6) and origem='rosto' and data='2026-12-01' and funcionario_id=(select id from funcionario where nome='Emanuel') and not exists (select 1 from migracao where nome='teste_emanuel2')",
  "insert or ignore into migracao values('teste_emanuel2')",
  // 01/12: o Emanuel pediu pra zerar o histórico de ponto (tudo era teste). Rostos, PINs e jornada ficam.
  "delete from ponto_foto where not exists (select 1 from migracao where nome='zera_ponto1')", "delete from ponto where not exists (select 1 from migracao where nome='zera_ponto1')", "delete from ponto_codigo where not exists (select 1 from migracao where nome='zera_ponto1')", "delete from presenca where auto=1 and not exists (select 1 from migracao where nome='zera_ponto1')",
  "delete from ponto_param where k='fechado_ate' and not exists (select 1 from migracao where nome='zera_ponto1')", "update ponto_param set v=date('now','-4 hours') where k='inicio' and not exists (select 1 from migracao where nome='zera_ponto1')",
  "insert or ignore into migracao values('zera_ponto1')",
  // 01/12: setores fora da produção (não contam na capacidade, não têm fila de etapas) + pessoas novas do Emanuel
  "alter table setor add column producao int not null default 1",
  "insert or ignore into setor(nome, producao) values('Manutenção', 0)", "insert or ignore into setor(nome, producao) values('Foguista', 0)",
  "update funcionario set ativo=0 where id=20 and nome='Ravel' and pin_hash is null and not exists (select 1 from ponto_rosto r where r.funcionario_id=20) and not exists (select 1 from migracao where nome='pessoas_0112')",
  "update funcionario set setor_id=(select id from setor where nome='Manutenção') where nome='Ravel' and ativo=1 and not exists (select 1 from migracao where nome='pessoas_0112')",
  "insert into funcionario(nome, setor_id) select 'José Washington', (select id from setor where nome='Foguista') where not exists (select 1 from funcionario where nome like 'Jos_ Wash%') and not exists (select 1 from migracao where nome='pessoas_0112')",
  "insert into funcionario(nome, setor_id) select 'Raimundo Pinto', (select id from setor where nome='Foguista') where not exists (select 1 from funcionario where nome='Raimundo Pinto') and not exists (select 1 from migracao where nome='pessoas_0112')",
  "insert or ignore into migracao values('pessoas_0112')",
  // 01/12 tarde: o Emanuel pediu pra zerar de novo as batidas de teste
  "delete from ponto_foto where not exists (select 1 from migracao where nome='zera_ponto2')", "delete from ponto where not exists (select 1 from migracao where nome='zera_ponto2')", "delete from ponto_codigo where not exists (select 1 from migracao where nome='zera_ponto2')", "delete from presenca where auto=1 and not exists (select 1 from migracao where nome='zera_ponto2')", "delete from ponto_param where k='fechado_ate' and not exists (select 1 from migracao where nome='zera_ponto2')",
  "insert or ignore into migracao values('zera_ponto2')",
  "delete from ponto_foto where not exists (select 1 from migracao where nome='zera_ponto3')", "delete from ponto where not exists (select 1 from migracao where nome='zera_ponto3')", "delete from ponto_codigo where not exists (select 1 from migracao where nome='zera_ponto3')", "delete from presenca where auto=1 and not exists (select 1 from migracao where nome='zera_ponto3')", "delete from ponto_param where k='fechado_ate' and not exists (select 1 from migracao where nome='zera_ponto3')",
  "insert or ignore into migracao values('zera_ponto3')",
  "delete from ponto_foto where not exists (select 1 from migracao where nome='zera_ponto4')", "delete from ponto where not exists (select 1 from migracao where nome='zera_ponto4')", "delete from ponto_codigo where not exists (select 1 from migracao where nome='zera_ponto4')", "delete from presenca where auto=1 and not exists (select 1 from migracao where nome='zera_ponto4')", "delete from ponto_param where k='fechado_ate' and not exists (select 1 from migracao where nome='zera_ponto4')",
  "insert or ignore into migracao values('zera_ponto4')",
  "delete from ponto_foto where not exists (select 1 from migracao where nome='zera_ponto5')", "delete from ponto where not exists (select 1 from migracao where nome='zera_ponto5')", "delete from ponto_codigo where not exists (select 1 from migracao where nome='zera_ponto5')", "delete from presenca where auto=1 and not exists (select 1 from migracao where nome='zera_ponto5')", "delete from ponto_param where k='fechado_ate' and not exists (select 1 from migracao where nome='zera_ponto5')",
  "insert or ignore into migracao values('zera_ponto5')",
  "create table if not exists ponto_voz (chave text primary key, audio text, criado_em text default (datetime('now')))",
  // banco de horas só pra quem tem (01/12: só o Emanuel; os outros recebem hora extra paga)
  "alter table funcionario add column banco_horas int not null default 0",
  "update funcionario set banco_horas=1, ponto_livre=0 where id=18 and not exists (select 1 from migracao where nome='banco_emanuel')", "insert or ignore into migracao values('banco_emanuel')",
  // jornada própria por pessoa (quem tem linha aqui usa só ela; dia sem linha = folga). 02/12: Ravel 08:00–17:48 seg–sex, almoço 11–12 (44h)
  "create table if not exists ponto_jornada_func (funcionario_id int not null, dia int not null, entrada text, saida_almoco text, volta_almoco text, saida text, primary key(funcionario_id, dia))",
  "insert or ignore into ponto_jornada_func(funcionario_id, dia, entrada, saida_almoco, volta_almoco, saida) select 19, d.dia, '08:00', '11:00', '12:00', '17:48' from (select 1 dia union all select 2 union all select 3 union all select 4 union all select 5) d where not exists (select 1 from migracao where nome='jornada_ravel')",
  "insert or ignore into migracao values('jornada_ravel')",
  // 02/12: ponto começou a valer em 02/12 — apaga as faltas/atrasos automáticos de antes (dia de teste); lançamento manual fica
  "delete from presenca where auto=1 and data < '2026-12-02' and not exists (select 1 from migracao where nome='limpa_auto_0112')", "insert or ignore into migracao values('limpa_auto_0112')",
  // 02/12: Nayana (serviços gerais), setor fora da produção
  "insert or ignore into setor(nome, producao) values('Serviços Gerais', 0)",
  "insert into funcionario(nome, setor_id) select 'Nayana', (select id from setor where nome='Serviços Gerais') where not exists (select 1 from funcionario where nome='Nayana') and not exists (select 1 from migracao where nome='pessoas_0212')",
  "insert or ignore into migracao values('pessoas_0212')",
  // 03/12: turno da noite (foguistas, ~18h às ~6h, revezam): batida antes do meio-dia conta no turno do dia anterior. Enquanto não tiver escala definida, ficam como ponto livre (só horas)
  "alter table funcionario add column noturno int not null default 0",
  "update funcionario set noturno=1, ponto_livre=1 where setor_id=(select id from setor where nome='Foguista') and not exists (select 1 from migracao where nome='noturno_foguistas')",
  "update ponto set data=date(data, '-1 day') where funcionario_id in (select id from funcionario where noturno=1) and cast(strftime('%H', datetime(hora, '-4 hours')) as int) < 12 and data=date(datetime(hora, '-4 hours')) and not exists (select 1 from migracao where nome='noturno_foguistas')",
  "insert or ignore into migracao values('noturno_foguistas')",
  // 03/12: escala 12×36 dos foguistas, 18:00 às 06:00, revezando (José começa 01/12, Raimundo Pinto 02/12). Deixam de ser ponto livre.
  "create table if not exists ponto_escala (funcionario_id int primary key, ref text not null, entrada text not null, saida text not null)",
  "insert or ignore into ponto_escala select 21, '2026-12-01', '18:00', '06:00' where not exists (select 1 from migracao where nome='escala_foguistas')",
  "insert or ignore into ponto_escala select 22, '2026-12-02', '18:00', '06:00' where not exists (select 1 from migracao where nome='escala_foguistas')",
  "update funcionario set ponto_livre=0 where id in (21, 22) and not exists (select 1 from migracao where nome='escala_foguistas')",
  "insert or ignore into migracao values('escala_foguistas')",
  // 04/12: quem tem banco de horas não leva atraso/falta automático — chegar depois só desconta do banco
  "alter table ponto add column tipo_manual text",
  "delete from presenca where auto=1 and funcionario_id in (select id from funcionario where banco_horas=1)",
  // 11/12 (Emanuel): hora extra da produção só conta com código de autorização (igual à saída antecipada). ADM fica fora; sábado/domingo continuam contando
  "alter table ponto_codigo add column tipo text", "alter table ponto add column extra_ok int",
  // 22/12: nome completo, matrícula e cargo do holerite (aparecem na folha de ponto; o tablet continua com o primeiro nome)
  "alter table funcionario add column nome_completo text", "alter table funcionario add column matricula text", "alter table funcionario add column cargo text"];
// reconhecimento facial: descritor de 128 números (face-api no tablet); o servidor confere a distância com os rostos cadastrados
const USA_PONTO = "(f.pin_hash is not null or exists (select 1 from ponto_rosto r where r.funcionario_id=f.id))";
const LIMIAR_ROSTO = 0.5;
const descOk = d => Array.isArray(d) && d.length === 128 && d.every(x => typeof x === 'number' && isFinite(x));
const distRosto = (a, b) => { let s = 0; for (let i = 0; i < 128; i++) { const t = a[i] - b[i]; s += t * t; } return Math.sqrt(s); };
const ROTULO_BATIDA = ['Entrada', 'Saída almoço', 'Volta almoço', 'Saída'];
// ponto livre (ex.: administrativo): só entrada e saída, conta as horas, sem jornada, falta ou atraso
const rotuloBatida = (i, livre) => livre ? (i % 2 ? 'Saída' : 'Entrada') : ROTULO_BATIDA[i] || (i % 2 ? 'Saída extra' : 'Entrada extra');
// tipo de cada batida pelo HORÁRIO (regra do Emanuel, 02/12): depois da entrada, o que for batido antes de (almoço + 50 min) é saída do almoço;
// a partir de (almoço + 50 min) é volta do almoço, mesmo sem ter batido a saída (esqueceu) — assim a volta nunca vira "saída almoço".
// Sem jornada com almoço (ponto livre, folga) continua pela ordem.
const ALM_SAIDA_ATE = 25, ALM_VOLTA_DE = 50; // minutos depois da hora do almoço: saída até 11:25; volta a partir de 11:50
const ALM_VOLTA_ATE = 120; // 08/12: sem batida no almoço, a 2ª batida depois de almoço+2h (13:00) é SAÍDA (desconta o almoço), não volta
const ABRE = new Set(['Entrada', 'Volta almoço', 'Entrada extra']);
// tipo corrigido pelo admin (ponto.tipo_manual) ganha do automático; 'Saída sem almoço' = Saída e não desconta almoço (08/12)
const TIPO_MANUAL = ['Entrada', 'Saída almoço', 'Volta almoço', 'Saída', 'Saída sem almoço', 'Entrada extra', 'Saída extra'];
const EST_DE = { 'Entrada': 'manha', 'Saída almoço': 'almoco', 'Volta almoço': 'tarde', 'Saída': 'fim', 'Entrada extra': 'fim', 'Saída extra': 'fim' };
function tiposDia(mins, j, livre, forc) {
  const F = i => forc && forc[i] ? (forc[i] === 'Saída sem almoço' ? 'Saída' : forc[i]) : null;
  const fim = t => ({ tipos: t, aberto: !!t.length && ABRE.has(t[t.length - 1]) });
  if (j && j.entrada && j.saida && !j.saida_almoco && !livre) return fim(mins.map((_, i) => F(i) || (i < 2 ? (i ? 'Saída' : 'Entrada') : (i % 2 ? 'Saída extra' : 'Entrada extra')))); // jornada sem almoço (escala)
  if (livre || !j || !j.entrada || !j.saida_almoco || !j.saida) return fim(mins.map((_, i) => F(i) || rotuloBatida(i, livre)));
  const sa = hm(j.saida_almoco), sai = hm(j.saida), tipos = []; let est = 'fora';
  for (const [i, m] of mins.entries()) {
    let t;
    if (F(i)) { t = F(i); est = EST_DE[t] || est; }
    else if (est === 'fora') { t = 'Entrada'; est = 'manha'; }
    else if (est === 'manha') { if (m >= sai || m >= sa + ALM_VOLTA_ATE) { t = 'Saída'; est = 'fim'; } else if (m >= sa + ALM_VOLTA_DE) { t = 'Volta almoço'; est = 'tarde'; } else { t = 'Saída almoço'; est = 'almoco'; } }
    else if (est === 'almoco') { t = 'Volta almoço'; est = 'tarde'; }
    else if (est === 'tarde') { t = 'Saída'; est = 'fim'; }
    else { t = tipos[tipos.length - 1] === 'Entrada extra' ? 'Saída extra' : 'Entrada extra'; }
    tipos.push(t);
  }
  return { tipos, aberto: !!tipos.length && ABRE.has(tipos[tipos.length - 1]) };
}
// voz do ElevenLabs (chave no Cloudflare: secret ELEVENLABS_API_KEY; a voz se troca em Ponto → Configurar)
const VOZ_PADRAO = 'EXAVITQu4vr4xnSDxMaL'; // Sarah (feminina, pronta do ElevenLabs)
const VOZ_MODELO = 'eleven_multilingual_v2', VOZ_TOM = ''; // v3 com etiqueta em inglês puxou sotaque gringo (01/12); multilingual_v2 em português // trocar o tom = gera tudo de novo (a chave do áudio guardado inclui modelo e tom)
const VOZ_FRASE = { dia: 'Bom dia', tarde: 'Boa tarde', noite: 'Boa noite', almoco: 'Bom almoço', trabalho: 'Bom trabalho', descanso: 'Bom descanso' };
const pinHash = (id, pin) => sha256('omama-ponto:' + id + ':' + pin);
const codHash = (id, data, cod) => sha256('omama-saida:' + id + ':' + data + ':' + cod);
const hm = s => { if (!s) return null; const [h, m] = String(s).split(':').map(Number); return h * 60 + (m || 0); };
// minutos desde 00:00 (Manaus) do dia do TURNO: batida de madrugada do turno da noite dá > 1440
const minTurno = (hora, data) => (Date.parse(hora.replace(' ', 'T') + 'Z') - 4 * 3600e3 - Date.parse(data + 'T00:00:00Z')) / 60000;
const NOITE_ATE = 12 * 60; // turno da noite: batida antes do meio-dia é do turno de ontem
const minManaus = hora => { const x = new Date(Date.parse(hora.replace(' ', 'T') + 'Z') - 4 * 3600e3); return x.getUTCHours() * 60 + x.getUTCMinutes() + x.getUTCSeconds() / 60; };
const hhmm = min => { const m = Math.round(min); return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };
const dataManaus = hora => dIso(new Date(Date.parse(hora.replace(' ', 'T') + 'Z') - 4 * 3600e3));
const dowDe = d => new Date(d + 'T12:00:00Z').getUTCDay();
const fimJ = j => hm(j.saida) + (hm(j.saida) <= hm(j.entrada) ? 1440 : 0); // saída passa da meia-noite (turno da noite)
const jornadaMin = j => j && j.entrada && j.saida ? fimJ(j) - hm(j.entrada) - (j.saida_almoco && j.volta_almoco ? hm(j.volta_almoco) - hm(j.saida_almoco) : 0) : 0;
const ABONA = ['atestado', 'folga', 'falta_justificada'];
// conta de um dia: bat = minutos do dia (Manaus) das batidas válidas, em ordem
function calcPonto(bat, jor, status, feriado, tol, ehHoje, forc, extraOk = true, almFixo = false) {
  const T = tiposDia(bat, jor, false, forc), semAlmoco = !!(forc && forc.includes('Saída sem almoço')); let trab = 0, ab = null, semSaidaAlm = false;
  const ini = jor && jor.entrada && !feriado ? hm(jor.entrada) : null; // 11/12 (Emanuel): chegar antes do horário não é hora extra — a entrada antes da hora conta a partir da hora da jornada
  const teto = !extraOk && ini !== null && jor.saida ? fimJ(jor) : null; // 11/12: hora extra sem autorização não conta — depois do fim da jornada nada soma
  let abertoF = null;
  if (almFixo && bat.length) { // 14/12 (Emanuel): ADM não bate almoço — vale da 1ª à última batida, menos 1h fixa de almoço (janela da jornada ou 11:00–12:00, inclusive sábado); batida solta no meio é ignorada
    const n0 = new Date(Date.now() - 4 * 3600e3), nm = n0.getUTCHours() * 60 + n0.getUTCMinutes();
    const ent = ini !== null && bat[0] < ini ? ini : bat[0]; abertoF = bat.length === 1;
    const sai = abertoF ? (ehHoje ? nm : null) : bat[bat.length - 1];
    if (sai !== null && sai > ent) { trab = sai - ent;
      const a0 = jor && jor.saida_almoco ? hm(jor.saida_almoco) : 660, a1 = jor && jor.volta_almoco ? hm(jor.volta_almoco) : 720;
      if (!semAlmoco) trab -= Math.max(0, Math.min(sai, a1) - Math.max(ent, a0)); }
  } else bat.forEach((m0, i) => { const t = T.tipos[i], m1 = i === 0 && t === 'Entrada' && ini !== null && m0 < ini ? ini : m0, m = teto !== null ? Math.min(m1, teto) : m1;
    if (ABRE.has(t)) { if (ab !== null && t === 'Volta almoço') { semSaidaAlm = true; const sa = hm(jor.saida_almoco); if (sa > ab) trab += Math.min(sa, m) - ab; } ab = m; } // esqueceu a saída do almoço: conta como saiu na hora do almoço
    else if (ab !== null) { trab += m - ab;
      if (!semAlmoco && jor && jor.saida_almoco && jor.volta_almoco && T.tipos[i] === 'Saída' && !T.tipos.some(x => x === 'Saída almoço' || x === 'Volta almoço')) { // não bateu nada no almoço: desconta o almoço da jornada
        const desc = Math.max(0, Math.min(m, hm(jor.volta_almoco)) - Math.max(ab, hm(jor.saida_almoco))); if (desc) { trab -= desc; semSaidaAlm = true; } }
      ab = null; } });
  const aberto = abertoF !== null ? abertoF : ab !== null;
  if (abertoF === null && aberto && ehHoje) { const n = new Date(Date.now() - 4 * 3600e3), nm = n.getUTCHours() * 60 + n.getUTCMinutes(); trab += Math.max(0, (teto !== null ? Math.min(nm, teto) : nm) - ab); }
  const util = !!(jor && jor.entrada) && !feriado;
  const previsto = util && !ABONA.includes(status) ? jornadaMin(jor) : 0;
  let saldo = trab - previsto; if (Math.abs(saldo) <= tol) saldo = 0;
  const atraso = util && bat.length ? Math.max(0, Math.round(bat[0] - hm(jor.entrada))) : 0;
  const saiuCedo = util && bat.length >= 2 && !aberto ? Math.max(0, Math.round(fimJ(jor) - bat[bat.length - 1])) : 0;
  if (status === 'atraso_justificado' && saldo < 0) { saldo = Math.min(0, saldo + atraso + saiuCedo); if (Math.abs(saldo) <= tol) saldo = 0; } // atraso com declaração não desconta
  return { trabalhado: Math.round(trab), previsto, saldo: Math.round(saldo), atraso, saiu_cedo: saiuCedo, aberto, incompleto: aberto && !ehHoje, util, sem_saida_alm: semSaidaAlm, sem_almoco: semAlmoco };
}
async function pontoBase(DB) {
  const [J, P, F, L, BH, JF, ES, AD] = await Promise.all([all(DB, 'select * from ponto_jornada'), all(DB, 'select k, v from ponto_param'), all(DB, 'select data from feriado').catch(() => []), all(DB, 'select id from funcionario where ponto_livre=1').catch(() => []), all(DB, 'select id from funcionario where banco_horas=1').catch(() => []), all(DB, 'select * from ponto_jornada_func').catch(() => []), all(DB, 'select * from ponto_escala').catch(() => []), all(DB, "select f.id from funcionario f join setor s on s.id=f.setor_id where s.nome='ADM'").catch(() => [])]);
  const prm = Object.fromEntries(P.map(x => [x.k, x.v]));
  const jf = {}; for (const j of JF) (jf[j.funcionario_id] = jf[j.funcionario_id] || {})[j.dia] = j;
  const jor = Object.fromEntries(J.map(j => [j.dia, j]));
  const esc = Object.fromEntries(ES.map(e => [e.funcionario_id, e]));
  // escala (12×36): trabalha em dias alternados a partir de ref; sem almoço; o dia é o do início do turno
  const jorDe = (fid, dow, data) => { const e = esc[fid]; if (e) { if (!data) return null; const dd = Math.round((Date.parse(data + 'T12:00:00Z') - Date.parse(e.ref + 'T12:00:00Z')) / 864e5); return ((dd % 2) + 2) % 2 === 0 ? { dia: dow, entrada: e.entrada, saida: e.saida, saida_almoco: null, volta_almoco: null, escala: true } : null; }
    return jf[fid] ? jf[fid][dow] || null : jor[dow]; };
  return { jf, esc, jorDe, jor, tol: Number(prm.tolerancia ?? 10), trava: prm.trava === '1', inicio: prm.inicio || hojeManaus(), fechado: prm.fechado_ate || null, fecha: Math.max(0, Math.min(28, Number(prm.fecha_dia ?? 26) || 0)), fer: new Set(F.map(f => f.data)), livre: new Set(L.map(x => x.id)), banco: new Set(BH.map(x => x.id)), adm: new Set(AD.map(x => x.id)) };
}
// monta os dias (de..ate) de cada pessoa com batidas, presença e conta
async function pontoDias(DB, de, ate, fids) {
  const b = await pontoBase(DB), hoje = hojeManaus(), lim = ate < hoje ? ate : hoje;
  const filtro = fids ? ` and funcionario_id in (${fids.map(Number).join(',')})` : '';
  const [bats, pres] = await Promise.all([
    all(DB, `select p.id, p.funcionario_id, p.data, p.hora, p.origem, p.obs, p.tipo_manual, p.extra_ok, p.anulado, p.anulado_obs, p.usuario_nome, (select 1 from ponto_foto f where f.ponto_id=p.id) foto from ponto p where p.data between ? and ?${filtro} order by p.hora`, de, ate),
    all(DB, `select funcionario_id, data, status, minutos, obs, auto from presenca where data between ? and ? and status is not null${filtro}`, de, ate)]);
  const porP = new Map(); for (const x of bats) { const k = x.funcionario_id + '|' + x.data; (porP.get(k) || porP.set(k, []).get(k)).push(x); }
  const prP = new Map(pres.map(x => [x.funcionario_id + '|' + x.data, x]));
  return { base: b, hoje, dia: (fid, d) => {
    const bs = porP.get(fid + '|' + d) || [], val = bs.filter(x => !x.anulado), pr = prP.get(fid + '|' + d) || null;
    const antes = d < b.inicio || d > lim;
    const c = antes ? { trabalhado: 0, previsto: 0, saldo: 0, atraso: 0, saiu_cedo: 0, aberto: false, incompleto: false, util: false }
      : calcPonto(val.map(x => minTurno(x.hora, x.data)), b.livre.has(fid) ? null : b.jorDe(fid, dowDe(d), d), pr && pr.status, b.fer.has(d) && !b.esc[fid], b.tol, d === hoje, val.map(x => x.tipo_manual), b.adm.has(fid) || b.banco.has(fid) || val.some(x => x.extra_ok), b.adm.has(fid) && !b.livre.has(fid));
    if (b.livre.has(fid)) c.saldo = 0; // livre: só conta as horas, não tem banco
    const TT = tiposDia(val.map(x => minTurno(x.hora, x.data)), b.livre.has(fid) ? null : b.jorDe(fid, dowDe(d), d), b.livre.has(fid), val.map(x => x.tipo_manual));
    if (b.adm.has(fid) && !b.livre.has(fid) && val.length) { if (!val[0].tipo_manual) TT.tipos[0] = 'Entrada'; const u = val.length - 1; if (u > 0 && !val[u].tipo_manual) TT.tipos[u] = 'Saída'; } // ADM: almoço fixo (14/12)
    let i = 0; const batidas = bs.map(x => ({ id: x.id, hora: hhmm(minManaus(x.hora)), tipo: x.anulado ? 'anulada' : TT.tipos[i++], tipo_manual: x.tipo_manual || null, origem: x.origem, obs: x.obs, extra_ok: !!x.extra_ok, anulado: x.anulado, anulado_obs: x.anulado_obs, foto: !!x.foto, por: x.usuario_nome }));
    return { data: d, dow: dowDe(d), livre: b.livre.has(fid), escala: !!b.esc[fid], feriado: b.fer.has(d), fora_periodo: antes, hoje: d === hoje, batidas, presenca: pr, ...c };
  } };
}
// assiduidade sozinha: dia útil sem batida = falta; chegou tarde / saiu cedo além da tolerância = atraso. Lançamento manual sempre ganha.
async function assidPeloPonto(DB, de, ate, fid) {
  const pessoas = await all(DB, 'select f.id from funcionario f where f.ativo=1 and coalesce(f.ponto_livre,0)=0 and coalesce(f.banco_horas,0)=0 and ' + USA_PONTO + (fid ? ' and f.id=' + Number(fid) : ''));
  if (!pessoas.length || de > ate) return 0;
  const P = await pontoDias(DB, de, ate, pessoas.map(x => x.id)), st = [];
  for (let d = new Date(de + 'T12:00:00Z'); dIso(d) <= ate; d.setUTCDate(d.getUTCDate() + 1)) {
    const ds = dIso(d); if (ds > P.hoje) break; const ehHj = ds === P.hoje; // hoje: só o atraso da chegada (falta e saída cedo só depois que o dia fecha)
    for (const pe of pessoas) {
      const x = P.dia(pe.id, ds); if (x.fora_periodo) continue;
      if (x.presenca && !x.presenca.auto) continue;
      let status = null, min = null, obs = null;
      if (ehHj) { if (x.util && x.atraso > P.base.tol) { const v = x.batidas.filter(b => !b.anulado); status = 'atraso'; min = x.atraso; obs = 'Ponto: chegou ' + v[0].hora; } }
      else if (x.util && !x.batidas.some(b => !b.anulado)) { status = 'falta_injustificada'; obs = 'Ponto: sem batida no dia'; }
      else if (x.util && x.atraso + (x.sem_almoco && x.trabalhado >= x.previsto ? 0 : x.saiu_cedo) > P.base.tol) { const sc = x.sem_almoco && x.trabalhado >= x.previsto ? 0 : x.saiu_cedo; status = 'atraso'; min = x.atraso + sc; // 08/12: sem almoço e cumpriu as horas = não saiu cedo
        const v = x.batidas.filter(b => !b.anulado); obs = 'Ponto: ' + [x.atraso ? 'chegou ' + v[0].hora : '', sc ? 'saiu ' + v[v.length - 1].hora : ''].filter(Boolean).join(', '); }
      if (status) st.push(DB.prepare(`insert into presenca(data, funcionario_id, falta, status, minutos, obs, auto) values(?,?,?,?,?,?,1)
        on conflict(data, funcionario_id) do update set falta=excluded.falta, status=excluded.status, minutos=excluded.minutos, obs=excluded.obs where presenca.auto=1`).bind(ds, pe.id, status.startsWith('falta') ? 1 : 0, status, min, obs));
      else if (x.presenca && x.presenca.auto) st.push(DB.prepare('delete from presenca where data=? and funcionario_id=? and auto=1').bind(ds, pe.id));
    }
  }
  if (st.length) await DB.batch(st);
  return st.length;
}
let ultFechaPonto = 0;
async function fecharPonto(DB) {
  if (Date.now() - ultFechaPonto < 600000) return; ultFechaPonto = Date.now();
  const b = await pontoBase(DB).catch(() => null); if (!b) return;
  if (hojeManaus() >= b.inicio) await assidPeloPonto(DB, hojeManaus(), hojeManaus()).catch(() => 0); // atraso de hoje já aparece no dia
  const ontem = dIso(new Date(Date.parse(hojeManaus() + 'T12:00:00Z') - 864e5));
  let de = b.fechado ? dIso(new Date(Date.parse(b.fechado + 'T12:00:00Z') + 864e5)) : b.inicio;
  if (de < b.inicio) de = b.inicio; if (de > ontem) return;
  const ate = dIso(new Date(Math.min(Date.parse(ontem + 'T12:00:00Z'), Date.parse(de + 'T12:00:00Z') + 13 * 864e5)));
  await assidPeloPonto(DB, de, ate);
  await DB.prepare("insert or replace into ponto_param(k, v) values('fechado_ate', ?)").bind(ate).run();
}
// quem está "dentro" agora (bateu entrada e não bateu saída)
async function pontoDentro(DB) { // devolve [{funcionario_id, n}] com n ímpar = dentro (pelos tipos da batida, não pela quantidade)
  const hoje = hojeManaus(), [rs, b] = await Promise.all([all(DB, "select funcionario_id, hora, tipo_manual from ponto where data=? and anulado=0 order by hora", hoje), pontoBase(DB)]);
  const por = {}, fz = {}; for (const r of rs) { (por[r.funcionario_id] = por[r.funcionario_id] || []).push(minManaus(r.hora)); (fz[r.funcionario_id] = fz[r.funcionario_id] || []).push(r.tipo_manual); }
  return Object.entries(por).map(([id, ms]) => ({ funcionario_id: Number(id), n: tiposDia(ms, b.livre.has(Number(id)) ? null : b.jorDe(Number(id), dowDe(hoje), hoje), b.livre.has(Number(id)), fz[id]).aberto ? 1 : 0 }));
}
// clientes e dados fiscais (v21): criados sozinhos na primeira chamada; alter ignora se já existe
let basePronta = false;
const BASE_DDL = ["create table if not exists cliente (id integer primary key, sensio_id text unique, nome text not null, razao text, doc text, natureza text, ie text, email text, telefone text, endereco text, numero text, complemento text, bairro text, cep text, cidade text, uf text, vendedor text, ativo int not null default 1, criado_em text default (datetime('now')))", "create index if not exists cliente_nome on cliente(nome)", "alter table pedido add column cliente_id int", "alter table item add column ncm text", "alter table item add column origem int", "alter table item add column unidade text", "alter table item add column peso_liquido real", "alter table item add column peso_bruto real", "create table if not exists transferencia (id integer primary key, data text not null, de_id int not null, para_id int not null, documento text, transportadora text, obs text, criado_em text default (datetime('now')), criado_por int, criado_nome text)", "create table if not exists transferencia_item (transferencia_id int not null, item_id int not null, qtd real not null)", "update item set codigo='PROD01001' where codigo='PROD-EXPO-0068'", "update item set codigo='PROD01002' where codigo='PROD-EXPO-0085'", "update item set codigo='PROD01003' where codigo='PROD-EXPO-0088'", "update item set codigo='PROD01004' where codigo='PROD-EXPO-0091'", "update item set codigo='PROD01005' where codigo='PROD-EXPO-0092'", "update item set codigo='PROD01006' where codigo='PROD-EXPO-0093'", "update item set codigo='PROD01007' where codigo='PROD-EXPO-0186'", "update item set codigo='PROD01008' where codigo='PROD-EXPO-0187'", "update item set codigo='PROD01009' where codigo='PROD-EXPO-0188'", "update item set codigo='PROD01010' where codigo='PROD-EXPO-0189'", "update item set codigo='PROD01011' where codigo='PROD-EXPO-0190'", "update item set codigo='PROD01012' where codigo='PROD-EXPO-0191'", "update item set codigo='PROD01013' where codigo='PROD-EXPO-0192'", "update item set codigo='PROD01014' where codigo='PROD-EXPO-0193'", "update item set codigo='PROD01015' where codigo='PROD-EXPO-0194'", "update item set codigo='PROD01016' where codigo='PROD-EXPO-0195'", "update item set codigo='PROD01017' where codigo='PROD-EXPO-0196'", "update item set codigo='PROD01018' where codigo='PROD-EXPO-0197'", "update item set codigo='PROD01019' where codigo='PROD-EXPO-0198'", "update item set codigo='PROD01020' where codigo='PROD-EXPO-0199'", "update item set codigo='PROD01021' where codigo='PROD-EXPO-0200'", "update item set codigo='PROD01022' where codigo='PROD-EXPO-0201'", "update item set ativo=0 where codigo='PROD0068' and not exists (select 1 from estoque_mov m where m.item_id=item.id)", "alter table op_evento add column usuario_nome text", "alter table estoque_mov add column usuario_nome text", "alter table item add column produz int not null default 1", "alter table item add column estoque_min real", "alter table item add column local text", "alter table item add column estoque_max real", "alter table item add column custo real", "create table if not exists migracao (nome text primary key)", "update item set produz=0 where tipo='Produto' and (lower(nome) like '%cloche%' or lower(nome) like 'caixa%' or lower(nome) like 'vaso tulipa p %' or lower(nome) like '% mini %' or lower(nome) like 'mini %' or lower(nome) like 'talher%') and not exists (select 1 from migracao where nome='produz1')", "insert or ignore into migracao values('produz1')", "insert into composicao(item_id, insumo_id, qtd) select e.id, c.insumo_id, c.qtd from item e join item k on k.madeira=e.madeira and k.nome like 'Canopique Vessel G %' and k.nome not like '%Mini%' join composicao c on c.item_id=k.id where e.nome like 'Eixo G %' and not exists (select 1 from composicao x where x.item_id=e.id) and not exists (select 1 from migracao where nome='comp1')", "insert into composicao(item_id, insumo_id, qtd) select e.id, c.insumo_id, c.qtd from item e join item k on k.madeira=e.madeira and k.nome like 'Canopique Vessel M %' and k.nome not like '%Mini%' join composicao c on c.item_id=k.id where e.nome like 'Eixo M %' and not exists (select 1 from composicao x where x.item_id=e.id) and not exists (select 1 from migracao where nome='comp1')", "insert into composicao(item_id, insumo_id, qtd) select e.id, c.insumo_id, c.qtd from item e join item k on k.madeira=e.madeira and k.nome like 'Tigela Patauá %' and k.nome not like '%Mini%' join composicao c on c.item_id=k.id where e.nome like 'Buriti %' and not exists (select 1 from composicao x where x.item_id=e.id) and not exists (select 1 from migracao where nome='comp1')", "insert or ignore into migracao values('comp1')", "alter table pedido add column tipo text not null default 'cliente'", "alter table peca_qualidade add column resultado text", "alter table foto add column envio_id int", "alter table foto add column drive_id text", "create table if not exists orcamento (id integer primary key, numero int not null, cliente_id int, cliente text, data text, validade text, status text not null default 'aberto', desconto real, frete real, prazo_dias int, forma_pagamento text, vendedor text, obs text, pedido_numero text, criado_em text default (datetime('now')), criado_nome text, atualizado_em text)", "create table if not exists orcamento_item (id integer primary key, orcamento_id int not null, item_id int, descricao text not null, qtd real not null, preco real, desconto real)", "create index if not exists orc_item_o on orcamento_item(orcamento_id)", "create table if not exists preco_hist (id integer primary key, item_id int not null, de real, para real, em text default (datetime('now')), usuario_nome text)", "create table if not exists cfg (k text primary key, v text)", "alter table defeito add column componente text", "alter table envio add column token text", "alter table envio add column nfe_sensio_id text", "create unique index if not exists envio_token on envio(token)", "alter table pedido add column etq_token text", "alter table pedido add column etq_volumes int", "alter table pedido add column etq_idioma text", "alter table pedido add column nfe_sensio_id text", "alter table pedido add column nf_sensio text", "create unique index if not exists pedido_etq_token on pedido(etq_token)", "create table if not exists pedido_caixa (pedido_id int not null, caixa int not null, pedido_item_id int not null, qtd real not null)", "create index if not exists pedido_caixa_p on pedido_caixa(pedido_id)", "create table if not exists venda_meta (id integer primary key, tipo text not null, item_id int, familia text, qtd real, valor real, inicio text not null, ate text not null, obs text, ativo int not null default 1, criado_em text default (datetime('now')), criado_nome text)", "create index if not exists foto_envio on foto(envio_id)", "create table if not exists hist_op (codigo int primary key, sensio_id text, item_codigo text, item_nome text, qtd real, status text, estagio text, criado_em text, inicio text, finalizado_em text, obs text, pedido_numero text, retrabalho int, origem text not null default 'sensio')", "create index if not exists hist_op_fim on hist_op(finalizado_em)", "create table if not exists hist_op_etapa (sensio_id text primary key, op_codigo int not null, ordem int, operacao text, status text, inicio text, fim text, duracao_seg real, qtd_produzida real, operadores text, recurso text, origem text not null default 'sensio')", "create index if not exists hist_etapa_op on hist_op_etapa(op_codigo)", "create table if not exists hist_op_evento (sensio_id text primary key, op_codigo int not null, data text, de text, para text, usuario text, origem text not null default 'sensio')", "create index if not exists hist_ev_op on hist_op_evento(op_codigo)", "create table if not exists hist_estoque_mov (sensio_id text primary key, data text not null, item_codigo text, item_nome text, item_tipo text, deposito text, deposito_id int, tipo text, qtd real, documento text, cancelado int, usuario text, origem text not null default 'sensio')", "create index if not exists hist_mov_data on hist_estoque_mov(data)", "create table if not exists hist_venda (sensio_id text primary key, codigo int, tipo_sensio text, tipo text, status text, cliente text, data_venda text, criado_em text, total real, pago int, data_pagamento text, data_faturamento text, origem text not null default 'sensio')", "create index if not exists hist_venda_cod on hist_venda(codigo)", "create table if not exists hist_nfe (sensio_id text primary key, numero text, data text, status text, valor real, cliente text, venda_sensio_id text, venda_codigo int, origem text not null default 'sensio')", "create index if not exists hist_nfe_venda on hist_nfe(venda_codigo)", "alter table pedido add column data_faturamento text", "insert or ignore into estagio(id, nome, ordem) values(14, 'LIXAMENTO', 10.5)", "insert or ignore into operacao_tipo(id, nome, estagio_id, setor_id, espera) values(11, 'Lixamento', 14, 4, 0)", "update roteiro set ordem = ordem + 1000 where not exists (select 1 from migracao where nome='lix1') and not exists (select 1 from roteiro x where x.item_id=roteiro.item_id and x.operacao_tipo_id=11) and ordem >= (select a.ordem from roteiro a where a.item_id=roteiro.item_id and a.operacao_tipo_id=8)", "update roteiro set ordem = ordem - 999 where ordem >= 1000 and not exists (select 1 from migracao where nome='lix1')", "insert into roteiro(item_id, ordem, operacao_tipo_id, tempo_min) select a.item_id, a.ordem - 1, 11, 0 from roteiro a where a.operacao_tipo_id=8 and not exists (select 1 from migracao where nome='lix1') and not exists (select 1 from roteiro x where x.item_id=a.item_id and x.operacao_tipo_id=11)", "update op_operacao set ordem = ordem + 1 where not exists (select 1 from migracao where nome='lix1') and op_id in (select o.id from op o join estagio e on e.id=o.estagio_id where o.status='aberta' and o.tipo='OP' and e.ordem < 10.5) and not exists (select 1 from op_operacao x where x.op_id=op_operacao.op_id and x.operacao_tipo_id=11) and ordem >= (select a.ordem from op_operacao a where a.op_id=op_operacao.op_id and a.operacao_tipo_id=8 and a.status='pendente')", "insert into op_operacao(op_id, ordem, operacao_tipo_id, tempo_unit_min) select a.op_id, a.ordem - 1, 11, 0 from op_operacao a join op o on o.id=a.op_id join estagio e on e.id=o.estagio_id where a.operacao_tipo_id=8 and a.status='pendente' and o.status='aberta' and o.tipo='OP' and e.ordem < 10.5 and not exists (select 1 from migracao where nome='lix1') and not exists (select 1 from op_operacao x where x.op_id=a.op_id and x.operacao_tipo_id=11)", "insert or ignore into migracao values('lix1')", "update op set estagio_id=3 where estagio_id in (1, 2)", "delete from estagio where id in (1, 2)", "delete from op_pausa where not exists (select 1 from migracao where nome='reset1') and op_operacao_id in (select oo.id from op_operacao oo join op o on o.id=oo.op_id where o.status='aberta')", "update op_operacao set status=(case when (select e.ordem from operacao_tipo t join estagio e on e.id=t.estagio_id where t.id=op_operacao.operacao_tipo_id) < (select e2.ordem from op o join estagio e2 on e2.id=o.estagio_id where o.id=op_operacao.op_id) then 'finalizado' else 'pendente' end), sem_registro=(case when (select e.ordem from operacao_tipo t join estagio e on e.id=t.estagio_id where t.id=op_operacao.operacao_tipo_id) < (select e2.ordem from op o join estagio e2 on e2.id=o.estagio_id where o.id=op_operacao.op_id) then 1 else 0 end), funcionario_id=null, inicio=null, fim=null, inicio_atual=null, minutos=0 where not exists (select 1 from migracao where nome='reset1') and op_id in (select id from op where status='aberta')", "insert into op_evento(op_id, texto, usuario_nome) select id, 'Etapas resetadas: registros de quem fez, início, fim e pausas apagados (25/11/2026, pedido do Emanuel)', 'Sistema' from op where status='aberta' and not exists (select 1 from migracao where nome='reset1')", "insert or ignore into migracao values('reset1')", "update op_operacao set sem_registro=2, minutos=tempo_unit_min*(select o.qtd from op o where o.id=op_operacao.op_id) where not exists (select 1 from migracao where nome='oper1') and status='finalizado' and sem_registro=1 and funcionario_id is null and op_id in (select id from op where status='aberta') and operacao_tipo_id in (select id from operacao_tipo where espera=0)", "update op_operacao set sem_registro=0 where not exists (select 1 from migracao where nome='oper1') and status='finalizado' and sem_registro=1 and funcionario_id is null and op_id in (select id from op where status='aberta') and operacao_tipo_id in (select id from operacao_tipo where espera=1)", "insert or ignore into migracao values('oper1')", "update op_operacao set sem_registro=2, minutos=tempo_unit_min*(select o.qtd from op o where o.id=op_operacao.op_id) where not exists (select 1 from migracao where nome='oper2') and status='finalizado' and sem_registro=1 and funcionario_id is null and op_id in (select id from op where status='aberta') and operacao_tipo_id in (select id from operacao_tipo where espera=0)", "update op_operacao set sem_registro=0 where not exists (select 1 from migracao where nome='oper2') and status='finalizado' and sem_registro=1 and funcionario_id is null and op_id in (select id from op where status='aberta') and operacao_tipo_id in (select id from operacao_tipo where espera=1)", "insert or ignore into migracao values('oper2')", "alter table pedido add column prioridade int", "alter table pedido add column coleta text", "alter table pedido add column prazo_combinado text", "alter table pedido add column madeira_prevista text", "alter table pedido add column status_manual text", "alter table pedido add column pedido_origem text", "alter table pedido add column previsao_entrega text", "alter table pedido add column data_entrega text", "alter table pedido add column env_v8 text", "create table if not exists feriado (data text primary key)", "alter table pedido_item add column preco real", "alter table pedido_item add column desconto real", "alter table pedido add column data_venda text", "alter table pedido add column vendedor text", "alter table pedido add column frete real", "alter table pedido add column desconto real", "alter table pedido add column forma_pagamento text", "alter table pedido add column categoria_id int", "alter table pedido add column lancado int", "alter table pedido add column posicao int", "alter table pedido add column prazo_padrao text", "alter table pedido add column prazo_v8 text", "update pedido set prazo_v8='2026-11-23' where numero in ('723','725','726') and not exists (select 1 from migracao where nome='pz1')", "update pedido set prazo_v8='2026-12-09' where numero in ('755','744') and not exists (select 1 from migracao where nome='pz1')", "update pedido set prazo_v8='2026-12-30' where numero='758' and not exists (select 1 from migracao where nome='pz1')", "update pedido set prazo_v8='2026-12-17' where numero='759' and not exists (select 1 from migracao where nome='pz1')", "update pedido set prazo_combinado=null where not exists (select 1 from migracao where nome='pz1')", "insert or ignore into migracao values('pz1')", "insert or ignore into feriado(data) values ('2026-09-07'),('2026-10-12'),('2026-10-24'),('2026-11-02'),('2026-11-20'),('2026-12-25'),('2027-01-01'),('2027-02-08'),('2027-02-09'),('2027-03-26'),('2027-04-21'),('2027-05-27'),('2027-09-05'),('2027-10-24')", "alter table operacao_tipo add column so_clique int default 0", "update operacao_tipo set so_clique=1 where nome='Finalização'", "alter table op_operacao add column revisado int default 0", "create table if not exists envio_manual (id integer primary key autoincrement, pedido_item_id int not null, qtd int not null, data text not null default (datetime('now')))", "update roteiro set tempo_min=(select r2.tempo_min from roteiro r2 where r2.item_id=roteiro.item_id and r2.operacao_tipo_id=8) where operacao_tipo_id=11 and coalesce(tempo_min,0)=0 and exists (select 1 from roteiro r2 where r2.item_id=roteiro.item_id and r2.operacao_tipo_id=8 and r2.tempo_min>0)", "update op_operacao set tempo_unit_min=(select x.tempo_unit_min from op_operacao x where x.op_id=op_operacao.op_id and x.operacao_tipo_id=8 limit 1) where operacao_tipo_id=11 and coalesce(tempo_unit_min,0)=0 and exists (select 1 from op_operacao x where x.op_id=op_operacao.op_id and x.operacao_tipo_id=8 and x.tempo_unit_min>0)", "update roteiro set ordem = ordem + 1000 where not exists (select 1 from migracao where nome='jaci1') and item_id in (select id from item where nome like 'Vaso Jaci%') and operacao_tipo_id in (11, 8, 9) and not exists (select 1 from roteiro x where x.item_id=roteiro.item_id and x.operacao_tipo_id=7)", "update roteiro set ordem = ordem - 999 where ordem >= 1000 and not exists (select 1 from migracao where nome='jaci1')", "insert into roteiro(item_id, ordem, operacao_tipo_id, tempo_min) select a.item_id, a.ordem + 1, 7, 0 from roteiro a where a.operacao_tipo_id=6 and a.item_id in (select id from item where nome like 'Vaso Jaci%') and not exists (select 1 from migracao where nome='jaci1') and not exists (select 1 from roteiro x where x.item_id=a.item_id and x.operacao_tipo_id=7)", "update op_operacao set ordem = ordem + 1000 where not exists (select 1 from migracao where nome='jaci1') and op_id in (select o.id from op o join item i on i.id=o.item_id where o.status='aberta' and o.tipo='OP' and i.nome like 'Vaso Jaci%' and not exists (select 1 from op_operacao x where x.op_id=o.id and x.operacao_tipo_id=7) and exists (select 1 from op_operacao x where x.op_id=o.id and x.operacao_tipo_id=6) and exists (select 1 from op_operacao x where x.op_id=o.id and x.operacao_tipo_id=8 and x.status='pendente')) and operacao_tipo_id in (11, 8, 9)", "update op_operacao set ordem = ordem - 999 where ordem >= 1000 and not exists (select 1 from migracao where nome='jaci1')", "insert into op_operacao(op_id, ordem, operacao_tipo_id, tempo_unit_min) select a.op_id, a.ordem + 1, 7, 0 from op_operacao a where a.operacao_tipo_id=6 and not exists (select 1 from migracao where nome='jaci1') and a.op_id in (select o.id from op o join item i on i.id=o.item_id where o.status='aberta' and o.tipo='OP' and i.nome like 'Vaso Jaci%' and not exists (select 1 from op_operacao x where x.op_id=o.id and x.operacao_tipo_id=7) and exists (select 1 from op_operacao x where x.op_id=o.id and x.operacao_tipo_id=6) and exists (select 1 from op_operacao x where x.op_id=o.id and x.operacao_tipo_id=8 and x.status='pendente'))", "insert or ignore into migracao values('jaci1')", "update op_operacao set ordem = ordem + 1000 where not exists (select 1 from migracao where nome='lix2') and op_id in (select o.id from op o where o.status='aberta' and o.tipo='OP' and not exists (select 1 from op_operacao x where x.op_id=o.id and x.operacao_tipo_id=11) and exists (select 1 from op_operacao x where x.op_id=o.id and x.operacao_tipo_id=8 and x.status='pendente')) and operacao_tipo_id in (8, 9)", "update op_operacao set ordem = ordem - 999 where ordem >= 1000 and not exists (select 1 from migracao where nome='lix2')", "insert into op_operacao(op_id, ordem, operacao_tipo_id, tempo_unit_min) select a.op_id, a.ordem - 1, 11, a.tempo_unit_min from op_operacao a where a.operacao_tipo_id=8 and a.status='pendente' and not exists (select 1 from migracao where nome='lix2') and a.op_id in (select o.id from op o where o.status='aberta' and o.tipo='OP' and not exists (select 1 from op_operacao x where x.op_id=o.id and x.operacao_tipo_id=11) and exists (select 1 from op_operacao x where x.op_id=o.id and x.operacao_tipo_id=8 and x.status='pendente'))", "insert or ignore into migracao values('lix2')", "update roteiro set tempo_min=906 where operacao_tipo_id=7 and coalesce(tempo_min,0)=0 and item_id in (select id from item where nome like 'Vaso Jaci%')", "update op_operacao set tempo_unit_min=906 where operacao_tipo_id=7 and coalesce(tempo_unit_min,0)=0 and status<>'finalizado' and op_id in (select o.id from op o join item i on i.id=o.item_id where i.nome like 'Vaso Jaci%')", "create table if not exists tempo_padrao (padrao text not null, tipo int not null, minutos real not null, primary key(padrao, tipo))", "create table if not exists custo_param (k text primary key, v real)", "insert or ignore into tempo_padrao(padrao, tipo, minutos) values ('Canopique Vessel XG %',1,240.0),('Canopique Vessel XG %',2,48.0),('Canopique Vessel XG %',4,10080),('Canopique Vessel XG %',6,120.0),('Canopique Vessel XG %',7,0),('Canopique Vessel XG %',8,160.0),('Canopique Vessel XG %',11,160.0),('Eixo XG %',1,240.0),('Eixo XG %',2,48.0),('Eixo XG %',4,10080),('Eixo XG %',6,120.0),('Eixo XG %',7,0),('Eixo XG %',8,160.0),('Eixo XG %',11,160.0),('Canopique Vessel G %',1,160.0),('Canopique Vessel G %',2,43.64),('Canopique Vessel G %',4,10080),('Canopique Vessel G %',6,96.0),('Canopique Vessel G %',7,0),('Canopique Vessel G %',8,120.0),('Canopique Vessel G %',11,120.0),('Eixo G %',1,160.0),('Eixo G %',2,43.64),('Eixo G %',4,10080),('Eixo G %',6,96.0),('Eixo G %',7,0),('Eixo G %',8,120.0),('Eixo G %',11,120.0),('Canopique Vessel M %',1,120.0),('Canopique Vessel M %',2,40.0),('Canopique Vessel M %',4,10080),('Canopique Vessel M %',6,80.0),('Canopique Vessel M %',7,0),('Canopique Vessel M %',8,96.0),('Canopique Vessel M %',11,96.0),('Eixo M %',1,120.0),('Eixo M %',2,40.0),('Eixo M %',4,10080),('Eixo M %',6,80.0),('Eixo M %',7,0),('Eixo M %',8,96.0),('Eixo M %',11,96.0),('Vaso Pilão G %',1,0),('Vaso Pilão G %',2,40.0),('Vaso Pilão G %',4,7200),('Vaso Pilão G %',6,120.0),('Vaso Pilão G %',7,0),('Vaso Pilão G %',8,120.0),('Vaso Pilão G %',11,120.0),('Vaso Pilão M %',1,0),('Vaso Pilão M %',2,32.0),('Vaso Pilão M %',4,7200),('Vaso Pilão M %',6,96.0),('Vaso Pilão M %',7,0),('Vaso Pilão M %',8,96.0),('Vaso Pilão M %',11,96.0),('Vaso Tulipa G %',1,0),('Vaso Tulipa G %',2,40.0),('Vaso Tulipa G %',4,7200),('Vaso Tulipa G %',6,120.0),('Vaso Tulipa G %',7,0),('Vaso Tulipa G %',8,120.0),('Vaso Tulipa G %',11,120.0),('Vaso Tulipa M %',1,0),('Vaso Tulipa M %',2,32.0),('Vaso Tulipa M %',4,7200),('Vaso Tulipa M %',6,96.0),('Vaso Tulipa M %',7,0),('Vaso Tulipa M %',8,96.0),('Vaso Tulipa M %',11,96.0),('Vaso Jaci %',1,480.0),('Vaso Jaci %',2,80.0),('Vaso Jaci %',4,10080),('Vaso Jaci %',6,120.0),('Vaso Jaci %',7,480.0),('Vaso Jaci %',8,80.0),('Vaso Jaci %',11,80.0),('Tigela Sussurro XG %',1,0),('Tigela Sussurro XG %',2,48.0),('Tigela Sussurro XG %',4,10080),('Tigela Sussurro XG %',6,120.0),('Tigela Sussurro XG %',7,0),('Tigela Sussurro XG %',8,160.0),('Tigela Sussurro XG %',11,160.0),('Tigela Iracema XG %',1,0),('Tigela Iracema XG %',2,48.0),('Tigela Iracema XG %',4,10080),('Tigela Iracema XG %',6,120.0),('Tigela Iracema XG %',7,0),('Tigela Iracema XG %',8,160.0),('Tigela Iracema XG %',11,160.0),('Tigela Sussurro G %',1,0),('Tigela Sussurro G %',2,43.64),('Tigela Sussurro G %',4,7200),('Tigela Sussurro G %',6,96.0),('Tigela Sussurro G %',7,0),('Tigela Sussurro G %',8,120.0),('Tigela Sussurro G %',11,120.0),('Tigela Iracema G %',1,0),('Tigela Iracema G %',2,43.64),('Tigela Iracema G %',4,7200),('Tigela Iracema G %',6,96.0),('Tigela Iracema G %',7,0),('Tigela Iracema G %',8,120.0),('Tigela Iracema G %',11,120.0),('Tigela Sussurro M %',1,0),('Tigela Sussurro M %',2,40.0),('Tigela Sussurro M %',4,7200),('Tigela Sussurro M %',6,80.0),('Tigela Sussurro M %',7,0),('Tigela Sussurro M %',8,96.0),('Tigela Sussurro M %',11,96.0),('Tigela Iracema M %',1,0),('Tigela Iracema M %',2,40.0),('Tigela Iracema M %',4,7200),('Tigela Iracema M %',6,80.0),('Tigela Iracema M %',7,0),('Tigela Iracema M %',8,96.0),('Tigela Iracema M %',11,96.0),('Tigela Patauá %',1,0),('Tigela Patauá %',2,0),('Tigela Patauá %',4,7200),('Tigela Patauá %',6,48.0),('Tigela Patauá %',7,0),('Tigela Patauá %',8,80.0),('Tigela Patauá %',11,80.0),('Tigela Buriti %',1,0),('Tigela Buriti %',2,0),('Tigela Buriti %',4,7200),('Tigela Buriti %',6,48.0),('Tigela Buriti %',7,0),('Tigela Buriti %',8,80.0),('Tigela Buriti %',11,80.0),('Buriti %',1,0),('Buriti %',2,0),('Buriti %',4,7200),('Buriti %',6,48.0),('Buriti %',7,0),('Buriti %',8,80.0),('Buriti %',11,80.0),('Tigela Floresta %',1,0),('Tigela Floresta %',2,0),('Tigela Floresta %',4,7200),('Tigela Floresta %',6,48.0),('Tigela Floresta %',7,0),('Tigela Floresta %',8,80.0),('Tigela Floresta %',11,80.0),('Tábua Tucupi %',1,60.0),('Tábua Tucupi %',2,0),('Tábua Tucupi %',4,7200),('Tábua Tucupi %',6,0),('Tábua Tucupi %',7,60.0),('Tábua Tucupi %',8,80.0),('Tábua Tucupi %',11,80.0),('Tábua Frondosa %',1,0),('Tábua Frondosa %',2,0),('Tábua Frondosa %',4,7200),('Tábua Frondosa %',6,0),('Tábua Frondosa %',7,96.0),('Tábua Frondosa %',8,80.0),('Tábua Frondosa %',11,80.0),('Bandeja Serenata %',1,0),('Bandeja Serenata %',2,0),('Bandeja Serenata %',4,5760),('Bandeja Serenata %',6,60.0),('Bandeja Serenata %',7,0),('Bandeja Serenata %',8,80.0),('Bandeja Serenata %',11,80.0),('Banco Curió%',1,60.0),('Banco Curió%',2,48.0),('Banco Curió%',4,10080),('Banco Curió%',6,120.0),('Banco Curió%',7,60.0),('Banco Curió%',8,160.0),('Banco Curió%',11,160.0),('Banco Bem-te-vi%',1,60.0),('Banco Bem-te-vi%',2,0),('Banco Bem-te-vi%',4,7200),('Banco Bem-te-vi%',6,120.0),('Banco Bem-te-vi%',7,60.0),('Banco Bem-te-vi%',8,160.0),('Banco Bem-te-vi%',11,160.0),('Banco Juriti%',1,30.0),('Banco Juriti%',2,48.0),('Banco Juriti%',4,10080),('Banco Juriti%',6,120.0),('Banco Juriti%',7,30.0),('Banco Juriti%',8,160.0),('Banco Juriti%',11,160.0),('Banco Carcará%',1,60.0),('Banco Carcará%',2,48.0),('Banco Carcará%',4,10080),('Banco Carcará%',6,120.0),('Banco Carcará%',7,60.0),('Banco Carcará%',8,160.0),('Banco Carcará%',11,160.0),('Banco Tangará%',1,60.0),('Banco Tangará%',2,48.0),('Banco Tangará%',4,10080),('Banco Tangará%',6,120.0),('Banco Tangará%',7,60.0),('Banco Tangará%',8,160.0),('Banco Tangará%',11,160.0),('Colher Selva%',1,60.0),('Colher Selva%',2,0),('Colher Selva%',4,7200),('Colher Selva%',6,0),('Colher Selva%',7,60.0),('Colher Selva%',8,48.0),('Colher Selva%',11,48.0),('Talheres %',1,40.0),('Talheres %',2,0),('Talheres %',4,7200),('Talheres %',6,0),('Talheres %',7,40.0),('Talheres %',8,24.0),('Talheres %',11,24.0),('Pegadores Uacari%',1,40.0),('Pegadores Uacari%',2,0),('Pegadores Uacari%',4,7200),('Pegadores Uacari%',6,0),('Pegadores Uacari%',7,40.0),('Pegadores Uacari%',8,24.0),('Pegadores Uacari%',11,24.0)", "insert or ignore into custo_param(k, v) values ('operacoes_mes',131573.24),('funcionarios',20),('dias',22),('horas_dia',8),('eficiencia',0.8),('bloco_A',203.66),('bloco_B',164.96),('bloco_C',131.97),('bloco_D',130.34),('bloco_E',223.67),('bloco_F',75.08)", "update roteiro set tempo_min = (select tp.minutos from tempo_padrao tp join item i on i.nome like tp.padrao where i.id=roteiro.item_id and tp.tipo=roteiro.operacao_tipo_id limit 1) where not exists (select 1 from migracao where nome='tp1') and exists (select tp.minutos from tempo_padrao tp join item i on i.nome like tp.padrao where i.id=roteiro.item_id and tp.tipo=roteiro.operacao_tipo_id limit 1)", "update op_operacao set tempo_unit_min = (select tp.minutos from tempo_padrao tp join item i on i.nome like tp.padrao where i.id=(select item_id from op where op.id=op_operacao.op_id) and tp.tipo=op_operacao.operacao_tipo_id limit 1) where not exists (select 1 from migracao where nome='tp1') and op_id in (select id from op where status='aberta' and tipo='OP') and exists (select tp.minutos from tempo_padrao tp join item i on i.nome like tp.padrao where i.id=(select item_id from op where op.id=op_operacao.op_id) and tp.tipo=op_operacao.operacao_tipo_id limit 1)", "insert or ignore into migracao values('tp1')", "update op_operacao set status='produzindo', inicio_atual=(select p.inicio from op_pausa p where p.op_operacao_id=op_operacao.id and p.fim is null and p.motivo='Fim do expediente' order by p.id desc limit 1) where not exists (select 1 from migracao where nome='esp1') and status='pausado' and operacao_tipo_id in (select id from operacao_tipo where espera=1) and exists (select 1 from op_pausa p where p.op_operacao_id=op_operacao.id and p.fim is null and p.motivo='Fim do expediente')", "update op_pausa set fim=inicio, obs='desfeita: espera (estufa) não pausa no fim do expediente' where not exists (select 1 from migracao where nome='esp1') and fim is null and motivo='Fim do expediente' and op_operacao_id in (select oo.id from op_operacao oo join operacao_tipo t on t.id=oo.operacao_tipo_id where t.espera=1 and oo.status='produzindo')", "insert or ignore into migracao values('esp1')", "update op_operacao set minutos=0 where not exists (select 1 from migracao where nome='reab1') and status='produzindo' and minutos>=906 and op_id=(select id from op where codigo=2974) and operacao_tipo_id=(select id from operacao_tipo where nome='Torno Fase B')", "insert or ignore into migracao values('reab1')", "update op_operacao set minutos=475.42 where not exists (select 1 from migracao where nome='reab2') and id=845 and minutos between 608 and 609", "insert into op_evento(op_id, texto, usuario_nome) select op_id, 'Tempo do Acabamento corrigido: tirado o tempo estimado de 27/11 que ficou somado quando a etapa foi reaberta (fica só o trabalho real de 01/12 em diante)', 'Sistema' from op_operacao where id=845 and not exists (select 1 from migracao where nome='reab2')", "insert or ignore into migracao values('reab2')", "update operacao_tipo set nome='Controle de qualidade' where id=9 and nome='Finalização' and not exists (select 1 from migracao where nome='cq_nome1')", "insert or ignore into migracao values('cq_nome1')", "insert into estoque_mov(item_id, deposito_id, qtd, motivo, op_id) select item_id, 6, -qtd, 'Zerado em 04/12/2026: controle de defeitos recomeça (registro guardado)', op_id from defeito where situacao='em_defeito' and not exists (select 1 from migracao where nome='def_zera1')", "update defeito set situacao='zerado', resolvido_em=datetime('now'), resolucao_obs='Zerado em 04/12/2026 a pedido do Emanuel: controle de defeitos recomeça (registro guardado)' where situacao='em_defeito' and not exists (select 1 from migracao where nome='def_zera1')", "insert or ignore into migracao values('def_zera1')", "alter table op add column sensio_codigo text", "alter table op add column sensio_etapa text", "alter table op add column sensio_em text", "update op set sensio_codigo=cast(codigo as text) where sensio_codigo is null and tipo='OP' and codigo < 5000", "create table if not exists sensio_sync (id integer primary key autoincrement, data text not null default (datetime('now')), acao text not null, op_codigo int, sensio_codigo text, detalhe text)", "create table if not exists op_tempo_pessoa (id integer primary key autoincrement, op_operacao_id int not null, op_id int, funcionario_id int, minutos real, motivo text, data text default (datetime('now')))", "insert into op_tempo_pessoa(op_operacao_id, op_id, funcionario_id, minutos, motivo) select id, op_id, null, minutos, 'acumulado antes da correção de 08/12 (várias pessoas e dias)' from op_operacao where id in (1428, 1506, 1653) and status<>'finalizado' and minutos>0 and not exists (select 1 from migracao where nome='tempo_fix1')", "insert into op_evento(op_id, texto, usuario_nome) select op_id, 'Tempo corrigido em 08/12: o que foi feito antes (várias pessoas e dias) ficou guardado; o cronômetro mostra só quem está fazendo agora', 'Sistema' from op_operacao where id in (1428, 1506, 1653) and status<>'finalizado' and minutos>0 and not exists (select 1 from migracao where nome='tempo_fix1')", "update op_operacao set minutos=0 where id in (1428, 1506, 1653) and status<>'finalizado' and not exists (select 1 from migracao where nome='tempo_fix1')", "insert or ignore into migracao values('tempo_fix1')", "insert or ignore into setor(nome, producao) values('ADM', 0)", "create table if not exists mp_lote (id integer primary key autoincrement, codigo text unique, data text, nf text, dof text, fornecedor text, obs text, criado_em text default (datetime('now')))", "create table if not exists mp (id integer primary key autoincrement, codigo text unique not null, lote_id int, madeira text, bloco text, item_id int, comp real, larg real, esp real, peso real, qualidade text, status text not null default 'patio', obs text, criado_em text default (datetime('now')))", "create table if not exists mp_uso (id integer primary key autoincrement, mp_id int not null, op_id int not null, data text default (datetime('now')))", "create table if not exists pedido_evento (id integer primary key autoincrement, pedido_id int not null, data text not null default (datetime('now')), texto text not null, usuario_nome text)", "create index if not exists pedido_evento_p on pedido_evento(pedido_id, id)", "create table if not exists peca_separada (id integer primary key autoincrement, item_id int, op_id int, descricao text, qtd real not null default 1, pra text not null default 'A definir', detalhe text, onde text, obs text, criado_em text default (datetime('now')), criado_nome text, atualizado_em text, atualizado_nome text, resolvido_em text, resolvido_nome text, historico text)", "alter table op_operacao add column padrao_auto int", "alter table op_operacao add column padrao_tabela real", "create table if not exists estoque_classe_inv (id integer primary key, item_id int not null, classe text not null, qtd real not null, data text not null, usuario_nome text, obs text)", "update op_operacao set padrao_auto=1 where padrao_auto is null and coalesce(tempo_unit_min,0)<5 and operacao_tipo_id=(select id from operacao_tipo where nome='Retrabalho')", "alter table op add column op_mae_id int", "alter table op add column componente text", "create index if not exists op_mae on op(op_mae_id)", "alter table op_pausa add column codigo text", "alter table defeito add column codigo text", "create table if not exists codigo_senai (codigo text primary key, tipo text not null, nome text not null)", "insert or ignore into codigo_senai(codigo, tipo, nome) values ('P01','parada','Setup/troca de produção'),('P02','parada','Ajuste de ferramenta'),('P03','parada','Troca de inserto'),('P04','parada','Quebra de ferramenta'),('P05','parada','Ajuste dimensional'),('P06','parada','Falta de material'),('P07','parada','Falta de ferramenta'),('P08','parada','Afiar ferramental'),('P09','parada','Falha na estufa'),('P10','parada','Falta de operador'),('P11','parada','Manutenção corretiva'),('P12','parada','Manutenção preventiva'),('P13','parada','Limpeza de máquina'),('P14','parada','Inspeção de qualidade'),('P15','parada','Aguardando orientação técnica'),('P16','parada','Falta de energia'),('P17','parada','Falha pneumática'),('P18','parada','Troca de dispositivo'),('P19','parada','Retrabalho'),('P20','parada','Outros'),('R01','refugo','Diâmetro fora'),('R02','refugo','Comprimento fora'),('R03','refugo','Rugosidade ruim'),('R04','refugo','Rebarba excessiva'),('R05','refugo','Empenamento'),('R06','refugo','Furo fora de posição'),('R07','refugo','Concentricidade/batimento'),('R08','refugo','Rachadura na madeira'),('R09','refugo','Trinca no torneamento'),('R10','refugo','Defeito de lixamento'),('R11','refugo','Defeito de encaixe'),('R12','refugo','Falha de colagem'),('R13','refugo','Instabilidade do banco'),('R14','refugo','Manchas no acabamento'),('R15','refugo','Material errado'),('R16','refugo','Defeito de pintura'),('R17','refugo','Falha de acabamento'),('R18','refugo','Dano na movimentação'),('R19','refugo','Defeito de secagem'),('R20','refugo','Outros')", "create table if not exists componente (letra text primary key, nome text not null)", "insert or ignore into componente(letra, nome) values ('A','Assento'),('E','Esfera'),('P','Pernas'),('B','Base')", "create table if not exists banco_componente (modelo text not null, letra text not null, primary key(modelo, letra))", "insert or ignore into banco_componente(modelo, letra) values ('Banco Curió','A'),('Banco Curió','E'),('Banco Curió','P'),('Banco Carcará','A'),('Banco Carcará','E'),('Banco Carcará','P'),('Banco Tangará','A'),('Banco Tangará','E'),('Banco Tangará','P'),('Banco Bem-te-vi','A'),('Banco Bem-te-vi','P'),('Banco Juriti','A'),('Banco Juriti','B')", "create table if not exists banco_tempo (modelo text not null, letra text not null, etapa text not null, minutos real not null, fonte text not null default 'SENAI 12/2026', primary key(modelo, letra, etapa))", "insert or ignore into banco_tempo(modelo, letra, etapa, minutos) values ('Banco Curió','A','Torno fase A',19),('Banco Curió','E','Torno fase A',23),('Banco Curió','P','Torno fase A',8),('Banco Curió','A','Torno fase B',49),('Banco Curió','E','Torno fase B',50),('Banco Curió','P','Torno fase B',98),('Banco Curió','-','Montagem',112),('Banco Curió','-','Acabamento',150),('Banco Curió','-','Pintura',20),('Banco Curió','-','Acabamento final',56)", "create table if not exists estufa_lote (id integer primary key, linha text not null, entrada_em text not null default (datetime('now')), obs text, criado_nome text)", "create table if not exists estufa_peca (id integer primary key, lote_id int not null, op_id int not null, umidade_ent real, peso_ent real, entrada_em text default (datetime('now')), umidade_sai real, peso_sai real, saida_em text, usuario_nome text)", "create index if not exists estufa_peca_lote on estufa_peca(lote_id)", "create index if not exists estufa_peca_op on estufa_peca(op_id)", "create table if not exists senai_tempo (modelo text not null, madeira text not null, letra text not null, etapa text not null, minutos real not null, primary key(modelo, madeira, letra, etapa))", "insert or ignore into senai_tempo(modelo, madeira, letra, etapa, minutos) values ('Banco Curió','Sucupira Preta','P','Torno fase A',7.97),('Banco Curió','Sucupira Preta','A','Torno fase A',18.72),('Banco Curió','Sucupira Preta','E','Torno fase A',22.53),('Banco Curió','Sucupira Preta','A','Torno fase B',49.19),('Banco Curió','Sucupira Preta','E','Torno fase B',49.63),('Banco Curió','Sucupira Preta','P','Torno fase B',97.99),('Banco Curió','Sucupira Preta','-','Montagem',111.59),('Banco Curió','Sucupira Preta','-','Acabamento',149.79),('Banco Curió','Sucupira Preta','-','Pintura',9.83),('Banco Curió','Sucupira Preta','-','Secagem',9.65),('Banco Curió','Sucupira Preta','-','Acabamento final',56.19),('Banco Curió','Preciosa','P','Torno fase A',11.16),('Banco Curió','Preciosa','A','Torno fase A',26.21),('Banco Curió','Preciosa','E','Torno fase A',31.55),('Banco Curió','Preciosa','A','Torno fase B',68.87),('Banco Curió','Preciosa','E','Torno fase B',69.48),('Banco Curió','Preciosa','P','Torno fase B',137.19),('Banco Curió','Preciosa','-','Montagem',150.64),('Banco Curió','Preciosa','-','Acabamento',209.71),('Banco Curió','Preciosa','-','Pintura',9.83),('Banco Curió','Preciosa','-','Secagem',9.65),('Banco Curió','Preciosa','-','Acabamento final',78.67),('Banco Curió','Muiracatiara','P','Torno fase A',5.58),('Banco Curió','Muiracatiara','A','Torno fase A',13.1),('Banco Curió','Muiracatiara','E','Torno fase A',15.77),('Banco Curió','Muiracatiara','A','Torno fase B',34.43),('Banco Curió','Muiracatiara','E','Torno fase B',34.74),('Banco Curió','Muiracatiara','P','Torno fase B',68.59),('Banco Curió','Muiracatiara','-','Montagem',82.32),('Banco Curió','Muiracatiara','-','Acabamento',104.86),('Banco Curió','Muiracatiara','-','Pintura',9.83),('Banco Curió','Muiracatiara','-','Secagem',9.65),('Banco Curió','Muiracatiara','-','Acabamento final',39.34),('Banco Curió','Muirapiranga','P','Torno fase A',12.28),('Banco Curió','Muirapiranga','A','Torno fase A',28.83),('Banco Curió','Muirapiranga','E','Torno fase A',34.7),('Banco Curió','Muirapiranga','A','Torno fase B',75.76),('Banco Curió','Muirapiranga','E','Torno fase B',76.42),('Banco Curió','Muirapiranga','P','Torno fase B',150.91),('Banco Curió','Muirapiranga','-','Montagem',164.32),('Banco Curió','Muirapiranga','-','Acabamento',230.68),('Banco Curió','Muirapiranga','-','Pintura',9.83),('Banco Curió','Muirapiranga','-','Secagem',9.65),('Banco Curió','Muirapiranga','-','Acabamento final',86.54),('Banco Curió','Piquiá','P','Torno fase A',6.21),('Banco Curió','Piquiá','A','Torno fase A',14.57),('Banco Curió','Piquiá','E','Torno fase A',17.54),('Banco Curió','Piquiá','A','Torno fase B',38.3),('Banco Curió','Piquiá','E','Torno fase B',38.64),('Banco Curió','Piquiá','P','Torno fase B',80.97),('Banco Curió','Piquiá','-','Montagem',90.0),('Banco Curió','Piquiá','-','Acabamento',116.62),('Banco Curió','Piquiá','-','Pintura',9.83),('Banco Curió','Piquiá','-','Secagem',9.65),('Banco Curió','Piquiá','-','Acabamento final',43.75),('Banco Curió','Roxinho','P','Torno fase A',6.9),('Banco Curió','Roxinho','A','Torno fase A',16.19),('Banco Curió','Roxinho','E','Torno fase A',19.49),('Banco Curió','Roxinho','A','Torno fase B',42.56),('Banco Curió','Roxinho','E','Torno fase B',42.93),('Banco Curió','Roxinho','P','Torno fase B',89.97),('Banco Curió','Roxinho','-','Montagem',98.43),('Banco Curió','Roxinho','-','Acabamento',129.59),('Banco Curió','Roxinho','-','Pintura',9.83),('Banco Curió','Roxinho','-','Secagem',9.65),('Banco Curió','Roxinho','-','Acabamento final',48.61),('Banco Bem-te-vi','Muiracatiara','P','Torno fase A',7.63),('Banco Bem-te-vi','Muiracatiara','A','Torno fase A',15.41),('Banco Bem-te-vi','Muiracatiara','A','Torno fase B',35.41),('Banco Bem-te-vi','Muiracatiara','P','Torno fase B',75.38),('Banco Bem-te-vi','Muiracatiara','-','Montagem',66.64),('Banco Bem-te-vi','Muiracatiara','-','Acabamento',70.29),('Banco Bem-te-vi','Muiracatiara','-','Pintura',5.32),('Banco Bem-te-vi','Muiracatiara','-','Secagem',9.65),('Banco Bem-te-vi','Muiracatiara','-','Acabamento final',32.14),('Banco Bem-te-vi','Sucupira Preta','P','Torno fase A',10.17),('Banco Bem-te-vi','Sucupira Preta','A','Torno fase A',20.55),('Banco Bem-te-vi','Sucupira Preta','A','Torno fase B',47.22),('Banco Bem-te-vi','Sucupira Preta','P','Torno fase B',100.5),('Banco Bem-te-vi','Sucupira Preta','-','Montagem',88.84),('Banco Bem-te-vi','Sucupira Preta','-','Acabamento',93.71),('Banco Bem-te-vi','Sucupira Preta','-','Pintura',5.32),('Banco Bem-te-vi','Sucupira Preta','-','Secagem',9.65),('Banco Bem-te-vi','Sucupira Preta','-','Acabamento final',42.85),('Banco Bem-te-vi','Preciosa','P','Torno fase A',13.22),('Banco Bem-te-vi','Preciosa','A','Torno fase A',26.71),('Banco Bem-te-vi','Preciosa','A','Torno fase B',61.38),('Banco Bem-te-vi','Preciosa','P','Torno fase B',130.65),('Banco Bem-te-vi','Preciosa','-','Montagem',115.49),('Banco Bem-te-vi','Preciosa','-','Acabamento',121.83),('Banco Bem-te-vi','Preciosa','-','Pintura',5.32),('Banco Bem-te-vi','Preciosa','-','Secagem',9.65),('Banco Bem-te-vi','Preciosa','-','Acabamento final',55.7),('Banco Bem-te-vi','Muirapiranga','P','Torno fase A',14.41),('Banco Bem-te-vi','Muirapiranga','A','Torno fase A',29.11),('Banco Bem-te-vi','Muirapiranga','A','Torno fase B',66.9),('Banco Bem-te-vi','Muirapiranga','P','Torno fase B',142.4),('Banco Bem-te-vi','Muirapiranga','-','Montagem',125.89),('Banco Bem-te-vi','Muirapiranga','-','Acabamento',132.78),('Banco Bem-te-vi','Muirapiranga','-','Pintura',5.32),('Banco Bem-te-vi','Muirapiranga','-','Secagem',9.65),('Banco Bem-te-vi','Muirapiranga','-','Acabamento final',60.71),('Banco Bem-te-vi','Piquiá','P','Torno fase A',8.37),('Banco Bem-te-vi','Piquiá','A','Torno fase A',16.92),('Banco Bem-te-vi','Piquiá','A','Torno fase B',38.88),('Banco Bem-te-vi','Piquiá','P','Torno fase B',82.76),('Banco Bem-te-vi','Piquiá','-','Montagem',73.18),('Banco Bem-te-vi','Piquiá','-','Acabamento',77.17),('Banco Bem-te-vi','Piquiá','-','Pintura',5.32),('Banco Bem-te-vi','Piquiá','-','Secagem',9.65),('Banco Bem-te-vi','Piquiá','-','Acabamento final',35.29),('Banco Bem-te-vi','Roxinho','P','Torno fase A',9.15),('Banco Bem-te-vi','Roxinho','A','Torno fase A',18.5),('Banco Bem-te-vi','Roxinho','A','Torno fase B',42.51),('Banco Bem-te-vi','Roxinho','P','Torno fase B',90.48),('Banco Bem-te-vi','Roxinho','-','Montagem',79.96),('Banco Bem-te-vi','Roxinho','-','Acabamento',84.37),('Banco Bem-te-vi','Roxinho','-','Pintura',5.32),('Banco Bem-te-vi','Roxinho','-','Secagem',9.65),('Banco Bem-te-vi','Roxinho','-','Acabamento final',38.57),('Banco Juriti','Muiracatiara','A','Torno fase A',12.9),('Banco Juriti','Muiracatiara','B','Torno fase A',17.52),('Banco Juriti','Muiracatiara','A','Torno fase B',35.41),('Banco Juriti','Muiracatiara','B','Torno fase B',34.94),('Banco Juriti','Muiracatiara','-','Montagem',30.49),('Banco Juriti','Muiracatiara','-','Acabamento',106.11),('Banco Juriti','Muiracatiara','-','Pintura',6.53),('Banco Juriti','Muiracatiara','-','Secagem',9.65),('Banco Juriti','Muiracatiara','-','Acabamento final',42.48),('Banco Juriti','Piquiá','A','Torno fase A',14.35),('Banco Juriti','Piquiá','B','Torno fase A',19.5),('Banco Juriti','Piquiá','A','Torno fase B',39.4),('Banco Juriti','Piquiá','B','Torno fase B',38.88),('Banco Juriti','Piquiá','-','Montagem',33.92),('Banco Juriti','Piquiá','-','Acabamento',118.05),('Banco Juriti','Piquiá','-','Pintura',6.53),('Banco Juriti','Piquiá','-','Secagem',9.65),('Banco Juriti','Piquiá','-','Acabamento final',47.26),('Banco Juriti','Roxinho','A','Torno fase A',15.5),('Banco Juriti','Roxinho','B','Torno fase A',21.06),('Banco Juriti','Roxinho','A','Torno fase B',42.55),('Banco Juriti','Roxinho','B','Torno fase B',41.99),('Banco Juriti','Roxinho','-','Montagem',36.63),('Banco Juriti','Roxinho','-','Acabamento',127.5),('Banco Juriti','Roxinho','-','Pintura',6.53),('Banco Juriti','Roxinho','-','Secagem',9.65),('Banco Juriti','Roxinho','-','Acabamento final',51.05),('Banco Juriti','Sucupira Preta','A','Torno fase A',17.18),('Banco Juriti','Sucupira Preta','B','Torno fase A',23.34),('Banco Juriti','Sucupira Preta','A','Torno fase B',47.17),('Banco Juriti','Sucupira Preta','B','Torno fase B',46.55),('Banco Juriti','Sucupira Preta','-','Montagem',40.61),('Banco Juriti','Sucupira Preta','-','Acabamento',141.34),('Banco Juriti','Sucupira Preta','-','Pintura',6.53),('Banco Juriti','Sucupira Preta','-','Secagem',9.65),('Banco Juriti','Sucupira Preta','-','Acabamento final',56.59),('Banco Juriti','Preciosa','A','Torno fase A',20.63),('Banco Juriti','Preciosa','B','Torno fase A',28.04),('Banco Juriti','Preciosa','A','Torno fase B',56.66),('Banco Juriti','Preciosa','B','Torno fase B',55.91),('Banco Juriti','Preciosa','-','Montagem',48.78),('Banco Juriti','Preciosa','-','Acabamento',169.78),('Banco Juriti','Preciosa','-','Pintura',6.53),('Banco Juriti','Preciosa','-','Secagem',9.65),('Banco Juriti','Preciosa','-','Acabamento final',67.97),('Banco Juriti','Muirapiranga','A','Torno fase A',22.93),('Banco Juriti','Muirapiranga','B','Torno fase A',29.91),('Banco Juriti','Muirapiranga','A','Torno fase B',60.44),('Banco Juriti','Muirapiranga','B','Torno fase B',59.64),('Banco Juriti','Muirapiranga','-','Montagem',52.02),('Banco Juriti','Muirapiranga','-','Acabamento',181.11),('Banco Juriti','Muirapiranga','-','Pintura',6.53),('Banco Juriti','Muirapiranga','-','Secagem',9.65),('Banco Juriti','Muirapiranga','-','Acabamento final',72.51),('Banco Carcará','Sucupira Preta','P','Torno fase A',7.63),('Banco Carcará','Sucupira Preta','A','Torno fase A',17.18),('Banco Carcará','Sucupira Preta','E','Torno fase A',22.53),('Banco Carcará','Sucupira Preta','A','Torno fase B',61.32),('Banco Carcará','Sucupira Preta','E','Torno fase B',51.2),('Banco Carcará','Sucupira Preta','P','Torno fase B',97.99),('Banco Carcará','Sucupira Preta','-','Montagem',111.59),('Banco Carcará','Sucupira Preta','-','Acabamento',149.79),('Banco Carcará','Sucupira Preta','-','Pintura',9.83),('Banco Carcará','Sucupira Preta','-','Secagem',9.65),('Banco Carcará','Sucupira Preta','-','Acabamento final',56.3),('Banco Carcará','Preciosa','P','Torno fase A',10.68),('Banco Carcará','Preciosa','A','Torno fase A',26.21),('Banco Carcará','Preciosa','E','Torno fase A',31.55),('Banco Carcará','Preciosa','A','Torno fase B',69.16),('Banco Carcará','Preciosa','E','Torno fase B',69.48),('Banco Carcará','Preciosa','P','Torno fase B',137.19),('Banco Carcará','Preciosa','-','Montagem',147.41),('Banco Carcará','Preciosa','-','Acabamento',209.71),('Banco Carcará','Preciosa','-','Pintura',9.83),('Banco Carcará','Preciosa','-','Secagem',9.65),('Banco Carcará','Preciosa','-','Acabamento final',78.67),('Banco Carcará','Muiracatiara','P','Torno fase A',5.34),('Banco Carcará','Muiracatiara','A','Torno fase A',13.1),('Banco Carcará','Muiracatiara','E','Torno fase A',15.77),('Banco Carcará','Muiracatiara','A','Torno fase B',34.58),('Banco Carcará','Muiracatiara','E','Torno fase B',34.74),('Banco Carcará','Muiracatiara','P','Torno fase B',68.59),('Banco Carcará','Muiracatiara','-','Montagem',84.74),('Banco Carcará','Muiracatiara','-','Acabamento',104.86),('Banco Carcará','Muiracatiara','-','Pintura',9.83),('Banco Carcará','Muiracatiara','-','Secagem',9.65),('Banco Carcará','Muiracatiara','-','Acabamento final',39.34),('Banco Carcará','Muirapiranga','P','Torno fase A',11.75),('Banco Carcará','Muirapiranga','A','Torno fase A',28.83),('Banco Carcará','Muirapiranga','E','Torno fase A',34.7),('Banco Carcará','Muirapiranga','A','Torno fase B',76.08),('Banco Carcará','Muirapiranga','E','Torno fase B',76.42),('Banco Carcará','Muirapiranga','P','Torno fase B',150.91),('Banco Carcará','Muirapiranga','-','Montagem',159.97),('Banco Carcará','Muirapiranga','-','Acabamento',230.68),('Banco Carcará','Muirapiranga','-','Pintura',9.83),('Banco Carcará','Muirapiranga','-','Secagem',9.65),('Banco Carcará','Muirapiranga','-','Acabamento final',86.54),('Banco Carcará','Piquiá','P','Torno fase A',5.94),('Banco Carcará','Piquiá','A','Torno fase A',14.57),('Banco Carcará','Piquiá','E','Torno fase A',17.54),('Banco Carcará','Piquiá','A','Torno fase B',38.46),('Banco Carcará','Piquiá','E','Torno fase B',38.64),('Banco Carcará','Piquiá','P','Torno fase B',80.97),('Banco Carcará','Piquiá','-','Montagem',91.78),('Banco Carcará','Piquiá','-','Acabamento',116.62),('Banco Carcará','Piquiá','-','Pintura',9.83),('Banco Carcará','Piquiá','-','Secagem',9.65),('Banco Carcará','Piquiá','-','Acabamento final',43.75),('Banco Carcará','Roxinho','P','Torno fase A',6.6),('Banco Carcará','Roxinho','A','Torno fase A',16.19),('Banco Carcará','Roxinho','E','Torno fase A',19.49),('Banco Carcará','Roxinho','A','Torno fase B',42.74),('Banco Carcará','Roxinho','E','Torno fase B',42.93),('Banco Carcará','Roxinho','P','Torno fase B',89.97),('Banco Carcará','Roxinho','-','Montagem',99.52),('Banco Carcará','Roxinho','-','Acabamento',129.59),('Banco Carcará','Roxinho','-','Pintura',9.83),('Banco Carcará','Roxinho','-','Secagem',9.65),('Banco Carcará','Roxinho','-','Acabamento final',48.61)", "insert or ignore into operacao_tipo(id, nome, estagio_id, setor_id, espera, so_clique) values (12,'Pintura',11,4,0,0),(13,'Acabamento final',11,4,0,0)", ...PONTO_DDL];
// financeiro: tabelas criadas sozinhas na primeira chamada (schema_v18.sql + v19)
let finPronto = false;
const FIN_DDL = ["create table if not exists fin_conta (id integer primary key, nome text not null unique, tipo text, saldo_inicial real not null default 0, ativo int not null default 1)", "create table if not exists fin_categoria (id integer primary key, nome text not null, tipo text not null, grupo_dre text, plano text, ativo int not null default 1, unique(nome, tipo))", "create table if not exists fin_centro (id integer primary key, nome text not null unique, ativo int not null default 1)", "create table if not exists fin_lancamento ( id integer primary key, tipo text not null, descricao text not null, obs text, pessoa text, conta_id int, conta_destino_id int, categoria_id int, centro_id int, metodo text, valor real not null, pago real not null default 0, vencimento text not null, competencia text, quitacao text, parcela text, nf text, pedido_id int, status text not null default 'aberto', origem text not null default 'manual', sensio_id text unique, criado_em text default (datetime('now')), criado_por int)", "create index if not exists fin_l_venc on fin_lancamento(vencimento)", "create index if not exists fin_l_quit on fin_lancamento(quitacao)", "create index if not exists fin_l_comp on fin_lancamento(competencia)", "create index if not exists fin_l_status on fin_lancamento(status)", "create table if not exists fin_cobranca (id integer primary key, pessoa text not null, lancamento_id int, tipo text not null, texto text, promessa_data text, criado_em text default (datetime('now')), criado_por int, criado_nome text)", "create index if not exists fin_cob_pessoa on fin_cobranca(pessoa)", "create table if not exists fin_anexo (id integer primary key, lancamento_id int not null, nome text, tipo text not null, dados text not null, criado_em text default (datetime('now')), criado_por int, criado_nome text)", "create index if not exists fin_anexo_l on fin_anexo(lancamento_id)", "create table if not exists fin_extrato (id integer primary key, conta_id int not null, fitid text not null, data text not null, valor real not null, descricao text, lancamento_id int, status text not null default 'pendente', criado_em text default (datetime('now')), unique(conta_id, fitid))"];
// colunas novas (v20): roda uma por uma e ignora se já existe
const FIN_ALTER = ["alter table fin_lancamento add column aprovado int not null default 1", "alter table fin_conta add column extrato_saldo real", "alter table fin_conta add column extrato_data text"];
// metas por funcionário: grupo da etapa e chave da peça (família + tamanho)
const GRUPOS_META = [['TA', 'Torno Fase A'], ['TB', 'Torno Fase B'], ['AC', 'Acabamento'], ['MA', 'Marcenaria A'], ['MB', 'Marcenaria B']];
const NOME_GRUPO = Object.fromEntries(GRUPOS_META);
const CHAVES_META = ['canopique xg', 'canopique g', 'canopique m', 'pilao g', 'pilao m', 'tulipa g', 'tulipa m', 'sussurro xg', 'sussurro g', 'sussurro m', 'iracema xg', 'iracema g', 'iracema m', 'pataua', 'floresta', 'tucupi', 'frondosa', 'serenata', 'jaci', 'curio', 'bem-te-vi', 'juriti', 'carcara', 'tangara'];
const semAcento = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
// histórico do Sensio (somente leitura; tabelas hist_* nunca entram no saldo)
const DEP_SENSIO = { 'P.A.': 1, 'Showroom OMAMA': 3, 'Pátio': 11, 'Defeito': 6 };
const manaus = s => s ? `datetime(${s},'-4 hours')` : null;
const HIST_COLS = {
  op: ['codigo', 'sensio_id', 'item_codigo', 'item_nome', 'qtd', 'status', 'estagio', 'criado_em', 'inicio', 'finalizado_em', 'obs', 'pedido_numero', 'retrabalho'],
  etapa: ['sensio_id', 'op_codigo', 'ordem', 'operacao', 'status', 'inicio', 'fim', 'duracao_seg', 'qtd_produzida', 'operadores', 'recurso'],
  evento: ['sensio_id', 'op_codigo', 'data', 'de', 'para', 'usuario'],
  mov: ['sensio_id', 'data', 'item_codigo', 'item_nome', 'item_tipo', 'deposito', 'deposito_id', 'tipo', 'qtd', 'documento', 'cancelado', 'usuario'],
  venda: ['sensio_id', 'codigo', 'tipo_sensio', 'tipo', 'status', 'cliente', 'data_venda', 'criado_em', 'total', 'pago', 'data_pagamento'],
  nfe: ['sensio_id', 'numero', 'data', 'status', 'valor', 'cliente', 'venda_sensio_id', 'venda_codigo'],
};
const HIST_TAB = { op: 'hist_op', etapa: 'hist_op_etapa', evento: 'hist_op_evento', mov: 'hist_estoque_mov', venda: 'hist_venda', nfe: 'hist_nfe' };
const TIPOS_PEDIDO = ['cliente', 'troca', 'reposicao', 'devolucao', 'outros', 'showroom', 'brinde', 'consignado'];
const pedEv = (DB, pedido_id, texto) => DB.prepare('insert into pedido_evento(pedido_id, texto) values(?,?)').bind(pedido_id, String(texto).slice(0, 500));
const CAMPO_PED = { cliente: 'Cliente', data_venda: 'Data da venda', tipo: 'Tipo', prioridade: 'Prioridade', vendedor: 'Vendedor', pedido_origem: 'Pedido de origem', data_pagamento: 'Pagamento', coleta: 'Coleta', prazo_combinado: 'Prazo combinado', obs: 'Observação', frete: 'Frete', desconto: 'Desconto', forma_pagamento: 'Forma de pagamento', madeira_prevista: 'Madeira prevista', status_manual: 'Status', previsao_entrega: 'Previsão de entrega', data_entrega: 'Data de entrega', categoria_id: 'Categoria', cliente_id: null };
const vPed = (k, v) => v == null || v === '' ? '—' : /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? String(v).split('-').reverse().join('/') : String(v);
const nzPed = v => v == null || v === '' || v === 0 || v === '0' ? '' : String(v);
const difPed = (antes, novo) => Object.keys(novo).filter(k => CAMPO_PED[k] && nzPed(antes[k]) !== nzPed(novo[k])).map(k => k === 'obs' ? 'Observação alterada' : `${CAMPO_PED[k]}: ${vPed(k, antes[k])} → ${vPed(k, novo[k])}`);
const tipoPedido = s => { const t = semAcento(s); return TIPOS_PEDIDO.find(x => x !== 'cliente' && t.includes(x.slice(0, 6))) || 'cliente'; };
const grupoMeta = tipo => ({ 'torno fase a': 'TA', 'torno fase b': 'TB', 'acabamento': 'AC', 'lixamento': 'AC', 'finalizacao': 'AC', 'marcenaria a': 'MA', 'marcenaria b': 'MB' })[semAcento(tipo)] || null;
function chaveMeta(nome) {
  const w = semAcento(nome).split(/\s+/).map(x => ({ eixo: 'canopique', buriti: 'pataua' })[x] || x); // Eixo = Canopique, Buriti = Patauá (decisão do Emanuel 24/11)
  const fam = ['canopique', 'pilao', 'tulipa', 'sussurro', 'iracema', 'pataua', 'floresta', 'tucupi', 'frondosa', 'serenata', 'jaci', 'curio', 'bem-te-vi', 'juriti', 'carcara', 'tangara'].find(f => w.includes(f));
  if (!fam) return null;
  if (['canopique', 'pilao', 'tulipa', 'sussurro', 'iracema'].includes(fam)) { const t = w.slice(w.indexOf(fam) + 1).find(x => ['xg', 'g', 'm'].includes(x)); return t ? fam + ' ' + t : null; }
  return fam;
}
const nomeChave = c => c.replace('pilao', 'Pilão').replace('pataua', 'Patauá').replace('curio', 'Curió').replace('carcara', 'Carcará').replace('tangara', 'Tangará').replace(/(^|\s)([a-z])/g, (m, a, b) => a + b.toUpperCase()).replace(' Xg', ' XG');
const ESTAGIO_INICIAL = 3, ESTAGIO_FINAL = 12, DEP_PA = 1, DEP_PA_SP = 3, DEP_PATIO = 11, DEP_DEFEITO = 6, DEP_INSUMOS = 2;

const all = async (DB, sql, ...b) => (await DB.prepare(sql).bind(...b).all()).results;
const one = async (DB, sql, ...b) => await DB.prepare(sql).bind(...b).first();
const evento = (DB, op_id, texto) => DB.prepare('insert into op_evento(op_id, texto) values(?,?)').bind(op_id, texto);

// 10/12/2026: tempo padrão do RT = média do tempo medido nos RTs já feitos da mesma família de peça (1ª palavra do nome: Banco, Vaso, Tigela…).
// Só vale com 3+ medições; recalcula sozinho a cada RT finalizado. RT com tempo digitado na criação (padrao_auto=0) fica com o digitado.
let rtPadraoFeito = false;
// 10/12/2026: padrão "ao vivo" das OPs. Por modelo de peça (nome sem a madeira) + etapa: com 5+ medições reais nos últimos 60 dias,
// o padrão das etapas ainda não feitas vira a mediana medida; com menos, fica o da tabela (guardado em padrao_tabela).
// Etapa finalizada fica com o padrão que tinha quando terminou (o passado não muda). Roda no máximo a cada 10 min.
let ultPadraoVivo = 0;
async function padraoVivo(DB) {
  try {
    const modelo = (n, m) => { n = String(n || ''); const k = m ? n.indexOf(' ' + m) : -1; return (k > 0 ? n.slice(0, k) : n.replace(/\s+-\s+.*$/, '')).trim().toLowerCase(); };
    const med = v => { v = [...v].sort((a, b) => a - b); const h = v.length >> 1; return v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2; };
    const L = await all(DB, `select i.nome, i.madeira, oo.operacao_tipo_id t, oo.minutos / o.qtd m from op_operacao oo join op o on o.id=oo.op_id join item i on i.id=o.item_id
      join operacao_tipo ot on ot.id=oo.operacao_tipo_id where o.tipo='OP' and ot.espera=0 and oo.status='finalizado' and oo.sem_registro=0 and oo.minutos>=5 and o.qtd>0
      and oo.fim >= datetime('now','-60 days')`);
    const g = {}; L.forEach(x => { const k = modelo(x.nome, x.madeira) + '|' + x.t; (g[k] = g[k] || []).push(x.m); });
    const rows = await all(DB, `select oo.id, oo.operacao_tipo_id t, oo.tempo_unit_min tu, oo.padrao_tabela pt, i.nome, i.madeira from op_operacao oo join op o on o.id=oo.op_id
      join item i on i.id=o.item_id join operacao_tipo ot on ot.id=oo.operacao_tipo_id where o.tipo='OP' and o.status='aberta' and ot.espera=0 and oo.status<>'finalizado'`);
    const st = [];
    for (const r of rows) { const v = g[modelo(r.nome, r.madeira) + '|' + r.t], tab = r.pt ?? r.tu ?? 0;
      const novo = v && v.length >= 5 ? Math.round(med(v) * 10) / 10 : tab;
      if (r.pt == null || Math.abs((r.tu || 0) - novo) > 0.05) st.push(DB.prepare('update op_operacao set padrao_tabela=?, tempo_unit_min=? where id=?').bind(tab, novo, r.id)); }
    for (let i = 0; i < st.length; i += 100) await DB.batch(st.slice(i, i + 100));
  } catch (e) { console.log('padraoVivo', e && e.message); }
}
// ---------- Iris (16/12/2026): assistente do Cerne. Responde perguntas com os dados ao vivo (as mesmas ferramentas do conector MCP),
// só leitura, curto e direto. IA da Cloudflare (Workers AI, binding AI), sem chave de API. Cada pessoa só usa as ferramentas das telas que pode ver.
// 18/12/2026: scanner do CQ — a IA olha as fotos da peça (tiradas do vídeo de ~20 s) e sugere a classe; quem escaneia confirma ou troca.
// Cada confirmação fica em qual_scan (sugerida × final) pra medir o acerto e, mais pra frente, servir de exemplo/treino.
const SCAN_MODELO = '@cf/meta/llama-4-scout-17b-16e-instruct';
// 21/12/2026: modelos de visão da NVIDIA (build.nvidia.com, endpoint grátis), pra comparar com os da Cloudflare na "Conversar com a câmera".
// A chave fica no segredo NVIDIA_API_KEY do worker (quem cola é o Emanuel). Sem a chave, segue com a IA da Cloudflare.
const NV_MODELOS = { 'nv-super': 'nvidia/nemotron-3.5-super-vl-120b-a12b', 'nv-omni': 'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', 'nv-step': 'stepfun-ai/step-5-preview' };
async function iaNvidia(env, modelo, messages, max_tokens) {
  if (!env.NVIDIA_API_KEY) throw new Error('falta a chave NVIDIA_API_KEY no worker');
  const resp = await fetch('https://integrate.api.nvidia.com/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + env.NVIDIA_API_KEY, Accept: 'application/json' },
    body: JSON.stringify({ model: modelo, messages, max_tokens, temperature: 0.3, stream: false, chat_template_kwargs: { enable_thinking: false } }) });
  const t = await resp.text();
  if (!resp.ok) throw new Error('NVIDIA ' + resp.status + ': ' + t.slice(0, 200));
  let j; try { j = JSON.parse(t); } catch (_) { throw new Error('NVIDIA: resposta inválida'); }
  const m = j.choices && j.choices[0] && j.choices[0].message;
  return String(m && m.content || '').replace(/<think>[\s\S]*?<\/think>/g, '').trim();
}
const SCAN_REGRA = `Classes do controle de qualidade da OMAMA (peças de madeira maciça amazônica feitas no torno: bancos, vasos, tigelas, bandejas):
A = perfeita, pronta-entrega: sem rachadura, sem remendo/massa, sem mancha; é só embalar e enviar.
B = vende, mas tem detalhe: rachadura reparada ou massa pequena, mancha pouco visível, um detalhe ou outro.
C = meio-termo: boa demais pra ser D e ruim demais pra ser B; defeito que se vê, mas a peça ainda serve.
D = não dá pra vender: muito rachada, muitos remendos, manchas muito desiguais.
Veio da madeira, nó pequeno firme e variação natural de cor NÃO são defeito.`;
// 18/12/2026: foto de referência de cada modelo (foto oficial do site omamadesign.com), pra IA conferir se a peça escaneada é o modelo certo
const MODELOS_REF = ['bem-te-vi', 'carcará', 'curió', 'juriti', 'tangará', 'serenata', 'buriti', 'canopique', 'eixo', 'selva', 'uacari', 'copaíba', 'harmonia', 'floresta', 'iracema', 'patauá', 'sussurro', 'fortaleza', 'frondosa', 'tucupi', 'jaci', 'pilão', 'tulipa'];
const modeloDe = nome => { const n = String(nome || '').toLowerCase(); return MODELOS_REF.find(k => n.includes(k)) || null; };
async function refModelo(DB, item) {
  const k = modeloDe(item); if (!k) return null;
  await DB.prepare("create table if not exists modelo_ref (chave text primary key, url text, titulo text, dados text, atualizado_em text default (datetime('now')))").run();
  const r = await one(DB, 'select * from modelo_ref where chave=?', k); if (!r) return null;
  if (r.dados) return r.dados;
  try { const resp = await fetch(r.url); if (!resp.ok) return null; const b = new Uint8Array(await resp.arrayBuffer()); let bin = ''; for (let i = 0; i < b.length; i += 32768) bin += String.fromCharCode.apply(null, b.subarray(i, i + 32768)); const d = 'data:image/jpeg;base64,' + btoa(bin); if (d.length < 1500000) await DB.prepare('update modelo_ref set dados=? where chave=?').bind(d, k).run(); return d; } catch (_) { return null; }
}
// 18/12/2026: exemplos de cada classe que o Emanuel mandou (fotos reais de peças OMAMA já classificadas); vão junto no scan pra IA comparar
const EXEMPLO_DDL = "create table if not exists classe_exemplo (id integer primary key, classe text not null, dados text not null, obs text, ativo int not null default 1, criado_em text default (datetime('now')))";
async function exemplosClasse(DB, porClasse) {
  await DB.prepare(EXEMPLO_DDL).run();
  const l = await all(DB, 'select id, classe, dados, obs from classe_exemplo where ativo=1 order by random()');
  const out = []; for (const c of ['A', 'B', 'C', 'D']) out.push(...l.filter(x => x.classe === c).slice(0, porClasse));
  return out;
}
// 18/12/2026: 1º passo separado, sem os exemplos de classe (com eles a IA copiava o exemplo B até pra um pote de vidro):
// só confere se as fotos mostram mesmo uma peça de madeira do modelo. Se não der pra confirmar, não sugere classe.
async function scanConfere(env, fotos, item, ref) {
  const imgs = fotos.slice(0, 4);
  const txt0 = `Estas ${imgs.length} fotos mostram o mesmo objeto. Diga com honestidade o que é e de que material é feito o objeto principal (madeira, vidro, plástico, metal, cerâmica, tecido...). Não suponha nada: se for vidro transparente, pote, tampa colorida, plástico, embalagem, mão vazia, tela ou parede, diga isso. Responda só um JSON, sem texto antes: {"o_que_e":"descrição curta em português","material":"madeira|vidro|plastico|metal|ceramica|outro"}`;
  const content = [{ type: 'text', text: txt0 }, ...imgs.map(u => ({ type: 'image_url', image_url: { url: u } }))];
  const r = await env.AI.run(SCAN_MODELO, { messages: [{ role: 'user', content }], max_tokens: 200, temperature: 0 });
  const resp = r && r.response !== undefined ? r.response : r;
  const txt = typeof resp === 'string' ? resp : JSON.stringify(resp);
  let j = null; try { j = resp && typeof resp === 'object' && resp.material ? resp : JSON.parse((txt.match(/\{[\s\S]*\}/) || ['{}'])[0]); } catch (_) { j = null; }
  const ok = !!j && String(j.material || '').toLowerCase().startsWith('madeira');
  return { ok, o_que_e: j && j.o_que_e ? String(j.o_que_e).slice(0, 200) : null, bruto: txt.slice(0, 400) };
}
async function scanQualidade(env, fotos, item) {
  const ref = await refModelo(env.DB, item).catch(() => null);
  const conf = await scanConfere(env, fotos, item, ref);
  if (!conf.ok) return { classe: null, motivo: 'Não reconheci a peça nas fotos' + (conf.o_que_e ? ': ' + conf.o_que_e : '') + '. Escaneie de novo, mostrando a peça.', confianca: null, bruto: 'confere: ' + conf.bruto };
  // 18/12/2026: exemplos de classe fora do prompt por enquanto — a IA copiava o motivo do exemplo B ("rachadura fina") pra qualquer peça. Ficam guardados pra treino.
  const ex = [];
  const imgs = fotos.slice(0, Math.max(3, 8 - (ref ? 1 : 0) - ex.length));
  const content = [{ type: 'text', text: `${SCAN_REGRA}\n\nPeça: ${item}. ${ref ? `A PRIMEIRA imagem é a foto de referência oficial do modelo (só pra comparar o formato; ela NÃO é a peça escaneada e a madeira pode ser outra). As outras ${imgs.length} são a peça escaneada, de vários lados.` : `São ${imgs.length} fotos da MESMA peça, de vários lados.`}${ex.length ? ` Depois ${ref ? 'da referência' : 'disso'} e ANTES da peça escaneada vêm ${ex.length} foto(s) de EXEMPLO de outras peças OMAMA já classificadas, nesta ordem: ${ex.map((e, i) => `exemplo ${i + 1} = classe ${e.classe}${e.obs ? ' (' + e.obs + ')' : ''}`).join('; ')}. Use os exemplos só pra calibrar o nível de defeito de cada classe.` : ''} Primeiro confira se as fotos mostram MESMO uma peça de madeira desse tipo (${item}); se for outra coisa (pote, embalagem, plástico, pessoa, tela, caixa) ou não der pra ver a peça, responda {"e_peca":false,"motivo":"o que aparece na foto"}. Se o formato da peça escaneada for claramente outro modelo${ref ? ' (diferente da referência)' : ''}, responda {"e_peca":false,"motivo":"parece outro modelo: ..."}. Se for a peça, procure rachaduras, remendos/massa, manchas e falhas de acabamento. Responda só um JSON, sem mais nada: {"e_peca":true,"classe":"A|B|C|D","motivo":"o que você viu, curto, em português","confianca":0-100}` }, ...(ref ? [ref] : []).concat(ex.map(e => e.dados), imgs).map(u => ({ type: 'image_url', image_url: { url: u } }))];
  const r = await env.AI.run(SCAN_MODELO, { messages: [{ role: 'user', content }], max_tokens: 300, temperature: 0.1 });
  const resp = r && r.response !== undefined ? r.response : r;
  const txt = typeof resp === 'string' ? resp : JSON.stringify(resp);
  let j = null; try { j = resp && typeof resp === 'object' && resp.classe ? resp : JSON.parse((txt.match(/\{[\s\S]*\}/) || ['{}'])[0]); } catch (_) { j = null; }
  if (j && (j.e_peca === false || j.e_peca === 'false')) return { classe: null, motivo: 'Não reconheci a peça nas fotos' + (j.motivo ? ': ' + String(j.motivo).slice(0, 200) : '') + '. Escaneie de novo, mostrando a peça.', confianca: null, bruto: txt.slice(0, 600) };
  const c = j && String(j.classe || '').trim().toUpperCase().slice(0, 1);
  return { classe: ['A', 'B', 'C', 'D'].includes(c) ? c : null, motivo: j && j.motivo ? String(j.motivo).slice(0, 300) : null, confianca: j && Number(j.confianca) || null, bruto: txt.slice(0, 600) };
}
const IRIS_MODELO = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const IRIS_LIMITE_DIA = 80; // perguntas por dia (a cota grátis da Cloudflare é por dia)
const IRIS_PERM = { pedidos_abertos: ['com', 'ped', 'exp'], pedido: ['com', 'ped', 'exp'], fila_pedidos: ['com', 'ped'], estoque_pra_venda: ['com', 'ped', 'exp', 'estoque'], fotos_pedido: ['ped', 'exp'],
  ponto_dia: ['pontoadm'], faltas_semana: ['assid', 'pontoadm'], custo_producao: ['rel'], eficiencia: ['efic', 'rel'], producao_periodo: ['rel', 'efic'], apontamentos_estranhos: ['_admin'],
  historico_sensio_resumo: ['_admin'], estoque: ['estoque'], movimentacoes_estoque: ['estoque'], buscar_itens: ['itens', 'estoque'], item_detalhe: ['itens', 'estoque'], defeitos: ['defeitos', 'qual'],
  qualidade_cq: ['qual'], hoje: ['painel', 'com', 'ped', 'exp'], pcp_sugestao: ['pcp', 'ops'], producao_semana: ['sem', 'rel'] };
// resultado grande demais: fica só com as linhas que citam palavras da pergunta (ex.: "curió", "sucupira"), depois corta
const IRIS_STOP = new Set(['quantos', 'quantas', 'quais', 'qual', 'estao', 'esta', 'temos', 'agora', 'sobre', 'para', 'pelo', 'pela', 'cerne', 'onde', 'quem', 'como', 'tinha', 'existe']);
function irisEnxuga(txt, pergunta, max) {
  if (txt.length <= max) return txt;
  try { let j = JSON.parse(txt); const pal = semAcento(pergunta).split(/[^a-z0-9]+/).filter(x => x.length >= 4 && !IRIS_STOP.has(x));
    const filtra = a => { if (!pal.length) return a; const f = a.filter(x => { const s = semAcento(JSON.stringify(x)); return pal.filter(w => s.includes(w)).length >= Math.min(2, pal.length); }); return f.length ? f : a; };
    if (Array.isArray(j)) j = filtra(j); else if (j && typeof j === 'object') for (const k of Object.keys(j)) if (Array.isArray(j[k]) && JSON.stringify(j[k]).length > max / 3) j[k] = filtra(j[k]);
    const t = JSON.stringify(j); return t.length > max ? t.slice(0, max) + ' …(cortado)' : t;
  } catch (e) { return txt.slice(0, max) + ' …(cortado)'; }
}
async function iris(req, env, usuario, body) {
  if (!env.AI) return { erro: 'A Iris ainda não está ligada (falta a IA da Cloudflare no Worker).' };
  const DB = env.DB, hoje = hojeManaus();
  await DB.prepare('create table if not exists iris_log (id integer primary key, data text default (datetime(\'now\')), usuario text, pergunta text, resposta text, ferramentas text)').run();
  const n = await one(DB, "select count(*) n from iris_log where date(data, '-4 hours')=?", hoje);
  if (n && n.n >= IRIS_LIMITE_DIA) return { erro: `Hoje já foram ${n.n} perguntas, o limite do dia. Amanhã eu volto.` };
  const pode = f => usuario.admin || !IRIS_PERM[f] || IRIS_PERM[f].some(t => usuario.permissoes.includes(t));
  const FS = [{ name: 'hoje', description: 'Resumo do dia (o mais completo pra pedidos atrasados): pedidos atrasados (número, cliente, peças faltando, prazo), vencendo em 7 dias, prontos pra enviar, OPs esperando Controle de qualidade, OPs paradas há mais de 3 dias, quem está produzindo agora, finalizadas hoje.', inputSchema: { type: 'object', properties: {} }, path: () => '/api/hoje' }, ...FERRAMENTAS].filter(f => pode(f.name));
  const dia = new Date(hoje + 'T12:00:00Z').toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'UTC' });
  const sys = `Você é a Iris, assistente do Cerne, o sistema de produção da OMAMA (fábrica de móveis e peças de madeira em Manaus). Hoje é ${dia} (${hoje}). Quem pergunta: ${usuario.nome}.
Regras:
- Responda em português do Brasil, informal, CURTO e DIRETO: no máximo 5 linhas ou uma lista curta. Comece pela resposta, sem rodeio e sem repetir a pergunta.
- Use as ferramentas pra buscar os dados. Nunca invente número, nome ou data: se a ferramenta não trouxer, diga que não achou.
- Você só consulta: não cria, não muda e não apaga nada. Se pedirem pra mudar algo, diga em qual tela do Cerne se faz.
- Quando listar pedidos, mostre número, cliente e o essencial (dias de atraso ou prazo). Liste TODOS os que atendem, sem pular nenhum.
- Datas no formato dd/mm. OP de retrabalho (RT) tem código 100000+n e se fala "RT n". "BF" = Bruta Flor (peças que não são banco). P.A. = estoque de produto acabado.`;
  const hist = (Array.isArray(body.historico) ? body.historico : []).slice(-6).filter(m => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string').map(m => ({ role: m.role, content: m.content.slice(0, 1500) }));
  const pergunta = String(body.pergunta || '').trim().slice(0, 800);
  if (!pergunta) return { erro: 'Escreve a pergunta.' };
  // 1º passo: a IA escolhe quais consultas fazer (até 3); 2º: responde com os dados na mão (sem o protocolo de tool calling, que o modelo não segue bem)
  const lista = FS.map(f => `- ${f.name}(${Object.keys((f.inputSchema && f.inputSchema.properties) || {}).join(', ')}): ${f.description.slice(0, 220)}`).join('\n');
  const plano = await env.AI.run(IRIS_MODELO, { messages: [{ role: 'system', content: `Você escolhe quais consultas do Cerne fazer pra responder a pergunta. Hoje é ${hoje}. Consultas disponíveis:\n${lista}\n
Dicas: pedidos atrasados, vencendo, prontos pra enviar, quem está produzindo, OPs paradas → hoje. Prazos e situação de pedido → fila_pedidos ou pedidos_abertos (um pedido específico → pedido com numero). Peça pronta/estoque pra vender → estoque_pra_venda. Onde está cada peça/OP → mapa_fabrica ou ops_abertas. Uma OP → op_detalhe. Quem trabalhou/produziu → producao_periodo ou eficiencia. Faltas → faltas_semana. Ponto de um dia → ponto_dia. Defeitos → defeitos. Resumo geral → resumo_fabrica.
Responda SÓ com JSON: {"consultas":[{"nome":"...","args":{...}}]} (no máximo 3; lista vazia se não precisar de dado).` }, ...hist, { role: 'user', content: pergunta }], max_tokens: 300, temperature: 0 });
  let consultas = [];
  const raw = plano && plano.response !== undefined ? plano.response : plano;
  try { const j = raw && typeof raw === 'object' ? raw : (t => JSON.parse(t.slice(t.indexOf('{'), t.lastIndexOf('}') + 1)))(String(raw || '')); consultas = Array.isArray(j.consultas) ? j.consultas.slice(0, 3) : []; } catch (e) { consultas = []; }
  const usadas = [], dados = [];
  for (const c of consultas) {
    const f = FS.find(x => x.name === c.nome); if (!f) continue;
    const args = c.args && typeof c.args === 'object' ? c.args : {};
    const rr = await app.fetch(new Request('https://interno' + f.path(args), { headers: { 'X-Codigo': env.CODIGO } }), env).catch(() => null);
    const txt = rr ? await rr.text() : 'erro ao consultar'; usadas.push(f.name);
    dados.push(`### ${f.name} ${JSON.stringify(args)}\n${irisEnxuga(txt, pergunta, 9000)}`);
  }
  const r = await env.AI.run(IRIS_MODELO, { messages: [{ role: 'system', content: sys }, ...hist, { role: 'user', content: `${pergunta}\n\n---\nDados do Cerne agora (use só isto; se não tiver a resposta aqui, diga que não achou):\n${dados.join('\n\n') || '(nenhuma consulta feita)'}` }], max_tokens: 600, temperature: 0.2 });
  let resposta = String((r && r.response) || '').trim();
  if (!resposta) resposta = 'Não consegui responder agora. Tenta perguntar de outro jeito.';
  await DB.prepare('insert into iris_log(usuario, pergunta, resposta, ferramentas) values(?,?,?,?)').bind(usuario.nome, pergunta, resposta, usadas.join(',')).run();
  return { resposta, ferramentas: usadas, ...(body.debug && usuario.admin ? { plano: raw } : {}) };
}
// 15/12/2026: base do custo (parâmetros, custo da hora da planilha ou do gasto real de Operações do último mês fechado, custo da madeira por peça).
// Custo do bloco: o do cadastro do Sensio (item.custo, atualizado todo dia por blocosSensio); sem custo lá, o parâmetro bloco_A…F.
async function custoBase(DB, de) {
  const P = Object.fromEntries((await all(DB, 'select k, v from custo_param')).map(x => [x.k, x.v]));
  const horasMes = (P.funcionarios || 0) * (P.dias || 0) * (P.horas_dia || 0) * (P.eficiencia || 0), horaPlan = horasMes ? (P.operacoes_mes || 0) / horasMes : 0;
  const fimMes = (y, m) => new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  let [y, m] = String(de || hojeManaus()).split('-').map(Number);
  if (fimMes(y, m) >= hojeManaus()) { m--; if (!m) { m = 12; y--; } }
  const mesRef = [`${y}-${String(m).padStart(2, '0')}-01`, fimMes(y, m)];
  const r = await one(DB, `select round(coalesce(sum(l.valor),0),2) v from fin_lancamento l where l.tipo='P' and l.status<>'cancelado' and l.centro_id=1
    and coalesce(l.categoria_id,0) not in (9, 31, 8, 14) and coalesce(l.quitacao, l.vencimento) between ? and ?`, mesRef[0], mesRef[1]).catch(() => ({ v: 0 }));
  const opReal = (r && r.v) || 0, horaReal = horasMes ? opReal / horasMes : 0, usaReal = Number(P.hora_real) === 1 && horaReal > 0;
  const comps = await all(DB, 'select c.item_id, c.qtd, i.nome, i.custo from composicao c join item i on i.id=c.insumo_id').catch(() => all(DB, 'select c.item_id, c.qtd, i.nome from composicao c join item i on i.id=c.insumo_id'));
  const custoBloco = c => { if (Number(c.custo) > 0) return Number(c.custo); const k = /^Bloco ([A-F])/.exec(c.nome || ''); return k ? (P['bloco_' + k[1]] || 0) : 0; };
  const CP = {}; comps.forEach(c => (CP[c.item_id] = CP[c.item_id] || []).push(c));
  const madeiraUn = id => (CP[id] || []).reduce((s, c) => s + c.qtd * custoBloco(c), 0);
  return { P, horasMes, horaPlan, horaReal, opReal, mesRef, usaReal, hora: usaReal ? horaReal : horaPlan, madeiraUn };
}
// confiança do apontamento por semana: % de etapas medidas (com início e fim) e % fechadas em lote (3+ iguais no mesmo minuto); pelo menos 6 semanas
async function apontQualidade(DB, de, ate) {
  const a = Date.parse(ate + 'T12:00:00Z'), ini = new Date(Math.min(Date.parse(de + 'T12:00:00Z'), a - 41 * 864e5)); ini.setUTCDate(ini.getUTCDate() - ((ini.getUTCDay() + 6) % 7));
  const d0 = ini.toISOString().slice(0, 10) + ' 04:00:00', d1 = new Date(a + 864e5).toISOString().slice(0, 10) + ' 04:00:00';
  const g = await all(DB, `select date(date(oo.fim,'-4 hours'), '-' || ((cast(strftime('%w', date(oo.fim,'-4 hours')) as int) + 6) % 7) || ' days') sem, t.nome etapa,
      strftime('%Y-%m-%d %H:%M', datetime(oo.fim, '-4 hours')) mi, count(*) n, sum(case when coalesce(oo.sem_registro,0)=0 and oo.minutos>=1 then 1 else 0 end) med
    from op_operacao oo join op o on o.id=oo.op_id join operacao_tipo t on t.id=oo.operacao_tipo_id
    where oo.status='finalizado' and t.espera=0 and coalesce(t.so_clique,0)=0 and o.tipo<>'TESTE' and oo.fim >= ? and oo.fim < ? group by sem, t.id, mi`, d0, d1).catch(() => []);
  const S = {}, lotes = [];
  g.forEach(x => { const r = S[x.sem] = S[x.sem] || { semana: x.sem, etapas: 0, medidas: 0, em_lote: 0 }; r.etapas += x.n; r.medidas += x.med;
    if (x.n >= 3) { r.em_lote += x.n; const dia = x.mi.slice(0, 10); if (dia >= de && dia <= ate) lotes.push({ quando: x.mi, etapa: x.etapa, n: x.n }); } });
  return { semanas: Object.values(S).sort((p, q) => p.semana.localeCompare(q.semana)).map(r => ({ ...r, pct_medido: r.etapas ? Math.round(r.medidas / r.etapas * 100) : null, pct_lote: r.etapas ? Math.round(r.em_lote / r.etapas * 100) : 0 })),
    lotes: lotes.sort((p, q) => q.n - p.n || q.quando.localeCompare(p.quando)).slice(0, 40) };
}
// custo dos blocos (BLC…) pelo cadastro de itens do Sensio, 1 vez por dia (ou na hora, forcar)
async function blocosSensio(DB, env, forcar) {
  if (!env.SENSIO_API_KEY) return 0;
  await DB.prepare('create table if not exists sync_param (k text primary key, v text)').run();
  const hoje = hojeManaus(), u = await one(DB, "select v from sync_param where k='blocos_custo_dia'");
  if (!forcar && u && u.v === hoje) return 0;
  const j = await sensioApi(env, 'items?type=' + encodeURIComponent('Matéria-prima'));
  const L = (((j && j.response) || {}).items || []).filter(x => /^BLC\d+$/.test(x.code || '') && x.status !== 'removed' && Number(x.cost) > 0);
  const st = L.map(x => DB.prepare('update item set custo=? where codigo=?').bind(Math.round(Number(x.cost) * 100) / 100, x.code));
  st.push(DB.prepare("insert or replace into sync_param(k, v) values('blocos_custo_dia', ?)").bind(hoje));
  await DB.batch(st);
  return L.length;
}
async function rtPadrao(DB) {
  try {
    const tipo = await one(DB, "select id from operacao_tipo where nome='Retrabalho'"); if (!tipo) return;
    const fam = n => String(n || '').trim().split(/\s+/)[0].toLowerCase(), g = {};
    const L = await all(DB, `select i.nome, oo.minutos / o.qtd m from op_operacao oo join op o on o.id=oo.op_id join item i on i.id=o.item_id
      where oo.operacao_tipo_id=? and oo.status='finalizado' and oo.sem_registro=0 and oo.minutos>=5 and o.qtd>0`, tipo.id);
    L.forEach(x => (g[fam(x.nome)] = g[fam(x.nome)] || []).push(x.m));
    const rows = await all(DB, `select oo.id, i.nome, oo.tempo_unit_min t from op_operacao oo join op o on o.id=oo.op_id join item i on i.id=o.item_id
      where oo.operacao_tipo_id=? and oo.padrao_auto=1`, tipo.id);
    const st = [];
    for (const r of rows) { const v = g[fam(r.nome)], novo = v && v.length >= 3 ? Math.round(v.reduce((a, b) => a + b, 0) / v.length * 10) / 10 : 0;
      if (Math.abs((r.t || 0) - novo) > 0.05) st.push(DB.prepare('update op_operacao set tempo_unit_min=? where id=?').bind(novo, r.id)); }
    if (st.length) await DB.batch(st);
  } catch (e) { console.log('rtPadrao', e && e.message); }
}
async function recalcularOp(DB, op_id) {
  const op = await one(DB, 'select * from op where id=?', op_id);
  if (!op || op.status !== 'aberta') return;
  const prox = await one(DB, `select t.estagio_id from op_operacao oo join operacao_tipo t on t.id=oo.operacao_tipo_id
    where oo.op_id=? and oo.status<>'finalizado' order by oo.ordem limit 1`, op_id);
  if (prox) {
    if (prox.estagio_id !== op.estagio_id) {
      const e = await one(DB, 'select nome from estagio where id=?', prox.estagio_id);
      await DB.batch([DB.prepare('update op set estagio_id=? where id=?').bind(prox.estagio_id, op_id), evento(DB, op_id, 'Estágio: ' + e.nome)]);
    }
    return;
  }
  if (op.tipo === 'TESTE') { await DB.batch([DB.prepare("update op set status='finalizada', estagio_id=?, finalizado_em=? where id=?").bind(ESTAGIO_FINAL, agora(), op_id), evento(DB, op_id, 'OP de TESTE finalizada (não entra no P.A.)')]); return; }
  if (op.tipo === 'CP') { // 23/12/2026: sub-OP de componente do banco (processo 2027). Não entra no P.A.: o estoque é só da OP mãe
    await DB.batch([DB.prepare("update op set status='finalizada', estagio_id=?, finalizado_em=? where id=?").bind(ESTAGIO_FINAL, agora(), op_id),
      evento(DB, op_id, 'Componente ' + (op.componente || '') + ' pronto: vai pra montagem da OP mãe')]);
    if (op.op_mae_id) { const r = await one(DB, "select count(*) n from op where op_mae_id=? and status='aberta'", op.op_mae_id);
      if (r && !r.n) await evento(DB, op.op_mae_id, 'Todos os componentes prontos: montagem liberada').run(); }
    return;
  }
  if (op.tipo === 'RT') {
    const nome = 'RT ' + (op.codigo - RT_BASE);
    const st = [DB.prepare("update op set status='finalizada', estagio_id=?, finalizado_em=? where id=?").bind(ESTAGIO_FINAL, agora(), op_id)];
    const d = op.defeito_id ? await one(DB, 'select * from defeito where id=?', op.defeito_id) : null;
    if (d && d.situacao === 'retrabalho') {
      st.push(DB.prepare("update defeito set situacao='recuperado', resolvido_em=?, resolucao_obs=? where id=?").bind(agora(), 'Recuperada pelo ' + nome, d.id),
        DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo, op_id) values(?,?,?,?,?)').bind(d.item_id, DEP_DEFEITO, -d.qtd, 'Recuperada pelo ' + nome, op_id),
        DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo, op_id) values(?,?,?,?,?)').bind(d.item_id, DEP_PA, d.qtd, 'Recuperada pelo ' + nome, op_id),
        evento(DB, op_id, nome + ' finalizado: peça saiu do Defeito e entrou no P.A. Manaus'));
    } else st.push(evento(DB, op_id, nome + ' finalizado'));
    await DB.batch(st);
    await rtPadrao(DB);
    return;
  }
  // todas as operações finalizadas: finaliza a OP e dá entrada no P.A. (os blocos já saíram na criação da OP)
  const st = [
    DB.prepare("update op set status='finalizada', estagio_id=?, finalizado_em=? where id=?").bind(ESTAGIO_FINAL, agora(), op_id),
    DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo, op_id) values(?,?,?,?,?)').bind(op.item_id, DEP_PA, op.qtd, 'Entrada da OP ' + op.codigo, op_id),
    evento(DB, op_id, 'OP finalizada: entrada no P.A.'),
  ];
  await DB.batch(st);
}

async function opsAbertas(DB, where = "op.status='aberta'", ...b) {
  return all(DB, `select op.id, op.codigo, op.qtd, op.estagio_id, op.previsao_inicio, op.previsao_fim, op.pedido, op.status, op.origem, op.tipo, op.motivo, op.defeito_id,
      i.id item_id, i.codigo item_codigo, i.nome item_nome, op.pedido_item_id, pd.numero pedido_numero, pd.cliente pedido_cliente, pd.prioridade, pd.posicao,
      (select t.nome || '|' || oo.status || '|' || coalesce(f.nome,'') from op_operacao oo join operacao_tipo t on t.id=oo.operacao_tipo_id
         left join funcionario f on f.id=oo.funcionario_id where oo.op_id=op.id and oo.status<>'finalizado' order by oo.ordem limit 1) atual
    from op join item i on i.id=op.item_id left join pedido_item pi on pi.id=op.pedido_item_id left join pedido pd on pd.id=pi.pedido_id where ${where} order by op.previsao_fim is null, op.previsao_fim, op.codigo`, ...b);
}

// ---------- usuários: login e senha (senha guardada só como hash PBKDF2), sessão por token
const MAX_USUARIOS = 10; // além do administrador
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const sha256 = async s => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
async function hashSenha(senha, salt) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(senha), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: new TextEncoder().encode(salt), iterations: 100000 }, k, 256));
}
// limite de usuários: conta todos os ativos menos o administrador principal (o primeiro criado)
const USADOS = 'select count(*) n from usuario where ativo=1 and id != (select min(id) from usuario where admin=1)';
const loginOk = l => /^[a-z0-9._-]{3,30}$/.test(l);
// permissões: quais telas o usuário usa. Leitura é livre (as telas compartilham dados); gravar e ver dados de pessoas pede a tela.
const TELAS = ['painel', 'fila', 'ops', 'ped', 'exp', 'pcp', 'estoque', 'ent', 'inv', 'defeitos', 'itens', 'func', 'assid', 'rel', 'efic', 'qual', 'sem', 'fin', 'com', 'ponto', 'pontoadm'];
const PERM = [
  [/^\/api\/mp/, null, ['estoque', 'ent']],
  [/^\/api\/hoje/, null, ['painel', 'fila', 'ops', 'com', 'ped', 'exp']],
  [/^\/api\/ponto\/fora/, null, ['ponto', 'fila', 'assid', 'ops']], [/^\/api\/ponto\/(bater|quadro|rostos|voz$)/, null, ['ponto']], [/^\/api\/ponto/, null, ['pontoadm']], // ponto só pra quem foi liberado (01/12)
  [/^\/api\/presenca/, null, ['assid', 'sem']], [/^\/api\/relatorio/, null, ['rel', 'sem']], [/^\/api\/eficiencia/, null, ['efic', 'rel', 'painel']], [/^\/api\/metas/, 'POST', ['efic']], [/^\/api\/semana/, null, ['sem']], [/^\/api\/painel/, null, ['painel', 'sem']], [/^\/api\/mapa/, null, ['painel', 'ops', 'fila', 'sem']],
  [/^\/api\/operacoes\/\d+\/(tempo|revisado)$/, 'POST', ['ops']], [/^\/api\/apontamentos-estranhos/, null, ['admin']], [/^\/api\/drive\/url/, null, ['admin']], [/^\/api\/orcamentos/, null, ['ped', 'com']], [/^\/api\/separadas/, 'POST', ['com', 'ped', 'exp', 'ops', 'estoque']], [/^\/api\/projecao/, null, ['ped', 'com', 'fin']], [/^\/api\/plano-vendas/, 'POST', ['ped', 'com']], [/^\/api\/plano-vendas/, null, ['ped', 'com', 'fin', 'pcp', 'painel']], [/^\/api\/precos/, 'POST', ['ped']], [/^\/api\/precos/, null, ['ped', 'com']], [/^\/api\/custos\/param/, 'POST', ['admin']], [/^\/api\/custos/, null, ['rel', 'sem', 'painel']], [/^\/api\/operacoes\//, 'POST', ['fila', 'ops']], [/^\/api\/ops/, 'POST', ['ops', 'ped', 'pcp']],
  [/^\/api\/pedidos\/[^/]+\/envio/, 'POST', ['exp']], [/^\/api\/pedido-itens\/\d+\/exp/, 'POST', ['exp']], [/^\/api\/pedido-itens\/\d+\/etapa/, 'POST', ['exp', 'com', 'ped']], [/^\/api\/pedidos/, 'POST', ['ped', 'com']], [/^\/api\/clientes/, 'POST', ['ped', 'fin']], [/^\/api\/itens\/\d+\/fiscal/, 'POST', ['itens']],
  [/^\/api\/pcp/, 'POST', ['pcp']], [/^\/api\/estoque\/mov/, 'POST', ['estoque']], [/^\/api\/estoque\/classes/, 'POST', ['estoque']], [/^\/api\/estoque\/transferir/, 'POST', ['estoque', 'exp']], [/^\/api\/insumos/, 'POST', ['estoque']], [/^\/api\/entradas/, 'POST', ['ent']], [/^\/api\/inventarios/, 'POST', ['inv']],
  [/^\/api\/defeitos/, 'POST', ['defeitos', 'ops']], [/^\/api\/rt/, 'POST', ['ops', 'defeitos']], [/^\/api\/qualidade/, 'POST', ['qual']], [/^\/api\/itens/, 'POST', ['itens']], [/^\/api\/funcionarios/, 'POST', ['func']], [/^\/api\/fotos/, 'POST', ['ops', 'defeitos', 'qual', 'ped', 'exp']],
  [/^\/api\/sync\//, 'POST', ['admin']], [/^\/api\/comercial\/(importar|mover)/, 'POST', ['admin']], [/^\/api\/comercial\/fila/, 'POST', ['com']], [/^\/api\/comercial\/estoque/, null, ['com', 'ped']], [/^\/api\/comercial$/, 'GET', ['com', 'ped', 'exp', 'sem']], [/^\/api\/comercial/, null, ['com', 'ped']], [/^\/api\/fin\//, null, ['fin']],
];
// grava quem lançou: todo insert em op_evento / estoque_mov ganha usuario_nome do login da requisição
const comQuem = (db, u) => { const nome = u.nome || u.login || 'Sistema';
  return new Proxy(db, { get(t, k) {
    if (k === 'prepare') return sql => { const x = /^insert into (op_evento|estoque_mov|pedido_evento)\(([^)]*)\) values\(([^)]*)\)$/.exec(sql); if (!x) return t.prepare(sql);
      const s2 = `insert into ${x[1]}(${x[2]}, usuario_nome) values(${x[3]}, ?)`; return { bind: (...a) => t.prepare(s2).bind(...a, nome) }; };
    const v = t[k]; return typeof v === 'function' ? v.bind(t) : v; } }); };
const lePerm = s => { try { const a = JSON.parse(s || '[]'); return Array.isArray(a) ? a.filter(t => TELAS.includes(t)) : []; } catch (e) { return []; } };
async function novaSessao(DB, u) {
  const tok = crypto.randomUUID() + crypto.randomUUID();
  await DB.prepare("insert into sessao(token_hash, usuario_id, expira_em) values(?,?,datetime('now','+30 days'))").bind(await sha256(tok), u.id).run();
  return { token: tok, usuario: { id: u.id, login: u.login, nome: u.nome, admin: u.admin } };
}
const usuarioDoToken = async (DB, tok) => one(DB, `select u.id, u.login, u.nome, u.admin, u.permissoes from sessao s join usuario u on u.id=s.usuario_id
  where s.token_hash=? and s.expira_em > datetime('now') and u.ativo=1`, await sha256(tok));
async function rotasAbertas(req, env, p) {
  const DB = env.DB;
  if (p === '/api/auth/estado') return json(req, { tem_usuarios: !!(await one(DB, 'select id from usuario limit 1')) });
  const b = await req.json().catch(() => ({}));
  if (p === '/api/auth/primeiro') {
    if (await one(DB, 'select id from usuario limit 1')) return json(req, { erro: 'O administrador já foi criado' }, 400);
    if (String(b.codigo || '') !== env.CODIGO) return json(req, { erro: 'Código do sistema errado' }, 400);
    const login = String(b.login || '').trim().toLowerCase();
    if (!loginOk(login)) return json(req, { erro: 'Usuário: de 3 a 30 letras minúsculas, números, ponto ou traço (sem espaço)' }, 400);
    if (String(b.senha || '').length < 6) return json(req, { erro: 'A senha precisa de pelo menos 6 caracteres' }, 400);
    const salt = crypto.randomUUID();
    await DB.prepare('insert into usuario(login, nome, senha_hash, salt, admin) values(?,?,?,?,1)').bind(login, String(b.nome || '').trim() || login, await hashSenha(String(b.senha), salt), salt).run();
    return json(req, await novaSessao(DB, await one(DB, 'select * from usuario where login=?', login)));
  }
  // /api/auth/login
  const u = await one(DB, 'select * from usuario where login=? and ativo=1', String(b.login || '').trim().toLowerCase());
  if (!u || await hashSenha(String(b.senha || ''), u.salt) !== u.senha_hash) {
    await new Promise(r => setTimeout(r, 800));
    return json(req, { erro: 'Usuário ou senha errados' }, 400);
  }
  return json(req, await novaSessao(DB, u));
}

// ---------- conector do Claude (MCP, HTTP simples) — endereço /mcp/<CODIGO>
const FERRAMENTAS = [
  { name: 'resumo_fabrica', description: 'Resumo ao vivo da fábrica OMAMA: OPs abertas e atrasadas, peças por estágio, produção de hoje e da semana, pedidos vencendo em 7 dias, defeitos e faltas.', inputSchema: { type: 'object', properties: {} }, path: () => '/api/painel' },
  { name: 'pedidos_abertos', description: 'Lista os pedidos em aberto com prazo, status, tipo (cliente, troca, reposicao, showroom, brinde, consignado; prazo e lead time só valem para cliente) e quantas peças têm OP, estão conferidas, embaladas e enviadas.', inputSchema: { type: 'object', properties: {} }, path: () => '/api/pedidos' },
  { name: 'pedido', description: 'Detalhe de um pedido OMAMA pelo número: peças, OPs ligadas (estágio), conferidas/embaladas/enviadas, envios, tipo, data de pagamento e de faturamento. historico_sensio = a venda no Sensio (tipo, status, cliente, data da venda, total, pago, data_pagamento, data_faturamento, NFs e saídas de estoque); pedidos antigos que só existem no Sensio também são encontrados.', inputSchema: { type: 'object', properties: { numero: { type: 'string' } }, required: ['numero'] }, path: a => '/api/pedidos/' + encodeURIComponent(a.numero) },
  { name: 'ops_abertas', description: 'Lista as OPs abertas com item, quantidade, estágio, previsão de entrega, pedido e operação atual.', inputSchema: { type: 'object', properties: {} }, path: () => '/api/ops' },
  { name: 'estoque', description: 'Saldo de estoque de um depósito. deposito_id: 1 = P.A. Manaus (produto acabado na fábrica), 3 = P.A. São Paulo, 11 = Pátio (blocos de madeira), 6 = Defeito, 2 = Insumos.', inputSchema: { type: 'object', properties: { deposito_id: { type: 'number' } }, required: ['deposito_id'] }, path: a => '/api/estoque?deposito_id=' + Number(a.deposito_id) },
  { name: 'producao_periodo', description: 'Produção e eficiência por pessoa num período (datas AAAA-MM-DD).', inputSchema: { type: 'object', properties: { de: { type: 'string' }, ate: { type: 'string' } }, required: ['de', 'ate'] }, path: a => `/api/relatorio?de=${a.de}&ate=${a.ate}` },
  { name: 'defeitos', description: 'Peças que estão no estoque de defeito agora (item, quantidade, motivo, OP, setor).', inputSchema: { type: 'object', properties: {} }, path: () => '/api/defeitos' },
  { name: 'ponto_dia', description: 'Relógio de ponto de um dia (AAAA-MM-DD): batidas de cada pessoa, horas trabalhadas, atraso, saldo do dia.', inputSchema: { type: 'object', properties: { data: { type: 'string' } } }, path: a => `/api/ponto/dia${a.data ? '?data=' + a.data : ''}` },
  { name: 'faltas_semana', description: 'Faltas, atestados, atrasos e folgas lançados num período (datas AAAA-MM-DD).', inputSchema: { type: 'object', properties: { de: { type: 'string' }, ate: { type: 'string' } }, required: ['de', 'ate'] }, path: a => `/api/presenca?de=${a.de}&ate=${a.ate}` },
  { name: 'historico_sensio_resumo', description: 'Conferência do histórico importado do Sensio: totais por tabela e, semana a semana (segunda a domingo, horário de Manaus), OPs finalizadas e entradas no P.A. vindas de OP.', inputSchema: { type: 'object', properties: {} }, path: () => '/api/hist/resumo' },
  { name: 'pcp_sugestao', description: 'Sugestão do PCP: peças de pedidos que ainda precisam de OP, quantas dá para fazer com o bloco do Pátio e quanta madeira falta.', inputSchema: { type: 'object', properties: {} }, path: () => '/api/pcp/sugestao' },
  { name: 'producao_semana', description: 'Produção da semana (datas AAAA-MM-DD): OPs finalizadas (código, qtd, peça, pedido, tipo_pedido), OPs criadas, envios de pedidos (envio_id, data, pedido, cliente, tipo_pedido, transportadora, peças, fotos = nº de fotos do envio/coleta, tem_foto 0/1), entradas de madeira e inventários fechados. historico_sensio = o mesmo período no Sensio (OPs finalizadas, faturamento por NF autorizada e entradas no P.A. vindas de OP), só para o que não existe no sistema novo. tipo_pedido: cliente, troca, reposicao, showroom, brinde ou consignado.', inputSchema: { type: 'object', properties: { de: { type: 'string' }, ate: { type: 'string' } }, required: ['de', 'ate'] }, path: a => `/api/semana?de=${encodeURIComponent(a.de || '')}&ate=${encodeURIComponent(a.ate || '')}` },
  { name: 'qualidade_cq', description: 'Controle de qualidade por OP finalizada nos últimos N dias (padrão 60, máx 365): peça, pedido, nº de peças, quantas classificadas, as classes em ordem (ex.: "AAB") e pecas_cq = cada peça com numero, classe A/B/C/D, resultado (aprovada, reprovada, retrabalho ou null se não informado), obs e data_cq (UTC).', inputSchema: { type: 'object', properties: { dias: { type: 'number' } } }, path: a => `/api/qualidade?dias=${Number(a.dias) || 60}` },
  { name: 'fotos_pedido', description: 'Lista das fotos de um pedido (das OPs, das peças do pedido e dos envios/coletas, estas com codigo = ENVIO): id, nome do arquivo, data, código e nome da peça, OP. Só a lista, sem a imagem.', inputSchema: { type: 'object', properties: { pedido: { type: 'string' } }, required: ['pedido'] }, path: a => `/api/fotos?pedido=${encodeURIComponent(a.pedido || '')}` },
  { name: 'movimentacoes_estoque', description: 'Movimentações de estoque (data UTC e data_manaus, peça, depósito, quantidade, motivo, OP e quem lançou), da mais nova pra mais antiga. Filtros opcionais: de e ate (AAAA-MM-DD, dia de Manaus) e deposito_id (1 = P.A. Manaus, 3 = P.A. São Paulo, 11 = Pátio, 6 = Defeito, 2 = Insumos). Sem nenhum filtro traz só as 100 últimas do sistema; com filtro, até 20.000, juntando o sistema (origem = sistema) e o histórico do Sensio desde 24/02/2025 (origem = sensio; não entra no saldo; cancelado = 1 quando foi cancelada no Sensio). Depósitos do Sensio sem id (Provisório, Retrabalho, Brinde, Consignado, Análise, Modelo, Teste) filtram por deposito_nome. origem = sistema traz só o sistema novo.', inputSchema: { type: 'object', properties: { de: { type: 'string' }, ate: { type: 'string' }, deposito_id: { type: 'number' }, deposito_nome: { type: 'string' }, origem: { type: 'string' } } }, path: a => `/api/estoque/movs?de=${encodeURIComponent(a.de || '')}&ate=${encodeURIComponent(a.ate || '')}&deposito_id=${Number(a.deposito_id) || ''}&deposito_nome=${encodeURIComponent(a.deposito_nome || '')}&origem=${encodeURIComponent(a.origem || '')}` },
  { name: 'op_detalhe', description: 'Detalhe de uma OP pelo número (ex.: 5012): peça, estágio, etapas do roteiro com quem fez, início, fim e tempo, pausas, blocos usados e os eventos com data e hora. OPs antigas do Sensio (ou com passado no Sensio) vêm em historico_sensio: etapas (operação, status, início, fim, duração, operadores) e eventos de estágio; horários em UTC.', inputSchema: { type: 'object', properties: { codigo: { type: 'number' } }, required: ['codigo'] }, path: a => `/api/ops/${Number(a.codigo) || 0}` },
  { name: 'custo_producao', description: 'Custo e output da produção num período (datas AAAA-MM-DD): custo da hora produtiva (centro de custo Operações ÷ horas efetivas, parâmetros em param), produzido = peças que entraram no P.A. por peça com custo de madeira por peça, minutos padrão por peça, custo por peça, preço de tabela e custo total; encaminhado = peças em processo e R$ já investido (madeira + mão de obra das etapas feitas) por etapa atual; tempos = tempo real × padrão por produto e etapa (só apontamento confiável); gastos = gasto no Financeiro por grupo (operacoes, madeira, embalagem, capex, outros). Despesas fixas e Adm/Mkt/Comercial não entram no custo.', inputSchema: { type: 'object', properties: { de: { type: 'string' }, ate: { type: 'string' } }, required: ['de', 'ate'] }, path: a => `/api/custos?de=${a.de}&ate=${a.ate}` },
  { name: 'apontamentos_estranhos', description: 'Etapas apontadas que parecem erradas num período (datas AAAA-MM-DD): finalizou sem iniciar (sem_registro=1), menos de 1 minuto, menos de 30% ou mais de 3× o tempo padrão. Traz quem fez, etapa, OP, peça, minutos e padrão. Serve pra conferir o apontador.', inputSchema: { type: 'object', properties: { de: { type: 'string' }, ate: { type: 'string' } }, required: ['de', 'ate'] }, path: a => `/api/apontamentos-estranhos?de=${a.de}&ate=${a.ate}` },
  { name: 'mapa_fabrica', description: 'Onde estão as peças agora: OPs abertas com a etapa atual (operacao_tipo_id), status, quem está fazendo e há quanto tempo; peças de pedido sem madeira (sem OP), em controle de qualidade e prontas; sem_madeira_itens = peça por peça na ordem da fila com os blocos que precisa e se já tem bloco no Pátio (da); madeira = blocos que faltam (precisa, tem no Pátio, falta); vencendo = pedidos com prazo em até 7 dias.', inputSchema: { type: 'object', properties: {} }, path: () => '/api/mapa' },
  { name: 'fila_pedidos', description: 'Todos os pedidos com a visão do comercial: posicao na fila (ordem que a fábrica faz), status (Em produção, Pronto / embalagem, Transportadora, Entregue, Cancelada…), prazo (comercial ou padrão), prazo_padrao (pagamento + 30 dias úteis), prazo_comercial, data_pagamento, cont = peças por etapa (Aguardando madeira, Produção, Acabamento, Controle de qualidade, Prontas, Enviada), etapas = texto das peças por etapa, tipo e pós-venda. Também traz o ritmo da fábrica e os feriados.', inputSchema: { type: 'object', properties: {} }, path: () => '/api/comercial' },
  { name: 'estoque_pra_venda', description: 'Peças prontas no P.A. disponíveis pra venda, por produto, e as que já estão reservadas para pedidos em aberto.', inputSchema: { type: 'object', properties: {} }, path: () => '/api/comercial/estoque' },
  { name: 'eficiencia', description: 'Eficiência por funcionário num período (datas AAAA-MM-DD), pela meta de peças por dia de cada pessoa, etapa e tamanho (tabela do Wilson): dias trabalhados, peças, eficiência %, metas cumpridas e detalhe por peça.', inputSchema: { type: 'object', properties: { de: { type: 'string' }, ate: { type: 'string' } }, required: ['de', 'ate'] }, path: a => `/api/eficiencia?de=${a.de}&ate=${a.ate}` },
  { name: 'fila_setor', description: 'Fila de trabalho de um setor agora (o que está produzindo, pausado e pendente, na ordem da fila de pedidos). setor_id: 1 = Marcenaria A, 2 = Marcenaria B, 3 = Torno, 4 = Acabamento (inclui Lixamento e Controle de qualidade), 5 = Retrabalho, 0 = estufa e esperas.', inputSchema: { type: 'object', properties: { setor_id: { type: 'number' } }, required: ['setor_id'] }, path: a => `/api/fila?setor_id=${Number(a.setor_id) || 0}` },
  { name: 'buscar_itens', description: 'Busca produtos e blocos pelo nome ou código (ex.: "jaci", "Bloco C"). Traz id, código, nome, tipo, preço, quantas etapas tem o roteiro (n_rot) e saldo no P.A. Manaus, P.A. São Paulo e Pátio.', inputSchema: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'] }, path: a => `/api/itens?q=${encodeURIComponent(a.q || '')}` },
  { name: 'item_detalhe', description: 'Detalhe de um item pelo id (use buscar_itens pra achar o id): composição (blocos e quantidade por peça), roteiro (etapas na ordem com tempo padrão em minutos, alinhado à planilha de capacidade) e estoque por depósito.', inputSchema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] }, path: a => `/api/itens/${Number(a.id) || 0}` },
];
async function mcp(req, env) {
  if (req.method !== 'POST') return new Response('Use POST (MCP)', { status: 405 });
  const msg = await req.json().catch(() => null);
  const responde = (id, result) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'Content-Type': 'application/json' } });
  const erro = (id, code, message) => new Response(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }), { headers: { 'Content-Type': 'application/json' } });
  if (!msg || Array.isArray(msg)) return erro(null, -32600, 'Requisição inválida');
  if (msg.id === undefined) return new Response(null, { status: 202 });
  if (msg.method === 'initialize') return responde(msg.id, { protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'omama-producao', version: '1.1' },
    instructions: 'Dados ao vivo do OMAMA ERP (produção, OPs, mapa da fábrica, custo e output, apontamentos, eficiência, pedidos e fila do comercial, estoque, madeira, expedição, qualidade, defeitos, assiduidade). Datas no formato AAAA-MM-DD, horário de Manaus. Somente leitura.' });
  if (msg.method === 'ping') return responde(msg.id, {});
  if (msg.method === 'tools/list') return responde(msg.id, { tools: FERRAMENTAS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
  if (msg.method === 'tools/call') {
    const f = FERRAMENTAS.find(x => x.name === (msg.params || {}).name);
    if (!f) return erro(msg.id, -32602, 'Ferramenta não existe');
    const r = await app.fetch(new Request('https://interno' + f.path((msg.params || {}).arguments || {}), { headers: { 'X-Codigo': env.CODIGO } }), env);
    return responde(msg.id, { content: [{ type: 'text', text: await r.text() }], isError: !r.ok });
  }
  return erro(msg.id, -32601, 'Método não suportado');
}

// horas de trabalho entregues por semana (segunda a domingo, Manaus): peças que entraram no P.A. × minutos padrão do roteiro (planilha de capacidade), sem esperas e sem Finalização
async function horasPorSemana(DB, desde) {
  const sem = c => `date(date(${c}, '-4 hours'), '-' || ((cast(strftime('%w', date(${c}, '-4 hours')) as int) + 6) % 7) || ' days')`;
  return all(DB, `select x.inicio, round(sum(x.qtd * coalesce(r.m, 0)) / 60.0, 1) horas, sum(x.qtd) pecas from (
      select ${sem('o.finalizado_em')} inicio, o.item_id, o.qtd from op o where o.status='finalizada' and o.tipo='OP' and date(o.finalizado_em, '-4 hours') >= ?
      union all
      select ${sem('h.finalizado_em')} inicio, i.id item_id, h.qtd from hist_op h join item i on i.codigo=h.item_codigo
        where h.status='FINALIZADO' and date(h.finalizado_em, '-4 hours') >= ? and not exists (select 1 from op where op.codigo=h.codigo)
    ) x left join (select r.item_id, sum(r.tempo_min) m from roteiro r join operacao_tipo t on t.id=r.operacao_tipo_id where t.espera=0 and coalesce(t.so_clique,0)=0 group by r.item_id) r on r.item_id=x.item_id
    group by x.inicio order by x.inicio`, desde, desde).catch(() => []);
}
// horas disponíveis num período: pessoas da produção × dias úteis × horas por dia − faltas/atestados/folgas/atrasos, × eficiência (parâmetros da planilha de custos)
async function capacidade(DB, de, ate) {
  const [P, pes, fer, pres] = await Promise.all([all(DB, 'select k, v from custo_param').catch(() => []), one(DB, 'select count(*) n from funcionario f join setor s on s.id=f.setor_id where f.ativo=1 and coalesce(s.producao,1)=1'),
    all(DB, 'select data from feriado'), all(DB, 'select status, minutos from presenca where data between ? and ? and status is not null', de, ate)]);
  const prm = Object.fromEntries(P.map(x => [x.k, x.v])), hd = prm.horas_dia || 8, ef = prm.eficiencia || 0.8, F = new Set(fer.map(f => f.data)), lim = ate < hojeManaus() ? ate : hojeManaus();
  let dias = 0; for (let d = new Date(de + 'T12:00:00Z'); dIso(d) <= lim; d.setUTCDate(d.getUTCDate() + 1)) if (util(d, F)) dias++;
  const faltas_h = pres.reduce((s, r) => s + (['falta_injustificada', 'falta_justificada', 'atestado', 'folga'].includes(r.status) ? hd : r.status === 'atraso' ? (r.minutos || 0) / 60 : 0), 0);
  const pessoas = pes ? pes.n : 0;
  const [ps, fs] = await Promise.all([all(DB, 'select s.id, s.nome, count(*) n from funcionario f join setor s on s.id=f.setor_id where f.ativo=1 and coalesce(s.producao,1)=1 group by s.id'),
    all(DB, "select f.setor_id, p.status, p.minutos from presenca p join funcionario f on f.id=p.funcionario_id where p.data between ? and ? and p.status is not null", de, ate)]).catch(() => [[], []]);
  const por_setor = ps.map(s => { const fh = fs.filter(r => r.setor_id === s.id).reduce((a, r) => a + (['falta_injustificada', 'falta_justificada', 'atestado', 'folga'].includes(r.status) ? hd : r.status === 'atraso' ? (r.minutos || 0) / 60 : 0), 0);
    return { setor_id: s.id, setor: s.nome, pessoas: s.n, horas_disp: Math.round(Math.max(0, s.n * dias * hd - fh) * ef * 10) / 10 }; });
  return { pessoas, dias, horas_dia: hd, eficiencia: ef, faltas_h: Math.round(faltas_h * 10) / 10, horas_disp: Math.round(Math.max(0, pessoas * dias * hd - faltas_h) * ef * 10) / 10, por_setor };
}
// ---------- Comercial: mesma lógica da v.8 (abas Pedidos, Peças, Quadro do dia, Acompanhamento cliente)
const ETAPAS_V8 = ['Aguardando madeira', 'Produção', 'Acabamento', 'Controle de qualidade', 'Prontas'];
const AVANCO = { 'Cancelado': -1, 'Aguardando madeira': 0, 'Produção': 1, 'Acabamento': 2, 'Controle de qualidade': 3, 'Em Separação': 4, 'Prontas': 5, 'Enviada': 6, 'Entregue': 7 };
const ETAPA_NORM = Object.fromEntries(Object.keys(AVANCO).map(e => [semAcento(e), e]));
const etapaV8 = s => ETAPA_NORM[semAcento(s || '')] || null;
const TIPO_V8 = { cliente: 'Venda', troca: 'Troca', reposicao: 'Reposição (falta na entrega)', devolucao: 'Devolução', outros: 'Outros', showroom: 'Showroom', brinde: 'Brinde', consignado: 'Consignado' };
const POS_VENDA = ['troca', 'reposicao', 'devolucao', 'outros'];
const STATUS_MANUAL = ['Transportadora', 'Entregue', 'Cancelada', 'Em revisão', 'Avaliando estoque', 'Em Avaliação'];
// dias úteis (seg–sex, sem feriados), como WORKDAY / NETWORKDAYS da planilha
const dIso = d => d.toISOString().slice(0, 10);
const util = (d, fer) => { const w = d.getUTCDay(); return w !== 0 && w !== 6 && !fer.has(dIso(d)); };
function workday(ini, n, fer) { const d = new Date(ini + 'T00:00:00Z'); let k = 0; while (k < n) { d.setUTCDate(d.getUTCDate() + 1); if (util(d, fer)) k++; } return dIso(d); }
function networkdays(a, b, fer) { let d = new Date(a + 'T00:00:00Z'), f = new Date(b + 'T00:00:00Z'), n = 0; while (d <= f) { if (util(d, fer)) n++; d.setUTCDate(d.getUTCDate() + 1); } return n; }
const diasAte = (hoje, d, fer) => d >= hoje ? networkdays(hoje, d, fer) - 1 : -(networkdays(d, hoje, fer) - 1);
const hojeManaus = () => dIso(new Date(Date.now() - 4 * 3600e3));
const colecao = it => /^banco /i.test(it.familia || it.nome || '') ? 'PAS' : 'BF';
const nomeCurto = n => String(n || '').replace(/ CM /, ' ').replace(/^(Vaso|Banco|Tigela|Bandeja|Tábua|Talheres|Pegadores)\s+/i, '').replace(/^Canopique Vessel/i, 'Canopique');
// etapa de cada peça de um item de pedido: enviada > embalada > OP do sistema > etapa vinda da v.8 > aguardando madeira
function etapasDoItem(pi, ops, cq) {
  const out = {}, add = (e, n) => { if (n > 0) out[e] = (out[e] || 0) + n; };
  const q = Number(pi.qtd) || 0, env = Math.min(q, Number(pi.enviada) || 0), emb = Math.max(0, Math.min(q - env, (Number(pi.embalada) || 0) - env));
  add('Enviada', env); add('Prontas', emb);
  let resto = q - env - emb, pular = env + emb;
  const unid = [];
  for (const o of ops) {
    const n = Number(o.qtd) || 0;
    if (o.status === 'finalizada') { const c = Math.min(n, cq[o.id] || 0); for (let i = 0; i < c; i++) unid.push('Prontas'); for (let i = c; i < n; i++) unid.push('Controle de qualidade'); }
    else for (let i = 0; i < n; i++) unid.push(o.ordem >= 10.5 ? 'Acabamento' : 'Produção');
  }
  unid.sort((a, b) => AVANCO[b] - AVANCO[a]);
  let v = {}; const s = pi.etapa_v8 || '';
  if (s.startsWith('{')) { try { v = JSON.parse(s); } catch (e) { v = {}; } } else if (etapaV8(s)) v[etapaV8(s)] = q;
  const manual = !!v.m; delete v.m; // m = etapa trocada à mão no sistema: vale pra todas as peças que ainda não foram embaladas/enviadas (com ou sem OP)
  const usadosOp = manual ? 0 : unid.length;
  if (!manual) for (const e of unid.slice(Math.min(pular, unid.length))) { if (resto <= 0) break; add(e, 1); resto--; }
  if (resto > 0) {
    const lista = []; Object.entries(v).forEach(([e, n]) => { if (AVANCO[e] !== undefined) for (let i = 0; i < n; i++) lista.push(e); });
    lista.sort((a, b) => AVANCO[b] - AVANCO[a]);
    for (const e of manual ? lista : lista.slice(Math.min(pular + usadosOp, lista.length))) { if (resto <= 0) break; add(e, 1); resto--; }
    add('Aguardando madeira', resto);
  }
  return out;
}
// prazo padrão: 30 dias úteis do pagamento (pedidos pagos antes de 27/10/2026 seguem os 60 dias da v.8)
const prazoPadrao = (pag, fer) => pag ? workday(pag, pag >= '2026-10-27' ? 30 : 60, fer) : null;
async function sincPrazos(DB) {
  const [ps, fers] = await Promise.all([all(DB, 'select id, data_pagamento, prazo_combinado, prazo, prazo_padrao, prazo_v8 from pedido'), all(DB, 'select data from feriado')]);
  const fer = new Set(fers.map(f => f.data)), st = [];
  for (const p of ps) {
    const pad = p.prazo_v8 || prazoPadrao(p.data_pagamento, fer), efe = p.prazo_combinado || pad || p.prazo;
    if (pad !== p.prazo_padrao || efe !== p.prazo) st.push(DB.prepare('update pedido set prazo_padrao=?, prazo=? where id=?').bind(pad, efe, p.id));
  }
  for (let i = 0; i < st.length; i += 50) await DB.batch(st.slice(i, i + 50));
  return st.length;
}
// 12/12/2026: classe (A/B/C/D) das peças no P.A. Manaus. Se o item teve inventário por classe, a base é o inventário
// mais as peças classificadas no CQ depois dele; sem inventário, as classificadas mais recentes (as mais antigas já saíram).
// Lista por item, da que fica por último pra que sai primeiro: quando o saldo cai, sai primeiro a A do inventário (a A vende antes).
async function classesPA(DB) {
  const [cl, inv] = await Promise.all([
    all(DB, `select o.item_id, q.classe, o.finalizado_em f from peca_qualidade q join op o on o.id=q.op_id where o.tipo<>'TESTE' order by o.finalizado_em desc, q.numero`),
    all(DB, `select item_id, classe, qtd, data from estoque_classe_inv e where data=(select max(data) from estoque_classe_inv x where x.item_id=e.item_id)`).catch(() => [])]);
  const base = {}; inv.forEach(x => { const b = base[x.item_id] = base[x.item_id] || { data: x.data, n: {} }; b.n[x.classe] = (b.n[x.classe] || 0) + x.qtd; });
  const por = {};
  cl.forEach(c => { const b = base[c.item_id]; if (b && !(c.f > b.data)) return; (por[c.item_id] = por[c.item_id] || []).push(c.classe); });
  for (const id of Object.keys(base)) { const l = por[id] = por[id] || []; ['D', 'C', 'B', 'A'].forEach(k => { for (let j = 0; j < Math.round(base[id].n[k] || 0); j++) l.push(k); }); }
  return por;
}
async function comercial(DB) {
  await sincPrazos(DB);
  const hoje = hojeManaus();
  const [peds, itens, ops, cqs, fers, hvs] = await Promise.all([
    all(DB, "select p.*, (select group_concat(e.nf, ', ') from envio e where e.pedido_id=p.id and coalesce(e.nf,'')<>'') nfs from pedido p"),
    all(DB, 'select pi.*, i.nome item_nome, i.familia, i.preco item_preco from pedido_item pi left join item i on i.id=pi.item_id'),
    all(DB, `select o.id, o.qtd, o.status, o.pedido_item_id, e.ordem from op o join estagio e on e.id=o.estagio_id where o.pedido_item_id is not null and o.status<>'cancelada' and o.tipo='OP'`),
    all(DB, 'select op_id, count(*) n from peca_qualidade group by op_id'),
    all(DB, 'select data from feriado'),
    all(DB, 'select codigo, tipo_sensio from hist_venda where codigo is not null').catch(() => [])]);
  const fer = new Set(fers.map(f => f.data)), cq = Object.fromEntries(cqs.map(c => [c.op_id, c.n]));
  // tipo pelo Sensio: bonificação/remessa = brinde, consignada = consignado (a v.8 marca tudo como venda)
  const TS = Object.fromEntries(hvs.map(h => [String(h.codigo), h.tipo_sensio || ''])), tipoSensio = s => /bonifica|remessa|brinde/i.test(s) ? 'brinde' : /consig/i.test(s) ? 'consignado' : /^outros/i.test(s) ? 'outros' : /showroom|mostru/i.test(s) ? 'showroom' : null;
  // carga: minutos de trabalho (tempo padrão, sem as esperas) e dias de espera (estufa etc.) por item
  const [rot, opRest, hist, sis] = await Promise.all([
    all(DB, `select r.item_id, sum(case when t.espera=0 then r.tempo_min else 0 end) trab, sum(case when t.espera=0 and e.ordem>=10.5 then r.tempo_min else 0 end) acab,
        sum(case when t.espera=1 then r.tempo_min else 0 end) esp from roteiro r join operacao_tipo t on t.id=r.operacao_tipo_id join estagio e on e.id=t.estagio_id group by r.item_id`),
    all(DB, `select o.pedido_item_id, sum(case when t.espera=0 then oo.tempo_unit_min*o.qtd else 0 end) trab, max(case when t.espera=1 then oo.tempo_unit_min else 0 end) esp, sum(o.qtd) un
        from op_operacao oo join op o on o.id=oo.op_id join operacao_tipo t on t.id=oo.operacao_tipo_id where o.status='aberta' and o.tipo='OP' and o.pedido_item_id is not null and oo.status<>'finalizado' group by o.pedido_item_id`),
    all(DB, `select i.id item_id, sum(h.qtd) n from hist_op h join item i on i.codigo=h.item_codigo where h.status='FINALIZADO' and h.finalizado_em >= date('now','-56 days') and not exists (select 1 from op where op.codigo=h.codigo) group by i.id`).catch(() => []),
    all(DB, `select item_id, sum(qtd) n from op where status='finalizada' and tipo='OP' and finalizado_em >= date('now','-56 days') group by item_id`)]);
  const R = Object.fromEntries(rot.map(x => [x.item_id, x])), OR = Object.fromEntries(opRest.map(x => [x.pedido_item_id, x]));
  const feitoMin = [...hist, ...sis].reduce((s, x) => s + (Number(x.n) || 0) * ((R[x.item_id] || {}).trab || 0), 0);
  const diasUteis = Math.max(1, networkdays(dIso(new Date(Date.now() - 56 * 864e5)), hoje, fer) - 1);
  const ritmo = { min_dia: Math.round(feitoMin / diasUteis), pecas_8sem: [...hist, ...sis].reduce((s, x) => s + (Number(x.n) || 0), 0), dias_uteis: diasUteis };
  const opsPor = {}; ops.forEach(o => (opsPor[o.pedido_item_id] = opsPor[o.pedido_item_id] || []).push(o));
  const itPor = {}; itens.forEach(i => (itPor[i.pedido_id] = itPor[i.pedido_id] || []).push(i));
  const pecasEstoque = {}; // peças prontas (CQ / prontas) que já são de pedido em aberto, por item
  const semMad = []; // peças de pedido sem OP (aguardando madeira), pra saber que bloco falta
  const r = peds.map(p => {
    const its = itPor[p.id] || [], cont = {}, porEtapa = {};
    let trab = 0, esp = 0, semMadeira = 0, valor = 0, aprox = 0;
    for (const pi of its) { const pr = pi.preco != null ? Number(pi.preco) : (aprox++, Number(pi.item_preco) || 0); valor += (Number(pi.qtd) || 0) * pr * (1 - (Number(pi.desconto) || 0) / 100); }
    valor = Math.max(0, Math.round((valor - (Number(p.desconto) || 0)) * 100) / 100);
    for (const pi of its) {
      const et = etapasDoItem(pi, opsPor[pi.id] || [], cq);
      { const r = R[pi.item_id] || { trab: 0, acab: 0, esp: 0 }, o = OR[pi.id];
        const prod = o && o.un ? o.trab / o.un : r.trab / 2;
        trab += (et['Aguardando madeira'] || 0) * r.trab + (et['Produção'] || 0) * prod + (et['Acabamento'] || 0) * r.acab;
        if (et['Aguardando madeira']) { esp = Math.max(esp, r.esp); semMadeira += et['Aguardando madeira']; semMad.push({ numero: p.numero, cliente: p.cliente, posicao: p.posicao, item_id: pi.item_id, pedido_item_id: pi.id, item: pi.item_nome || pi.descricao, n: et['Aguardando madeira'] }); } else if (o) esp = Math.max(esp, o.esp || 0); }
      for (const [e, n] of Object.entries(et)) {
        cont[e] = (cont[e] || 0) + n;
        const c = colecao(pi), nm = nomeCurto(pi.item_nome || pi.descricao);
        ((porEtapa[e] = porEtapa[e] || {})[c] = porEtapa[e][c] || {})[nm] = (porEtapa[e][c][nm] || 0) + n;
        if (pi.item_id && ['Controle de qualidade', 'Prontas', 'Em Separação'].includes(e)) pecasEstoque[pi.item_id] = (pecasEstoque[pi.item_id] || []).concat([{ pedido: p.numero, n }]);
      }
    }
    const tot = Object.entries(cont).reduce((s, [e, n]) => s + (e === 'Cancelado' ? 0 : n), 0);
    const env = (cont['Enviada'] || 0) + (cont['Entregue'] || 0), entr = cont['Entregue'] || 0;
    const falta = Object.entries(cont).reduce((s, [e, n]) => s + (['Prontas', 'Enviada', 'Entregue', 'Cancelado'].includes(e) ? 0 : n), 0);
    let status = p.status_manual || (p.data_entrega ? 'Entregue' : null);
    if (!status) {
      if (!its.length) status = ['Em produção', 'Pronto / embalagem'].includes(p.status) ? 'Sem peças cadastradas' : (p.status === 'Cancelado' ? 'Cancelada' : p.status);
      else if (tot === 0) status = 'Cancelada';
      else if (falta > 0) status = 'Em produção';
      else if (entr === tot) status = 'Entregue';
      else if (env === tot) status = 'Transportadora';
      else status = 'Pronto / embalagem';
    }
    const tipo = (!p.tipo || p.tipo === 'cliente') && (/showroom/i.test(p.cliente || '') && TS[String(p.numero)] ? 'showroom' : tipoSensio(TS[String(p.numero)] || '')) || p.tipo || 'cliente', posVenda = POS_VENDA.includes(tipo);
    const padrao = p.prazo_v8 || prazoPadrao(p.data_pagamento, fer);
    const prazo = ['Transportadora', 'Entregue', 'Cancelada', 'Em Avaliação'].includes(status) ? null : (p.prazo_combinado || padrao);
    const meta = prazo;
    const textoEtapa = e => Object.entries(porEtapa[e] || {}).sort().map(([c, ns]) => c + ': ' + Object.entries(ns).map(([nm, n]) => n + ' ' + nm).join(' / ')).join('\n');
    const etapas = Object.fromEntries(ETAPAS_V8.map(e => [e, textoEtapa(e)]));
    const dd = s => s ? s.slice(8, 10) + '/' + s.slice(5, 7) : '';
    let gargalo = '';
    if (!['Transportadora', 'Entregue', 'Cancelada'].includes(status)) {
      if (status === 'Pronto / embalagem') gargalo = p.coleta ? 'Coleta ' + dd(p.coleta) : 'Pronto, sem coleta marcada';
      else if (status === 'Em revisão') gargalo = 'Em revisão';
      else if (etapas['Aguardando madeira']) gargalo = 'Aguardando madeira' + (p.madeira_prevista ? ` (prev. ${dd(p.madeira_prevista)}${prazo && p.madeira_prevista > prazo ? ', depois do prazo' : ''})` : '');
      else gargalo = ETAPAS_V8.slice(1).find(e => etapas[e]) || '';
    }
    return { numero: p.numero, prioridade: p.prioridade, data_pagamento: p.data_pagamento, prazo, dias: prazo ? diasAte(hoje, prazo, fer) : null,
      cliente: p.cliente, status, env_total: tot ? `${env}/${tot}` : (p.env_v8 || ''), coleta: p.coleta, gargalo, etapas, obs: p.obs,
      prazo_combinado: p.prazo_combinado, madeira_prevista: p.madeira_prevista, status_manual: p.status_manual, tipo, tipo_v8: TIPO_V8[tipo] || tipo, pos_venda: posVenda,
      pedido_origem: p.pedido_origem, previsao_entrega: p.previsao_entrega, data_entrega: p.data_entrega,
      pos_venda_dias: posVenda && p.data_pagamento && !['Entregue', 'Cancelada'].includes(status) ? networkdays(p.data_pagamento, hoje, fer) - 1 : null,
      meta, dias_meta: meta ? diasAte(hoje, meta, fer) : null, pecas: tot, cont,
      posicao: p.posicao, prazo_comercial: p.prazo_combinado || padrao, prazo_padrao: padrao, trabalho_min: Math.round(trab), espera_dias: Math.ceil(esp / 1440), sem_madeira: semMadeira, valor: tipo === 'cliente' ? valor : 0, valor_aprox: tipo === 'cliente' && aprox > 0, tipo_sensio: TS[String(p.numero)] || null, nfs: p.nfs || null };
  });
  return { hoje, proximo_util: workday(hoje, 1, fer), pedidos: r, pecasEstoque, ritmo, feriados: [...fer], semMad };
}

// Financeiro do Sensio pela API oficial (só leitura lá): lê os lançamentos aos poucos e atualiza fin_lancamento pelo _id do Sensio (sensio_id)
async function sensioApi(env, rota) {
  const r = await fetch('https://app.sensio.com.br/api/' + rota, { headers: { Authorization: 'Bearer ' + env.SENSIO_API_KEY, Accept: 'application/json' } });
  if (r.status === 429) throw new Error('Sensio API: limite de chamadas, tenta de novo em 3 min');
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw new Error('Sensio API respondeu ' + r.status);
  return j;
}
async function finSyncSensio(DB, env, paginas) {
  if (!env.SENSIO_API_KEY) return { erro: 'Falta o segredo SENSIO_API_KEY' };
  const espera = () => new Promise(r => setTimeout(r, 2600)), vl = v => Math.round((Number(v) || 0) * 100) / 100;
  const dia = s => s ? new Date(Date.parse(s) - 4 * 3600e3).toISOString().slice(0, 10) : null;
  await DB.prepare('create table if not exists sync_param (k text primary key, v text)').run();
  const cats = await sensioApi(env, 'categories'); await espera();
  const ccs = await sensioApi(env, 'cost-centers'); await espera();
  const mas = await sensioApi(env, 'money-accounts-list');
  const CAT = {}, CC = {}, MA = {};
  (cats.response || []).forEach(c => CAT[c._id] = { nome: String(c.name || '').trim(), tipo: c.type === 'Receita' ? 'R' : 'D' });
  (ccs.response || []).forEach(c => CC[c._id] = String(c.name || '').trim());
  (mas.response || []).forEach(c => MA[c._id] = String(c.name || '').trim());
  const cur = await DB.prepare("select v from sync_param where k='fin_sensio_pag'").first();
  let pag = Number(cur && cur.v) || 0, total = 0, lidas = 0; const L = [];
  for (let i = 0; i < paginas; i++) {
    await espera();
    const j = await sensioApi(env, 'transactions/list/' + pag);
    total = Number(j.totalPages) || 0; lidas++;
    (j.response || []).forEach(x => L.push(x));
    pag++; if (!total || pag >= total) { pag = 0; break; }
  }
  const st0 = [];
  new Set(L.filter(x => CAT[x.category]).map(x => (x.type === 'A receber' ? 'R' : 'D') + '|' + CAT[x.category].nome)).forEach(k => st0.push(DB.prepare('insert into fin_categoria(nome, tipo) select ?, ? where not exists (select 1 from fin_categoria where nome=?)').bind(k.slice(2), k[0], k.slice(2))));
  new Set(L.map(x => CC[x.costCenter]).filter(Boolean)).forEach(n => st0.push(DB.prepare('insert or ignore into fin_centro(nome) values(?)').bind(n)));
  new Set(L.map(x => MA[x.moneyAccount]).filter(Boolean)).forEach(n => st0.push(DB.prepare('insert or ignore into fin_conta(nome) values(?)').bind(n)));
  if (st0.length) await DB.batch(st0);
  const [cs, ca, ce] = await Promise.all([DB.prepare('select id, nome from fin_conta').all(), DB.prepare('select id, nome, tipo from fin_categoria').all(), DB.prepare('select id, nome from fin_centro').all()]);
  const C = {}, CA = {}, CE = {}; (cs.results || []).forEach(x => C[x.nome] = x.id); (ca.results || []).forEach(x => CA[x.tipo + '|' + x.nome] = x.id); (ce.results || []).forEach(x => CE[x.nome] = x.id);
  const TIPO = { 'A pagar': 'P', 'A receber': 'R', 'Transferência': 'T' }, ST = { 'Em aberto': 'aberto', 'Quitado': 'quitado', 'Cancelado': 'cancelado' };
  const sql = `insert into fin_lancamento(tipo, descricao, pessoa, conta_id, categoria_id, centro_id, valor, pago, vencimento, competencia, quitacao, parcela, status, origem, sensio_id) values(?,?,?,?,?,?,?,?,?,?,?,?,?,'sensio',?)
    on conflict(sensio_id) do update set tipo=excluded.tipo, descricao=excluded.descricao, pessoa=coalesce(excluded.pessoa, fin_lancamento.pessoa), conta_id=coalesce(excluded.conta_id, fin_lancamento.conta_id),
    categoria_id=coalesce(excluded.categoria_id, fin_lancamento.categoria_id), centro_id=coalesce(excluded.centro_id, fin_lancamento.centro_id), valor=excluded.valor, pago=excluded.pago, vencimento=excluded.vencimento,
    competencia=coalesce(excluded.competencia, fin_lancamento.competencia), quitacao=coalesce(excluded.quitacao, fin_lancamento.quitacao), parcela=coalesce(excluded.parcela, fin_lancamento.parcela), status=excluded.status`;
  const rows = L.filter(x => x._id && TIPO[x.type] && x.dueDate).map(x => {
    const c = CAT[x.category], tot = vl(x.total), st = ST[x.status] || 'aberto', pago = st === 'quitado' ? tot : vl(tot - vl(x.totalOpen)), pg = x.payments || [];
    const quit = x.datePaid || (pg.length ? pg[pg.length - 1].datePaid : null);
    return DB.prepare(sql).bind(TIPO[x.type], x.description || '(sem descrição)', x.personRazao || x.displayName || x.personName || x.name || null, C[MA[x.moneyAccount]] || null,
      c ? (CA[(TIPO[x.type] === 'R' ? 'R' : 'D') + '|' + c.nome] || CA['D|' + c.nome] || CA['R|' + c.nome] || null) : null, CE[CC[x.costCenter]] || null, tot, pago, dia(x.dueDate), dia(x.accrualDate), pago > 0 ? dia(quit) : null, x.quota || null, st, x._id);
  });
  for (let i = 0; i < rows.length; i += 50) await DB.batch(rows.slice(i, i + 50));
  await DB.batch([DB.prepare("insert or replace into sync_param(k, v) values('fin_sensio_pag', ?)").bind(String(pag)), DB.prepare("insert or replace into sync_param(k, v) values('fin_sensio_em', datetime('now'))"),
    DB.prepare('insert into sync_log(origem, resumo) values(?,?)').bind('sensio-api-fin', JSON.stringify({ paginas: lidas, lancamentos: rows.length, proxima: pag, total }))]);
  return { ok: true, paginas: lidas, lancamentos: rows.length, proxima_pagina: pag, total_paginas: total };
}
// ---------- fotos → Google Drive (08/12/2026): foto tirada no Cerne (peça do pedido) sobe sozinha quando a peça é embalada.
// Quem grava no Drive é um Apps Script da conta expedicao@ (URL guardada em cfg.drive_url): Pedidos enviados - FOTOS / cliente / "pedido - cliente"
async function driveFotos(DB, pedidoId, lim = 15) {
  const u = await DB.prepare("select v from cfg where k='drive_url'").first().catch(() => null);
  if (!u || !u.v) return { ok: false, erro: 'Drive não configurado', enviadas: 0 };
  const l = (await DB.prepare(`select f.id, pd.numero, coalesce(c.nome, pd.cliente) cliente, coalesce(i.codigo, pi.descricao) codigo,
      (select count(*) from foto x where x.pedido_item_id=f.pedido_item_id and x.id<=f.id) n
    from foto f join pedido_item pi on pi.id=f.pedido_item_id join pedido pd on pd.id=pi.pedido_id
    left join cliente c on c.id=pd.cliente_id left join item i on i.id=pi.item_id
    where f.drive_id is null and pi.embalada>0 ${pedidoId ? 'and pd.id=?' : ''} order by f.id limit ${lim}`).bind(...(pedidoId ? [pedidoId] : [])).all()).results || [];
  let enviadas = 0, pasta = null; const erros = [];
  for (const f of l) {
    try {
      const d = await DB.prepare('select dados from foto where id=?').bind(f.id).first();
      const nome = `${String(f.codigo).replace(/[\\/:*?"<>|]/g, '-')} - ${f.n}.jpg`;
      const r = await fetch(u.v, { method: 'POST', redirect: 'follow', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify({ pedido: f.numero, cliente: f.cliente || 'Sem cliente', nome, dados: d.dados, mime: 'image/jpeg' }) });
      const j = await r.json().catch(() => ({ erro: 'resposta ' + r.status }));
      if (!j.ok) { erros.push(nome + ': ' + (j.erro || 'falhou')); continue; }
      await DB.prepare('update foto set drive_id=? where id=?').bind(j.id, f.id).run(); enviadas++; pasta = j.pasta || pasta;
    } catch (e) { erros.push(String(e && e.message || e)); }
  }
  const rest = await DB.prepare(`select count(*) n from foto f join pedido_item pi on pi.id=f.pedido_item_id where f.drive_id is null and pi.embalada>0 ${pedidoId ? 'and pi.pedido_id=?' : ''}`).bind(...(pedidoId ? [pedidoId] : [])).first();
  return { ok: !erros.length, enviadas, faltam: rest.n, pasta, erros };
}
// ---------- plano de vendas (09/12/2026): meta por peça, por modelo (família, todas as madeiras) ou em R$ até uma data; mostra o que já vendeu e o que a fábrica precisa produzir
async function metasVenda(DB) {
  const ms = await all(DB, 'select * from venda_meta where ativo=1 order by ate, id');
  if (!ms.length) return [];
  const hoje = new Date(Date.now() - 4 * 3600e3).toISOString().slice(0, 10);
  const [itens, vit, ped, comp, c] = await Promise.all([
    all(DB, `select i.id, i.codigo, i.nome, i.familia, i.madeira, i.preco,
        coalesce((select sum(qtd) from estoque_mov where item_id=i.id and deposito_id in (?, ?)),0) pa,
        coalesce((select sum(o.qtd) from op o where o.item_id=i.id and o.status='aberta' and o.tipo='OP' and o.pedido_item_id is null),0) prod_estoque
      from item i where i.tipo='Produto'`, DEP_PA, DEP_PA_SP),
    all(DB, `select pi.item_id, pi.qtd, coalesce(p.data_venda, p.data_pagamento) data from pedido_item pi join pedido p on p.id=pi.pedido_id
      where p.tipo='cliente' and p.status not in ('Cancelado','Cancelada') and coalesce(p.data_venda, p.data_pagamento) is not null`),
    all(DB, `select p.numero, coalesce(p.data_venda, p.data_pagamento) data,
        (select coalesce(sum(pi.qtd*coalesce(pi.preco,0)*(1-coalesce(pi.desconto,0)/100.0)),0) from pedido_item pi where pi.pedido_id=p.id) - coalesce(p.desconto,0) + coalesce(p.frete,0) v,
        (select v.total from hist_venda v where cast(v.codigo as text)=p.numero) hv
      from pedido p where p.tipo='cliente' and p.status not in ('Cancelado','Cancelada') and coalesce(p.data_venda, p.data_pagamento) is not null`),
    all(DB, `select c.item_id, c.qtd, s.nome insumo from composicao c join item s on s.id=c.insumo_id where s.tipo<>'Produto'`),
    comercial(DB)]);
  const abertos = new Set(c.pedidos.filter(x => !['Transportadora', 'Entregue', 'Cancelada'].includes(x.status)).map(x => x.numero));
  const reserv = id => (c.pecasEstoque[id] || []).filter(x => abertos.has(x.pedido)).reduce((s, x) => s + x.n, 0);
  const dias = (a, b) => Math.max(0, Math.round((new Date(b + 'T12:00') - new Date(a + 'T12:00')) / 864e5));
  const nz = s => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
  return ms.map(m => {
    const alvo = m.tipo === 'item' ? itens.filter(i => i.id === m.item_id) : m.tipo === 'familia' ? itens.filter(i => nz(i.familia) === nz(m.familia)) : [];
    const ids = new Set(alvo.map(i => i.id)), dentro = d => d >= m.inicio && d <= m.ate;
    const vendido = m.tipo === 'valor' ? ped.filter(x => dentro(x.data)).reduce((s, x) => s + (x.v > 0 ? x.v : (x.hv || 0)), 0)
      : vit.filter(x => ids.has(x.item_id) && dentro(x.data)).reduce((s, x) => s + x.qtd, 0);
    const meta = m.tipo === 'valor' ? (m.valor || 0) : (m.qtd || 0), falta = Math.max(0, meta - vendido);
    const tot = Math.max(1, dias(m.inicio, m.ate)), dec = Math.min(tot, dias(m.inicio, hoje < m.inicio ? m.inicio : hoje)), rest = Math.max(0, dias(hoje > m.inicio ? hoje : m.inicio, m.ate));
    const r = { ...m, nome: m.tipo === 'item' ? (alvo[0] || {}).nome || '?' : m.tipo === 'familia' ? m.familia + ' (todas as madeiras)' : 'Vendas em R$', meta, vendido: Math.round(vendido * 100) / 100, falta: Math.round(falta * 100) / 100,
      pct: meta ? Math.min(100, Math.round(vendido / meta * 100)) : 0, previsto: dec > 0 ? Math.round(vendido / dec * tot * 100) / 100 : null, por_mes: rest > 0 ? Math.round(falta / (rest / 30.4) * 10) / 10 : falta, dias_rest: rest, vencida: hoje > m.ate };
    if (m.tipo !== 'valor') {
      const livre = alvo.reduce((s, i) => s + Math.max(0, Math.floor(i.pa + 1e-9) - reserv(i.id)), 0), prod = alvo.reduce((s, i) => s + i.prod_estoque, 0);
      r.livre = livre; r.em_producao = prod; r.produzir = Math.max(0, Math.ceil(falta - livre - prod));
      r.itens = alvo.map(i => ({ id: i.id, nome: i.nome, madeira: i.madeira, livre: Math.max(0, Math.floor(i.pa + 1e-9) - reserv(i.id)), em_producao: i.prod_estoque }));
      if (m.tipo === 'item' && r.produzir > 0) { const mad = {}; comp.filter(x => x.item_id === m.item_id).forEach(x => mad[x.insumo] = (mad[x.insumo] || 0) + x.qtd * r.produzir); r.madeira = Object.entries(mad).map(([insumo, qtd]) => ({ insumo, qtd: Math.round(qtd * 100) / 100 })); }
    }
    return r;
  });
}
// ---------- etiqueta de envio com QR (09/12/2026): o QR abre /e/<token> (página pública, sem login) com o resumo do envio e a DANFE (puxada do Sensio)
const escH = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function nfDoSensio(env, numero) { // NF autorizada mais recente da venda no Sensio: { id, nNF }
  if (!env.SENSIO_API_KEY) return null;
  const H = { Authorization: 'Bearer ' + env.SENSIO_API_KEY, Accept: 'application/json' }, api = r => fetch('https://app.sensio.com.br/api/' + r, { headers: H }).then(x => x.json()).catch(() => null);
  const sv = await api('sales/code/' + encodeURIComponent(numero)), ids = (sv && sv.response && sv.response.nfes) || [];
  let ult = null;
  for (const x of ids) { const nid = typeof x === 'string' ? x : (x && (x._id || x.id)); if (!nid) continue;
    const n = await api('nfes/nfe/' + nid), d = n && n.response; if (d && d.status === 'Autorizada') ult = { id: nid, nNF: String(d.nNF) }; }
  return ult;
}
// 15/12/2026: etiqueta e página do QR no idioma escolhido na impressão (exportação). ?l=xx troca na hora.
const ETQ_IDI = ['pt', 'en', 'es', 'fr', 'it', 'de'];
const ETQ_TXT = {
  pt: { loc: 'pt-BR', vol: (a, b) => `Volume ${a} de ${b}`, caixa: 'Nessa caixa', pecas: n => n + ' peças', ped: 'Pedido', cli: 'Cliente', nf: 'Nota fiscal', nfx: 'NF ainda não emitida', nfp: 'NF', env: 'Envio', vols: n => n + ' volume' + (n > 1 ? 's' : ''), comp: 'Pedido completo', itens: 'Peças', nao: 'Etiqueta não encontrada.', indisp: 'Página não disponível.' },
  en: { loc: 'en-GB', vol: (a, b) => `Box ${a} of ${b}`, caixa: 'In this box', pecas: n => n + ' pieces', ped: 'Order', cli: 'Customer', nf: 'Invoice', nfx: 'Invoice not issued yet', nfp: 'Invoice', env: 'Shipment', vols: n => n + ' box' + (n > 1 ? 'es' : ''), comp: 'Full order', itens: 'Pieces', nao: 'Label not found.', indisp: 'Page not available.' },
  es: { loc: 'es-ES', vol: (a, b) => `Bulto ${a} de ${b}`, caixa: 'En esta caja', pecas: n => n + ' piezas', ped: 'Pedido', cli: 'Cliente', nf: 'Factura', nfx: 'Factura aún no emitida', nfp: 'Factura', env: 'Envío', vols: n => n + ' bulto' + (n > 1 ? 's' : ''), comp: 'Pedido completo', itens: 'Piezas', nao: 'Etiqueta no encontrada.', indisp: 'Página no disponible.' },
  fr: { loc: 'fr-FR', vol: (a, b) => `Colis ${a} sur ${b}`, caixa: 'Dans ce colis', pecas: n => n + ' pièces', ped: 'Commande', cli: 'Client', nf: 'Facture', nfx: 'Facture pas encore émise', nfp: 'Facture', env: 'Expédition', vols: n => n + ' colis', comp: 'Commande complète', itens: 'Pièces', nao: 'Étiquette introuvable.', indisp: 'Page non disponible.' },
  it: { loc: 'it-IT', vol: (a, b) => `Collo ${a} di ${b}`, caixa: 'In questo collo', pecas: n => n + ' pezzi', ped: 'Ordine', cli: 'Cliente', nf: 'Fattura', nfx: 'Fattura non ancora emessa', nfp: 'Fattura', env: 'Spedizione', vols: n => n + (n > 1 ? ' colli' : ' collo'), comp: 'Ordine completo', itens: 'Pezzi', nao: 'Etichetta non trovata.', indisp: 'Pagina non disponibile.' },
  de: { loc: 'de-DE', vol: (a, b) => `Paket ${a} von ${b}`, caixa: 'In diesem Paket', pecas: n => n + ' Stück', ped: 'Bestellung', cli: 'Kunde', nf: 'Rechnung', nfx: 'Rechnung noch nicht ausgestellt', nfp: 'Rechnung', env: 'Versand', vols: n => n + (n > 1 ? ' Pakete' : ' Paket'), comp: 'Gesamte Bestellung', itens: 'Stücke', nao: 'Etikett nicht gefunden.', indisp: 'Seite nicht verfügbar.' },
};
async function envioPublico(env, token, danfe, url) {
  const DB = env.DB;
  let lg = ETQ_IDI.includes(url.searchParams.get('l')) ? url.searchParams.get('l') : null, T = ETQ_TXT[lg || 'pt'];
  const trocar = () => `<p class="m" style="text-align:center;margin-top:18px">${ETQ_IDI.map(k => k === (lg || 'pt') ? `<b>${k.toUpperCase()}</b>` : `<a href="?${url.searchParams.get('v') ? 'v=' + escH(url.searchParams.get('v')) + '&amp;' : ''}l=${k}" style="color:#6d4bd1">${k.toUpperCase()}</a>`).join(' · ')}</p>`;
  const html = (corpo, st = 200) => new Response(`<!DOCTYPE html><html lang="${T.loc}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>OMAMA · Envio</title>
    <style>body{margin:0;font-family:-apple-system,Segoe UI,Helvetica,Arial,sans-serif;background:#f5f2fb;color:#2b1f33}.w{max-width:520px;margin:0 auto;padding:22px 16px}.lg{font-weight:900;letter-spacing:.25em;color:#6d4bd1;font-size:20px}.c{background:#fff;border:1px solid #e6def5;border-radius:16px;padding:16px;margin-top:14px}
    .k{font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:#8a7fa8}.v{font-size:20px;font-weight:800;margin:2px 0 10px}.vol{background:#6d4bd1;color:#fff;border-radius:14px;padding:12px 16px;font-size:22px;font-weight:900;text-align:center;margin-top:14px}
    .b{display:block;text-align:center;background:#16A34A;color:#fff;text-decoration:none;font-weight:800;font-size:18px;padding:16px;border-radius:14px;margin-top:16px}.m{color:#8a7fa8;font-size:13px}li{margin:4px 0}</style></head><body><div class="w"><div class="lg">OMAMA</div>${corpo}${trocar()}<p class="m" style="margin-top:8px;text-align:center">OMAMA Design · Manaus/AM · Brasil</p></div></body></html>`, { status: st, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
  // a etiqueta pode ser do pedido (09/12, padrão) ou de um envio (versão anterior)
  let e = await DB.prepare(`select 'envio' tipo, e.id, e.pedido_id, e.nf, e.volumes, e.data, e.transportadora, e.nfe_sensio_id, p.etq_idioma, p.numero, coalesce(c.nome, p.cliente) cliente, c.cidade, c.uf from envio e join pedido p on p.id=e.pedido_id left join cliente c on c.id=p.cliente_id where e.token=?`).bind(token).first();
  if (!e) e = await DB.prepare(`select 'pedido' tipo, p.id, p.id pedido_id, coalesce((select x.nf from envio x where x.pedido_id=p.id and coalesce(x.nf,'')<>'' order by x.id desc limit 1), p.nf_sensio) nf, p.etq_volumes volumes,
      (select x.data from envio x where x.pedido_id=p.id order by x.id desc limit 1) data, (select x.transportadora from envio x where x.pedido_id=p.id order by x.id desc limit 1) transportadora, p.nfe_sensio_id, p.nf_sensio nf_ped, p.etq_idioma, p.numero, coalesce(c.nome, p.cliente) cliente, c.cidade, c.uf
    from pedido p left join cliente c on c.id=p.cliente_id where p.etq_token=?`).bind(token).first();
  if (!e) return html(`<div class="c">${T.nao}</div>`, 404);
  if (!lg && ETQ_IDI.includes(e.etq_idioma)) { lg = e.etq_idioma; T = ETQ_TXT[lg]; }
  const tab = e.tipo === 'envio' ? 'envio' : 'pedido';
  if (!e.nfe_sensio_id || tab === 'pedido') { // procura a NF no Sensio (e guarda). Etiqueta do pedido: confere sempre (10/12: nota cancelada e reemitida troca sozinha)
    const n = await nfDoSensio(env, e.numero).catch(() => null);
    const deEnvio = tab === 'pedido' && e.nf && String(e.nf) !== String(e.nf_ped || '');
    if (n && tab === 'pedido' && n.id === e.nfe_sensio_id && String(n.nNF) === String(e.nf_ped || '')) { /* igual: nada a fazer */ }
    else if (n && (!e.nf || parseInt(String(e.nf).replace(/\D/g, ''), 10) === parseInt(n.nNF, 10) || tab === 'pedido')) {
      e.nfe_sensio_id = n.id; if (!e.nf || (tab === 'pedido' && !deEnvio)) e.nf = n.nNF;
      await DB.prepare(`update ${tab} set nfe_sensio_id=?${tab === 'pedido' ? ', nf_sensio=?' : ''} where id=?`).bind(...(tab === 'pedido' ? [n.id, n.nNF, e.id] : [n.id, e.id])).run();
    }
  }
  if (danfe) { // 09/12: o Emanuel tirou a DANFE da página (ela já vai impressa com a carga)
    return html(`<div class="c">${T.indisp}</div>`, 404);
    const r = await fetch('https://app.sensio.com.br/api/nfes/danfe/' + e.nfe_sensio_id, { headers: { Authorization: 'Bearer ' + env.SENSIO_API_KEY } });
    if (!r.ok) return html('<div class="c">Não consegui baixar a DANFE agora. Tenta de novo em 1 minuto.</div>', 502);
    return new Response(r.body, { headers: { 'Content-Type': 'application/pdf', 'Content-Disposition': `inline; filename="DANFE_NF${String(e.nf || '').replace(/\W/g, '')}_pedido${e.numero}.pdf"`, 'Cache-Control': 'private, max-age=600' } });
  }
  const itens = (await (tab === 'envio'
    ? DB.prepare('select cast(ei.qtd as int) qtd, pi.descricao from envio_item ei join pedido_item pi on pi.id=ei.pedido_item_id where ei.envio_id=? order by pi.id').bind(e.id)
    : DB.prepare('select cast(qtd as int) qtd, descricao from pedido_item where pedido_id=? order by id').bind(e.pedido_id)).all()).results || [];
  const v = Number(url.searchParams.get('v')) || 0, d = s => !s ? '' : (lg || 'pt') === 'pt' ? s.slice(8, 10) + '/' + s.slice(5, 7) + '/' + s.slice(0, 4)
    : new Date(s.slice(0, 10) + 'T12:00:00Z').toLocaleDateString(T.loc, { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
  // bancos: 1 banco por caixa (a ordem não importa) → a caixa N mostra o N-ésimo banco do pedido
  const bancos = []; itens.filter(i => /^banco /i.test(i.descricao || '')).forEach(i => { for (let k = 0; k < i.qtd; k++) bancos.push(i.descricao); });
  const marc = v ? ((await DB.prepare('select pi.descricao from pedido_caixa c join pedido_item pi on pi.id=c.pedido_item_id where c.pedido_id=? and c.caixa=? order by pi.id').bind(e.pedido_id, v).all()).results || []) : [];
  const temMarc = v ? (await DB.prepare('select count(*) n from pedido_caixa where pedido_id=?').bind(e.pedido_id).first()).n > 0 : false;
  const grp = {}; marc.forEach(x => { grp[x.descricao] = (grp[x.descricao] || 0) + 1; });
  const naCaixa = marc.length ? Object.entries(grp).map(([d, n]) => ({ d, n })) : (!temMarc && v && bancos[v - 1] ? [{ d: bancos[v - 1], n: 1 }] : []);
  return html(`${v && e.volumes ? `<div class="vol">${T.vol(v, e.volumes)}</div>` : ''}
    ${naCaixa.length ? `<div class="c" style="border:2px solid #6d4bd1"><div class="k">${T.caixa}${naCaixa.length > 1 ? ' · ' + T.pecas(naCaixa.reduce((s, x) => s + x.n, 0)) : ''}</div>${naCaixa.map(x => `<div class="v" style="margin-bottom:2px">${x.n} × ${escH(x.d)}</div>`).join('')}</div>` : ''}
    <div class="c"><div class="k">${T.ped}</div><div class="v">${escH(e.numero)}</div><div class="k">${T.cli}</div><div class="v">${escH(e.cliente || '')}${e.cidade ? `<div class="m">${escH(e.cidade)}${e.uf ? '/' + escH(e.uf) : ''}</div>` : ''}</div>
      <div class="k">${T.nf}</div><div class="v">${e.nf ? T.nfp + ' ' + escH(e.nf) : `<span class="m">${T.nfx}</span>`}</div>
      ${e.data || e.transportadora || e.volumes ? `<div class="k">${T.env}</div><div class="v" style="font-size:16px">${[e.data ? d(e.data) : '', e.transportadora ? escH(e.transportadora) : '', e.volumes ? T.vols(e.volumes) : ''].filter(Boolean).join(' · ')}</div>` : ''}
      ${itens.length ? `<div class="k">${naCaixa.length ? T.comp : T.itens}</div><ul style="padding-left:18px;margin:6px 0 0">${itens.map(i => `<li>${i.qtd} × ${escH(i.descricao)}</li>`).join('')}</ul>` : ''}</div>
    `);
}
// 12/12/2026: cópia de teste do Cerne (pedido do Mark). O Cerne exporta as tabelas (só admin) e o cerne-teste (env.TESTE='1') carrega.
// Ficam de fora: sessões de login, fotos (rosto, batidas, pedidos), anexos do financeiro e áudios da voz do ponto.
const CLONE_FORA = ['sessao', 'ponto_rosto', 'ponto_foto', 'ponto_voz', 'foto', 'fin_anexo'];
async function cloneCarga(req, env) {
  const DB = env.DB;
  if (await DB.prepare("select 1 x from sqlite_master where name='clone_fim'").first()) return json(req, { erro: 'A carga da cópia já foi feita' }, 403);
  const b = await req.json().catch(() => ({}));
  if (b.esquema) { // apaga o que tiver na cópia e cria as tabelas iguais às do Cerne
    const ts = (await DB.prepare("select name from sqlite_master where type='table' and name not like 'sqlite_%' and name not like '_cf_%'").all()).results;
    for (const x of ts) await DB.prepare(`drop table if exists "${x.name}"`).run();
    for (const o of b.esquema.filter(o => o.type === 'table')) await DB.prepare(o.sql).run();
    for (const o of b.esquema.filter(o => o.type !== 'table')) await DB.prepare(o.sql).run().catch(() => {});
    return json(req, { ok: true });
  }
  if (b.t && Array.isArray(b.rows)) {
    if (!b.rows.length) return json(req, { ok: true, n: 0 });
    const cols = Object.keys(b.rows[0]), sql = `insert into "${b.t}" (${cols.map(c => `"${c}"`).join(',')}) values (${cols.map(() => '?').join(',')})`;
    await DB.batch(b.rows.map(r => DB.prepare(sql).bind(...cols.map(c => r[c] === undefined ? null : r[c]))));
    return json(req, { ok: true, n: b.rows.length });
  }
  if (b.fim) { // desliga o que manda coisa pra fora e fecha a carga
    await DB.prepare("update cfg set v='' where k='drive_url'").run().catch(() => {});
    await DB.batch([DB.prepare('create table clone_fim (em text)'), DB.prepare("insert into clone_fim values (datetime('now'))")]);
    return json(req, { ok: true });
  }
  return json(req, { erro: 'nada pra fazer' }, 400);
}
const app = {
  async scheduled(ev, env, ctx) { if (env.TESTE === '1') return; ctx.waitUntil(finSyncSensio(env.DB, env, 20).catch(e => console.log('fin sync sensio: ' + (e && e.message))).then(() => new Promise(r => setTimeout(r, 3000))).then(() => blocosSensio(env.DB, env)).catch(e => console.log('blocos sensio: ' + (e && e.message)))); ctx.waitUntil(driveFotos(env.DB, null, 10).catch(e => console.log('drive fotos: ' + (e && e.message)))); },
  async fetch(req, env, ctx) {
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors(req) });
    const url = new URL(req.url), p = url.pathname, q = (k) => url.searchParams.get(k);
    if (p === '/') return json(req, { ok: true, sistema: 'OMAMA ERP', versao: 2 });
    if (p.startsWith('/.well-known/')) return new Response('não existe', { status: 404 });
    if (p.startsWith('/mcp/')) return p === '/mcp/' + env.CODIGO ? mcp(req, env) : new Response('não autorizado', { status: 401 });
    { const me = p.match(/^\/e\/([A-Za-z0-9]{10,24})(\/danfe)?$/); if (me && req.method === 'GET') return envioPublico(env, me[1], !!me[2], url).catch(err => new Response('erro: ' + err.message, { status: 500 })); }
    if (p === '/api/admin/clone/carga' && req.method === 'POST' && env.TESTE === '1') return cloneCarga(req, env).catch(e => json(req, { erro: e.message }, 500));
    if (['/api/auth/estado', '/api/auth/primeiro', '/api/auth/login'].includes(p)) return rotasAbertas(req, env, p);
    // acesso: login do usuário (X-Token / ?t=) ou o código interno do sistema (v.8, conector do Claude)
    const cod = req.headers.get('X-Codigo') || q('c') || '', tok = req.headers.get('X-Token') || q('t') || '';
    const usuario = cod && cod === env.CODIGO ? { id: 0, login: null, nome: 'Sistema', admin: 1 } : tok ? await usuarioDoToken(env.DB, tok) : null;
    if (!usuario) return json(req, { erro: 'Faça login' }, 401);
    usuario.permissoes = usuario.admin ? TELAS : lePerm(usuario.permissoes);
    if (!usuario.admin) { const r = PERM.find(([re, met]) => re.test(p) && (!met || met === req.method));
      if (r && !r[2].some(t => usuario.permissoes.includes(t))) return json(req, { erro: 'Você não tem permissão para isso. Fale com o administrador.' }, 403); }
    const DB = comQuem(env.DB, usuario);
    const body = req.method === 'POST' ? await req.json().catch(() => ({})) : {};
    let m;
    if (!basePronta) {
      // só roda as 60+ alterações de estrutura quando a lista muda (antes rodava a cada vez que o servidor "acordava", ~4 s)
      const ver = 'b' + BASE_DDL.length + '-' + BASE_DDL.join('|').length;
      const atual = await DB.prepare("select v from schema_versao where k='base'").first().catch(() => null);
      if (!atual || atual.v !== ver) {
        // limite do plano gratuito: ~50 consultas por acesso. As "alter table" (que podem falhar se a coluna já existe) vão uma a uma;
        // o resto vai num lote só (1 consulta). Se o lote falhar, tenta uma a uma.
        try {
          const alt = BASE_DDL.filter(s => /^alter table/i.test(s)), resto = BASE_DDL.filter(s => !/^alter table/i.test(s));
          for (const s of alt) await DB.prepare(s).run().catch(() => {});
          let falhas = 0;
          await DB.batch([...resto.map(s => DB.prepare(s)), DB.prepare('create table if not exists schema_versao (k text primary key, v text)')])
            .catch(async () => { for (const s of resto) await DB.prepare(s).run().catch(() => { falhas++; }); await DB.prepare('create table if not exists schema_versao (k text primary key, v text)').run(); });
          // só marca como feito se nada falhou (antes marcava mesmo com o banco recusando, e a migração se perdia)
          if (!falhas) await DB.prepare("insert or replace into schema_versao(k, v) values('base', ?)").bind(ver).run();
        } catch (e) { console.log('BASE_DDL', e && e.message); }
      }
      basePronta = true;
    }
    // 11/12/2026: os recálculos de padrão rodam depois da resposta (não seguram o acesso de quem está usando)
    if (!rtPadraoFeito) { rtPadraoFeito = true; const pr = rtPadrao(DB); if (ctx) ctx.waitUntil(pr); else await pr; }
    if (Date.now() - ultPadraoVivo > 10 * 60e3) { ultPadraoVivo = Date.now(); const pr = padraoVivo(DB); if (ctx) ctx.waitUntil(pr); else await pr; }
    try {
      await autoPausa(DB).catch(e => console.log('autoPausa', e && e.message));
      // ---------- cópia de teste (12/12/2026): o admin exporta as tabelas do Cerne pra carregar no cerne-teste
      if (p === '/api/admin/clone/esquema' && usuario.admin) {
        const objs = (await env.DB.prepare("select type, name, tbl_name, sql from sqlite_master where sql is not null and name not like 'sqlite_%' and name not like '_cf_%' order by type='table' desc, rowid").all()).results.filter(o => !CLONE_FORA.includes(o.tbl_name));
        const tabs = []; for (const o of objs.filter(o => o.type === 'table')) tabs.push({ t: o.name, n: (await env.DB.prepare(`select count(*) n from "${o.name}"`).first()).n });
        return json(req, { esquema: objs, tabelas: tabs, fora: CLONE_FORA });
      }
      if (p === '/api/admin/clone/dados' && usuario.admin) {
        const t = q('t') || '', off = Math.max(0, parseInt(q('off')) || 0), lim = Math.min(500, Math.max(1, parseInt(q('lim')) || 200));
        if (CLONE_FORA.includes(t) || !(await env.DB.prepare("select 1 x from sqlite_master where type='table' and name=?").bind(t).first())) return json(req, { erro: 'Tabela não pode ser copiada' }, 400);
        return json(req, { rows: (await env.DB.prepare(`select * from "${t}" order by rowid limit ? offset ?`).bind(lim, off).all()).results });
      }
      // ---------- usuários
      // 22/12/2026: estufa por lote (apontamento novo). Umidade e peso de cada peça na entrada e na saída.
      if (p === '/api/estufa' && req.method === 'GET') {
        return json(req, await all(DB, `select ep.id, ep.lote_id, l.linha, l.entrada_em lote_em, ep.op_id, o.codigo, i.nome item_nome, ep.umidade_ent, ep.peso_ent, ep.entrada_em, ep.umidade_sai, ep.peso_sai, ep.saida_em
          from estufa_peca ep join estufa_lote l on l.id=ep.lote_id join op o on o.id=ep.op_id join item i on i.id=o.item_id
          where ep.saida_em is null or ep.saida_em >= datetime('now','-2 days') order by l.id desc, i.nome`));
      }
      if (p === '/api/estufa/entrada' && req.method === 'POST') {
        const pecas = Array.isArray(body.pecas) ? body.pecas.filter(x => x && x.op_id) : [];
        if (!pecas.length) return json(req, { erro: 'Escolha pelo menos uma peça' }, 400);
        const nome = (usuario && usuario.nome) || null, n = x => (x === '' || x === null || x === undefined || isNaN(+x)) ? null : +x;
        const l = await DB.prepare('insert into estufa_lote(linha, obs, criado_nome) values(?,?,?) returning id').bind(body.linha === 'cm' ? 'cm' : 'bf', body.obs || null, nome).first();
        await DB.batch(pecas.map(x => DB.prepare('insert into estufa_peca(lote_id, op_id, umidade_ent, peso_ent, usuario_nome) values(?,?,?,?,?)').bind(l.id, +x.op_id, n(x.umidade), n(x.peso), nome)));
        return json(req, { ok: true, lote_id: l.id });
      }
      if (p === '/api/estufa/saida' && req.method === 'POST') {
        const n = x => (x === '' || x === null || x === undefined || isNaN(+x)) ? null : +x;
        const r = await DB.prepare("update estufa_peca set umidade_sai=?, peso_sai=?, saida_em=datetime('now'), usuario_nome=coalesce(?, usuario_nome) where op_id=? and saida_em is null").bind(n(body.umidade), n(body.peso), (usuario && usuario.nome) || null, +body.op_id).run();
        return json(req, { ok: true, achou: r.meta.changes });
      }
      // 23/12/2026 prévia da Nova OP de banco (processo 2027): blocos do pátio, blocos da mesma madeira pra troca, etapas e tempos do SENAI
      if (p === '/api/banco27/previa') {
        const it = await one(DB, 'select * from item where id=?', Number(q('item_id')));
        if (!it) return json(req, { erro: 'Item não encontrado' }, 404);
        const sal = id => `coalesce((select sum(qtd) from estoque_mov where item_id=${id} and deposito_id=${DEP_PATIO}),0)`;
        const [comps, alt, t, rot, pa, letras] = await Promise.all([
          all(DB, `select c.insumo_id, c.qtd, i.nome, ${sal('c.insumo_id')} saldo from composicao c join item i on i.id=c.insumo_id where c.item_id=?`, it.id),
          it.madeira ? all(DB, `select i.id, i.nome, ${sal('i.id')} saldo from item i where i.tipo='Matéria-prima' and i.nome like 'Bloco %' and i.madeira=? and coalesce(i.ativo,1)=1 order by i.nome`, it.madeira) : [],
          all(DB, 'select letra, etapa, minutos from senai_tempo where modelo=? and madeira=?', it.familia || '', it.madeira || ''),
          all(DB, 'select r.operacao_tipo_id, r.tempo_min from roteiro r where r.item_id=?', it.id),
          one(DB, 'select coalesce(sum(qtd),0) s from estoque_mov where item_id=? and deposito_id=?', it.id, DEP_PA),
          all(DB, "select letra from banco_componente where modelo=? order by instr('AEPB', letra)", it.familia || '')]);
        return json(req, { item: { id: it.id, nome: it.nome, familia: it.familia, madeira: it.madeira }, comps, alternativas: alt.filter(a => a.saldo > 0.0001), tempos: t, roteiro: rot, pa: pa ? pa.s : 0, letras: letras.map(r => r.letra), processo27: t.length > 0 && letras.length > 0 });
      }
      if (p === '/api/processo2027') {
      // passo 1 do processo 2027 (22/12): só leitura, pra conferir o que foi criado no banco
        const [cods, comps, bc, bt, lotes] = await Promise.all(['select tipo, count(*) n from codigo_senai group by tipo', 'select * from componente', 'select * from banco_componente order by modelo, letra', 'select * from banco_tempo order by modelo, letra, etapa', 'select count(*) n from estufa_lote'].map(s => DB.prepare(s).all().then(r => r.results)));
        return json(req, { codigos: cods, componentes: comps, banco_componente: bc, banco_tempo: bt, estufa_lotes: lotes[0].n });
      }
      if (p === '/api/eu') return json(req, usuario);
      if (p === '/api/auth/sair' && req.method === 'POST') {
        const tok = req.headers.get('X-Token'); if (tok) await DB.prepare('delete from sessao where token_hash=?').bind(await sha256(tok)).run();
        return json(req, { ok: true });
      }
      if (p === '/api/auth/senha' && req.method === 'POST') {
        const u = await one(DB, 'select * from usuario where id=?', usuario.id);
        if (!u) return json(req, { erro: 'Entre com seu usuário para trocar a senha' }, 400);
        if (await hashSenha(String(body.atual || ''), u.salt) !== u.senha_hash) return json(req, { erro: 'Senha atual errada' }, 400);
        if (String(body.nova || '').length < 6) return json(req, { erro: 'A senha nova precisa de pelo menos 6 caracteres' }, 400);
        const salt = crypto.randomUUID();
        await DB.prepare('update usuario set senha_hash=?, salt=? where id=?').bind(await hashSenha(String(body.nova), salt), salt, u.id).run();
        return json(req, { ok: true });
      }
      if (p.startsWith('/api/usuarios') && !usuario.admin) return json(req, { erro: 'Só o administrador mexe em usuários' }, 403);
      if (p === '/api/usuarios' && req.method === 'GET') {
        return json(req, { max: MAX_USUARIOS, usados: (await one(DB, USADOS)).n, eu: usuario.id, telas: TELAS, lista: (await all(DB, `select id, login, nome, admin, ativo, criado_em, permissoes,
          (select max(criado_em) from sessao where usuario_id=usuario.id) ultimo_acesso from usuario order by admin desc, ativo desc, nome`)).map(u => ({ ...u, permissoes: u.admin ? TELAS : lePerm(u.permissoes) })) });
      }
      if (p === '/api/usuarios' && req.method === 'POST') {
        const login = String(body.login || '').trim().toLowerCase();
        if (!loginOk(login)) return json(req, { erro: 'Usuário: de 3 a 30 letras minúsculas, números, ponto ou traço (sem espaço)' }, 400);
        if (String(body.senha || '').length < 6) return json(req, { erro: 'A senha precisa de pelo menos 6 caracteres' }, 400);
        if ((await one(DB, USADOS)).n >= MAX_USUARIOS) return json(req, { erro: `Já tem ${MAX_USUARIOS} usuários ativos (o máximo). Desative um antes.` }, 400);
        if (await one(DB, 'select id from usuario where login=?', login)) return json(req, { erro: 'Esse usuário já existe' }, 400);
        const salt = crypto.randomUUID();
        await DB.prepare('insert into usuario(login, nome, senha_hash, salt, admin, permissoes) values(?,?,?,?,0,?)').bind(login, String(body.nome || '').trim() || login, await hashSenha(String(body.senha), salt), salt, JSON.stringify(Array.isArray(body.permissoes) ? lePerm(JSON.stringify(body.permissoes)) : TELAS.filter(t => t !== 'fin'))).run();
        if (body.admin) await DB.prepare('update usuario set admin=1 where login=?').bind(login).run();
        return json(req, { ok: true });
      }
      if ((m = p.match(/^\/api\/usuarios\/(\d+)$/)) && req.method === 'POST') {
        const u = await one(DB, 'select * from usuario where id=?', Number(m[1]));
        if (!u) return json(req, { erro: 'Usuário não encontrado' }, 404);
        const ativo = body.ativo === undefined ? u.ativo : (body.ativo ? 1 : 0), admin = body.admin === undefined ? u.admin : (body.admin ? 1 : 0);
        if ((!ativo || !admin) && u.id === (await one(DB, 'select min(id) id from usuario where admin=1')).id && u.id !== usuario.id) return json(req, { erro: 'O administrador principal não pode ser desativado nem perder o acesso de administrador' }, 400);
        if (u.id === usuario.id && (!ativo || !admin)) return json(req, { erro: 'Você não pode tirar o seu próprio acesso de administrador nem se desativar' }, 400);
        if (u.admin && u.ativo && (!ativo || !admin) && (await one(DB, 'select count(*) n from usuario where admin=1 and ativo=1')).n <= 1) return json(req, { erro: 'Precisa ficar pelo menos um administrador ativo' }, 400);
        if (ativo && !u.ativo && (await one(DB, USADOS)).n >= MAX_USUARIOS) return json(req, { erro: `Já tem ${MAX_USUARIOS} usuários ativos (o máximo)` }, 400);
        const st = [DB.prepare('update usuario set admin=? where id=?').bind(admin, u.id), DB.prepare('update usuario set nome=?, ativo=?, permissoes=? where id=?').bind(body.nome === undefined ? u.nome : (String(body.nome).trim() || u.nome), ativo, Array.isArray(body.permissoes) ? JSON.stringify(lePerm(JSON.stringify(body.permissoes))) : u.permissoes, u.id)];
        if (body.senha) {
          if (String(body.senha).length < 6) return json(req, { erro: 'A senha precisa de pelo menos 6 caracteres' }, 400);
          const salt = crypto.randomUUID();
          st.push(DB.prepare('update usuario set senha_hash=?, salt=? where id=?').bind(await hashSenha(String(body.senha), salt), salt, u.id));
        }
        if (body.senha || !ativo) st.push(DB.prepare('delete from sessao where usuario_id=?').bind(u.id));
        await DB.batch(st);
        return json(req, { ok: true });
      }

      // ---------- clientes (cadastro pra nota fiscal; trazidos do Sensio) e dados fiscais dos itens
      if (p === '/api/clientes' && req.method === 'GET') {
        const s = '%' + (q('q') || '').trim() + '%', d = (q('q') || '').replace(/\D/g, '');
        return json(req, await all(DB, `select * from cliente where ativo=1 and (nome like ? or razao like ? ${d.length >= 3 ? "or replace(replace(replace(doc,'.',''),'-',''),'/','') like ?" : ''}) order by nome limit 60`, s, s, ...(d.length >= 3 ? ['%' + d + '%'] : [])));
      }
      if ((m = p.match(/^\/api\/clientes\/(\d+)$/)) && req.method === 'GET') {
        const c = await one(DB, 'select * from cliente where id=?', Number(m[1]));
        return c ? json(req, c) : json(req, { erro: 'Cliente não encontrado' }, 404);
      }
      if (p === '/api/clientes' && req.method === 'POST') {
        const f = ['nome', 'razao', 'doc', 'natureza', 'ie', 'email', 'telefone', 'endereco', 'numero', 'complemento', 'bairro', 'cep', 'cidade', 'uf'];
        const v = Object.fromEntries(f.map(k => [k, String(body[k] ?? '').trim() || null]));
        if (!v.nome) return json(req, { erro: 'Coloque o nome do cliente' }, 400);
        if (v.uf) v.uf = v.uf.toUpperCase().slice(0, 2);
        if (Number(body.id)) { await DB.prepare(`update cliente set ${f.map(k => k + '=?').join(', ')} where id=?`).bind(...f.map(k => v[k]), Number(body.id)).run(); return json(req, { ok: true, id: Number(body.id) }); }
        const r = await DB.prepare(`insert into cliente(${f.join(', ')}) values(${f.map(() => '?').join(',')})`).bind(...f.map(k => v[k])).run();
        return json(req, { ok: true, id: r.meta.last_row_id });
      }
      if (p === '/api/clientes/importar' && req.method === 'POST') {
        if (!usuario.admin) return json(req, { erro: 'Só o administrador' }, 403);
        const L = Array.isArray(body.clientes) ? body.clientes : [];
        await DB.batch(L.map(c => DB.prepare(`insert into cliente(sensio_id, nome, razao, doc, natureza, ie, email, telefone, endereco, numero, complemento, bairro, cep, cidade, uf, vendedor)
          values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) on conflict(sensio_id) do update set nome=excluded.nome, razao=excluded.razao, doc=excluded.doc, natureza=excluded.natureza, ie=excluded.ie, email=excluded.email,
          telefone=excluded.telefone, endereco=excluded.endereco, numero=excluded.numero, complemento=excluded.complemento, bairro=excluded.bairro, cep=excluded.cep, cidade=excluded.cidade, uf=excluded.uf, vendedor=excluded.vendedor`)
          .bind(String(c.sensio_id), c.nome || '(sem nome)', c.razao || null, c.doc || null, c.natureza || null, c.ie || null, c.email || null, c.telefone || null, c.endereco || null, c.numero || null, c.complemento || null, c.bairro || null, c.cep || null, c.cidade || null, c.uf || null, c.vendedor || null)));
        return json(req, { ok: true, n: L.length });
      }
      if ((m = p.match(/^\/api\/pedidos\/([^/]+)\/cliente$/)) && req.method === 'POST') {
        const r = await DB.prepare('update pedido set cliente_id=? where numero=?').bind(Number(body.cliente_id) || null, decodeURIComponent(m[1])).run();
        return json(req, { ok: true });
      }
      if (p === '/api/itens/produtos-sensio' && req.method === 'POST') { // 09/12: cria no Cerne produtos que só existem no Sensio (ex.: "- Brinde"), copiando família/madeira/NCM da peça normal
        if (!usuario.admin) return json(req, { erro: 'Só o administrador' }, 403);
        const feitos = [], ja = [];
        for (const x of (body.itens || [])) {
          const codigo = String(x.codigo || '').trim(), nome = String(x.nome || '').trim();
          if (!codigo || !nome) continue;
          if (await one(DB, 'select id from item where codigo=?', codigo)) { ja.push(codigo); continue; }
          const base = await one(DB, "select * from item where tipo='Produto' and nome=?", nome.replace(/\s*-\s*(Brinde|Estoque Especial)\s*$/i, '').trim());
          await DB.prepare("insert into item(codigo, nome, tipo, familia, madeira, ncm, origem, unidade, preco, ativo, produz) values(?,?,'Produto',?,?,?,?,?,?,1,0)")
            .bind(codigo, nome, base ? base.familia : null, base ? base.madeira : null, base ? base.ncm : null, base ? base.origem : null, base ? base.unidade : 'UN', x.preco != null ? Number(x.preco) : (base ? base.preco : null)).run();
          feitos.push(codigo + ' ' + nome + (base ? '' : ' (sem peça normal)'));
        }
        return json(req, { ok: true, criados: feitos, ja_existiam: ja });
      }
      if (p === '/api/itens/fiscal/importar' && req.method === 'POST') {
        if (!usuario.admin) return json(req, { erro: 'Só o administrador' }, 403);
        const L = Array.isArray(body.itens) ? body.itens : [];
        await DB.batch(L.map(x => DB.prepare('update item set ncm=coalesce(?, ncm), origem=coalesce(?, origem), unidade=coalesce(?, unidade), peso_liquido=coalesce(?, peso_liquido), peso_bruto=coalesce(?, peso_bruto) where codigo=?')
          .bind(x.ncm || null, x.origem ?? null, x.unidade || null, Number(x.peso_liquido) || null, Number(x.peso_bruto) || null, x.codigo)));
        return json(req, { ok: true, n: L.length });
      }
      if ((m = p.match(/^\/api\/itens\/(\d+)\/fiscal$/)) && req.method === 'POST') {
        const ncm = String(body.ncm || '').replace(/\D/g, '');
        if (ncm && ncm.length !== 8) return json(req, { erro: 'NCM tem 8 números (ex.: 44192000)' }, 400);
        await DB.prepare('update item set ncm=?, origem=? where id=?').bind(ncm || null, body.origem === '' || body.origem === undefined ? null : Number(body.origem), Number(m[1])).run();
        return json(req, { ok: true });
      }

      // ---------- base
      if (p === '/api/base') {
        const [estagios, tipos, setores, funcionarios, depositos] = await Promise.all([
          all(DB, 'select * from estagio order by ordem'), all(DB, 'select * from operacao_tipo order by id'),
          all(DB, 'select * from setor order by id'), all(DB, 'select f.*, exists(select 1 from ponto_rosto r where r.funcionario_id=f.id and r.foto is not null) tem_foto from funcionario f where f.ativo=1 order by f.nome'),
          all(DB, 'select * from deposito order by id')]);
        return json(req, { estagios, tipos, setores, funcionarios, depositos });
      }
      if (p === '/api/funcionarios' && req.method === 'GET') {
        return json(req, await all(DB, 'select f.*, s.nome setor from funcionario f left join setor s on s.id=f.setor_id order by f.ativo desc, s.id, f.nome'));
      }
      if (p === '/api/funcionarios' && req.method === 'POST') {
        if (!body.nome) return json(req, { erro: 'Nome obrigatório' }, 400);
        await DB.prepare('insert into funcionario(nome, setor_id) values(?,?)').bind(body.nome.trim(), body.setor_id || null).run();
        return json(req, { ok: true });
      }
      if ((m = p.match(/^\/api\/funcionarios\/(\d+)\/dados$/)) && req.method === 'POST') { // 22/12: nome completo / matrícula / cargo (do holerite)
        const t = v => (v === undefined ? undefined : String(v || '').trim() || null), up = [], vs = [];
        for (const k of ['nome_completo', 'matricula', 'cargo']) { const v = t(body[k]); if (v !== undefined) { up.push(k + '=?'); vs.push(v); } }
        if (!up.length) return json(req, { erro: 'Nada pra salvar' }, 400);
        await DB.prepare(`update funcionario set ${up.join(', ')} where id=?`).bind(...vs, Number(m[1])).run();
        return json(req, { ok: true });
      }
      if ((m = p.match(/^\/api\/funcionarios\/(\d+)$/)) && req.method === 'POST') {
        if (!body.nome) return json(req, { erro: 'Nome obrigatório' }, 400);
        await DB.prepare('update funcionario set nome=?, setor_id=?, ativo=?, ponto_livre=? where id=?').bind(body.nome.trim(), body.setor_id || null, body.ativo ? 1 : 0, body.ponto_livre ? 1 : 0, Number(m[1])).run();
        return json(req, { ok: true });
      }

      // ---------- assiduidade (sem registro = presente)
      if (p === '/api/presenca' && req.method === 'GET') {
        if (q('de')) return json(req, await all(DB, 'select pr.*, f.nome, s.nome setor from presenca pr join funcionario f on f.id=pr.funcionario_id left join setor s on s.id=f.setor_id where pr.data between ? and ? and pr.status is not null order by pr.data, f.nome', q('de'), q('ate')));
        return json(req, await all(DB, 'select * from presenca where data=?', q('data')));
      }
      if (p === '/api/presenca' && req.method === 'POST') {
        if (!body.data || !body.funcionario_id) return json(req, { erro: 'Data e pessoa' }, 400);
        if (!body.status || body.status === 'presente') await DB.prepare('delete from presenca where data=? and funcionario_id=?').bind(body.data, body.funcionario_id).run();
        else await DB.prepare(`insert into presenca(data, funcionario_id, falta, status, minutos, obs) values(?,?,?,?,?,?)
            on conflict(data, funcionario_id) do update set falta=excluded.falta, status=excluded.status, minutos=excluded.minutos, obs=excluded.obs, auto=0`)
          .bind(body.data, body.funcionario_id, body.status.startsWith('falta') ? 1 : 0, body.status, body.minutos || null, body.obs || null).run();
        return json(req, { ok: true });
      }
      if (p === '/api/presenca/resumo') {
        return json(req, await all(DB, `select f.id, f.nome, s.nome setor,
            coalesce(sum(pr.status='falta_justificada'),0) falta_just, coalesce(sum(pr.status='falta_injustificada'),0) falta_injust,
            coalesce(sum(pr.status='atestado'),0) atestado, coalesce(sum(pr.status='atraso'),0) atrasos, coalesce(sum(case when pr.status='atraso' then pr.minutos end),0) min_atraso,
            coalesce(sum(pr.status='folga'),0) folgas
          from funcionario f left join setor s on s.id=f.setor_id left join presenca pr on pr.funcionario_id=f.id and pr.data between ? and ?
          where f.ativo=1 group by f.id order by s.id, f.nome`, q('de'), q('ate')));
      }

      // ---------- relógio de ponto
      if (p.startsWith('/api/ponto')) {
        await fecharPonto(DB).catch(e => console.log('fecharPonto', e && e.message));
      }
      if (p === '/api/ponto/quadro') {
        const [fs, bs, b] = await Promise.all([all(DB, 'select f.id, f.nome, f.setor_id, s.nome setor, f.pin_hash is not null tem_pin, (select count(*) from ponto_rosto r where r.funcionario_id=f.id) rostos, coalesce(f.ponto_livre,0) livre, coalesce(f.noturno,0) noturno from funcionario f left join setor s on s.id=f.setor_id where f.ativo=1 order by f.nome'),
          all(DB, 'select funcionario_id, data, hora, tipo_manual from ponto where data>=? and anulado=0 order by hora', dIso(new Date(Date.parse(hojeManaus() + 'T12:00:00Z') - 864e5))), pontoBase(DB)]);
        const hoje0 = hojeManaus(), ontem0 = dIso(new Date(Date.parse(hoje0 + 'T12:00:00Z') - 864e5)), relog = minManaus(agora());
        return json(req, { hoje: hoje0, trava: b.trava, pessoas: fs.map(f => { const dt = f.noturno && relog < NOITE_ATE ? ontem0 : hoje0, bx = bs.filter(x => x.funcionario_id === f.id && x.data === dt), h = bx.map(x => hhmm(minManaus(x.hora)));
          const jj = f.livre ? null : b.jorDe(f.id, dowDe(dt), dt), ms = bx.map(x => minTurno(x.hora, dt)), nw = minTurno(agora(), dt), fz = bx.map(x => x.tipo_manual), T = tiposDia(ms, jj, f.livre, fz), T2 = tiposDia([...ms, Math.max(nw, ms[ms.length - 1] || 0)], jj, f.livre, fz);
          return { ...f, tem_pin: !!f.tem_pin, tem_rosto: f.rostos > 0, batidas: h, tipos: T.tipos, dentro: T.aberto, proxima: T2.tipos[T2.tipos.length - 1] }; }) });
      }
      if (p === '/api/ponto/fora') { // quem não pode iniciar etapa (trava ligada): usa o ponto e não está dentro
        const b = await pontoBase(DB); if (!b.trava) return json(req, { trava: false, ids: [] });
        const [fs, dn] = await Promise.all([all(DB, 'select f.id from funcionario f where f.ativo=1 and coalesce(f.ponto_livre,0)=0 and ' + USA_PONTO), pontoDentro(DB)]);
        const den = new Set(dn.filter(x => x.n % 2 === 1).map(x => x.funcionario_id));
        return json(req, { trava: true, ids: fs.map(f => f.id).filter(id => !den.has(id)) });
      }
      if (p === '/api/ponto/bater' && req.method === 'POST') {
        const f = await one(DB, 'select * from funcionario where id=? and ativo=1', Number(body.funcionario_id));
        if (!f) return json(req, { erro: 'Pessoa não encontrada' }, 400);
        let metodo = 'tablet', dist = null;
        if (body.descritor !== undefined) {
          if (!descOk(body.descritor)) return json(req, { erro: 'Rosto não lido. Tente de novo.' }, 400);
          const rs = await all(DB, 'select descritor from ponto_rosto where funcionario_id=?', f.id);
          if (!rs.length) return json(req, { erro: f.nome + ' não tem rosto cadastrado' }, 400);
          dist = Math.min(...rs.map(r => distRosto(body.descritor, JSON.parse(r.descritor))));
          if (dist > LIMIAR_ROSTO) return json(req, { erro: 'O rosto não confere com o de ' + f.nome + '. Tente de novo ou use o PIN.' }, 400);
          if (!(typeof body.foto === 'string' && body.foto.startsWith('data:image/'))) return json(req, { erro: 'Faltou a foto' }, 400);
          metodo = 'rosto';
        } else {
          if (!f.pin_hash) return json(req, { erro: f.nome + ' não tem PIN. Bata pelo rosto ou peça um PIN ao administrador.' }, 400);
          if (await pinHash(f.id, String(body.pin || '')) !== f.pin_hash) return json(req, { erro: 'PIN errado' }, 400);
        }
        const hoje = f.noturno && minManaus(agora()) < NOITE_ATE ? dIso(new Date(Date.parse(hojeManaus() + 'T12:00:00Z') - 864e5)) : hojeManaus(); // turno da noite: de madrugada ainda é o turno de ontem
        const ant = await all(DB, 'select hora, tipo_manual from ponto where funcionario_id=? and data=? and anulado=0 order by hora', f.id, hoje);
        if (ant.length && minDesde(ant[ant.length - 1].hora) < 2) return json(req, { erro: 'Você acabou de bater o ponto (' + hhmm(minManaus(ant[ant.length - 1].hora)) + ')' }, 400);
        const now = agora(), bB = await pontoBase(DB), jB = f.ponto_livre ? null : bB.jorDe(f.id, dowDe(hoje), hoje), antMin = ant.map(x => minTurno(x.hora, hoje)), nowMin = minTurno(now, hoje);
        const TA = tiposDia(antMin, jB, f.ponto_livre, ant.map(x => x.tipo_manual)), TB = tiposDia([...antMin, nowMin], jB, f.ponto_livre, ant.map(x => x.tipo_manual)), tipo = TB.tipos[TB.tipos.length - 1];
        // janela do almoço: saída só até almoço+25; volta só a partir de almoço+50 (no meio não deixa bater)
        if (jB && jB.saida_almoco && jB.saida && !bB.fer.has(hoje)) { const sa = hm(jB.saida_almoco), ate = sa + ALM_SAIDA_ATE, vol = sa + ALM_VOLTA_DE;
          if (tipo === 'Saída almoço' && nowMin > ate) return json(req, { erro: `Fora do horário do almoço. A saída do almoço é até ${hhmm(ate)}; a volta, a partir de ${hhmm(vol)}.`, bloqueado: true, tipo: 'Volta almoço', a_partir: hhmm(vol), msg: `A saída do almoço é até ${hhmm(ate)}. A volta do almoço só a partir das ${hhmm(vol)}.` }, 400);
          if (tipo === 'Volta almoço' && TA.tipos[TA.tipos.length - 1] === 'Saída almoço' && nowMin < vol) return json(req, { erro: `Volta do almoço só a partir das ${hhmm(vol)}.`, bloqueado: true, tipo, a_partir: hhmm(vol), msg: `A volta do almoço só pode ser batida a partir das ${hhmm(vol)}.` }, 400); }
        // horário: saída do almoço só a partir da hora do almoço; saída só a partir da hora de saída. Antes disso, só com código de saída antecipada (uso único, gerado pelo administrador)
        let antecipada = null;
        { const b0 = await pontoBase(DB), j0 = b0.jorDe(f.id, dowDe(hoje), hoje), agoraMin = minManaus(now);
          const lim = f.ponto_livre || !j0 || !j0.entrada || b0.fer.has(hoje) ? null : tipo === 'Saída almoço' ? (j0.saida_almoco || j0.saida) : tipo === 'Saída' ? j0.saida : null;
          if (lim && (j0.escala ? nowMin < fimJ(j0) : agoraMin < hm(lim))) {
            const cod = String(body.codigo || '').trim();
            const tem = await one(DB, "select count(*) n from ponto_codigo where funcionario_id=? and data=? and usado_em is null and coalesce(tipo,'')<>'extra'", f.id, hoje);
            if (!tem.n) return json(req, { erro: `${tipo} só a partir das ${lim}. Não dá pra bater antes sem o administrador liberar a saída antecipada.`, bloqueado: true, tipo, a_partir: lim }, 400);
            if (!cod) return json(req, { erro: `${tipo} antes das ${lim}: digite o código de saída antecipada.`, precisa_codigo: true, tipo, a_partir: lim }, 400);
            const c = await one(DB, "select * from ponto_codigo where funcionario_id=? and data=? and codigo_hash=? and usado_em is null and coalesce(tipo,'')<>'extra'", f.id, hoje, await codHash(f.id, hoje, cod));
            if (!c) return json(req, { erro: 'Código errado, já usado ou não é de hoje', precisa_codigo: true, tipo, a_partir: lim }, 400);
            antecipada = c;
          } }
        // 11/12: hora extra (produção) só conta com código. Se o administrador gerou um código de hora extra pra hoje, a saída depois do horário pede o código;
        // sem código (ou "bater sem hora extra") a batida entra, mas o tempo depois do horário não conta. Sem código gerado, bate normal (e não conta).
        let extraCod = null;
        if ((tipo === 'Saída' || tipo === 'Saída extra') && jB && jB.entrada && jB.saida && !bB.fer.has(hoje) && !bB.adm.has(f.id) && !bB.banco.has(f.id) && nowMin > fimJ(jB) + bB.tol) {
          const tem = await one(DB, "select count(*) n from ponto_codigo where funcionario_id=? and data=? and usado_em is null and tipo='extra'", f.id, hoje);
          if (tem.n && !body.sem_extra) {
            const cod = String(body.codigo || '').trim();
            if (!cod) return json(req, { erro: 'Hora extra: digite o código de autorização.', precisa_codigo: true, extra: true, tipo }, 400);
            const c = await one(DB, "select * from ponto_codigo where funcionario_id=? and data=? and codigo_hash=? and usado_em is null and tipo='extra'", f.id, hoje, await codHash(f.id, hoje, cod));
            if (!c) return json(req, { erro: 'Código errado, já usado ou não é de hoje', precisa_codigo: true, extra: true, tipo }, 400);
            extraCod = c;
          } }
        const foto = typeof body.foto === 'string' && body.foto.startsWith('data:image/') && body.foto.length < 400000 ? body.foto : null;
        const vv = body.vivo && typeof body.vivo === 'object' ? 'vivo ' + Number(body.vivo.real).toFixed(2) + '/' + Number(body.vivo.live).toFixed(2) : null;
        const obsB = [dist === null ? null : 'rosto (distância ' + dist.toFixed(2) + ')', vv, antecipada ? 'saída antecipada autorizada por ' + (antecipada.criado_por || '?') + (antecipada.motivo ? ': ' + antecipada.motivo : '') : null,
          extraCod ? 'hora extra autorizada por ' + (extraCod.criado_por || '?') + (extraCod.motivo ? ': ' + extraCod.motivo : '') : null].filter(Boolean).join(' · ') || null;
        const r = await DB.prepare("insert into ponto(funcionario_id, data, hora, origem, obs, usuario_nome, extra_ok) values(?,?,?,?,?,?,?)").bind(f.id, hoje, now, metodo, obsB, usuario.nome || usuario.login, extraCod ? 1 : null).run();
        const st = foto ? [DB.prepare('insert into ponto_foto(ponto_id, foto) values(?,?)').bind(r.meta.last_row_id, foto)] : [];
        if (antecipada) st.push(DB.prepare('update ponto_codigo set usado_em=?, ponto_id=? where id=?').bind(now, r.meta.last_row_id, antecipada.id));
        if (extraCod) st.push(DB.prepare('update ponto_codigo set usado_em=?, ponto_id=? where id=?').bind(now, r.meta.last_row_id, extraCod.id));
        await assidPeloPonto(DB, hoje, hoje, f.id).catch(() => 0); // atraso de hoje na hora
        const pausou = [];
        if (TA.aberto && !ABRE.has(tipo)) { // saiu: pausa a etapa que estava rodando
          const motivo = tipo === 'Saída almoço' && !f.ponto_livre ? 'Almoço / intervalo' : 'Fim do expediente';
          const rs = await all(DB, `select oo.id, oo.op_id, oo.inicio_atual, t.nome, op.codigo from op_operacao oo join operacao_tipo t on t.id=oo.operacao_tipo_id join op on op.id=oo.op_id
            where oo.funcionario_id=? and oo.status='produzindo' and t.espera=0`, f.id);
          for (const o of rs) { pausou.push(o.nome + ' da OP ' + o.codigo);
            st.push(DB.prepare("update op_operacao set status='pausado', minutos=minutos+?, inicio_atual=null where id=? and status='produzindo'").bind(minDesde(o.inicio_atual), o.id),
              DB.prepare('insert into op_pausa(op_operacao_id, motivo, obs, funcionario_id) values(?,?,?,?)').bind(o.id, motivo, 'pausa automática pelo ponto', f.id),
              evento(DB, o.op_id, `${f.nome} bateu ${tipo.toLowerCase()} no ponto: ${o.nome} pausada (${motivo})`)); }
        }
        if (st.length) await DB.batch(st);
        const b = await pontoBase(DB), j = b.jorDe(f.id, dowDe(hoje), hoje), m = minManaus(now);
        const atraso = ant.length === 0 && !f.ponto_livre && j && j.entrada && !b.fer.has(hoje) ? Math.max(0, Math.round(m - hm(j.entrada))) : 0;
        return json(req, { ok: true, funcionario_id: f.id, nome: f.nome, tipo, hora: hhmm(m), atraso: atraso > b.tol ? atraso : 0, pausou, sem_foto: !foto, antecipada: !!antecipada, extra: !!extraCod });
      }
      if (p === '/api/ponto/codigo' && req.method === 'POST') { // código de saída antecipada: 6 números, só hoje, uso único
        const f = await one(DB, 'select * from funcionario where id=?', Number(body.funcionario_id)); if (!f) return json(req, { erro: 'Pessoa não encontrada' }, 400);
        if (!String(body.motivo || '').trim()) return json(req, { erro: 'Escreva o motivo da saída antecipada' }, 400);
        const hoje = hojeManaus(), n = new Uint32Array(1); crypto.getRandomValues(n); const cod = String(100000 + n[0] % 900000);
        await DB.prepare('insert into ponto_codigo(funcionario_id, data, codigo_hash, motivo, criado_por, tipo) values(?,?,?,?,?,?)').bind(f.id, hoje, await codHash(f.id, hoje, cod), String(body.motivo).trim(), usuario.nome || usuario.login, body.tipo === 'extra' ? 'extra' : null).run();
        return json(req, { ok: true, codigo: cod, nome: f.nome, data: hoje, tipo: body.tipo === 'extra' ? 'extra' : null });
      }
      if (p === '/api/ponto/codigos') {
        return json(req, await all(DB, `select c.id, c.funcionario_id, f.nome, c.motivo, c.criado_por, c.criado_em, c.usado_em, c.tipo from ponto_codigo c join funcionario f on f.id=c.funcionario_id where c.data=? order by c.id desc`, q('data') || hojeManaus()));
      }
      if (p === '/api/ponto/rostos') { // descritores pro tablet reconhecer
        const rs = await all(DB, 'select r.funcionario_id, r.descritor from ponto_rosto r join funcionario f on f.id=r.funcionario_id where f.ativo=1');
        return json(req, rs.map(r => ({ funcionario_id: r.funcionario_id, d: JSON.parse(r.descritor) })));
      }
      if (p === '/api/ponto/rosto' && req.method === 'POST') { // cadastrar (substitui os anteriores) ou apagar
        const f = await one(DB, 'select * from funcionario where id=?', Number(body.funcionario_id)); if (!f) return json(req, { erro: 'Pessoa não encontrada' }, 400);
        if (body.apagar) { await DB.prepare('delete from ponto_rosto where funcionario_id=?').bind(f.id).run(); return json(req, { ok: true }); }
        const ds = Array.isArray(body.descritores) ? body.descritores.filter(descOk) : [];
        if (ds.length < 3) return json(req, { erro: 'Faltaram fotos do rosto (precisa de pelo menos 3)' }, 400);
        const outros = await all(DB, 'select r.funcionario_id, r.descritor, f.nome from ponto_rosto r join funcionario f on f.id=r.funcionario_id where r.funcionario_id<>? and f.ativo=1', f.id);
        for (const o of outros) { const od = JSON.parse(o.descritor); if (ds.some(d => distRosto(d, od) < 0.42)) return json(req, { erro: 'Esse rosto ficou parecido demais com o de ' + o.nome + '. Cadastre de novo com boa luz, de frente.' }, 400); }
        const foto = typeof body.foto === 'string' && body.foto.startsWith('data:image/') && body.foto.length < 400000 ? body.foto : null;
        await DB.batch([DB.prepare('delete from ponto_rosto where funcionario_id=?').bind(f.id),
          ...ds.slice(0, 10).map((d, i) => DB.prepare('insert into ponto_rosto(funcionario_id, descritor, foto) values(?,?,?)').bind(f.id, JSON.stringify(d.map(x => Math.round(x * 1e5) / 1e5)), i === 0 ? foto : null))]);
        return json(req, { ok: true, n: Math.min(10, ds.length) });
      }
      if (p === '/api/ponto/dia') {
        const d = q('data') || hojeManaus();
        const fs = await all(DB, 'select f.id, f.nome, s.nome setor, f.pin_hash is not null tem_pin, (select count(*) from ponto_rosto r where r.funcionario_id=f.id) rostos from funcionario f left join setor s on s.id=f.setor_id where f.ativo=1 order by s.id, f.nome');
        const P = await pontoDias(DB, d, d, null);
        return json(req, { data: d, tolerancia: P.base.tol, jornada: P.base.jor[dowDe(d)], pessoas: fs.map(f => ({ id: f.id, nome: f.nome, setor: f.setor, tem_pin: !!f.tem_pin || f.rostos > 0, ...P.dia(f.id, d) })) });
      }
      if (p === '/api/ponto/semana') { // horas que o pessoal da produção ficou na fábrica na semana (relatório da semana)
        const hj = hojeManaus(), de = q('de') || hj, ate = (q('ate') || hj) < hj ? q('ate') : hj;
        const fs = await all(DB, `select f.id, f.nome, s.nome setor, s.id setor_id, (${USA_PONTO}) ponto from funcionario f join setor s on s.id=f.setor_id where f.ativo=1 and coalesce(s.producao,1)=1 order by s.id, f.nome`);
        if (!fs.length || de > ate) return json(req, { de, ate, pessoas: [] });
        const P = await pontoDias(DB, de, ate, fs.map(f => f.id));
        const pessoas = fs.map(f => { const t = { id: f.id, nome: f.nome, setor: f.setor, setor_id: f.setor_id, ponto: !!f.ponto, trabalhado: 0, previsto: 0, extra: 0, saldo: 0, esqueceu: 0, dias: 0 };
          for (let d = new Date(de + 'T12:00:00Z'); dIso(d) <= ate; d.setUTCDate(d.getUTCDate() + 1)) {
            const x = P.dia(f.id, dIso(d));
            const fora = x.presenca && /^(falta|atestado|folga)/.test(x.presenca.status || '');
            if (t.ponto && !x.fora_periodo) { t.trabalhado += x.trabalhado || 0; if ((x.batidas || []).some(b => !b.anulado)) t.dias++;
              if (!x.hoje) { t.previsto += x.previsto || 0; t.saldo += x.saldo || 0; if (x.saldo > 0) t.extra += x.saldo; if (x.incompleto) t.esqueceu++; } }
            else if (!x.hoje && !fora && (x.fora_periodo ? x.dow >= 1 && x.dow <= 5 && !x.feriado : x.util)) { t.trabalhado += x.fora_periodo ? 540 : (x.previsto || 0); t.dias++; t.jornada = (t.jornada || 0) + 1; } // sem ponto (ou antes do ponto começar): conta pela jornada
          }
          return t; });
        return json(req, { de, ate, pessoas });
      }
      if (p === '/api/ponto/espelho') {
        const mes = /^\d{4}-\d{2}$/.test(q('mes') || '') ? q('mes') : hojeManaus().slice(0, 7);
        const b0 = await pontoBase(DB), fd = b0.fecha; // fechamento: com dia 26, "novembro" = 27/10 a 26/11 (folha de ponto da OMAMA)
        const de = fd ? dIso(new Date(Date.UTC(+mes.slice(0, 4), +mes.slice(5, 7) - 2, fd + 1))) : mes + '-01';
        const fim = fd ? mes + '-' + String(fd).padStart(2, '0') : dIso(new Date(Date.UTC(+mes.slice(0, 4), +mes.slice(5, 7), 0)));
        const fid = Number(q('funcionario_id')) || null;
        const fs = await all(DB, `select f.id, f.nome, f.nome_completo, f.matricula, f.cargo, s.nome setor from funcionario f left join setor s on s.id=f.setor_id where ${fid ? 'f.id=' + fid : `f.ativo=1 and (${USA_PONTO} or exists (select 1 from ponto pp where pp.funcionario_id=f.id and pp.anulado=0 and pp.data between '${de}' and '${fim}'))`} order by s.id, f.nome`); // 22/12: quem ainda não bate (horário fixo lançado à mão) também sai na folha
        if (!fs.length) return json(req, { mes, pessoas: [] });
        const ini = b0.inicio < de ? b0.inicio : de;
        const P = await pontoDias(DB, ini, fim, fs.map(f => f.id));
        const pessoas = fs.map(f => {
          const dias = [], tot = { trabalhado: 0, previsto: 0, extra: 0, extra50: 0, extra100: 0, falta: 0, saldo: 0, atrasos: 0, faltas: 0 }; let banco = 0;
          for (let d = new Date(ini + 'T12:00:00Z'); dIso(d) <= fim; d.setUTCDate(d.getUTCDate() + 1)) {
            const ds = dIso(d), x = P.dia(f.id, ds), conta = !x.fora_periodo && !x.hoje;
            if (conta) banco += x.saldo;
            if (ds < de) continue;
            dias.push(x);
            if (!conta) continue;
            tot.trabalhado += x.trabalhado; tot.previsto += x.previsto; tot.saldo += x.saldo;
            if (x.saldo > 0) { tot.extra += x.saldo; if (!x.escala && (x.dow === 0 || x.feriado)) tot.extra100 += x.saldo; else tot.extra50 += x.saldo; } else tot.falta -= x.saldo; // extra paga: domingo/feriado 100%, resto 50%
            if (x.atraso > b0.tol && !b0.banco.has(f.id)) tot.atrasos++; if (x.util && !x.batidas.some(y => !y.anulado) && !(x.presenca && ABONA.includes(x.presenca.status))) tot.faltas++;
          }
          const bh = b0.banco.has(f.id); return { ...f, dias, tot, banco_horas: bh, banco: bh ? banco : null, jornada: b0.jf[f.id] ? [0, 1, 2, 3, 4, 5, 6].map(d => b0.jf[f.id][d] || { dia: d }) : null, escala: b0.esc[f.id] ? `Escala 12×36, ${b0.esc[f.id].entrada} às ${b0.esc[f.id].saida}` : null };
        });
        return json(req, { mes, de, ate: fim, inicio: b0.inicio, tolerancia: b0.tol, pessoas });
      }
      if (p === '/api/ponto/voz' || p === '/api/ponto/voz/gerar') { // voz do ElevenLabs ao bater: "Bom dia" + "Gizele" em dois áudios (gasta pouco crédito); cada pedaço é gerado uma vez e fica guardado
        const vozId = ((await one(DB, "select v from ponto_param where k='voz_id'")) || {}).v || VOZ_PADRAO;
        const gerar = async (txt, antes) => { const chave = vozId + '|' + VOZ_MODELO + '|' + VOZ_TOM + '|' + txt;
          const c = await one(DB, 'select audio from ponto_voz where chave=?', chave); if (c) return c.audio;
          if (!env.ELEVENLABS_API_KEY) return null;
          const r = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(vozId)}?output_format=mp3_44100_64`, { method: 'POST',
            headers: { 'xi-api-key': env.ELEVENLABS_API_KEY, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
            body: JSON.stringify({ text: (VOZ_TOM ? VOZ_TOM + ' ' : '') + txt, model_id: VOZ_MODELO, ...(VOZ_MODELO === 'eleven_v3' ? {} : { language_code: 'pt', ...(antes ? { previous_text: antes } : {}) }),
              voice_settings: VOZ_MODELO === 'eleven_v3' ? { stability: 0.5 } : { stability: 0.5, similarity_boost: 0.75, style: 0.2, use_speaker_boost: true } }) }); // amigável, natural e sem gritar o nome (pedido 01/12)
          if (!r.ok) throw new Error('ElevenLabs: ' + r.status + ' ' + (await r.text()).slice(0, 200));
          const u8 = new Uint8Array(await r.arrayBuffer()); let bin = ''; for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode(...u8.subarray(i, i + 0x8000));
          const audio = 'data:audio/mpeg;base64,' + btoa(bin);
          await DB.prepare('insert or replace into ponto_voz(chave, audio) values(?, ?)').bind(chave, audio).run(); return audio; };
        const primeiro = n => String(n || '').trim().split(/\s+/)[0];
        if (p === '/api/ponto/voz') {
          const f = await one(DB, 'select nome from funcionario where id=?', Number(q('f')) || 0), s = q('s');
          if (!f || !VOZ_FRASE[s]) return json(req, { erro: 'Frase inválida' }, 400);
          try { const a = await gerar(VOZ_FRASE[s] + ', ' + primeiro(f.nome) + '.'); // frase inteira, soa natural (pedido 01/12)
            return a ? json(req, { partes: [a] }) : json(req, { erro: 'Sem chave do ElevenLabs' }, 404); }
          catch (e) { return json(req, { erro: e.message }, 502); }
        }
        // gerar de uma vez (Configurar): 6 saudações + o primeiro nome de cada um, de 8 em 8 por causa do limite de chamadas do Cloudflare
        if (!env.ELEVENLABS_API_KEY) return json(req, { erro: 'Falta a chave ELEVENLABS_API_KEY no Cloudflare' }, 400);
        const nomes = [...new Set((await all(DB, 'select nome from funcionario where ativo=1')).map(f => primeiro(f.nome)).filter(Boolean))];
        const todos = nomes.flatMap(n => Object.values(VOZ_FRASE).map(x => x + ', ' + n + '.'));
        const tem = new Set((await all(DB, 'select chave from ponto_voz')).map(r => r.chave)), faltam = todos.filter(x => !tem.has(vozId + '|' + VOZ_MODELO + '|' + VOZ_TOM + '|' + x));
        try { for (const t of faltam.slice(0, 8)) await gerar(t); } catch (e) { return json(req, { erro: e.message }, 502); }
        return json(req, { total: todos.length, faltam: Math.max(0, faltam.length - 8) });
      }
      if (p === '/api/ponto/fotos') { // conferir as fotos das batidas do mês (as imagens vêm uma a uma por /foto/:id)
        const mes = /^\d{4}-\d{2}$/.test(q('mes') || '') ? q('mes') : hojeManaus().slice(0, 7), fid = Number(q('funcionario_id')) || null;
        const rs = await all(DB, `select p.id, p.funcionario_id, f.nome, coalesce(f.ponto_livre,0) livre, p.data, p.hora, p.origem, p.obs, p.tipo_manual, p.anulado, p.anulado_obs, p.usuario_nome,
            exists (select 1 from ponto_foto x where x.ponto_id=p.id) tem_foto from ponto p join funcionario f on f.id=p.funcionario_id
          where p.data between ? and ?${fid ? ' and p.funcionario_id=' + fid : ''} order by p.data desc, f.nome, p.hora`, mes + '-01', mes + '-31');
        const out = [], bF = await pontoBase(DB), grp = {};
        for (const r of [...rs].sort((a, b) => a.hora < b.hora ? -1 : 1)) { if (r.anulado) { r.tipo = 'anulada'; continue; } (grp[r.funcionario_id + '|' + r.data] = grp[r.funcionario_id + '|' + r.data] || []).push(r); }
        for (const g of Object.values(grp)) { const r0 = g[0], T = tiposDia(g.map(x => minTurno(x.hora, x.data)), r0.livre ? null : bF.jorDe(r0.funcionario_id, dowDe(r0.data), r0.data), r0.livre, g.map(x => x.tipo_manual)); g.forEach((x, i) => x.tipo = T.tipos[i]); }
        for (const r of rs) out.push({ id: r.id, funcionario_id: r.funcionario_id, nome: r.nome, data: r.data, hora: hhmm(minManaus(r.hora)), tipo: r.tipo, origem: r.origem, obs: r.obs, anulado: r.anulado, anulado_obs: r.anulado_obs, por: r.usuario_nome, foto: !!r.tem_foto });
        return json(req, out);
      }
      if ((m = p.match(/^\/api\/ponto\/foto\/(\d+)$/))) {
        const r = await one(DB, 'select foto from ponto_foto where ponto_id=?', Number(m[1]));
        return json(req, { foto: r ? r.foto : null });
      }
      if (p === '/api/ponto/ajuste' && req.method === 'POST') {
        const f = await one(DB, 'select * from funcionario where id=?', Number(body.funcionario_id));
        const d = String(body.data || ''), h = String(body.hora || '');
        if (!f || !/^\d{4}-\d{2}-\d{2}$/.test(d) || !/^\d{2}:\d{2}$/.test(h)) return json(req, { erro: 'Pessoa, dia e hora (HH:MM)' }, 400);
        if (!String(body.obs || '').trim()) return json(req, { erro: 'Escreva o motivo do ajuste (ex.: esqueceu de bater)' }, 400);
        const utc = new Date(Date.parse(d + 'T' + h + ':00Z') + 4 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
        if (utc > agora()) return json(req, { erro: 'Não dá pra lançar batida no futuro' }, 400);
        const dTurno = f.noturno && hm(h) < NOITE_ATE ? dIso(new Date(Date.parse(d + 'T12:00:00Z') - 864e5)) : d; // turno da noite: madrugada vai pro turno do dia anterior
        await DB.prepare("insert into ponto(funcionario_id, data, hora, origem, obs, usuario_nome) values(?,?,?,'ajuste',?,?)").bind(f.id, dTurno, utc, String(body.obs).trim(), usuario.nome || usuario.login).run();
        await assidPeloPonto(DB, dTurno, dTurno, f.id);
        return json(req, { ok: true });
      }
      if ((m = p.match(/^\/api\/ponto\/(\d+)\/extra$/)) && req.method === 'POST') { // 11/12: admin autoriza (ou tira) a hora extra de uma batida depois (ex.: esqueceu o código)
        const r = await one(DB, 'select * from ponto where id=?', Number(m[1])); if (!r || r.anulado) return json(req, { erro: 'Batida não encontrada' }, 400);
        const ok = !!body.ok;
        await DB.prepare('update ponto set extra_ok=?, obs=? where id=?').bind(ok ? 1 : null, [r.obs, ok ? 'hora extra autorizada por ' + (usuario.nome || usuario.login) : 'hora extra tirada por ' + (usuario.nome || usuario.login)].filter(Boolean).join(' · '), r.id).run();
        await assidPeloPonto(DB, r.data, r.data, r.funcionario_id).catch(() => 0);
        return json(req, { ok: true });
      }
      if ((m = p.match(/^\/api\/ponto\/(\d+)\/tipo$/)) && req.method === 'POST') { // corrigir o tipo da batida (ex.: a "volta do almoço" era a saída)
        const r = await one(DB, 'select * from ponto where id=?', Number(m[1])), t = body.tipo ? String(body.tipo) : null;
        if (!r || r.anulado) return json(req, { erro: 'Batida não encontrada' }, 400);
        if (t && !TIPO_MANUAL.includes(t)) return json(req, { erro: 'Tipo inválido' }, 400);
        await DB.prepare('update ponto set tipo_manual=?, obs=? where id=?').bind(t, [r.obs, t ? 'tipo corrigido para "' + t + '" por ' + (usuario.nome || usuario.login) : null].filter(Boolean).join(' · ') || null, r.id).run();
        await assidPeloPonto(DB, r.data, r.data, r.funcionario_id);
        return json(req, { ok: true });
      }
      if ((m = p.match(/^\/api\/ponto\/(\d+)\/anular$/)) && req.method === 'POST') {
        const r = await one(DB, 'select * from ponto where id=?', Number(m[1]));
        if (!r || r.anulado) return json(req, { erro: 'Batida não encontrada' }, 400);
        if (!String(body.obs || '').trim()) return json(req, { erro: 'Escreva o motivo' }, 400);
        await DB.prepare('update ponto set anulado=1, anulado_obs=? where id=?').bind(String(body.obs).trim() + ' (' + (usuario.nome || usuario.login) + ')', r.id).run();
        await assidPeloPonto(DB, r.data, r.data, r.funcionario_id);
        return json(req, { ok: true });
      }
      if (p === '/api/ponto/banco' && req.method === 'POST') { // quem tem banco de horas (o resto recebe hora extra paga)
        await DB.prepare('update funcionario set banco_horas=? where id=?').bind(body.banco ? 1 : 0, Number(body.funcionario_id) || 0).run();
        return json(req, { ok: true });
      }
      if (p === '/api/ponto/pin' && req.method === 'POST') {
        const f = await one(DB, 'select * from funcionario where id=?', Number(body.funcionario_id)); if (!f) return json(req, { erro: 'Pessoa não encontrada' }, 400);
        const pin = String(body.pin || '');
        if (pin && !/^\d{4,6}$/.test(pin)) return json(req, { erro: 'O PIN tem de 4 a 6 números' }, 400);
        await DB.prepare('update funcionario set pin_hash=? where id=?').bind(pin ? await pinHash(f.id, pin) : null, f.id).run();
        return json(req, { ok: true });
      }
      if (p === '/api/ponto/config' && req.method === 'GET') {
        const [b, fs] = await Promise.all([pontoBase(DB), all(DB, 'select f.id, f.nome, s.nome setor, f.pin_hash is not null tem_pin, (select count(*) from ponto_rosto r where r.funcionario_id=f.id) rostos, coalesce(f.banco_horas,0) banco_horas from funcionario f left join setor s on s.id=f.setor_id where f.ativo=1 order by s.id, f.nome')]);
        const vz = await one(DB, "select v from ponto_param where k='voz_id'");
        return json(req, { fecha_dia: b.fecha, voz_id: (vz && vz.v) || VOZ_PADRAO, voz_chave: !!env.ELEVENLABS_API_KEY, jornada: [0, 1, 2, 3, 4, 5, 6].map(d => b.jor[d] || { dia: d }), tolerancia: b.tol, trava: b.trava, inicio: b.inicio, pessoas: fs.map(f => ({ ...f, tem_pin: !!f.tem_pin, tem_rosto: f.rostos > 0 })) });
      }
      if (p === '/api/ponto/config' && req.method === 'POST') {
        const ok = s => !s || /^\d{2}:\d{2}$/.test(s), st = [];
        for (const j of Array.isArray(body.jornada) ? body.jornada : []) {
          const v = [j.entrada, j.saida_almoco, j.volta_almoco, j.saida].map(x => x || null);
          if (!v.every(ok) || (v[0] && !v[3]) || (v[0] && hm(v[3]) <= hm(v[0]))) return json(req, { erro: 'Confira os horários de ' + ['domingo', 'segunda', 'terça', 'quarta', 'quinta', 'sexta', 'sábado'][j.dia] }, 400);
          st.push(DB.prepare('insert or replace into ponto_jornada(dia, entrada, saida_almoco, volta_almoco, saida) values(?,?,?,?,?)').bind(Number(j.dia), ...(v[0] ? v : [null, null, null, null])));
        }
        if (body.tolerancia !== undefined) st.push(DB.prepare("insert or replace into ponto_param values('tolerancia', ?)").bind(String(Math.max(0, Math.min(60, Number(body.tolerancia) || 0)))));
        if (body.voz_id !== undefined && /^[A-Za-z0-9]{10,40}$/.test(String(body.voz_id).trim())) st.push(DB.prepare("insert or replace into ponto_param values('voz_id', ?)").bind(String(body.voz_id).trim()));
        if (body.trava !== undefined) st.push(DB.prepare("insert or replace into ponto_param values('trava', ?)").bind(body.trava ? '1' : '0'));
        if (body.fecha_dia !== undefined) st.push(DB.prepare("insert or replace into ponto_param values('fecha_dia', ?)").bind(String(Math.max(0, Math.min(28, Number(body.fecha_dia) || 0)))));
        if (body.inicio && /^\d{4}-\d{2}-\d{2}$/.test(body.inicio)) st.push(DB.prepare("insert or replace into ponto_param values('inicio', ?)").bind(body.inicio), DB.prepare("delete from ponto_param where k='fechado_ate'"));
        if (st.length) await DB.batch(st);
        ultFechaPonto = 0;
        return json(req, { ok: true });
      }

      // ---------- defeitos (depósito Defeito = 6, Retrabalho = 4)
      if (p === '/api/defeitos' && req.method === 'GET') {
        const sel = `select d.*, i.codigo, i.nome item, s.nome setor, f.nome funcionario, o.codigo op_codigo, (select x.codigo from op x where x.defeito_id=d.id and x.status='aberta') rt_codigo
          from defeito d join item i on i.id=d.item_id left join setor s on s.id=d.setor_id left join funcionario f on f.id=d.funcionario_id left join op o on o.id=d.op_id`;
        if (q('situacao') === 'todos') return json(req, await all(DB, sel + " where d.situacao<>'zerado' and d.data between ? and ? order by d.id desc limit 500", q('de'), q('ate') + ' 23:59:59'));
        return json(req, await all(DB, sel + " where d.situacao in ('em_defeito','retrabalho') order by d.id desc"));
      }
      if (p === '/api/defeitos/resumo') {
        const de = q('de'), ate = q('ate') + ' 23:59:59';
        const [porMotivo, porSetor, porSituacao] = await Promise.all([
          all(DB, "select motivo, sum(qtd) qtd from defeito where situacao<>'zerado' and data between ? and ? group by motivo order by qtd desc", de, ate),
          all(DB, "select coalesce(s.nome,'—') setor, sum(d.qtd) qtd from defeito d left join setor s on s.id=d.setor_id where d.situacao<>'zerado' and d.data between ? and ? group by d.setor_id order by qtd desc", de, ate),
          all(DB, "select situacao, sum(qtd) qtd from defeito where situacao<>'zerado' and data between ? and ? group by situacao", de, ate)]);
        return json(req, { porMotivo, porSetor, porSituacao });
      }
      if (p === '/api/defeitos' && req.method === 'POST') {
        const it = await one(DB, 'select * from item where id=?', body.item_id);
        if (!it || !(body.qtd > 0) || !body.motivo) return json(req, { erro: 'Item, quantidade e motivo' }, 400);
        const op = body.op_codigo ? await one(DB, 'select * from op where codigo=?', Number(body.op_codigo)) : null;
        if (body.op_codigo && !op) return json(req, { erro: 'OP não encontrada' }, 400);
        if (op && op.tipo === 'TESTE') { await evento(DB, op.id, `TESTE: defeito marcado (${body.motivo || ''}), sem ir pro Defeito e sem mexer no estoque`).run(); return json(req, { ok: true, teste: true }); }
        const comp = String(body.componente || '').trim();
        const codRef = (String(body.motivo).trim().match(/^(R\d\d)\b/) || [])[1] || null; // 23/12/2026: código de refugo do SENAI (R01–R20)
        if (comp) { // 09/12: perdeu só um componente (ex.: um pé do banco): fica registrado como perda, a peça não vai pro Defeito e a OP segue
          const r = await DB.prepare("insert into defeito(data, item_id, qtd, op_id, setor_id, motivo, funcionario_id, obs, origem, componente, situacao, resolvido_em, codigo) values(?,?,?,?,?,?,?,?,'producao',?,'componente',?,?)")
            .bind(agora(), it.id, body.qtd, op ? op.id : null, body.setor_id || null, body.motivo, body.funcionario_id || null, body.obs || null, comp, agora(), codRef).run();
          if (op) await evento(DB, op.id, `Componente perdido: ${body.qtd} × ${comp} (${body.motivo})`).run();
          return json(req, { ok: true, id: r.meta.last_row_id, componente: true });
        }
        const daPA = body.origem === 'pa';
        const r = await DB.prepare('insert into defeito(data, item_id, qtd, op_id, setor_id, motivo, funcionario_id, obs, origem, codigo) values(?,?,?,?,?,?,?,?,?,?)')
          .bind(agora(), it.id, body.qtd, op ? op.id : null, body.setor_id || null, body.motivo, body.funcionario_id || null, body.obs || null, daPA ? 'pa' : 'producao', codRef).run();
        const st = [DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo, op_id) values(?,?,?,?,?)').bind(it.id, DEP_DEFEITO, body.qtd, 'Defeito: ' + body.motivo, op ? op.id : null)];
        if (daPA) st.push(DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo) values(?,?,?,?)').bind(it.id, DEP_PA, -body.qtd, 'Saiu do P.A. por defeito: ' + body.motivo));
        if (op) st.push(evento(DB, op.id, `Defeito registrado: ${body.qtd} × ${it.nome} (${body.motivo})`));
        const encerra = !!(op && !daPA && op.status === 'aberta' && op.tipo === 'OP' && Number(body.qtd) >= Number(op.qtd));
        if (encerra) st.push(DB.prepare("update op_operacao set status='pausado', minutos=coalesce(minutos,0)+max(0,(julianday('now')-julianday(inicio_atual))*1440), inicio_atual=null where op_id=? and status='produzindo' and inicio_atual is not null").bind(op.id),
          DB.prepare("update op set status='cancelada' where id=?").bind(op.id), evento(DB, op.id, 'OP encerrada por defeito: a peça foi pro Defeito (os blocos não voltam pro Pátio)'));
        await DB.batch(st);
        return json(req, { ok: true, id: r.meta.last_row_id, op_encerrada: encerra });
      }
      if ((m = p.match(/^\/api\/defeitos\/(\d+)\/(recuperar|retrabalho|descartar)$/)) && req.method === 'POST') {
        const d = await one(DB, 'select * from defeito where id=?', Number(m[1]));
        if (!d || !['em_defeito', 'retrabalho'].includes(d.situacao) || (m[2] === 'retrabalho' && d.situacao === 'retrabalho')) return json(req, { erro: 'Defeito já resolvido' }, 400);
        const rtAberto = await one(DB, "select codigo from op where defeito_id=? and status='aberta'", d.id);
        if (rtAberto) return json(req, { erro: `Essa peça está no RT ${rtAberto.codigo - RT_BASE}. Finalize ou cancele o RT.` }, 400);
        const acao = m[2], nomes = { recuperar: 'recuperado', retrabalho: 'retrabalho', descartar: 'descartado' };
        const mov = (dep, qtd, motivo) => DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo, op_id) values(?,?,?,?,?)').bind(d.item_id, dep, qtd, motivo, d.op_id);
        // conserto (retrabalho) não tira do depósito Defeito: a peça fica lá até ser recuperada ou descartada
        const st = [DB.prepare('update defeito set situacao=?, resolvido_em=?, resolucao_obs=? where id=?').bind(nomes[acao], acao === 'retrabalho' ? null : agora(), body.obs || null, d.id)];
        if (acao !== 'retrabalho') st.push(mov(DEP_DEFEITO, -d.qtd, 'Defeito ' + nomes[acao]));
        if (acao === 'recuperar') st.push(mov(DEP_PA, d.qtd, 'Recuperada do defeito'));
        await DB.batch(st);
        return json(req, { ok: true });
      }

      // 19/12/2026: põe o Controle de qualidade nas RTs abertas que ainda não têm (só admin, uma vez)
      if (p === '/api/rt/adicionar-cq' && req.method === 'POST') {
        if (!usuario.admin) return json(req, { erro: 'Só admin' }, 403);
        const L = await all(DB, "select o.id, o.codigo, (select max(ordem) from op_operacao x where x.op_id=o.id) mx from op o where o.tipo='RT' and o.status='aberta' and not exists (select 1 from op_operacao x where x.op_id=o.id and x.operacao_tipo_id=9)");
        if (L.length) await DB.batch(L.flatMap(o => [DB.prepare('insert into op_operacao(op_id, ordem, operacao_tipo_id, tempo_unit_min, padrao_auto) values(?,?,?,?,?)').bind(o.id, (o.mx || 0) + 1, 9, 0, 0), evento(DB, o.id, 'Controle de qualidade adicionado: depois do retrabalho a peça é classificada de novo')]));
        return json(req, { ok: true, rts: L.map(o => o.codigo) });
      }
      // ---------- RT (retrabalho): ordem com uma etapa só, "Retrabalho"
      if (p === '/api/rt' && req.method === 'POST') {
        const motivo = String(body.motivo || '').trim();
        if (!motivo) return json(req, { erro: 'Escreva o motivo do retrabalho' }, 400);
        let d = null, itemId = Number(body.item_id), qtd = Number(body.qtd);
        if (body.defeito_id) {
          d = await one(DB, 'select * from defeito where id=?', Number(body.defeito_id));
          if (!d || d.situacao !== 'em_defeito') return json(req, { erro: 'Esse defeito não está mais em aberto' }, 400);
          itemId = d.item_id; qtd = d.qtd;
        }
        const item = await one(DB, 'select * from item where id=?', itemId);
        if (!item || !(qtd > 0)) return json(req, { erro: 'Escolha o item e a quantidade' }, 400);
        const tipoRt = await one(DB, "select id from operacao_tipo where nome='Retrabalho'");
        const mx = await one(DB, "select max(codigo) m from op where tipo='RT'");
        const codigo = Math.max(RT_BASE, (mx && mx.m) || 0) + 1, nome = 'RT ' + (codigo - RT_BASE);
        await DB.prepare("insert into op(codigo, item_id, qtd, previsao_inicio, estagio_id, tipo, motivo, defeito_id, obs) values(?,?,?,?,?,'RT',?,?,?)")
          .bind(codigo, item.id, qtd, agora().slice(0, 10), ESTAGIO_RT, motivo, d ? d.id : null, body.obs || null).run();
        const op = await one(DB, 'select id from op where codigo=?', codigo);
        await DB.batch([
          DB.prepare('insert into op_operacao(op_id, ordem, operacao_tipo_id, tempo_unit_min, padrao_auto) values(?,?,?,?,?)').bind(op.id, 1, tipoRt.id, Number(body.tempo_min) || 0, Number(body.tempo_min) >= 5 ? 0 : 1),
          // 18/12/2026: depois do retrabalho a peça passa de novo pelo Controle de qualidade (tela Qualidade) pra ganhar classe
          DB.prepare('insert into op_operacao(op_id, ordem, operacao_tipo_id, tempo_unit_min, padrao_auto) values(?,?,?,?,?)').bind(op.id, 2, 9, 0, 0),
          evento(DB, op.id, `${nome} criado: ${qtd} × ${item.nome}. Motivo: ${motivo}` + (d ? ' (peça do Defeito: ao finalizar volta pro P.A. Manaus)' : '')),
          ...(d ? [DB.prepare("update defeito set situacao='retrabalho' where id=?").bind(d.id)] : []),
        ]);
        await rtPadrao(DB);
        return json(req, { ok: true, codigo, nome });
      }

      // ---------- OPs
      if (p === '/api/ops' && req.method === 'GET') {
        if (q('status') === 'finalizada')
          return json(req, await opsAbertas(DB, "op.status='finalizada' and op.finalizado_em >= ?", q('desde') || '2000-01-01'));
        return json(req, await opsAbertas(DB));
      }
      if (p === '/api/ops' && req.method === 'POST') {
        // 23/12/2026 processo 2027 (SENAI): banco com tempo medido vira OP mãe + sub-OPs de componente (5141-A assento, -E esfera, -P pernas, -B base)
        // liga com ia_config processo2027=1 ou body.processo27; a OP mãe corta o bloco e faz montagem → acabamento → pintura → acabamento final → CQ
        const p27liga = body.processo27 || ((await one(DB, "select valor from ia_config where chave='processo2027'")) || {}).valor === '1';
        const p27item = (body.teste || !body.etapa) && p27liga && !body.classico ? await one(DB, 'select * from item where id=?', body.item_id) : null;
        const p27fam = p27item && p27item.familia ? (await all(DB, 'select letra from banco_componente where modelo=? order by instr(\'AEPB\', letra)', p27item.familia)).map(r => r.letra) : [];
        const p27t = p27fam.length ? await all(DB, 'select letra, etapa, minutos from senai_tempo where modelo=? and madeira=?', p27item.familia, p27item.madeira) : [];
        if (p27t.length) {
          if (body.teste && !usuario.admin) return json(req, { erro: 'Só o administrador cria OP de teste' }, 403);
          if (!body.teste && Number(body.qtd) !== 1) return json(req, { erro: 'Uma peça por OP. Para mais peças, crie várias OPs de 1.' }, 400);
          const item = p27item, T = (l, e) => (p27t.find(x => x.letra === l && x.etapa === e) || {}).minutos || 0;
          const rotV = await all(DB, 'select * from roteiro where item_id=? order by ordem', item.id), tV = id => ((rotV.find(r => r.operacao_tipo_id === id) || {}).tempo_min) || 0;
          const comps = body.teste ? [] : await all(DB, `select c.insumo_id, c.qtd, i.nome, coalesce((select sum(qtd) from estoque_mov where item_id=c.insumo_id and deposito_id=?),0) saldo
            from composicao c join item i on i.id=c.insumo_id where c.item_id=?`, DEP_PATIO, item.id);
          // troca de bloco (faltou um bloco: usa outro da mesma madeira; fica gravado na OP com o motivo)
          let trocaTx = '';
          if (body.troca && body.troca.de && body.troca.para) {
            const i0 = comps.findIndex(c => c.insumo_id === Number(body.troca.de)), novo = await one(DB, `select i.id, i.nome, i.madeira, coalesce((select sum(qtd) from estoque_mov where item_id=i.id and deposito_id=?),0) saldo from item i where i.id=?`, DEP_PATIO, Number(body.troca.para));
            if (!novo || novo.madeira !== item.madeira) return json(req, { erro: 'A troca tem que ser por bloco da mesma madeira' }, 400);
            const qn = Number(body.troca.qtd) > 0 ? Number(body.troca.qtd) : (i0 >= 0 ? comps[i0].qtd : 1);
            const velho = i0 >= 0 ? comps[i0].nome : (await one(DB, 'select nome from item where id=?', Number(body.troca.de)) || {}).nome;
            trocaTx = `Troca de bloco: ${velho} por ${+qn.toFixed(3)} × ${novo.nome} (faltou ${velho})`;
            if (i0 >= 0) comps.splice(i0, 1, { insumo_id: novo.id, qtd: qn, nome: novo.nome, saldo: novo.saldo });
          }
          const falta = comps.filter(c => c.saldo + 1e-9 < c.qtd);
          if (falta.length) return json(req, { erro: 'Sem bloco no Pátio: ' + falta.map(c => `${c.nome} (precisa ${+(+c.qtd).toFixed(3)}, tem ${+(+c.saldo).toFixed(3)})`).join('; ') }, 400);
          let pi = null;
          if (body.pedido_item_id) { pi = await one(DB, 'select pi.*, p.numero, p.cliente, p.prazo from pedido_item pi join pedido p on p.id=pi.pedido_id where pi.id=?', body.pedido_item_id); if (!pi) return json(req, { erro: 'Item de pedido não encontrado' }, 400); }
          const mx = body.teste ? await one(DB, "select max(codigo) m from op where tipo='TESTE'") : await one(DB, "select max(codigo) m from op where origem is null and tipo='OP'");
          const codigo = body.teste ? Math.max(9000000, (mx && mx.m) || 0) + 1 : Math.max(5000, (mx && mx.m) || 0) + 1;
          await DB.prepare('insert into op(codigo, item_id, qtd, previsao_inicio, previsao_fim, estagio_id, pedido, obs, pedido_item_id, tipo) values(?,?,?,?,?,?,?,?,?,?)')
            .bind(codigo, item.id, 1, body.previsao_inicio || agora().slice(0, 10), body.previsao_fim || (pi && pi.prazo) || null, ESTAGIO_INICIAL, pi ? pi.numero : (body.pedido || null), body.obs || null, pi ? pi.id : null, body.teste ? 'TESTE' : 'OP').run();
          const mae = await one(DB, 'select id from op where codigo=?', codigo);
          const st = [], oper = (op_id, ordem, tipo, t) => DB.prepare('insert into op_operacao(op_id, ordem, operacao_tipo_id, tempo_unit_min) values(?,?,?,?)').bind(op_id, ordem, tipo, Math.round(t * 100) / 100);
          comps.forEach(c => st.push(DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo, op_id) values(?,?,?,?,?)').bind(c.insumo_id, DEP_PATIO, -c.qtd, 'Baixa na criação da OP ' + codigo, mae.id)));
          st.push(oper(mae.id, 1, 1, tV(1) || 60), oper(mae.id, 10, 7, T('-', 'Montagem')), oper(mae.id, 11, 8, T('-', 'Acabamento')), oper(mae.id, 12, 12, T('-', 'Pintura')), oper(mae.id, 13, 13, T('-', 'Acabamento final')), oper(mae.id, 14, 9, tV(9) || 5));
          const NOME = { A: 'Assento', E: 'Esfera', P: 'Pernas', B: 'Base' };
          for (const l of p27fam) {
            const cc = (body.teste ? 9500000 + (codigo - 9000000) * 10 : 1000000 + codigo * 10) + ' AEPB'.indexOf(l);
            await DB.prepare("insert into op(codigo, item_id, qtd, previsao_inicio, previsao_fim, estagio_id, pedido, obs, pedido_item_id, tipo, op_mae_id, componente) values(?,?,1,?,?,?,?,?,null,'CP',?,?)")
              .bind(cc, item.id, body.previsao_inicio || agora().slice(0, 10), body.previsao_fim || (pi && pi.prazo) || null, ESTAGIO_INICIAL, pi ? pi.numero : (body.pedido || null), NOME[l], mae.id, l).run();
            const s = await one(DB, 'select id from op where codigo=?', cc);
            st.push(oper(s.id, 1, 2, T(l, 'Torno fase A')), oper(s.id, 2, 3, tV(3)), oper(s.id, 3, 4, tV(4)), oper(s.id, 4, 5, tV(5)), oper(s.id, 5, 6, T(l, 'Torno fase B')),
              evento(DB, s.id, `Componente ${NOME[l]} da OP ${body.teste ? 'TESTE ' + (codigo - 9000000) : codigo} (processo 2027)`));
          }
          if (trocaTx) st.push(evento(DB, mae.id, trocaTx));
          if (comps.length) st.push(evento(DB, mae.id, 'Blocos baixados do Pátio: ' + comps.map(c => `${+(+c.qtd).toFixed(3)} × ${c.nome}`).join(', ')));
          st.push(evento(DB, mae.id, `OP criada no processo 2027: ${item.nome}, componentes ${p27fam.join(', ')}` + (pi ? ` para o pedido ${pi.numero} (${pi.cliente})` : ' (estoque)') + (body.teste ? ' · TESTE: não baixa bloco nem entra no P.A.' : '')));
          await DB.batch(st);
          return json(req, { ok: true, codigo, processo27: true, componentes: p27fam });
        }
        if (body.teste) { // OP de TESTE (09/12/2026): não baixa bloco, não entra no P.A., fica fora do Sensio e dos números
          if (!usuario.admin) return json(req, { erro: 'Só o administrador cria OP de teste' }, 403);
          const item = await one(DB, 'select * from item where id=?', body.item_id);
          if (!item) return json(req, { erro: 'Escolha o item' }, 400);
          const rot = await all(DB, 'select * from roteiro where item_id=? order by ordem', item.id);
          const mx = await one(DB, "select max(codigo) m from op where tipo='TESTE'");
          const codigo = Math.max(9000000, (mx && mx.m) || 0) + 1;
          await DB.prepare("insert into op(codigo, item_id, qtd, previsao_inicio, estagio_id, tipo, obs) values(?,?,?,?,?,'TESTE',?)").bind(codigo, item.id, 1, agora().slice(0, 10), ESTAGIO_INICIAL, body.obs || 'OP de teste').run();
          const op = await one(DB, 'select id from op where codigo=?', codigo);
          await DB.batch([...rot.map(r => DB.prepare('insert into op_operacao(op_id, ordem, operacao_tipo_id, tempo_unit_min) values(?,?,?,?)').bind(op.id, r.ordem, r.operacao_tipo_id, r.tempo_min)),
            evento(DB, op.id, `OP de TESTE criada: ${item.nome}. Não baixa bloco, não entra no P.A. e fica fora do Sensio e dos números.`)]);
          return json(req, { ok: true, codigo });
        }
        const item = await one(DB, 'select * from item where id=?', body.item_id);
        if (!item || !(body.qtd > 0)) return json(req, { erro: 'Escolha o item e a quantidade' }, 400);
        if (Number(body.qtd) !== 1) return json(req, { erro: 'Uma peça por OP. Para mais peças, crie várias OPs de 1.' }, 400); // 11/12/2026: regra do Emanuel
        const rot = await all(DB, 'select * from roteiro where item_id=? order by ordem', item.id);
        const comps = await all(DB, `select c.insumo_id, c.qtd, i.nome,
            coalesce((select sum(qtd) from estoque_mov where item_id=c.insumo_id and deposito_id=?),0) saldo
          from composicao c join item i on i.id=c.insumo_id where c.item_id=?`, DEP_PATIO, item.id);
        const semBaixa = !!(usuario.admin && body.sem_baixa); // regularização: peça já em produção, bloco já fora do Pátio
        const falta = semBaixa ? [] : comps.filter(c => c.saldo + 1e-9 < c.qtd * body.qtd);
        if (falta.length) return json(req, { erro: 'Sem bloco no Pátio: ' + falta.map(c => `${c.nome} (precisa ${+(c.qtd * body.qtd).toFixed(3)}, tem ${+(+c.saldo).toFixed(3)})`).join('; ') }, 400);
        const max = await one(DB, "select max(codigo) m from op where origem is null and tipo='OP'");
        const codigo = Math.max(5000, (max && max.m) || 0) + 1;
        let pi = null;
        if (body.pedido_item_id) {
          pi = await one(DB, 'select pi.*, p.numero, p.cliente, p.prazo from pedido_item pi join pedido p on p.id=pi.pedido_id where pi.id=?', body.pedido_item_id);
          if (!pi) return json(req, { erro: 'Item de pedido não encontrado' }, 400);
        }
        await DB.prepare('insert into op(codigo, item_id, qtd, previsao_inicio, previsao_fim, estagio_id, pedido, obs, pedido_item_id) values(?,?,?,?,?,?,?,?,?)')
          .bind(codigo, item.id, body.qtd, body.previsao_inicio || agora().slice(0, 10), body.previsao_fim || (pi && pi.prazo) || null, ESTAGIO_INICIAL, pi ? pi.numero : (body.pedido || null), body.obs || null, pi ? pi.id : null).run();
        const op = await one(DB, 'select id from op where codigo=?', codigo);
        await DB.batch([
          ...(semBaixa ? [] : comps).map(c => DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo, op_id) values(?,?,?,?,?)')
            .bind(c.insumo_id, DEP_PATIO, -(c.qtd * body.qtd), 'Baixa na criação da OP ' + codigo, op.id)),
          ...(semBaixa ? [evento(DB, op.id, 'Regularização: OP aberta sem baixar bloco do Pátio' + (body.motivo ? ' (' + body.motivo + ')' : ''))] : []),
          ...(comps.length && !semBaixa ? [evento(DB, op.id, 'Blocos baixados do Pátio: ' + comps.map(c => `${+(c.qtd * body.qtd).toFixed(3)} × ${c.nome}`).join(', '))] : []),
          ...rot.map(r => DB.prepare('insert into op_operacao(op_id, ordem, operacao_tipo_id, tempo_unit_min) values(?,?,?,?)').bind(op.id, r.ordem, r.operacao_tipo_id, r.tempo_min)),
          evento(DB, op.id, `OP criada: ${body.qtd} × ${item.nome}` + (pi ? ` para o pedido ${pi.numero} (${pi.cliente})` : ' (estoque)') + (rot.length ? '' : ' (item sem roteiro)')),
        ]);
        if (usuario.admin && body.etapa) { // OP aberta já no meio do processo: etapas anteriores ficam feitas (sem tempo/pessoa)
          const alvo = await one(DB, 'select oo.ordem from op_operacao oo join operacao_tipo t on t.id=oo.operacao_tipo_id where oo.op_id=? and t.nome=? order by oo.ordem limit 1', op.id, String(body.etapa));
          if (alvo) { const ts = /^\d{4}-\d{2}-\d{2}$/.test(body.data_ref || '') ? body.data_ref + ' 19:30:00' : agora();
            await DB.batch([DB.prepare("update op_operacao set status='finalizado', inicio=?, fim=?, minutos=0, sem_registro=1 where op_id=? and ordem<?").bind(ts, ts, op.id, alvo.ordem),
              evento(DB, op.id, `OP aberta já na etapa ${body.etapa} (etapas anteriores feitas antes do lançamento)`)]);
            await recalcularOp(DB, op.id); }
        }
        return json(req, { ok: true, codigo });
      }
      if ((m = p.match(/^\/api\/ops\/(\d+)$/)) && req.method === 'GET') {
        const op = (await opsAbertas(DB, 'op.codigo=?', Number(m[1])))[0];
        const histOp = async c => { const h = await one(DB, 'select * from hist_op where codigo=?', c); if (!h) return null;
          const [etapas, eventos] = await Promise.all([all(DB, 'select ordem, operacao, status, inicio, fim, duracao_seg, qtd_produzida, operadores, recurso from hist_op_etapa where op_codigo=? order by ordem, inicio', c),
            all(DB, 'select data, de, para, usuario from hist_op_evento where op_codigo=? order by data', c)]); return { ...h, etapas, eventos }; };
        if (!op) { const h = await histOp(Number(m[1])); if (h) return json(req, { codigo: h.codigo, origem: 'sensio', status: h.status, historico_sensio: h }); }
        if (!op) return json(req, { erro: 'OP não encontrada' }, 404);
        const [operacoes, eventos, materiais] = await Promise.all([
          all(DB, `select oo.*, t.nome, t.setor_id, t.espera, t.so_clique, t.estagio_id, f.nome funcionario, (select x.motivo || coalesce(' – ' || x.obs, '') from op_pausa x where x.op_operacao_id=oo.id and x.fim is null order by x.id desc limit 1) pausa_motivo from op_operacao oo
            join operacao_tipo t on t.id=oo.operacao_tipo_id left join funcionario f on f.id=oo.funcionario_id where oo.op_id=? order by oo.ordem`, op.id),
          all(DB, 'select * from op_evento where op_id=? order by id desc', op.id),
          all(DB, `select i.codigo, i.nome, c.qtd, c.qtd*? total,
            coalesce((select sum(qtd) from estoque_mov where item_id=i.id and deposito_id=?),0) saldo_patio
            from composicao c join item i on i.id=c.insumo_id where c.item_id=?`, op.qtd, DEP_PATIO, op.item_id),
        ]);
        return json(req, { ...op, operacoes, eventos, materiais, historico_sensio: await histOp(op.codigo) });
      }
      if ((m = p.match(/^\/api\/ops\/(\d+)\/estagio$/)) && req.method === 'POST') {
        const op = await one(DB, 'select * from op where codigo=?', Number(m[1]));
        const e = await one(DB, 'select * from estagio where id=?', body.estagio_id);
        if (!op || !e || op.status !== 'aberta' || e.id === ESTAGIO_FINAL) return json(req, { erro: 'Movimento inválido' }, 400);
        await DB.batch([DB.prepare('update op set estagio_id=? where id=?').bind(e.id, op.id), evento(DB, op.id, 'Movida para ' + e.nome)]);
        return json(req, { ok: true });
      }
      // ---------- Sensio: o nosso sistema manda na produção; todo dia o Claude leva pro Sensio o que mudou aqui (abrir OP, etapa, finalizar, cancelar)
      if (p.startsWith('/api/sensio/') && !usuario.admin) return json(req, { erro: 'Só o administrador' }, 403);
      if (p === '/api/sensio/estado' && req.method === 'POST') {
        // foto das OPs abertas no Sensio (código + estágio), lida na tela do Sensio
        const L = (body.ops || []).filter(x => x && x.sensio_codigo);
        const st = L.map(x => DB.prepare("update op set sensio_etapa=? where sensio_codigo=? and tipo='OP'").bind(String(x.etapa || '').toUpperCase(), String(x.sensio_codigo)));
        for (let i = 0; i < st.length; i += 80) await DB.batch(st.slice(i, i + 80));
        const abertosS = new Set(L.map(x => String(x.sensio_codigo)));
        // OP com código no Sensio que não aparece mais aberta lá: já foi finalizada/cancelada no Sensio
        if (body.completo) await DB.prepare(`update op set sensio_etapa=case when status='cancelada' then 'CANCELADA' else 'FINALIZADO' end where sensio_codigo is not null and tipo='OP' and sensio_codigo not in (${[...abertosS].map(() => '?').join(',') || "''"}) and coalesce(sensio_etapa,'') not in ('FINALIZADO','CANCELADA')`).bind(...abertosS).run();
        const nossos = new Set((await all(DB, "select sensio_codigo from op where sensio_codigo is not null")).map(x => x.sensio_codigo));
        return json(req, { ok: true, lidas: L.length, so_no_sensio: L.filter(x => !nossos.has(String(x.sensio_codigo))).map(x => x.sensio_codigo) });
      }
      if (p === '/api/sensio/pendencias') {
        const ETS = { 'Marcenaria A': 'MARCENARIA FASE A', 'Torno Fase A': 'TORNO FASE A', 'Aguardando estufa': 'AGUARDANDO AUTOCLAVE/ESTUFA', 'Estufa': 'AUTOCLAVE/ESTUFA', 'Aguardando fase B': 'AGUARDANDO FASE B', 'Torno Fase B': 'TORNO FASE B', 'Marcenaria B': 'MARCENARIA FASE B', 'Lixamento': 'ACABAMENTO', 'Selagem': 'ACABAMENTO', 'Acabamento': 'ACABAMENTO', 'Finalização': 'ACABAMENTO', 'Controle de qualidade': 'ACABAMENTO' };
        const ops = await all(DB, `select o.id, o.codigo, o.qtd, o.status, o.finalizado_em, o.sensio_codigo, o.sensio_etapa, o.criado_em, i.codigo item_codigo, i.nome item_nome, pd.numero pedido_numero,
            (select t.nome from op_operacao oo join operacao_tipo t on t.id=oo.operacao_tipo_id where oo.op_id=o.id and oo.status<>'finalizado' order by oo.ordem limit 1) etapa
          from op o join item i on i.id=o.item_id left join pedido_item pi on pi.id=o.pedido_item_id left join pedido pd on pd.id=pi.pedido_id
          where o.tipo='OP' and (o.status='aberta' or coalesce(o.sensio_etapa,'') not in ('FINALIZADO','CANCELADA')) and (o.criado_em >= '2026-11-01' or o.sensio_codigo is not null) order by o.codigo`);
        const alvo = o => o.status === 'finalizada' ? 'FINALIZADO' : o.status === 'cancelada' ? 'CANCELADA' : (ETS[o.etapa] || 'ACABAMENTO');
        const criar = [], mover = [], finalizar = [], cancelar = [];
        for (const o of ops) {
          const a = alvo(o), x = { codigo: o.codigo, sensio_codigo: o.sensio_codigo, item_codigo: o.item_codigo, item: o.item_nome, qtd: o.qtd, pedido: o.pedido_numero, etapa_sensio: o.sensio_etapa, etapa_alvo: a, finalizado_em: o.finalizado_em };
          if (!o.sensio_codigo) { if (o.status !== 'cancelada') criar.push(x); continue; }
          if (!o.sensio_etapa) continue; // ainda não lido no Sensio
          if (o.sensio_etapa === 'FINALIZADO' || o.sensio_etapa === 'CANCELADA') continue; // no Sensio já fechou: não dá pra voltar
          if (a === 'FINALIZADO' && o.sensio_etapa !== 'FINALIZADO') finalizar.push(x);
          else if (a === 'CANCELADA' && o.sensio_etapa !== 'CANCELADA') cancelar.push(x);
          else if (a !== 'FINALIZADO' && a !== 'CANCELADA' && a !== o.sensio_etapa) mover.push(x);
        }
        return json(req, { criar, mover, finalizar, cancelar, nao_lidas: ops.filter(o => o.sensio_codigo && !o.sensio_etapa).map(o => o.codigo) });
      }
      if (p === '/api/sensio/feito' && req.method === 'POST') {
        // o Claude fez uma ação no Sensio: guarda o código do Sensio e o estágio novo
        const op = await one(DB, "select * from op where codigo=? and tipo='OP'", Number(body.codigo));
        if (!op) return json(req, { erro: 'OP não encontrada' }, 404);
        const sc = body.sensio_codigo ? String(body.sensio_codigo) : op.sensio_codigo, et = body.etapa ? String(body.etapa).toUpperCase() : op.sensio_etapa;
        await DB.batch([DB.prepare('update op set sensio_codigo=?, sensio_etapa=?, sensio_em=? where id=?').bind(sc, et, agora(), op.id),
          DB.prepare('insert into sensio_sync(acao, op_codigo, sensio_codigo, detalhe) values(?,?,?,?)').bind(String(body.acao || 'etapa'), op.codigo, sc, body.detalhe || et),
          evento(DB, op.id, `Sensio: ${body.acao || 'etapa'} → ${sc ? 'OP ' + sc + ' ' : ''}${et || ''}`)]);
        return json(req, { ok: true });
      }
      if (p === '/api/sensio/patio') {
        // quanto de cada bloco o Pátio do Sensio deve ter: o nosso Pátio + os blocos das OPs abertas no Sensio que o Sensio ainda vai baixar na finalização
        // e que aqui já saíram do Pátio (OP criada no sistema = bloco baixado na criação; OP vinda do Sensio que já passou da Marcenaria A = bloco já cortado)
        const [sal, abertas, comp, nomes] = await Promise.all([
          all(DB, 'select item_id, sum(qtd) q from estoque_mov where deposito_id=? group by item_id', DEP_PATIO),
          all(DB, `select o.item_id, o.qtd, o.origem, o.status, (select t.nome from op_operacao oo join operacao_tipo t on t.id=oo.operacao_tipo_id where oo.op_id=o.id and oo.status<>'finalizado' order by oo.ordem limit 1) etapa
            from op o where o.status in ('aberta','finalizada') and o.tipo='OP' and o.sensio_codigo is not null and coalesce(o.sensio_etapa,'') not in ('FINALIZADO','CANCELADA')`),
          all(DB, 'select item_id, insumo_id, qtd from composicao'),
          all(DB, "select id, codigo, nome from item where nome like 'Bloco%'")]);
        const alvo = {}; sal.forEach(s => { alvo[s.item_id] = (alvo[s.item_id] || 0) + (s.q || 0); });
        for (const o of abertas) { if (o.status === 'aberta' && o.origem === 'sensio' && (!o.etapa || o.etapa === 'Marcenaria A')) continue;
          for (const c of comp.filter(c => c.item_id === o.item_id)) alvo[c.insumo_id] = (alvo[c.insumo_id] || 0) + c.qtd * o.qtd; }
        return json(req, nomes.map(n => ({ codigo: n.codigo, nome: n.nome, alvo: Math.round((alvo[n.id] || 0) * 1000) / 1000 })).filter(x => Math.abs(x.alvo) > 0.0005));
      }
      if (p === '/api/sensio/log') return json(req, await all(DB, 'select * from sensio_sync order by id desc limit 200'));
      if (p === '/api/sensio/fin-sync' && req.method === 'POST') return json(req, await finSyncSensio(DB, env, Math.min(20, Number(body.paginas) || 5)));
      if (p === '/api/sensio/api' && req.method === 'GET') { // leitura pela API oficial do Sensio (só GET, só admin); a chave fica no segredo SENSIO_API_KEY
        if (!env.SENSIO_API_KEY) return json(req, { erro: 'Falta o segredo SENSIO_API_KEY no Worker' }, 400);
        const rota = q('rota') || 'transactions/list/0';
        if (!/^[a-zA-Z0-9\/_\-]+$/.test(rota)) return json(req, { erro: 'rota inválida' }, 400);
        const qs = new URLSearchParams(); for (const [k, v] of url.searchParams) if (k !== 'rota' && k !== 'c') qs.set(k, v);
        const r = await fetch('https://app.sensio.com.br/api/' + rota + (qs.toString() ? '?' + qs : ''), { headers: { Authorization: 'Bearer ' + env.SENSIO_API_KEY, Accept: 'application/json' } });
        const t = await r.text(); let dados; try { dados = JSON.parse(t); } catch (e) { dados = t.slice(0, 800); }
        return json(req, { status: r.status, dados });
      }
      if (p === '/api/sensio/vendas' && req.method === 'POST') {
        // vendas lidas no Sensio: cria o pedido que ainda não existe aqui (com as peças) e atualiza pagamento/tipo dos que já existem
        const TIPO = s => /bonifica|remessa|brinde/i.test(s || '') ? 'brinde' : /consig/i.test(s || '') ? 'consignado' : /^outros/i.test(s || '') ? 'outros' : /devolu/i.test(s || '') ? 'devolucao' : 'cliente';
        const itens = Object.fromEntries((await all(DB, 'select id, codigo, nome from item')).map(i => [i.codigo, i]));
        const novos = [], atualizados = [], semItem = [];
        for (const v of body.vendas || []) {
          const numero = String(v.numero || '').trim(); if (!numero) continue;
          const ex = await one(DB, 'select * from pedido where numero=?', numero);
          if (ex) {
            const pg = v.data_pagamento || ex.data_pagamento;
            if (pg !== ex.data_pagamento || (v.data_faturamento && !ex.data_faturamento)) { await DB.prepare('update pedido set data_pagamento=?, data_faturamento=coalesce(data_faturamento,?) where id=?').bind(pg, v.data_faturamento || null, ex.id).run(); atualizados.push(numero); }
            continue;
          }
          if (!v.data_pagamento && TIPO(v.tipo_sensio) === 'cliente') continue; // venda ainda não paga: entra quando pagar
          const r = await DB.prepare('insert into pedido(numero, cliente, tipo, data_pagamento, data_venda, data_faturamento, status, obs) values(?,?,?,?,?,?,?,?)')
            .bind(numero, v.cliente || '', TIPO(v.tipo_sensio), v.data_pagamento || v.data_venda || null, v.data_venda || null, v.data_faturamento || null, 'Em produção', v.obs || null).run();
          const pid = r.meta.last_row_id, st = [];
          for (const x of v.itens || []) { const it = itens[x.codigo]; if (!it) semItem.push(numero + ': ' + (x.codigo || '') + ' ' + (x.nome || ''));
            st.push(DB.prepare('insert into pedido_item(pedido_id, item_id, descricao, qtd, preco) values(?,?,?,?,?)').bind(pid, it ? it.id : null, it ? it.nome : (x.nome || ''), Number(x.qtd) || 1, x.preco != null ? Number(x.preco) : null)); }
          if (st.length) await DB.batch(st);
          novos.push(numero);
        }
        if (novos.length || atualizados.length) await DB.prepare('insert into sensio_sync(acao, detalhe) values(?,?)').bind('vendas', `novos: ${novos.join(', ') || '-'} · atualizados: ${atualizados.join(', ') || '-'}`).run();
        return json(req, { ok: true, novos, atualizados, sem_item: semItem });
      }
      // ---------- OP que terminou e não foi lançada no dia: finalizar (ou corrigir a data) com o dia em que realmente acabou (só administrador)
      if ((m = p.match(/^\/api\/ops\/(\d+)\/data-final$/)) && req.method === 'POST') {
        if (!usuario.admin) return json(req, { erro: 'Só o administrador muda a data de finalização' }, 403);
        const op = await one(DB, 'select * from op where codigo=?', Number(m[1]));
        if (!op || op.tipo !== 'OP' || !['aberta', 'finalizada'].includes(op.status)) return json(req, { erro: 'OP não encontrada (ou é RT / cancelada)' }, 400);
        const dia = String(body.data || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || dia > hojeManaus() || dia < '2026-01-01') return json(req, { erro: 'Escolha um dia até hoje' }, 400);
        const ts = dia + ' 19:30:00'; // 15h30 em Manaus
        const st = [];
        if (op.status === 'aberta') {
          const pend = await all(DB, "select * from op_operacao where op_id=? and status<>'finalizado'", op.id);
          for (const x of pend) {
            const min = (x.minutos || 0) + (x.status === 'produzindo' && x.inicio_atual && x.inicio_atual < ts ? (Date.parse(ts.replace(' ', 'T') + 'Z') - Date.parse(x.inicio_atual.replace(' ', 'T') + 'Z')) / 60000 : 0);
            st.push(DB.prepare("update op_operacao set status='finalizado', minutos=?, inicio=coalesce(inicio,?), fim=?, inicio_atual=null, sem_registro=? where id=?").bind(min, ts, ts, x.funcionario_id && min >= 1 ? 0 : 1, x.id),
              DB.prepare('update op_pausa set fim=? where op_operacao_id=? and fim is null').bind(ts, x.id));
          }
          st.push(DB.prepare("update op set status='finalizada', estagio_id=?, finalizado_em=? where id=?").bind(ESTAGIO_FINAL, ts, op.id),
            DB.prepare('insert into estoque_mov(data, item_id, deposito_id, qtd, motivo, op_id) values(?,?,?,?,?,?)').bind(ts, op.item_id, DEP_PA, op.qtd, 'Entrada da OP ' + op.codigo, op.id),
            evento(DB, op.id, `OP finalizada com data de ${dia.split('-').reverse().join('/')} (lançada depois por ${usuario.nome}): entrada no P.A.`));
        } else {
          st.push(DB.prepare('update op set finalizado_em=? where id=?').bind(ts, op.id),
            DB.prepare("update estoque_mov set data=? where op_id=? and deposito_id=? and motivo like 'Entrada da OP%'").bind(ts, op.id, DEP_PA),
            DB.prepare('update op_operacao set fim=? where op_id=? and fim > ?').bind(ts, op.id, ts),
            DB.prepare('update op_operacao set inicio=? where op_id=? and inicio > ?').bind(ts, op.id, ts),
            evento(DB, op.id, `Data de finalização corrigida por ${usuario.nome}: ${String(op.finalizado_em || '').slice(0, 10).split('-').reverse().join('/')} → ${dia.split('-').reverse().join('/')}`));
        }
        await DB.batch(st);
        return json(req, { ok: true });
      }
      if ((m = p.match(/^\/api\/ops\/(\d+)\/cancelar$/)) && req.method === 'POST') {
        const op = await one(DB, 'select * from op where codigo=?', Number(m[1]));
        if (!op || op.status !== 'aberta') return json(req, { erro: 'OP não está aberta' }, 400);
        const baixas = await all(DB, 'select item_id, sum(qtd) q from estoque_mov where op_id=? and deposito_id=? group by item_id having q<0', op.id, DEP_PATIO);
        await DB.batch([DB.prepare("update op set status='cancelada' where id=?").bind(op.id), evento(DB, op.id, (op.tipo === 'RT' ? 'RT cancelado' : 'OP cancelada') + (body.motivo ? ': ' + body.motivo : '') + (baixas.length ? ' (blocos devolvidos ao Pátio)' : '') + (op.defeito_id ? ' (peça continua no Defeito)' : '')),
          ...(op.defeito_id ? [DB.prepare("update defeito set situacao='em_defeito' where id=? and situacao='retrabalho'").bind(op.defeito_id)] : []),
          ...baixas.map(b => DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo, op_id) values(?,?,?,?,?)').bind(b.item_id, DEP_PATIO, -b.q, 'Devolução do cancelamento da OP ' + op.codigo, op.id))]);
        return json(req, { ok: true });
      }

      if ((m = p.match(/^\/api\/ops\/(\d+)\/excluir$/)) && req.method === 'POST') { // apaga de vez (sem histórico): só OP aberta, sem estoque mexido e sem apontamento de gente
        if (!usuario.admin) return json(req, { erro: 'Só admin' }, 403);
        const op = await one(DB, 'select * from op where codigo=?', Number(m[1]));
        if (!op || op.status !== 'aberta') return json(req, { erro: 'OP não está aberta' }, 400);
        const mov = await one(DB, 'select count(*) n from estoque_mov where op_id=?', op.id);
        const apt = await one(DB, 'select count(*) n from op_operacao where op_id=? and funcionario_id is not null', op.id);
        if (mov.n || apt.n) return json(req, { erro: 'OP tem estoque mexido ou apontamento: cancela em vez de excluir' }, 400);
        await DB.batch(['delete from op_pausa where op_operacao_id in (select id from op_operacao where op_id=?)', 'delete from op_operacao where op_id=?', 'delete from op_evento where op_id=?',
          'delete from peca_qualidade where op_id=?', 'delete from foto where op_id=?', 'delete from op where id=?'].map(sq => DB.prepare(sq).bind(op.id)));
        return json(req, { ok: true });
      }
      // ---------- quem está com etapa rodando agora (pra tela de escolher pessoa)
      if (p === '/api/ocupados') return json(req, await all(DB, `select x.funcionario_id, op.codigo, t.nome from op_operacao x join op on op.id=x.op_id join operacao_tipo t on t.id=x.operacao_tipo_id
          where x.status='produzindo' and x.funcionario_id is not null`));
      // ---------- apontamentos que parecem errados (pra conferir com o apontador): finalizou sem iniciar, < 1 min, ou muito longe do padrão
      if (p === '/api/apontamentos-estranhos') {
        const de = (q('de') || hojeManaus()) + ' 04:00:00', ate = new Date(Date.parse((q('ate') || hojeManaus()) + 'T04:00:00Z') + 864e5).toISOString().slice(0, 19).replace('T', ' ');
        return json(req, await all(DB, `select oo.id, oo.minutos, oo.sem_registro, oo.tempo_unit_min*o.qtd padrao, oo.inicio, oo.fim, o.codigo, o.qtd, i.nome item, t.nome operacao, f.nome funcionario, oo.funcionario_id
          from op_operacao oo join op o on o.id=oo.op_id join item i on i.id=o.item_id join operacao_tipo t on t.id=oo.operacao_tipo_id left join funcionario f on f.id=oo.funcionario_id
          where oo.status='finalizado' and t.espera=0 and coalesce(t.so_clique,0)=0 and oo.fim >= ? and oo.fim < ?
            and (coalesce(oo.sem_registro,0)<>2 or (oo.funcionario_id is null and oo.fim > datetime((select min(e.data) from op_evento e where e.op_id=o.id), '+30 minutes'))) -- sem ninguém no nome (fora a regularização na criação da OP)
            and (oo.sem_registro in (1,2) or oo.minutos<1 or (oo.tempo_unit_min*o.qtd>0 and (oo.minutos>3*oo.tempo_unit_min*o.qtd or oo.minutos<0.3*oo.tempo_unit_min*o.qtd)))
          order by oo.fim desc limit 500`, de, ate));
      }
      // ---------- revisão de apontamento (Painel): corrigir o tempo ou marcar que está certo
      if ((m = p.match(/^\/api\/operacoes\/(\d+)\/(tempo|revisado)$/)) && req.method === 'POST') {
        const oo = await one(DB, 'select oo.*, t.nome from op_operacao oo join operacao_tipo t on t.id=oo.operacao_tipo_id where oo.id=?', Number(m[1]));
        if (!oo || oo.status !== 'finalizado') return json(req, { erro: 'Só dá pra revisar etapa finalizada' }, 400);
        if (m[2] === 'revisado') { await DB.batch([DB.prepare('update op_operacao set revisado=1 where id=?').bind(oo.id), evento(DB, oo.op_id, `${usuario.nome} conferiu o tempo de ${oo.nome} (${Math.round(oo.minutos)} min)`)]); return json(req, { ok: true }); }
        const min = Number(String(body.minutos ?? '').replace(',', '.'));
        if (!(min > 0) || min > 6000) return json(req, { erro: 'Coloque o tempo em minutos' }, 400);
        await DB.batch([DB.prepare('update op_operacao set minutos=?, sem_registro=0, revisado=1 where id=?').bind(min, oo.id),
          evento(DB, oo.op_id, `${usuario.nome} corrigiu o tempo de ${oo.nome}: ${Math.round(oo.minutos)} → ${Math.round(min)} min`)]);
        return json(req, { ok: true });
      }
      // ---------- quem fez a etapa (corrigir depois, pela tela Apontamentos estranhos): vale pra eficiência
      if ((m = p.match(/^\/api\/operacoes\/(\d+)\/quem$/)) && req.method === 'POST') {
        const oo = await one(DB, 'select oo.*, t.nome from op_operacao oo join operacao_tipo t on t.id=oo.operacao_tipo_id where oo.id=?', Number(m[1]));
        if (!oo || oo.status !== 'finalizado') return json(req, { erro: 'Só dá pra trocar quem fez de etapa finalizada' }, 400);
        const f = await one(DB, 'select id, nome from funcionario where id=?', Number(body.funcionario_id));
        if (!f) return json(req, { erro: 'Escolha a pessoa' }, 400);
        const ant = oo.funcionario_id ? await one(DB, 'select nome from funcionario where id=?', oo.funcionario_id) : null;
        await DB.batch([DB.prepare('update op_operacao set funcionario_id=? where id=?').bind(f.id, oo.id),
          evento(DB, oo.op_id, `${usuario.nome} corrigiu quem fez ${oo.nome}: ${ant ? ant.nome : 'ninguém'} → ${f.nome}`)]);
        return json(req, { ok: true });
      }
      // ---------- operações (iniciar / pausar / finalizar)
      // 18/12/2026: reabrir o controle de qualidade de uma OP finalizada sem querer (só admin): tira a peça do P.A., volta o CQ pra pendente
      if ((m = p.match(/^\/api\/ops\/(\d+)\/reabrir-cq$/)) && req.method === 'POST') {
        if (!usuario.admin) return json(req, { erro: 'Só admin reabre OP finalizada' }, 403);
        const op = await one(DB, 'select * from op where codigo=?', Number(m[1]));
        if (!op || op.status !== 'finalizada' || op.tipo !== 'OP') return json(req, { erro: 'Só reabre OP finalizada' }, 400);
        const motivo = String(body.motivo || '').trim(); if (!motivo) return json(req, { erro: 'Diga por que está reabrindo' }, 400);
        const cq = await one(DB, 'select * from op_operacao where op_id=? and operacao_tipo_id=9 order by ordem desc limit 1', op.id);
        if (!cq) return json(req, { erro: 'Essa OP não tem controle de qualidade' }, 400);
        const ent = await one(DB, 'select coalesce(sum(qtd),0) q from estoque_mov where op_id=? and item_id=? and deposito_id=?', op.id, op.item_id, DEP_PA);
        const q = Number(ent && ent.q) || 0, st = [
          DB.prepare("update op set status='aberta', finalizado_em=null where id=?").bind(op.id),
          DB.prepare("update op_operacao set status='pendente', fim=null, inicio=null, inicio_atual=null, minutos=0, sem_registro=0 where id=?").bind(cq.id),
          evento(DB, op.id, `Controle de qualidade reaberto por ${usuario.nome} (motivo: ${motivo})${q > 0 ? `; ${q} peça saiu do P.A. Manaus` : ''}`)];
        if (q > 0) st.push(DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo, op_id) values(?,?,?,?,?)').bind(op.item_id, DEP_PA, -q, `Estorno da entrada da OP ${op.codigo}: CQ reaberto (${motivo})`, op.id));
        await DB.batch(st); await recalcularOp(DB, op.id);
        return json(req, { ok: true, saiu_pa: q });
      }
      if ((m = p.match(/^\/api\/operacoes\/(\d+)\/(iniciar|pausar|finalizar|reabrir)$/)) && req.method === 'POST') {
        const oo = await one(DB, `select oo.*, t.nome, t.setor_id, t.espera, t.so_clique, op.status op_status, op.codigo, op.qtd op_qtd from op_operacao oo
          join operacao_tipo t on t.id=oo.operacao_tipo_id join op on op.id=oo.op_id where oo.id=?`, Number(m[1]));
        if (!oo || oo.op_status !== 'aberta') return json(req, { erro: 'Operação não encontrada ou OP fechada' }, 400);
        const acao = m[2], now = agora();
        const func = body.funcionario_id ? await one(DB, 'select * from funcionario where id=?', body.funcionario_id) : null;
        const generico = !!body.operador && acao === 'finalizar';
        const quem = func ? func.nome : generico ? 'Operador' : 'Líder';
        let upd;
        if (acao === 'iniciar' && oo.so_clique) return json(req, { erro: 'Essa etapa é só finalizar (entrada no P.A.)' }, 400);
        if (acao === 'finalizar' && oo.operacao_tipo_id === 9 && !['A', 'B', 'C', 'D'].includes(body.classe)) return json(req, { erro: 'Escolha a classe da peça (A, B, C ou D) pra finalizar o controle de qualidade' }, 400);
        if (acao === 'finalizar' && oo.so_clique) {
          if (oo.status === 'finalizado') return json(req, { erro: 'Já finalizada' }, 400);
          upd = DB.prepare("update op_operacao set status='finalizado', minutos=0, inicio=coalesce(inicio,?), fim=?, inicio_atual=null, sem_registro=0 where id=?").bind(now, now, oo.id);
        } else if (acao === 'iniciar') {
          if (!['pendente', 'pausado'].includes(oo.status)) return json(req, { erro: 'Operação já está ' + oo.status }, 400);
          if (oo.setor_id && !func && !oo.funcionario_id) return json(req, { erro: 'Escolha quem vai fazer' }, 400);
          const fid = func ? func.id : oo.funcionario_id;
          const ocup = fid ? await one(DB, `select op.codigo, t.nome, f.nome func from op_operacao x join op on op.id=x.op_id join operacao_tipo t on t.id=x.operacao_tipo_id
            join funcionario f on f.id=x.funcionario_id where x.funcionario_id=? and x.status='produzindo' and x.id<>? limit 1`, fid, oo.id) : null;
          if (fid) { const pt = await pontoBase(DB).catch(() => null), fu = pt && pt.trava ? await one(DB, 'select f.nome, ' + USA_PONTO + ' usa from funcionario f where f.id=?', fid) : null;
            if (fu && fu.usa) { const n = await one(DB, 'select count(*) n from ponto where funcionario_id=? and data=? and anulado=0', fid, hojeManaus());
              if (!(n.n % 2)) return json(req, { erro: `${fu.nome} não está com o ponto batido (não bateu a entrada ou está no almoço). Bata o ponto antes de iniciar.` }, 400); } }
          if (ocup) return json(req, { erro: `${ocup.func} já está fazendo ${ocup.nome} da OP ${ocup.codigo}. Pause ou finalize essa antes de iniciar outra.` }, 400);
          const troca = !!(func && oo.funcionario_id && func.id !== oo.funcionario_id && (Number(oo.minutos) || 0) >= 1);
          upd = DB.prepare("update op_operacao set status='produzindo', funcionario_id=coalesce(?,funcionario_id), minutos=case when ? then 0 else minutos end, inicio=coalesce(inicio,?), inicio_atual=? where id=?")
            .bind(func ? func.id : null, troca ? 1 : 0, now, now, oo.id);
          if (troca) { const ant = await one(DB, 'select nome from funcionario where id=?', oo.funcionario_id), mm = Math.round(Number(oo.minutos));
            await DB.batch([DB.prepare('insert into op_tempo_pessoa(op_operacao_id, op_id, funcionario_id, minutos, motivo) values(?,?,?,?,?)').bind(oo.id, oo.op_id, oo.funcionario_id, Number(oo.minutos), 'outra pessoa assumiu'),
              evento(DB, oo.op_id, `Tempo de ${ant ? ant.nome : 'quem fez antes'} em ${oo.nome} guardado (${Math.floor(mm / 60)}h${String(mm % 60).padStart(2, '0')}); ${func.nome} assumiu e o cronômetro começou do zero`)]); }
        } else if (acao === 'pausar') {
          if (oo.status !== 'produzindo') return json(req, { erro: 'Só dá para pausar o que está produzindo' }, 400);
          if (!String(body.motivo || '').trim()) return json(req, { erro: 'Escolha o motivo da pausa' }, 400);
          upd = DB.prepare("update op_operacao set status='pausado', minutos=minutos+?, inicio_atual=null where id=?").bind(minDesde(oo.inicio_atual), oo.id);
        } else if (acao === 'finalizar') {
          if (oo.status === 'finalizado') return json(req, { erro: 'Já finalizada' }, 400);
          if (oo.setor_id && !func && !oo.funcionario_id && !generico) return json(req, { erro: 'Escolha quem fez' }, 400);
          if (generico) {
            const est = Math.round((Number(oo.tempo_unit_min) || 0) * (Number(oo.op_qtd) || 0) * 100) / 100;
            upd = DB.prepare("update op_operacao set status='finalizado', minutos=?, inicio=coalesce(inicio,?), fim=?, inicio_atual=null, sem_registro=2 where id=?").bind(est, now, now, oo.id);
          } else {
          const extra = oo.status === 'produzindo' ? minDesde(oo.inicio_atual) : 0;
          const semReg = !oo.espera && (oo.status === 'pendente' || (Number(oo.minutos) || 0) + extra < 0.01) ? 1 : 0;
          upd = DB.prepare("update op_operacao set status='finalizado', funcionario_id=coalesce(?,funcionario_id), minutos=minutos+?, inicio=coalesce(inicio,?), fim=?, inicio_atual=null, sem_registro=? where id=?")
            .bind(func ? func.id : null, extra, now, now, semReg, oo.id);
          }
        } else {
          if (oo.status !== 'finalizado') return json(req, { erro: 'Só reabre operação finalizada' }, 400);
          if (!String(body.motivo || '').trim()) return json(req, { erro: 'Diga por que está reabrindo' }, 400);
          if (oo.funcionario_id && !(Number(oo.sem_registro) > 0) && (Number(oo.minutos) || 0) >= 1) await DB.prepare('insert into op_tempo_pessoa(op_operacao_id, op_id, funcionario_id, minutos, motivo) values(?,?,?,?,?)').bind(oo.id, oo.op_id, oo.funcionario_id, Number(oo.minutos), 'antes de reabrir: ' + String(body.motivo).trim()).run();
          upd = DB.prepare("update op_operacao set status='pausado', fim=null, minutos=0, sem_registro=0 where id=?").bind(oo.id); // tempo estimado (sem registro) não conta quando reabre
        }
        const verbo = { iniciar: 'iniciou', pausar: 'pausou', finalizar: 'finalizou', reabrir: 'reabriu' }[acao];
        const motivoPausa = acao === 'pausar' ? ` (motivo: ${String(body.motivo).trim()}${body.obs ? ' – ' + String(body.obs).trim() : ''})` : acao === 'reabrir' ? ` (motivo: ${String(body.motivo).trim()}; o tempo de antes ficou guardado e o retoque conta do zero)` : '';
        const pausaSt = acao === 'pausar'
          ? [DB.prepare('insert into op_pausa(op_operacao_id, motivo, obs, funcionario_id, codigo) values(?,?,?,?,?)').bind(oo.id, String(body.motivo).trim(), body.obs ? String(body.obs).trim() : null, oo.funcionario_id || null, (String(body.motivo).trim().match(/^(P\d\d)\b/) || [])[1] || null)]
          : ['iniciar', 'finalizar'].includes(acao) ? [DB.prepare("update op_pausa set fim=datetime('now') where op_operacao_id=? and fim is null").bind(oo.id)] : [];
        const semTempo = oo.so_clique ? '' : generico ? ' (sem registro: tempo padrão usado como estimado)' : acao === 'finalizar' && !oo.espera && oo.status === 'pendente' ? ' (sem registro de tempo: não foi iniciada)' : '';
        await DB.batch([upd, ...pausaSt, evento(DB, oo.op_id, `${quem} ${verbo} ${oo.nome}${semTempo}${motivoPausa}`)]);
        await recalcularOp(DB, oo.op_id);
        if (acao === 'finalizar' && oo.operacao_tipo_id === 9 && ['A', 'B', 'C', 'D'].includes(body.classe)) {
          const npc = Math.max(1, Math.ceil((Number(oo.op_qtd) || 1) - 1e-9)), st = [];
          for (let n = 1; n <= npc; n++) st.push(DB.prepare(`insert into peca_qualidade(op_id, numero, classe, obs, resultado) values(?,?,?,?,'aprovada')
            on conflict(op_id, numero) do update set classe=excluded.classe, obs=excluded.obs, resultado=excluded.resultado, atualizado_em=datetime('now')`).bind(oo.op_id, n, body.classe, body.obs || null));
          st.push(evento(DB, oo.op_id, `Qualidade: classe ${body.classe} no controle de qualidade (${body.classe < 'C' ? 'venda' : 'brinde'})`));
          if (body.scan_id) st.push(DB.prepare("update qual_scan set final=?, confirmado_em=datetime('now') where id=?").bind(body.classe, Number(body.scan_id)));
          await DB.batch(st);
        }
        return json(req, { ok: true });
      }

      // fila do setor: operações prontas (a próxima de cada OP) + as que estão produzindo/pausadas
      // ---------- lançar pedido (como no Sensio): cliente do cadastro, peças com preço, desconto, frete e parcelas no Financeiro
      if (p === '/api/pedidos/form-base') {
        const [mx, mh, cats] = await Promise.all([
          one(DB, `select max(cast(numero as integer)) n from pedido where numero glob '[0-9]*'`),
          one(DB, 'select max(codigo) n from hist_venda').catch(() => ({ n: 0 })),
          all(DB, `select id, nome from fin_categoria where tipo='R' and ativo=1 and nome like 'Venda%' order by nome`).catch(() => [])]);
        return json(req, { proximo: String(Math.max(mx?.n || 0, mh?.n || 0) + 1), categorias: cats, hoje: hojeManaus() });
      }
      if ((m = p.match(/^\/api\/pedidos\/([^/]+)\/form$/))) {
        const pd = await one(DB, 'select * from pedido where numero=?', decodeURIComponent(m[1]));
        if (!pd) return json(req, { erro: 'Pedido não encontrado' }, 404);
        const [itens, parcelas] = await Promise.all([
          all(DB, `select pi.id, pi.item_id, pi.descricao, pi.qtd, pi.preco, pi.desconto, pi.conferida, pi.enviada, i.codigo,
              (select coalesce(sum(qtd),0) from op where pedido_item_id=pi.id and status<>'cancelada') com_op from pedido_item pi left join item i on i.id=pi.item_id where pi.pedido_id=? order by pi.id`, pd.id),
          all(DB, `select id, vencimento, valor, pago, status, parcela, categoria_id, metodo from fin_lancamento where pedido_id=? and tipo='R' and status<>'cancelado' order by vencimento, id`, pd.id).catch(() => [])]);
        return json(req, { ...pd, itens, parcelas });
      }
      if (p === '/api/pedidos/salvar' && req.method === 'POST') {
        const b = body, num0 = b.numero ? String(b.numero).trim() : null;
        let pd = num0 ? await one(DB, 'select * from pedido where numero=?', num0) : null;
        if (num0 && !pd) return json(req, { erro: 'Pedido não encontrado' }, 404);
        const itens = (b.itens || []).filter(x => x.item_id && Number(x.qtd) > 0);
        if (!pd && !itens.length) return json(req, { erro: 'Coloque pelo menos uma peça' }, 400);
        if (!b.cliente_id && !String(b.cliente || '').trim()) return json(req, { erro: 'Escolha o cliente' }, 400);
        if (b.tipo && !TIPOS_PEDIDO.includes(b.tipo)) return json(req, { erro: 'Tipo inválido' }, 400);
        const cli = b.cliente_id ? await one(DB, 'select id, nome from cliente where id=?', Number(b.cliente_id)) : null;
        const nomeCli = (cli && cli.nome) || String(b.cliente || '').trim();
        const d = v => (v === '' || v == null) ? null : v, n = v => Number(String(v ?? '').replace(',', '.')) || 0;
        const cab = { cliente: nomeCli, cliente_id: cli ? cli.id : (pd ? pd.cliente_id : null), data_venda: d(b.data_venda), tipo: b.tipo || 'cliente', prioridade: b.prioridade ? Number(b.prioridade) : null,
          vendedor: d(b.vendedor), pedido_origem: d(b.pedido_origem), data_pagamento: d(b.data_pagamento), coleta: d(b.coleta), prazo_combinado: d(b.prazo_combinado),
          obs: d(b.obs), frete: n(b.frete), desconto: n(b.desconto), forma_pagamento: d(b.forma_pagamento), categoria_id: b.categoria_id ? Number(b.categoria_id) : null };
        let numero = num0;
        if (!pd) {
          const base = await one(DB, `select max(cast(numero as integer)) n from pedido where numero glob '[0-9]*'`), hv = await one(DB, 'select max(codigo) n from hist_venda').catch(() => ({ n: 0 }));
          numero = String(Math.max(base?.n || 0, hv?.n || 0) + 1);
          if (b.numero_novo) { numero = String(b.numero_novo).trim(); if (!/^\d+$/.test(numero)) return json(req, { erro: 'Número do pedido inválido' }, 400);
            if (await one(DB, 'select id from pedido where numero=?', numero)) return json(req, { erro: 'Já existe o pedido ' + numero }, 400); }
          const ks = Object.keys(cab);
          await DB.prepare(`insert into pedido(numero, status, lancado, posicao, ${ks.join(', ')}) values(?, 'Em produção', 1, (select coalesce(max(posicao),0)+1 from pedido), ${ks.map(() => '?').join(', ')})`).bind(numero, ...ks.map(k => cab[k])).run();
          pd = await one(DB, 'select * from pedido where numero=?', numero);
          await pedEv(DB, pd.id, 'Pedido lançado no Cerne').run();
        } else {
          const ks = Object.keys(cab), dif = difPed(pd, cab);
          await DB.prepare(`update pedido set ${ks.map(k => k + '=?').join(', ')} where id=?`).bind(...ks.map(k => cab[k]), pd.id).run();
          if (dif.length) await pedEv(DB, pd.id, dif.join(' · ')).run();
        }
        // peças: atualiza as que já existem, cria as novas, tira as que saíram (só se ainda não têm OP nem expedição)
        const atuais = await all(DB, `select pi.*, (select coalesce(sum(qtd),0) from op where pedido_item_id=pi.id and status<>'cancelada') com_op from pedido_item pi where pi.pedido_id=?`, pd.id);
        const nomes = new Map((await all(DB, `select id, nome from item where id in (${itens.map(() => '?').join(',') || 'null'})`, ...itens.map(x => Number(x.item_id)))).map(x => [x.id, x.nome]));
        const st = [], avisos = [];
        for (const x of itens) {
          const ex = x.id ? atuais.find(a => a.id === Number(x.id)) : null, q = n(x.qtd);
          if (ex) {
            // 23/12/2026: peça só conferida (não embalada nem enviada) pode diminuir ou sair do pedido; a conferência acompanha a quantidade
            const trava = Math.max(ex.com_op, ex.enviada, ex.embalada || 0);
            if (q < trava) { avisos.push(`${ex.descricao}: não dá pra ficar com menos de ${trava} (já tem OP/expedição)`); continue; }
            st.push(DB.prepare('update pedido_item set qtd=?, preco=?, desconto=?, conferida=min(coalesce(conferida,0), ?) where id=?').bind(q, n(x.preco), n(x.desconto), q, ex.id));
            if (q !== ex.qtd) st.push(pedEv(DB, pd.id, `${ex.descricao}: quantidade ${ex.qtd} → ${q}`));
          } else { st.push(DB.prepare('insert into pedido_item(pedido_id, item_id, descricao, qtd, preco, desconto) values(?,?,?,?,?,?)').bind(pd.id, Number(x.item_id), nomes.get(Number(x.item_id)) || '', q, n(x.preco), n(x.desconto)));
            if (num0) st.push(pedEv(DB, pd.id, `Adicionou ${q} × ${nomes.get(Number(x.item_id)) || 'peça'}`)); }
        }
        if (num0) for (const a of atuais) if (!itens.some(x => Number(x.id) === a.id)) {
          if (a.com_op > 0 || a.enviada > 0 || (a.embalada || 0) > 0) avisos.push(`${a.descricao}: não foi tirada (já tem OP, embalagem ou envio)`);
          else st.push(DB.prepare('delete from pedido_item where id=?').bind(a.id), pedEv(DB, pd.id, `Tirou ${a.qtd} × ${a.descricao}${a.conferida > 0 ? ' (estava conferida)' : ''}`));
        }
        if (st.length) await DB.batch(st);
        // parcelas → contas a receber no Financeiro (só refaz se nenhuma foi recebida)
        if (Array.isArray(b.parcelas)) {
          const ja = await all(DB, `select id, pago from fin_lancamento where pedido_id=? and tipo='R' and origem='pedido' and status<>'cancelado'`, pd.id).catch(() => []);
          if (ja.some(l => l.pago > 0)) avisos.push('Parcelas não foram mudadas: já tem parcela recebida (mude no Financeiro)');
          else {
            const ps = b.parcelas.filter(x => x.vencimento && n(x.valor) > 0), cen = await one(DB, "select id from fin_centro where nome='Comercial'").catch(() => null);
            const st2 = ja.map(l => DB.prepare('delete from fin_lancamento where id=?').bind(l.id));
            ps.forEach((x, i) => st2.push(DB.prepare(`insert into fin_lancamento(tipo, descricao, pessoa, categoria_id, centro_id, metodo, valor, vencimento, competencia, parcela, pedido_id, status, origem, criado_por)
              values('R', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'aberto', 'pedido', ?)`).bind(`Pedido ${numero} - ${nomeCli}`, nomeCli, cab.categoria_id, cen ? cen.id : null, cab.forma_pagamento, Math.round(n(x.valor) * 100) / 100,
              x.vencimento, cab.data_venda || hojeManaus(), `${i + 1}/${ps.length}`, pd.id, usuario.id || null)));
            if (st2.length) await DB.batch(st2);
          }
        }
        await sincPrazos(DB);
        return json(req, { ok: true, numero, avisos });
      }
      // ---------- Mapa da fábrica: onde está cada OP aberta agora (etapa atual) + peças de pedido antes/depois da fábrica
      if (p === '/api/mapa') {
        const [ops, c] = await Promise.all([
          all(DB, `select o.codigo, o.qtd, o.criado_em, i.nome item, pd.numero pedido, pd.cliente, pd.posicao,
              oo.operacao_tipo_id, oo.status, oo.inicio_atual, f.nome funcionario,
              (select max(x.fim) from op_operacao x where x.op_id=o.id and x.status='finalizado') desde
            from op o join item i on i.id=o.item_id
            join op_operacao oo on oo.id=(select x.id from op_operacao x where x.op_id=o.id and x.status<>'finalizado' order by x.ordem limit 1)
            left join funcionario f on f.id=oo.funcionario_id
            left join pedido_item pi on pi.id=o.pedido_item_id left join pedido pd on pd.id=pi.pedido_id
            where o.status='aberta' and o.tipo in ('OP','RT')`),
          comercial(DB)]);
        const abertos = c.pedidos.filter(x => !['Transportadora', 'Entregue', 'Cancelada'].includes(x.status));
        const soma = e => abertos.reduce((s, x) => s + ((x.cont || {})[e] || 0), 0);
        // sem madeira: que bloco falta, pela ordem da fila (posição, depois prazo)
        const abN = new Set(abertos.map(x => x.numero)), PZ = Object.fromEntries(abertos.map(x => [x.numero, x.prazo]));
        const [comps, sal] = await Promise.all([all(DB, 'select c.item_id, c.insumo_id, c.qtd, i.nome from composicao c join item i on i.id=c.insumo_id'),
          all(DB, 'select item_id, sum(qtd) q from estoque_mov where deposito_id=? group by item_id', DEP_PATIO)]);
        const saldo = Object.fromEntries(sal.map(s => [s.item_id, s.q])), resto = { ...saldo }, precisa = {};
        const sm = c.semMad.filter(x => abN.has(x.numero)).sort((a, b) => (a.posicao ?? 1e9) - (b.posicao ?? 1e9) || String(PZ[a.numero] || '9').localeCompare(String(PZ[b.numero] || '9')))
          .map(x => { const cs = comps.filter(k => k.item_id === x.item_id);
            let da = cs.length ? x.n : 0; for (const k of cs) da = Math.min(da, Math.floor(((resto[k.insumo_id] || 0) + 1e-9) / k.qtd)); da = Math.max(0, da);
            for (const k of cs) { resto[k.insumo_id] = (resto[k.insumo_id] || 0) - k.qtd * da; const P = precisa[k.insumo_id] = precisa[k.insumo_id] || { nome: k.nome, q: 0, tem: +(saldo[k.insumo_id] || 0) }; P.q += k.qtd * x.n; }
            return { ...x, prazo: PZ[x.numero] || null, da, sem_composicao: !cs.length, blocos: cs.map(k => `${+(k.qtd * x.n).toFixed(2)} × ${k.nome}`).join(' + ') }; });
        const madeira = Object.values(precisa).map(x => ({ ...x, q: +x.q.toFixed(2), tem: +x.tem.toFixed(2), falta: +Math.max(0, x.q - x.tem).toFixed(2) })).sort((a, b) => b.falta - a.falta || a.nome.localeCompare(b.nome));
        // Pátio: blocos que temos, quantos já têm dono (peça de pedido esperando OP) e quantos estão livres
        const nomesP = Object.fromEntries((await all(DB, "select id, nome from item where nome like 'Bloco%' and id in (select item_id from estoque_mov where deposito_id=? group by item_id having sum(qtd) > 0.001)", DEP_PATIO)).map(i => [i.id, i.nome]));
        const patio = Object.entries(saldo).filter(([id, q]) => q > 0.001 && nomesP[id]).map(([id, q]) => { const dono = Math.min(q, (precisa[id] || {}).q || 0); return { nome: nomesP[id], tem: +q.toFixed(2), dono: +dono.toFixed(2), livre: +(q - dono).toFixed(2) }; }).sort((a, b) => a.nome.localeCompare(b.nome));
        const em7 = dIso(new Date(Date.parse(c.hoje + 'T12:00:00Z') + 7 * 864e5));
        const vencendo = abertos.filter(x => x.prazo && x.prazo <= em7 && ['Em produção', 'Pronto / embalagem'].includes(x.status)).sort((a, b) => a.prazo.localeCompare(b.prazo))
          .map(x => ({ numero: x.numero, cliente: x.cliente, prazo: x.prazo, status: x.status, cont: x.cont, posicao: x.posicao }));
        return json(req, { hoje: c.hoje, vencendo, sem_madeira_itens: sm, madeira, patio, ops, sem_madeira: soma('Aguardando madeira'), qualidade: soma('Controle de qualidade'), prontas: soma('Prontas'),
          sem_madeira_pedidos: abertos.filter(x => (x.cont || {})['Aguardando madeira']).map(x => ({ numero: x.numero, cliente: x.cliente, n: x.cont['Aguardando madeira'], texto: x.etapas['Aguardando madeira'] })),
          qualidade_pedidos: abertos.filter(x => (x.cont || {})['Controle de qualidade']).map(x => ({ numero: x.numero, cliente: x.cliente, n: x.cont['Controle de qualidade'], texto: x.etapas['Controle de qualidade'] })),
          prontas_pedidos: abertos.filter(x => (x.cont || {})['Prontas']).map(x => ({ numero: x.numero, cliente: x.cliente, n: x.cont['Prontas'], texto: x.etapas['Prontas'] })) });
      }
      // ---------- Comercial (aba da Araci): quadro do dia, pedidos, acompanhamento e estoque pra venda
      if (p === '/api/comercial' && req.method === 'GET') {
        const c = await comercial(DB); delete c.pecasEstoque;
        return json(req, c);
      }
      if (p === '/api/comercial/estoque') {
        const [l, cl, c] = await Promise.all([
          all(DB, `select i.id, i.codigo, i.nome, i.familia, i.madeira,
              coalesce((select sum(qtd) from estoque_mov where item_id=i.id and deposito_id=?),0) manaus,
              coalesce((select sum(qtd) from estoque_mov where item_id=i.id and deposito_id=?),0) sp
            from item i where i.tipo='Produto'`, DEP_PA, DEP_PA_SP),
          classesPA(DB),
          comercial(DB)]);
        const abertos = new Set(c.pedidos.filter(x => !['Transportadora', 'Entregue', 'Cancelada'].includes(x.status)).map(x => x.numero));
        const por = cl;
        const r = l.filter(i => i.manaus > 0.0001 || i.sp > 0.0001).map(i => {
          const n = Math.max(0, Math.floor(i.manaus + 1e-9)), k = (por[i.id] || []).slice(0, n), cls = { A: 0, B: 0, C: 0, D: 0 };
          k.forEach(x => cls[x]++);
          const res = (c.pecasEstoque[i.id] || []).filter(x => abertos.has(x.pedido));
          const reservado = res.reduce((s, x) => s + x.n, 0);
          return { ...i, colecao: colecao(i), classes: cls, sem_classe: n - k.length, reservado, reservas: res.map(x => `${x.n} no ${x.pedido}`).join(', '),
            disponivel: Math.max(0, n - reservado) };
        }).sort((a, b) => a.nome.localeCompare(b.nome));
        return json(req, r);
      }
      if ((m = p.match(/^\/api\/comercial\/pedido\/([^/]+)$/)) && req.method === 'POST') {
        const pd = await one(DB, 'select * from pedido where numero=?', decodeURIComponent(m[1]));
        if (!pd) return json(req, { erro: 'Pedido não encontrado' }, 404);
        const d = v => v === undefined ? undefined : (v === '' || v === null ? null : String(v));
        const set = {}, ok = s => !s || /^\d{4}-\d{2}-\d{2}$/.test(s);
        if (body.prioridade !== undefined) { const v = body.prioridade === '' || body.prioridade === null ? null : Number(body.prioridade); if (v !== null && ![1, 2].includes(v)) return json(req, { erro: 'Prioridade é 1 ou 2' }, 400); set.prioridade = v; }
        for (const k of ['data_pagamento', 'coleta', 'prazo_combinado', 'madeira_prevista', 'previsao_entrega', 'data_entrega']) if (body[k] !== undefined) { if (!ok(d(body[k]))) return json(req, { erro: 'Data inválida: ' + k }, 400); set[k] = d(body[k]); }
        for (const k of ['cliente', 'obs', 'pedido_origem']) if (body[k] !== undefined) set[k] = d(body[k]);
        if (body.status_manual !== undefined) { const v = d(body.status_manual); if (v && !STATUS_MANUAL.includes(v)) return json(req, { erro: 'Status: ' + STATUS_MANUAL.join(', ') }, 400); set.status_manual = v;
          if (['Transportadora', 'Entregue'].includes(v)) set.status = v; else if (v === 'Cancelada') set.status = 'Cancelado'; }
        if (body.tipo !== undefined) { if (!TIPOS_PEDIDO.includes(body.tipo)) return json(req, { erro: 'Tipo inválido' }, 400); set.tipo = body.tipo; }
        if (set.data_entrega) set.status = 'Entregue';
        const ks = Object.keys(set); if (!ks.length) return json(req, { ok: true });
        await DB.prepare(`update pedido set ${ks.map(k => k + '=?').join(', ')} where id=?`).bind(...ks.map(k => set[k]), pd.id).run();
        { const dif = difPed(pd, set); if (dif.length) await pedEv(DB, pd.id, dif.join(' · ')).run(); }
        await sincPrazos(DB);
        return json(req, { ok: true });
      }
      if (p === '/api/comercial/fila' && req.method === 'POST') {
        // ordem da fila (1, 2, 3…) definida pelo comercial; a fábrica produz nessa ordem
        const nums = (body.numeros || []).map(String);
        if (!nums.length) return json(req, { erro: 'Fila vazia' }, 400);
        const antes = new Map((await all(DB, 'select id, numero, posicao from pedido')).map(x => [String(x.numero), x]));
        const st = nums.map((n, i) => DB.prepare('update pedido set posicao=? where numero=?').bind(i + 1, n));
        nums.forEach((n, i) => { const a = antes.get(n); if (a && a.posicao !== i + 1) st.push(pedEv(DB, a.id, `Posição na fila: ${a.posicao ?? '—'} → ${i + 1}`)); });
        for (let i = 0; i < st.length; i += 50) await DB.batch(st.slice(i, i + 50));
        return json(req, { ok: true });
      }
      if (p === '/api/comercial/mover-itens' && req.method === 'POST') {
        // passa peças de um pedido para outro (ex.: pedido dividido); opcional marcar a etapa
        const pd = await one(DB, 'select id, numero from pedido where numero=?', String(body.para || ''));
        const ids = (body.ids || []).map(Number).filter(Boolean);
        if (!pd || !ids.length) return json(req, { erro: 'Pedido de destino e peças' }, 400);
        const q = ids.map(() => '?').join(',');
        await DB.batch([DB.prepare(`update pedido_item set pedido_id=?${body.etapa ? ', etapa_v8=?' : ''} where id in (${q})`).bind(pd.id, ...(body.etapa ? [body.etapa] : []), ...ids),
          DB.prepare(`update op set pedido=? where pedido_item_id in (${q})`).bind(pd.numero, ...ids), pedEv(DB, pd.id, `Recebeu ${ids.length} peça(s) movida(s) de outro pedido`)]);
        return json(req, { ok: true, movidas: ids.length });
      }
      if (p === '/api/comercial/importar-v8' && req.method === 'POST') {
        // uma vez: traz da v.8 os campos que a aba Comercial passa a cuidar (prioridade, coleta, observações, tipo, entregas…)
        const ex = new Map((await all(DB, 'select id, numero from pedido')).map(x => [String(x.numero), x.id]));
        const st = [], r = { atualizados: 0, novos: 0 };
        for (const v of body.pedidos || []) {
          const num = String(v.numero || '').trim(); if (!/^\d+$/.test(num)) continue;
          const tipo = v.tipo ? tipoPedido(v.tipo) : 'cliente', sm = STATUS_MANUAL.includes(v.status_manual) ? v.status_manual : null;
          const vals = [Number(v.prioridade) || null, dataBR(v.data_pagamento), dataBR(v.coleta), dataBR(v.prazo_combinado), dataBR(v.madeira_prevista), sm,
            v.origem ? String(v.origem) : null, dataBR(v.previsao), dataBR(v.entrega), String(v.obs || '').trim() || null, v.env_total || null];
          if (ex.has(num)) {
            st.push(DB.prepare(`update pedido set prioridade=?, data_pagamento=coalesce(?, data_pagamento), coleta=?, prazo_combinado=?, madeira_prevista=?, status_manual=?, pedido_origem=?,
              previsao_entrega=?, data_entrega=?, obs=?, env_v8=?, tipo=? where id=?`).bind(...vals, tipo, ex.get(num))); r.atualizados++;
          } else {
            const stt = String(v.status || '').trim() || 'Entregue';
            st.push(DB.prepare(`insert into pedido(prioridade, data_pagamento, coleta, prazo_combinado, madeira_prevista, status_manual, pedido_origem, previsao_entrega, data_entrega, obs, env_v8, tipo, numero, cliente, status)
              values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(...vals, tipo, num, String(v.cliente || '').trim() || null, stt === 'Cancelada' ? 'Cancelado' : stt)); r.novos++;
          }
        }
        for (let i = 0; i < st.length; i += 50) await DB.batch(st.slice(i, i + 50));
        return json(req, r);
      }

      // ---------- madeira por bloco (MP): cada carga é um lote (NF, DOF, fornecedor) e cada bloco ganha um código MP001, MP002...
      if (p === '/api/mp' && req.method === 'GET') {
        const lotes = await all(DB, 'select l.*, (select count(*) from mp where mp.lote_id=l.id) n from mp_lote l order by l.id desc').catch(() => []);
        const mps = await all(DB, `select m.*, l.codigo lote, l.nf, l.dof, l.fornecedor, (select group_concat(o.codigo, ', ') from mp_uso u join op o on o.id=u.op_id where u.mp_id=m.id) ops from mp m left join mp_lote l on l.id=m.lote_id order by m.id desc limit 3000`).catch(() => []);
        return json(req, { lotes, mps });
      }
      if (p === '/api/mp/lote' && req.method === 'POST') {
        if (!usuario.admin) return json(req, { erro: 'Só o administrador lança lote de madeira' }, 403);
        const pecas = Array.isArray(body.pecas) ? body.pecas : [];
        if (!pecas.length) return json(req, { erro: 'Lote sem peças' }, 400);
        const BLS = ['A', 'B', 'C', 'D', 'E'], MADS = ['Sucupira Preta', 'Piquiá', 'Muiracatiara', 'Muirapiranga', 'Roxinho', 'Preciosa'], nn = v => v == null || v === '' ? null : Number(String(v).replace(',', '.'));
        for (const x of pecas) { if (!BLS.includes(x.bloco)) return json(req, { erro: 'Bloco inválido: ' + x.bloco }, 400); if (!MADS.includes(x.madeira)) return json(req, { erro: 'Madeira inválida: ' + x.madeira }, 400); }
        const nl = await one(DB, 'select count(*) n from mp_lote'), lcod = 'L-' + String((nl.n || 0) + 1).padStart(3, '0');
        const rl = await DB.prepare('insert into mp_lote(codigo, data, nf, dof, fornecedor, obs) values(?,?,?,?,?,?)').bind(lcod, body.data || hojeManaus(), body.nf || null, body.dof || null, body.fornecedor || null, body.obs || null).run();
        const lid = rl.meta.last_row_id, ult = await one(DB, 'select max(cast(substr(codigo, 3) as integer)) n from mp');
        const itensBl = new Map((await all(DB, "select id, nome from item where nome like 'Bloco %'")).map(i => [i.nome, i.id]));
        let seq = (ult && ult.n) || 0; const st = [], codigos = [];
        for (const x of pecas) {
          seq++; const c = 'MP' + String(seq).padStart(3, '0'), iid = itensBl.get('Bloco ' + x.bloco + ' ' + x.madeira) || null; codigos.push(c);
          st.push(DB.prepare('insert into mp(codigo, lote_id, madeira, bloco, item_id, comp, larg, esp, peso, qualidade, obs) values(?,?,?,?,?,?,?,?,?,?,?)').bind(c, lid, x.madeira, x.bloco, iid, nn(x.comp), nn(x.larg), nn(x.esp), nn(x.peso), x.qualidade || null, x.obs || null));
          if (iid) st.push(DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo) values(?,?,?,?)').bind(iid, DEP_PATIO, 1, 'Entrada ' + c + ' · lote ' + lcod + (body.nf ? ' · NF ' + body.nf : '')));
        }
        for (let i = 0; i < st.length; i += 50) await DB.batch(st.slice(i, i + 50));
        return json(req, { ok: true, lote: lcod, codigos });
      }
      // ---------- tela Hoje e avisos: o que importa agora, numa chamada só
      if (p === '/api/hoje' && req.method === 'GET') {
        const hj = hojeManaus(), ini = hj + ' 04:00:00', limite = new Date(Date.now() - 3 * 864e5).toISOString().slice(0, 19).replace('T', ' ');
        const [peds, ops, fin, defe, emb, apq] = await Promise.all([
          all(DB, `select p.numero, p.cliente, p.prazo, p.tipo, p.status, (select coalesce(sum(qtd - enviada), 0) from pedido_item where pedido_id = p.id) faltam from pedido p where p.status in ('Em produção', 'Pronto / embalagem') and p.prazo is not null and p.prazo <= date(?, '+7 days') order by p.prazo`, hj),
          all(DB, `select o.codigo, o.qtd, i.nome item, o.pedido, t.nome etapa, t.espera, oo.status, oo.operacao_tipo_id, f.nome funcionario, (select max(e.data) from op_evento e where e.op_id = o.id) ult
            from op o join item i on i.id = o.item_id join op_operacao oo on oo.id = (select x.id from op_operacao x where x.op_id = o.id and x.status <> 'finalizado' order by x.ordem limit 1)
            join operacao_tipo t on t.id = oo.operacao_tipo_id left join funcionario f on f.id = oo.funcionario_id where o.status = 'aberta' and o.tipo <> 'TESTE'`),
          one(DB, "select count(*) n, coalesce(sum(qtd), 0) q from op where status = 'finalizada' and tipo <> 'TESTE' and finalizado_em >= ?", ini),
          one(DB, "select coalesce(sum(qtd), 0) q from defeito where situacao in ('em_defeito', 'retrabalho')").catch(() => ({ q: 0 })),
          all(DB, 'select p.numero, p.cliente, sum(pi.embalada - pi.enviada) n from pedido_item pi join pedido p on p.id = pi.pedido_id group by p.id having n > 0 order by p.numero'),
          apontQualidade(DB, hj, hj).catch(() => ({ semanas: [] }))]); // 19/12/2026: % de etapas medidas (esta semana e a passada) pro Hoje e a TV
        return json(req, { apont: (apq.semanas || []).slice(-2), hoje: hj, atrasados: peds.filter(x => x.prazo < hj && x.faltam > 0), vencendo: peds.filter(x => x.prazo >= hj && x.faltam > 0),
          produzindo: ops.filter(o => o.status === 'produzindo'), cq: ops.filter(o => o.operacao_tipo_id === 9), paradas: ops.filter(o => !o.espera && o.status !== 'produzindo' && o.operacao_tipo_id !== 9 && o.ult && o.ult < limite),
          abertas: ops.length, finalizadas: fin, defeito: defe.q, embaladas: emb });
      }
      if (p === '/api/fila') {
        const setor = Number(q('setor_id'));
        const r = await all(DB, `select oo.id, oo.op_id, oo.status, oo.ordem, oo.tempo_unit_min, oo.minutos, oo.inicio_atual, t.nome operacao, t.setor_id, t.so_clique, oo.operacao_tipo_id, op.item_id,
            op.codigo, op.qtd, op.previsao_fim, op.motivo, i.nome item_nome, f.nome funcionario, oo.funcionario_id,
            (select pd.prioridade from pedido_item pi join pedido pd on pd.id=pi.pedido_id where pi.id=op.pedido_item_id) prioridade,
            (select pd.posicao from pedido_item pi join pedido pd on pd.id=pi.pedido_id where pi.id=op.pedido_item_id) posicao,
            (select pd.numero from pedido_item pi join pedido pd on pd.id=pi.pedido_id where pi.id=op.pedido_item_id) pedido_numero,
            (select x.motivo || coalesce(' – ' || x.obs, '') from op_pausa x where x.op_operacao_id=oo.id and x.fim is null order by x.id desc limit 1) pausa_motivo,
            (select count(*) from op_operacao x where x.op_id=oo.op_id and x.ordem<oo.ordem and x.status<>'finalizado') antes, op.componente, op.op_mae_id,
            -- 23/12/2026 processo 2027: componente só começa depois do corte (Marcenaria A) da OP mãe; montagem da mãe só com todos os componentes prontos
            case when op.tipo='CP' then (select count(*) from op_operacao x where x.op_id=op.op_mae_id and x.ordem=1 and x.status<>'finalizado')
                 when oo.ordem>=10 then (select count(*) from op c where c.op_mae_id=op.id and c.status='aberta') else 0 end trava
          from op_operacao oo join operacao_tipo t on t.id=oo.operacao_tipo_id join op on op.id=oo.op_id join item i on i.id=op.item_id
          left join funcionario f on f.id=oo.funcionario_id
          where op.status='aberta' and oo.status<>'finalizado' and ${setor ? 't.setor_id=?' : 't.espera=1 and ?=0'}
          order by case oo.status when 'produzindo' then 0 when 'pausado' then 1 else 2 end, coalesce(posicao, 99999), op.previsao_fim is null, op.previsao_fim, op.codigo`, setor || 0);
        return json(req, r.filter(x => x.status !== 'pendente' || (x.antes === 0 && !x.trava)));
      }

      // ---------- pedidos
      if (p === '/api/pedidos' && req.method === 'GET') {
        const abertos = q('todos') ? '1=1' : "p.status not in ('Entregue','Cancelado','Cancelada')";
        return json(req, await all(DB, `select p.*,
            (select coalesce(sum(qtd),0) from pedido_item where pedido_id=p.id) pecas,
            (select coalesce(sum(o.qtd),0) from op o join pedido_item x on x.id=o.pedido_item_id where x.pedido_id=p.id and o.status<>'cancelada') com_op,
            (select coalesce(sum(o.qtd),0) from op o join pedido_item x on x.id=o.pedido_item_id where x.pedido_id=p.id and o.status='finalizada') prontas_op,
            (select coalesce(sum(conferida),0) from pedido_item where pedido_id=p.id) conferidas,
            (select coalesce(sum(embalada),0) from pedido_item where pedido_id=p.id) embaladas,
            (select coalesce(sum(enviada),0) from pedido_item where pedido_id=p.id) enviadas
          from pedido p where ${abertos} order by p.prazo is null, p.prazo, p.numero`));
      }
      if (p === '/api/pedidos' && req.method === 'POST') {
        if (!body.numero) return json(req, { erro: 'Número do pedido obrigatório' }, 400);
        if (await one(DB, 'select id from pedido where numero=?', String(body.numero))) return json(req, { erro: 'Pedido já existe' }, 400);
        await DB.prepare('insert into pedido(numero, cliente, prazo, data_pagamento, obs) values(?,?,?,?,?)').bind(String(body.numero), body.cliente || null, body.prazo || null, body.data_pagamento || null, body.obs || null).run();
        return json(req, { ok: true });
      }
      // ---------- histórico do Sensio: importação (admin) e resumo
      if (p === '/api/hist/importar' && req.method === 'POST') {
        if (!usuario.admin) return json(req, { erro: 'Só administrador' }, 403);
        const t = body.tipo, cols = HIST_COLS[t], tab = HIST_TAB[t]; if (!cols) return json(req, { erro: 'tipo inválido' }, 400);
        if (body.limpar) await DB.prepare(`delete from ${tab}`).run();
        const linhas = body.linhas || [], sql = `insert or replace into ${tab}(${cols.join(',')}) values(${cols.map(() => '?').join(',')})`;
        for (let i = 0; i < linhas.length; i += 80) await DB.batch(linhas.slice(i, i + 80).map(l => DB.prepare(sql).bind(...cols.map(c => l[c] === undefined ? null : l[c]))));
        if (t === 'nfe' || t === 'venda') {
          // data de faturamento = primeira NF autorizada da venda; data de pagamento = última quitação, quando o pedido está todo pago no financeiro
          await DB.batch([
            DB.prepare(`update hist_venda set data_faturamento=(select min(n.data) from hist_nfe n where n.venda_sensio_id=hist_venda.sensio_id and n.status='Autorizada')`),
            DB.prepare(`update pedido set data_faturamento=(select v.data_faturamento from hist_venda v where cast(v.codigo as text)=pedido.numero) where data_faturamento is null`),
            DB.prepare(`update pedido set tipo=(select v.tipo from hist_venda v where cast(v.codigo as text)=pedido.numero and v.tipo is not null) where tipo='cliente' and exists (select 1 from hist_venda v where cast(v.codigo as text)=pedido.numero and v.tipo is not null and v.tipo<>'cliente')`)]);
          // (removido em 25/11: o cruzamento venda × financeiro × NF lia centenas de milhões de linhas e estourou o limite diário do D1;
          //  a data de pagamento vem das parcelas do Sensio, enviada na própria importação)
        }
        const n = await one(DB, `select count(*) n from ${tab}`);
        return json(req, { ok: true, gravadas: linhas.length, total_na_tabela: n.n });
      }
      if (p === '/api/hist/resumo') {
        // conferência semana a semana (seg–dom, horário de Manaus): OPs finalizadas e entradas de OP no P.A.
        const sem = c => `date(datetime(${c},'-4 hours'), 'weekday 0', '-6 days')`;
        const [ops, entradas, tot] = await Promise.all([
          all(DB, `select ${sem('finalizado_em')} semana, count(*) ops, sum(qtd) pecas from hist_op where status='FINALIZADO' and finalizado_em is not null group by 1 order by 1`),
          all(DB, `select ${sem('data')} semana, count(*) movs, sum(qtd) pecas from hist_estoque_mov where deposito='P.A.' and tipo='Entrada' and documento like 'OP %' and coalesce(cancelado,0)=0 group by 1 order by 1`),
          one(DB, `select (select count(*) from hist_op) op, (select count(*) from hist_op_etapa) etapa, (select count(*) from hist_op_evento) evento, (select count(*) from hist_estoque_mov) mov, (select count(*) from hist_venda) venda, (select count(*) from hist_nfe) nfe`),
        ]);
        return json(req, { totais: tot, ops, entradas });
      }
      if ((m = p.match(/^\/api\/pedidos\/([^/]+)$/)) && req.method === 'GET') {
        const pd = await one(DB, 'select * from pedido where numero=?', decodeURIComponent(m[1]));
        const histSensio = async num => { const v = await one(DB, 'select * from hist_venda where codigo=?', Number(num)); if (!v) return null;
          const [nfes, envios] = await Promise.all([all(DB, 'select numero, data, status, valor from hist_nfe where venda_sensio_id=? order by data', v.sensio_id),
            all(DB, `select data, deposito, item_codigo, item_nome, -qtd qtd, documento from hist_estoque_mov where tipo='Saída' and coalesce(cancelado,0)=0 and (documento in ('Venda ' || ?, 'Venda Consignada ' || ?, 'Bonificação/Remessa ' || ?, 'Outros ' || ?) or documento like '% Venda ' || ? or documento like '% Venda Consignada ' || ?) order by data`, ...Array(6).fill(String(v.codigo)))]);
          return { ...v, nfes, envios }; };
        if (!pd) { const h = await histSensio(decodeURIComponent(m[1])); if (h) return json(req, { numero: String(h.codigo), cliente: h.cliente, tipo: h.tipo, status: h.status, origem: 'sensio', data_pagamento: h.data_pagamento, data_faturamento: h.data_faturamento, itens: [], ops: [], envios: [], historico_sensio: h }); }
        if (!pd) return json(req, { erro: 'Pedido não encontrado' }, 404);
        const itens = await all(DB, `select pi.*, i.codigo item_codigo,
            (select coalesce(sum(qtd),0) from op where pedido_item_id=pi.id and status<>'cancelada') com_op,
            (select coalesce(sum(qtd),0) from op where pedido_item_id=pi.id and status='finalizada') op_fin,
            (select coalesce(sum(qtd),0) from op where pedido_item_id=pi.id and status='aberta' and estagio_id>=11) op_acab,
            (select coalesce(sum(qtd),0) from op where pedido_item_id=pi.id and status='aberta' and estagio_id<11) op_prod,
            (select count(*) from foto where pedido_item_id=pi.id) + (select count(*) from foto f join op o on o.id=f.op_id where o.pedido_item_id=pi.id) fotos
          from pedido_item pi left join item i on i.id=pi.item_id where pi.pedido_id=? order by pi.id`, pd.id);
        const [ops, envios] = await Promise.all([opsAbertas(DB, "pi.pedido_id=? and op.status<>'cancelada'", pd.id),
          all(DB, `select e.*, (select group_concat(cast(ei.qtd as int) || ' × ' || pi.descricao, ' · ') from envio_item ei join pedido_item pi on pi.id=ei.pedido_item_id where ei.envio_id=e.id) itens
            , (select count(*) from foto f where f.envio_id=e.id) fotos from envio e where e.pedido_id=? order by e.id desc`, pd.id)]);
        const historico = await all(DB, 'select data, texto, usuario_nome from pedido_evento where pedido_id=? order by id desc limit 200', pd.id).catch(() => []);
        return json(req, { ...pd, itens, ops, envios, historico, historico_sensio: await histSensio(pd.numero) });
      }
      if ((m = p.match(/^\/api\/pedidos\/([^/]+)\/tipo$/)) && req.method === 'POST') {
        if (!TIPOS_PEDIDO.includes(body.tipo)) return json(req, { erro: 'Tipo tem que ser: ' + TIPOS_PEDIDO.join(', ') }, 400);
        const pdT = await one(DB, 'select id, tipo from pedido where numero=?', decodeURIComponent(m[1]));
        const r = await DB.prepare('update pedido set tipo=? where numero=?').bind(body.tipo, decodeURIComponent(m[1])).run();
        if (pdT && pdT.tipo !== body.tipo) await pedEv(DB, pdT.id, `Tipo: ${pdT.tipo || '—'} → ${body.tipo}`).run();
        return json(req, { ok: true });
      }
      if ((m = p.match(/^\/api\/pedidos\/([^/]+)\/(status|itens)$/)) && req.method === 'POST') {
        const pd = await one(DB, 'select * from pedido where numero=?', decodeURIComponent(m[1]));
        if (!pd) return json(req, { erro: 'Pedido não encontrado' }, 404);
        if (m[2] === 'status') { await DB.prepare('update pedido set status=? where id=?').bind(body.status, pd.id).run(); if (pd.status !== body.status) await pedEv(DB, pd.id, `Status: ${pd.status || '—'} → ${body.status}`).run(); }
        else {
          const it = await one(DB, 'select * from item where id=?', body.item_id);
          if (!it || !(body.qtd > 0)) return json(req, { erro: 'Escolha o item e a quantidade' }, 400);
          await DB.batch([DB.prepare('insert into pedido_item(pedido_id, item_id, descricao, qtd) values(?,?,?,?)').bind(pd.id, it.id, it.nome, body.qtd), pedEv(DB, pd.id, `Adicionou ${body.qtd} × ${it.nome}`)]);
        }
        return json(req, { ok: true });
      }
      // ---------- expedição: conferir / embalar por item de pedido, registrar envio (baixa do P.A.)
      if ((m = p.match(/^\/api\/pedido-itens\/(\d+)\/etapa$/)) && req.method === 'POST') {
        // troca a etapa das peças (as que não têm OP nem saíram na expedição), como na aba Peças da v.8
        const pi = await one(DB, 'select * from pedido_item where id=?', Number(m[1]));
        if (!pi) return json(req, { erro: 'Peça não encontrada' }, 404);
        const c = { m: 1 }; for (const [e, n] of Object.entries(body.etapas || {})) { const k = etapaV8(e); if (k && Number(n) > 0) c[k] = (c[k] || 0) + Math.round(Number(n)); }
        let antes = {}; try { antes = JSON.parse(pi.etapa_v8 || '{}') || {}; } catch (e) {}
        // marcou peça como enviada aqui: conta no "enviadas na semana" (23/12/2026: correção de admin com sem_contar não conta)
        const novasEnv = body.sem_contar && usuario && usuario.admin ? 0 : (c['Enviada'] || 0) - (antes['Enviada'] || 0);
        const txE = Object.entries(c).filter(([k]) => k !== 'm').map(([k, v]) => v + ' ' + k).join(', ');
        await DB.batch([DB.prepare('update pedido_item set etapa_v8=? where id=?').bind(JSON.stringify(c), pi.id), pedEv(DB, pi.pedido_id, `${pi.descricao}: etapa → ${txE || '—'}`),
          ...(novasEnv ? [DB.prepare('insert into envio_manual(pedido_item_id, qtd) values(?,?)').bind(pi.id, novasEnv)] : [])]);
        return json(req, { ok: true });
      }
      if ((m = p.match(/^\/api\/pedido-itens\/(\d+)\/exp$/)) && req.method === 'POST') {
        const pi = await one(DB, 'select * from pedido_item where id=?', Number(m[1]));
        if (!pi) return json(req, { erro: 'Item não encontrado' }, 404);
        const conf = body.conferida ?? pi.conferida, emb = body.embalada ?? pi.embalada;
        if (conf < 0 || conf > pi.qtd) return json(req, { erro: 'Conferidas tem que ficar entre 0 e ' + pi.qtd }, 400);
        if (emb < pi.enviada) return json(req, { erro: 'Já foram enviadas ' + pi.enviada }, 400);
        if (body.conferida !== undefined && conf < emb) return json(req, { erro: 'Tem peça embalada; tire da embalagem antes' }, 400);
        if (emb > conf) return json(req, { erro: 'Só embala peça conferida' }, 400);
        const txX = [conf !== pi.conferida ? `conferidas ${pi.conferida} → ${conf}` : '', emb !== pi.embalada ? `embaladas ${pi.embalada} → ${emb}` : ''].filter(Boolean).join(', ');
        await DB.batch([DB.prepare('update pedido_item set conferida=?, embalada=? where id=?').bind(conf, emb, pi.id), ...(txX ? [pedEv(DB, pi.pedido_id, `${pi.descricao}: ${txX}`)] : [])]);
        const t = await one(DB, 'select sum(qtd) q, sum(embalada) e from pedido_item where pedido_id=?', pi.pedido_id);
        if (t.q > 0 && t.e >= t.q) await DB.prepare("update pedido set status='Pronto / embalagem' where id=? and status='Em produção'").bind(pi.pedido_id).run();
        if (emb > pi.embalada && ctx) ctx.waitUntil(driveFotos(env.DB, pi.pedido_id).catch(() => null));
        return json(req, { ok: true });
      }
      // 23/12/2026: desfazer um envio registrado sem querer (só admin, até 3 dias depois): volta a peça pra embalada e devolve o estoque
      if ((m = p.match(/^\/api\/envios\/(\d+)\/desfazer$/)) && req.method === 'POST') {
        if (!usuario || !usuario.admin) return json(req, { erro: 'Só administrador desfaz envio' }, 403);
        const e = await one(DB, "select * from envio where id=? and criado_em >= datetime('now','-3 days')", Number(m[1]));
        if (!e) return json(req, { erro: 'Envio não encontrado ou com mais de 3 dias' }, 404);
        if (e.nf || e.nfe_sensio_id) return json(req, { erro: 'Envio com nota fiscal não pode ser desfeito aqui' }, 400);
        const pd = await one(DB, 'select * from pedido where id=?', e.pedido_id);
        const ls = await all(DB, 'select ei.*, pi.item_id, pi.descricao from envio_item ei join pedido_item pi on pi.id=ei.pedido_item_id where ei.envio_id=?', e.id);
        const st = [];
        for (const l of ls) {
          st.push(DB.prepare('update pedido_item set enviada=max(0, enviada-?) where id=?').bind(l.qtd, l.pedido_item_id));
          if (l.item_id) st.push(DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo) values(?,?,?,?)').bind(l.item_id, DEP_PA, l.qtd, `Envio do pedido ${pd.numero} desfeito (registrado sem querer)`));
        }
        st.push(DB.prepare('delete from envio_item where envio_id=?').bind(e.id), DB.prepare('delete from envio where id=?').bind(e.id),
          DB.prepare("update pedido set status='Em produção' where id=? and status='Transportadora'").bind(e.pedido_id),
          pedEv(DB, e.pedido_id, `Envio desfeito (registrado sem querer): ${ls.map(l => l.qtd + ' × ' + l.descricao).join(', ')}`));
        await DB.batch(st);
        return json(req, { ok: true, itens: ls.length });
      }
      if ((m = p.match(/^\/api\/pedidos\/([^/]+)\/envio$/)) && req.method === 'POST') {
        const pd = await one(DB, 'select * from pedido where numero=?', decodeURIComponent(m[1]));
        if (!pd) return json(req, { erro: 'Pedido não encontrado' }, 404);
        const linhas = (body.itens || []).filter(x => x.qtd > 0);
        if (!linhas.length) return json(req, { erro: 'Nenhuma peça no envio' }, 400);
        const its = await all(DB, 'select * from pedido_item where pedido_id=?', pd.id);
        for (const l of linhas) {
          const it = its.find(x => x.id === l.pedido_item_id);
          if (!it) return json(req, { erro: 'Item de outro pedido' }, 400);
          if (l.qtd > it.embalada - it.enviada) return json(req, { erro: `${it.descricao}: só tem ${it.embalada - it.enviada} embalada(s) para enviar` }, 400);
        }
        const r = await DB.prepare('insert into envio(pedido_id, data, transportadora, nf, volumes, obs) values(?,?,?,?,?,?)')
          .bind(pd.id, body.data || agora().slice(0, 10), body.transportadora || null, body.nf || null, body.volumes || null, body.obs || null).run();
        const eid = r.meta.last_row_id, st = [];
        for (const l of linhas) {
          const it = its.find(x => x.id === l.pedido_item_id);
          st.push(DB.prepare('insert into envio_item(envio_id, pedido_item_id, qtd) values(?,?,?)').bind(eid, it.id, l.qtd),
            DB.prepare('update pedido_item set enviada=enviada+? where id=?').bind(l.qtd, it.id));
          if (it.item_id) st.push(DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo) values(?,?,?,?)').bind(it.item_id, Number(body.deposito_id) === DEP_PA_SP ? DEP_PA_SP : DEP_PA, -l.qtd, `Envio do pedido ${pd.numero} (${pd.cliente || ''})`));
        }
        const falta = its.reduce((s, x) => s + x.qtd - x.enviada, 0) - linhas.reduce((s, l) => s + l.qtd, 0);
        if (falta <= 0) st.push(DB.prepare("update pedido set status='Transportadora' where id=? and status in ('Em produção','Pronto / embalagem')").bind(pd.id));
        st.push(pedEv(DB, pd.id, `Envio registrado: ${linhas.map(l => l.qtd + ' × ' + (its.find(x => x.id === l.pedido_item_id) || {}).descricao).join(', ')}${body.transportadora ? ' · ' + body.transportadora : ''}${body.nf ? ' · NF ' + body.nf : ''}`));
        await DB.batch(st);
        return json(req, { ok: true, completo: falta <= 0 });
      }

      // v.8 aposentada em 26/11/2026: pedidos, peças, prioridade e entregas agora só no sistema (aba Comercial). O script da planilha pode continuar chamando; não grava nada.
      if (p === '/api/sync/v8' && req.method === 'POST') return json(req, { desligado: true, motivo: 'A v.8 foi desligada em 26/11/2026; tudo agora é feito no OMAMA ERP' });
      if (p === '/api/sync/v8') return json(req, await one(DB, "select * from sync_log where origem='v8' order by id desc limit 1"));

      // itens de pedido em aberto que ainda precisam de OP (para escolher ao criar/vincular OP)
      if (p === '/api/pedido-itens') {
        return json(req, await all(DB, `select pi.id, pi.qtd, pi.descricao, pi.etapa_v8, p.numero, p.cliente, p.prazo,
            pi.qtd - (select coalesce(sum(qtd),0) from op where pedido_item_id=pi.id and status<>'cancelada') falta
          from pedido_item pi join pedido p on p.id=pi.pedido_id
          where pi.item_id=? and p.status not in ('Entregue','Cancelado','Cancelada') order by p.prazo is null, p.prazo`, Number(q('item_id'))));
      }
      if ((m = p.match(/^\/api\/ops\/(\d+)\/pedido$/)) && req.method === 'POST') {
        const op = await one(DB, 'select * from op where codigo=?', Number(m[1]));
        if (!op) return json(req, { erro: 'OP não encontrada' }, 404);
        const pi = body.pedido_item_id ? await one(DB, 'select pi.*, p.numero, p.cliente from pedido_item pi join pedido p on p.id=pi.pedido_id where pi.id=?', body.pedido_item_id) : null;
        if (body.pedido_item_id && (!pi || pi.item_id !== op.item_id)) return json(req, { erro: 'Esse item do pedido é de outro produto' }, 400);
        await DB.batch([DB.prepare('update op set pedido_item_id=?, pedido=? where id=?').bind(pi ? pi.id : null, pi ? pi.numero : null, op.id),
          evento(DB, op.id, pi ? `Vinculada ao pedido ${pi.numero} (${pi.cliente})` : 'Desvinculada do pedido (estoque)')]);
        return json(req, { ok: true });
      }

      // ---------- itens
      if (p === '/api/itens') {
        const busca = '%' + (q('q') || '') + '%';
        return json(req, await all(DB, `select i.*, (select count(*) from roteiro r where r.item_id=i.id) n_rot,
            coalesce((select sum(qtd) from estoque_mov where item_id=i.id and deposito_id=?),0) saldo_pa,
            coalesce((select sum(qtd) from estoque_mov where item_id=i.id and deposito_id=?),0) saldo_sp,
            coalesce((select sum(qtd) from estoque_mov where item_id=i.id and deposito_id=?),0) saldo_patio
          from item i where (i.nome like ? or i.codigo like ?) ${q('tipo') ? 'and i.tipo=?' : ''} order by i.tipo desc, i.codigo limit 3000`,
          DEP_PA, DEP_PA_SP, DEP_PATIO, busca, busca, ...(q('tipo') ? [q('tipo')] : [])));
      }
      if ((m = p.match(/^\/api\/itens\/(\d+)\/produz$/)) && req.method === 'POST') {
        await DB.prepare('update item set produz=? where id=?').bind(body.produz ? 1 : 0, Number(m[1])).run();
        return json(req, { ok: true });
      }

      // ---------- insumos (lixa, verniz, cola…): ficam no depósito Insumos; entrada = compra, saída = uso por setor, acerto = contagem
      if (p === '/api/insumos' && req.method === 'GET') {
        return json(req, await all(DB, `select i.id, i.codigo, i.nome, i.unidade, i.estoque_min, i.ativo, i.local, i.preco,
            coalesce((select sum(qtd) from estoque_mov where item_id=i.id and deposito_id=?),0) saldo,
            (select max(data) from estoque_mov where item_id=i.id and deposito_id=? and qtd<0) ultimo_uso,
            coalesce((select -sum(qtd) from estoque_mov where item_id=i.id and deposito_id=? and qtd<0 and motivo like 'Uso%' and data>=datetime('now','-30 days')),0) uso_30d
          from item i where i.tipo='Insumo' order by i.ativo desc, i.nome`, DEP_INSUMOS, DEP_INSUMOS, DEP_INSUMOS));
      }
      if (p === '/api/insumos' && req.method === 'POST') {
        const nome = String(body.nome || '').trim(); if (!nome) return json(req, { erro: 'Coloque o nome do insumo' }, 400);
        const min = body.estoque_min === '' || body.estoque_min == null ? null : Number(body.estoque_min);
        const preco = body.preco === '' || body.preco == null ? null : Number(String(body.preco).replace(',', '.')) || null; // custo unitário do insumo (11/12/2026)
        if (body.id) {
          await DB.prepare("update item set nome=?, unidade=?, estoque_min=?, ativo=?, local=?, preco=? where id=? and tipo='Insumo'").bind(nome, body.unidade || null, min, body.ativo === 0 ? 0 : 1, String(body.local || '').trim() || null, preco, Number(body.id)).run();
          return json(req, { ok: true, id: Number(body.id) });
        }
        if (await one(DB, "select 1 from item where tipo='Insumo' and lower(nome)=lower(?)", nome)) return json(req, { erro: 'Já existe um insumo com esse nome' }, 400);
        const ult = await one(DB, "select max(cast(substr(codigo,4) as int)) n from item where codigo like 'INS%'");
        const codigo = 'INS' + String(((ult && ult.n) || 0) + 1).padStart(4, '0');
        const r = await DB.prepare("insert into item(codigo, nome, tipo, unidade, estoque_min, ativo, produz, local, preco) values(?,?,'Insumo',?,?,1,0,?,?)").bind(codigo, nome, body.unidade || null, min, String(body.local || '').trim() || null, preco).run();
        return json(req, { ok: true, id: r.meta.last_row_id, codigo });
      }
      if (p === '/api/insumos/mov' && req.method === 'POST') {
        const it = await one(DB, "select * from item where id=? and tipo='Insumo'", Number(body.item_id)); if (!it) return json(req, { erro: 'Insumo não encontrado' }, 404);
        const q2 = Number(String(body.qtd ?? '').replace(',', '.')); if (!(q2 >= 0) || (body.tipo !== 'acerto' && !(q2 > 0))) return json(req, { erro: 'Coloque a quantidade' }, 400);
        const saldo = (await one(DB, 'select coalesce(sum(qtd),0) s from estoque_mov where item_id=? and deposito_id=?', it.id, DEP_INSUMOS)).s;
        const un = it.unidade ? ' ' + it.unidade : '', obs = body.obs ? ' — ' + body.obs : '';
        let qtd, motivo;
        if (body.tipo === 'entrada') { qtd = q2; motivo = 'Compra' + (body.fornecedor ? ' · ' + body.fornecedor : '') + (body.doc ? ' · ' + body.doc : '') + obs; }
        else if (body.tipo === 'saida') {
          if (q2 > saldo + 1e-9) return json(req, { erro: `Só tem ${+saldo.toFixed(3)}${un} no estoque. Se a contagem estiver errada, use "Acertar".` }, 400);
          qtd = -q2; motivo = 'Uso' + (body.setor ? ' · ' + body.setor : '') + obs; }
        else if (body.tipo === 'acerto') { qtd = q2 - saldo; if (Math.abs(qtd) < 1e-9) return json(req, { ok: true, igual: true }); motivo = `Acerto pela contagem (contado ${q2}${un})` + obs; }
        else return json(req, { erro: 'Tipo inválido' }, 400);
        await DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo) values(?,?,?,?)').bind(it.id, DEP_INSUMOS, qtd, motivo).run();
        const vu = Number(String(body.valor_unit ?? '').replace(',', '.')); // entrada com valor da nota atualiza o custo do insumo
        if (body.tipo === 'entrada' && vu > 0) await DB.prepare('update item set preco=? where id=?').bind(vu, it.id).run();
        return json(req, { ok: true, saldo: saldo + qtd });
      }
      if (p === '/api/insumos/movs') {
        const id = Number(q('item_id') || 0);
        return json(req, await all(DB, `select m.id, m.data, m.qtd, m.motivo, m.usuario_nome, i.nome, i.unidade from estoque_mov m join item i on i.id=m.item_id
          where m.deposito_id=? and i.tipo='Insumo' ${id ? 'and m.item_id=?' : ''} order by m.id desc limit 200`, DEP_INSUMOS, ...(id ? [id] : [])));
      }
      if ((m = p.match(/^\/api\/itens\/(\d+)$/)) && req.method === 'GET') {
        const item = await one(DB, 'select * from item where id=?', Number(m[1]));
        if (!item) return json(req, { erro: 'Item não encontrado' }, 404);
        const [composicao, roteiro, estoque] = await Promise.all([
          all(DB, `select c.qtd, i.id, i.codigo, i.nome, coalesce((select sum(qtd) from estoque_mov where item_id=i.id and deposito_id=?),0) saldo_patio
            from composicao c join item i on i.id=c.insumo_id where c.item_id=?`, DEP_PATIO, item.id),
          all(DB, 'select r.ordem, r.tempo_min, t.nome, t.espera from roteiro r join operacao_tipo t on t.id=r.operacao_tipo_id where r.item_id=? order by r.ordem', item.id),
          all(DB, 'select d.nome, sum(m.qtd) saldo from estoque_mov m join deposito d on d.id=m.deposito_id where m.item_id=? group by d.id having abs(saldo)>0.0001', item.id),
        ]);
        return json(req, { ...item, composicao, roteiro, estoque });
      }
      if ((m = p.match(/^\/api\/itens\/(\d+)\/roteiro$/)) && req.method === 'POST') {
        await DB.prepare('update roteiro set tempo_min=? where item_id=? and ordem=?').bind(Number(body.tempo_min), Number(m[1]), Number(body.ordem)).run();
        return json(req, { ok: true });
      }

      // ---------- estoque
      if (p === '/api/estoque' && req.method === 'GET' && q('visao') === 'pa') {
        // P.A. Manaus e P.A. São Paulo lado a lado (a peça é uma só; o depósito diz onde ela está)
        // 14/12/2026: traz também as peças com estoque de segurança/máximo, mesmo zeradas
        return json(req, await all(DB, `select i.id, i.codigo, i.nome, i.estoque_min seg, i.estoque_max max, round(coalesce(sum(case when m.deposito_id=? then m.qtd else 0 end),0),3) manaus, round(coalesce(sum(case when m.deposito_id=? then m.qtd else 0 end),0),3) sp
          from item i left join estoque_mov m on m.item_id=i.id and m.deposito_id in (?,?) where i.tipo='Produto' group by i.id
          having abs(manaus)>0.0001 or abs(sp)>0.0001 or (i.estoque_max>0 and i.ativo=1 and coalesce(i.produz,1)=1) order by i.nome`, DEP_PA, DEP_PA_SP, DEP_PA, DEP_PA_SP)
          .then(async l => { const por = await classesPA(DB); // 12/12/2026: colunas A/B/C/D do P.A. Manaus
            l.forEach(i => { const n = Math.max(0, Math.floor(i.manaus + 1e-9)), k = (por[i.id] || []).slice(0, n); i.classes = { A: 0, B: 0, C: 0, D: 0 }; k.forEach(c => i.classes[c]++); i.sem_classe = n - k.length; }); return l; }));
      }
      // 14/12/2026: estoque de segurança (estoque_min) e máximo (estoque_max) das peças, por item
      if (p === '/api/itens/limites' && req.method === 'POST') {
        const L = (Array.isArray(body.itens) ? body.itens : []).filter(x => Number(x.item_id));
        if (!L.length) return json(req, { erro: 'Nenhum item' }, 400);
        const n = v => (v === '' || v == null ? null : Number(v));
        await DB.batch(L.map(x => DB.prepare("update item set estoque_min=?, estoque_max=? where id=? and tipo='Produto'").bind(n(x.seg), n(x.max), Number(x.item_id))));
        return json(req, { ok: true, itens: L.length });
      }
      // inventário por classe (12/12/2026): grava quantas A/B/C/D tem de cada item no P.A. Manaus nessa data
      if (p === '/api/estoque/classes' && req.method === 'POST') {
        const L = (Array.isArray(body.itens) ? body.itens : []).filter(x => Number(x.item_id));
        if (!L.length) return json(req, { erro: 'Nenhum item' }, 400);
        const agora = (await one(DB, "select datetime('now') d")).d, st = [];
        for (const x of L) for (const c of ['A', 'B', 'C', 'D']) { const v = Number(x[c]) || 0; if (v > 0 || c === 'A') st.push(DB.prepare('insert into estoque_classe_inv(item_id, classe, qtd, data, usuario_nome, obs) values(?,?,?,?,?,?)').bind(Number(x.item_id), c, v, agora, usuario.nome, body.obs || null)); }
        for (let i = 0; i < st.length; i += 100) await DB.batch(st.slice(i, i + 100));
        return json(req, { ok: true, itens: L.length });
      }
      // ---------- transferência entre depósitos (ex.: P.A. Manaus → P.A. São Paulo / showroom), com histórico e documento que foi junto
      if (p === '/api/estoque/transferir' && req.method === 'POST') {
        const de = Number(body.de_id), para = Number(body.para_id), L = (Array.isArray(body.itens) ? body.itens : []).map(x => ({ item_id: Number(x.item_id), qtd: Number(x.qtd) })).filter(x => x.item_id && x.qtd > 0);
        if (!de || !para || de === para) return json(req, { erro: 'Escolha o depósito de saída e o de chegada (diferentes)' }, 400);
        if (!L.length) return json(req, { erro: 'Coloque as peças e as quantidades' }, 400);
        for (const x of L) {
          const s = await one(DB, 'select i.nome, coalesce((select sum(qtd) from estoque_mov where item_id=i.id and deposito_id=?),0) saldo from item i where i.id=?', de, x.item_id);
          if (!s) return json(req, { erro: 'Peça não encontrada' }, 400);
          if (x.qtd > s.saldo + 0.0001) return json(req, { erro: `${s.nome}: só tem ${s.saldo} no depósito de saída` }, 400);
        }
        const data = /^\d{4}-\d{2}-\d{2}$/.test(body.data || '') ? body.data : new Date(Date.now() - 4 * 36e5).toISOString().slice(0, 10);
        const r = await DB.prepare('insert into transferencia(data, de_id, para_id, documento, transportadora, obs, criado_por, criado_nome) values(?,?,?,?,?,?,?,?)')
          .bind(data, de, para, String(body.documento || '').trim() || null, String(body.transportadora || '').trim() || null, String(body.obs || '').trim() || null, usuario.id || null, usuario.nome || null).run();
        const id = r.meta.last_row_id, nomes = Object.fromEntries((await all(DB, 'select id, nome from deposito')).map(d => [d.id, d.nome]));
        await DB.batch(L.flatMap(x => [
          DB.prepare('insert into transferencia_item(transferencia_id, item_id, qtd) values(?,?,?)').bind(id, x.item_id, x.qtd),
          DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo) values(?,?,?,?)').bind(x.item_id, de, -x.qtd, `Envio #${id} para ${nomes[para] || para}`),
          DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo) values(?,?,?,?)').bind(x.item_id, para, x.qtd, `Envio #${id} vindo de ${nomes[de] || de}`)]));
        return json(req, { ok: true, id });
      }
      if (p === '/api/estoque/transferencias') {
        return json(req, await all(DB, `select t.*, dd.nome de, dp.nome para, (select sum(qtd) from transferencia_item where transferencia_id=t.id) pecas,
            (select group_concat(i.nome || ' (' || cast(ti.qtd as int) || ')', ', ') from transferencia_item ti join item i on i.id=ti.item_id where ti.transferencia_id=t.id) itens
          from transferencia t join deposito dd on dd.id=t.de_id join deposito dp on dp.id=t.para_id order by t.data desc, t.id desc limit 200`));
      }
      if (p === '/api/estoque' && req.method === 'GET') {
        const dep = Number(q('deposito_id') || DEP_PATIO);
        const l = await all(DB, `select i.id, i.codigo, i.nome, i.tipo, sum(m.qtd) saldo from estoque_mov m join item i on i.id=m.item_id
          where m.deposito_id=? group by i.id having abs(saldo)>0.0001 order by i.codigo`, dep);
        if (dep === DEP_PA) {
          // classe por item: considera que as peças no P.A. são as classificadas mais recentes (as mais antigas já saíram)
          const por = await classesPA(DB);
          l.forEach(i => { const n = Math.max(0, Math.floor(i.saldo + 1e-9)), k = (por[i.id] || []).slice(0, n); if (k.length) { i.classes = { A: 0, B: 0, C: 0, D: 0 }; k.forEach(c => i.classes[c]++); i.sem_classe = n - k.length; } });
        }
        return json(req, l);
      }
      if (p === '/api/estoque/mov' && req.method === 'POST') {
        if (!body.item_id || !body.deposito_id || !Number(body.qtd)) return json(req, { erro: 'Item, depósito e quantidade' }, 400);
        await DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo) values(?,?,?,?)').bind(body.item_id, body.deposito_id, Number(body.qtd), body.motivo || 'Ajuste manual').run();
        return json(req, { ok: true });
      }
      // 16/12/2026: muda o dia de uma movimentação manual (ex.: entrada lançada no dia seguinte). Só admin; não mexe em entrada de OP.
      if ((m = p.match(/^\/api\/estoque\/mov\/(\d+)\/data$/)) && req.method === 'POST') {
        if (!usuario.admin) return json(req, { erro: 'Só o administrador muda a data' }, 403);
        const dia = String(body.data || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dia) || dia > hojeManaus() || dia < '2026-01-01') return json(req, { erro: 'Escolha um dia até hoje' }, 400);
        const mv = await one(DB, 'select id, op_id from estoque_mov where id=?', Number(m[1]));
        if (!mv) return json(req, { erro: 'Movimentação não encontrada' }, 404);
        if (mv.op_id) return json(req, { erro: 'Entrada de OP: mude a data pela OP' }, 400);
        await DB.prepare('update estoque_mov set data=? where id=?').bind(dia + ' 19:30:00', mv.id).run();
        return json(req, { ok: true });
      }
      if (p === '/api/estoque/movs') {
        // filtros opcionais: de / ate (AAAA-MM-DD, horário de Manaus) e deposito_id; sem filtro = as 100 últimas
        const w2 = [], b2 = [], de = q('de'), ate = q('ate'), dep = Number(q('deposito_id') || 0);
        if (de) { w2.push("date(m.data,'-4 hours') >= ?"); b2.push(de); }
        if (ate) { w2.push("date(m.data,'-4 hours') <= ?"); b2.push(ate); }
        if (dep) { w2.push('m.deposito_id=?'); b2.push(dep); }
        const lim = w2.length ? Math.min(20000, Number(q('limite')) || 20000) : 100;
        const atual = await all(DB, `select m.id, m.data, datetime(m.data,'-4 hours') data_manaus, m.item_id, i.codigo, i.nome, i.tipo item_tipo, m.deposito_id, d.nome deposito, m.qtd, m.motivo, m.op_id, m.usuario_nome, 'sistema' origem
          from estoque_mov m join item i on i.id=m.item_id join deposito d on d.id=m.deposito_id ${w2.length ? 'where ' + w2.join(' and ') : ''} order by m.id desc limit ${lim}`, ...b2);
        if (!w2.length || q('origem') === 'sistema') return json(req, atual);
        // histórico do Sensio (não entra no saldo): mesmos filtros; deposito_id só existe para P.A., Showroom, Pátio e Defeito; deposito_nome filtra pelo nome do Sensio
        const w3 = [], b3 = [];
        if (de) { w3.push("date(data,'-4 hours') >= ?"); b3.push(de); }
        if (ate) { w3.push("date(data,'-4 hours') <= ?"); b3.push(ate); }
        if (dep) { w3.push('deposito_id=?'); b3.push(dep); }
        if (q('deposito_nome')) { w3.push('deposito=?'); b3.push(q('deposito_nome')); }
        const hist = await all(DB, `select sensio_id id, data, datetime(data,'-4 hours') data_manaus, null item_id, item_codigo codigo, item_nome nome, item_tipo, deposito_id, deposito, qtd, documento motivo, null op_id, usuario usuario_nome, 'sensio' origem, cancelado
          from hist_estoque_mov ${w3.length ? 'where ' + w3.join(' and ') : ''} order by data desc limit ${lim}`, ...b3);
        return json(req, [...atual, ...hist].sort((a, b) => a.data < b.data ? 1 : -1).slice(0, lim));
      }

      // ---------- inventário (contagem física por depósito; ao fechar, ajusta o saldo pela diferença)
      if (p === '/api/inventarios' && req.method === 'GET') {
        return json(req, await all(DB, `select v.*, d.nome deposito, (select count(*) from inventario_item where inventario_id=v.id) itens,
            (select count(*) from inventario_item where inventario_id=v.id and contado is not null) contados,
            (select count(*) from inventario_item where inventario_id=v.id and abs(coalesce(ajuste,0))>0.0001) com_ajuste
          from inventario v join deposito d on d.id=v.deposito_id where v.status<>'cancelado' order by v.id desc limit 50`));
      }
      if (p === '/api/inventarios' && req.method === 'POST') {
        const dep = await one(DB, 'select * from deposito where id=?', body.deposito_id);
        if (!dep) return json(req, { erro: 'Escolha o depósito' }, 400);
        const aberto = await one(DB, "select id from inventario where deposito_id=? and status='aberto'", dep.id);
        if (aberto) return json(req, { id: aberto.id, ja_aberto: true });
        const r = await DB.prepare('insert into inventario(deposito_id, obs) values(?,?)').bind(dep.id, body.obs || null).run();
        const id = r.meta.last_row_id, tipo = dep.id === DEP_PATIO ? 'Matéria-prima' : 'Produto';
        await DB.prepare(`insert into inventario_item(inventario_id, item_id, saldo_sistema)
          select ?, i.id, coalesce((select sum(qtd) from estoque_mov where item_id=i.id and deposito_id=?),0) from item i
          where (i.tipo=? and i.ativo=1) or exists(select 1 from estoque_mov m where m.item_id=i.id and m.deposito_id=? group by m.item_id having abs(sum(m.qtd))>0.0001)`)
          .bind(id, dep.id, tipo, dep.id).run();
        return json(req, { id });
      }
      if ((m = p.match(/^\/api\/inventarios\/(\d+)$/)) && req.method === 'GET') {
        const v = await one(DB, 'select v.*, d.nome deposito from inventario v join deposito d on d.id=v.deposito_id where v.id=?', Number(m[1]));
        if (!v) return json(req, { erro: 'Inventário não encontrado' }, 404);
        const itens = await all(DB, `select ii.*, i.codigo, i.nome, coalesce((select sum(qtd) from estoque_mov where item_id=ii.item_id and deposito_id=?),0) saldo_atual
          from inventario_item ii join item i on i.id=ii.item_id where ii.inventario_id=? order by i.codigo`, v.deposito_id, v.id);
        return json(req, { ...v, itens });
      }
      if ((m = p.match(/^\/api\/inventarios\/(\d+)\/(contagem|fechar|cancelar)$/)) && req.method === 'POST') {
        const v = await one(DB, 'select * from inventario where id=?', Number(m[1]));
        if (!v || v.status !== 'aberto') return json(req, { erro: 'Inventário já fechado' }, 400);
        if (m[2] === 'contagem') {
          const c = body.contado === null || body.contado === '' ? null : Number(body.contado);
          if (c !== null && !(c >= 0)) return json(req, { erro: 'Quantidade inválida' }, 400);
          await DB.prepare('update inventario_item set contado=? where inventario_id=? and item_id=?').bind(c, v.id, body.item_id).run();
          return json(req, { ok: true });
        }
        if (m[2] === 'cancelar') { await DB.prepare("update inventario set status='cancelado', fechado_em=? where id=?").bind(agora(), v.id).run(); return json(req, { ok: true }); }
        const its = await all(DB, `select ii.*, coalesce((select sum(qtd) from estoque_mov where item_id=ii.item_id and deposito_id=?),0) saldo_atual
          from inventario_item ii where ii.inventario_id=?`, v.deposito_id, v.id);
        const st = []; let n = 0;
        for (const it of its) {
          const c = it.contado !== null ? it.contado : (body.zerar_nao_contados ? 0 : null);
          if (c === null) continue;
          const dif = Math.round((c - it.saldo_atual) * 1000) / 1000;
          st.push(DB.prepare('update inventario_item set contado=?, ajuste=? where id=?').bind(c, dif, it.id));
          if (Math.abs(dif) > 0.0001) { n++; st.push(DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo) values(?,?,?,?)').bind(it.item_id, v.deposito_id, dif, `Inventário nº ${v.id} (contado ${c})`)); }
        }
        st.push(DB.prepare("update inventario set status='fechado', fechado_em=? where id=?").bind(agora(), v.id));
        await DB.batch(st);
        return json(req, { ok: true, ajustes: n });
      }

      // ---------- entrada de madeira (blocos que chegam no Pátio)
      if (p === '/api/entradas' && req.method === 'GET') {
        return json(req, await all(DB, `select e.*, (select group_concat(cast(ei.qtd as text) || ' × ' || i.nome, ' · ') from entrada_item ei join item i on i.id=ei.item_id where ei.entrada_id=e.id) itens,
          (select sum(qtd) from entrada_item where entrada_id=e.id) total from entrada e order by e.id desc limit 100`));
      }
      if (p === '/api/entradas' && req.method === 'POST') {
        const linhas = (body.itens || []).filter(x => x.item_id && x.qtd > 0);
        if (!linhas.length) return json(req, { erro: 'Coloque pelo menos um bloco e a quantidade' }, 400);
        const r = await DB.prepare('insert into entrada(data, fornecedor, nf, obs) values(?,?,?,?)').bind(body.data || agora().slice(0, 10), body.fornecedor || null, body.nf || null, body.obs || null).run();
        const id = r.meta.last_row_id, txt = `Entrada de madeira nº ${id}` + (body.fornecedor ? ' · ' + body.fornecedor : '') + (body.nf ? ' · NF ' + body.nf : '');
        await DB.batch(linhas.flatMap(l => [DB.prepare('insert into entrada_item(entrada_id, item_id, qtd) values(?,?,?)').bind(id, l.item_id, l.qtd),
          DB.prepare('insert into estoque_mov(item_id, deposito_id, qtd, motivo) values(?,?,?,?)').bind(l.item_id, DEP_PATIO, l.qtd, txt)]));
        return json(req, { ok: true, id });
      }

      // ---------- PCP quinzenal: sugere o que cortar com o bloco que tem no Pátio, cria as OPs e acompanha plano x realizado
      if (p === '/api/pcp/sugestao') {
        const falta = await all(DB, `select pi.id pedido_item_id, pi.item_id, i.nome, i.codigo, p.numero, p.cliente, p.prazo,
            pi.qtd - pi.conferida - (select coalesce(sum(qtd),0) from op where pedido_item_id=pi.id and status<>'cancelada') falta
          from pedido_item pi join pedido p on p.id=pi.pedido_id join item i on i.id=pi.item_id
          where p.status in ('Em produção','Pronto / embalagem') and pi.item_id is not null
            and pi.qtd - pi.conferida - (select coalesce(sum(qtd),0) from op where pedido_item_id=pi.id and status<>'cancelada') > 0
          order by p.prazo is null, p.prazo, p.numero`);
        const comps = await all(DB, `select c.item_id, c.insumo_id, c.qtd, i.nome from composicao c join item i on i.id=c.insumo_id`);
        const saldo = {}; for (const s of await all(DB, 'select item_id, sum(qtd) q from estoque_mov where deposito_id=? group by item_id', DEP_PATIO)) saldo[s.item_id] = s.q;
        const resto = { ...saldo }, out = [];
        for (const f of falta) {
          const cs = comps.filter(c => c.item_id === f.item_id);
          let pode = f.falta;
          for (const c of cs) pode = Math.min(pode, Math.floor(((resto[c.insumo_id] || 0) + 1e-9) / c.qtd));
          pode = Math.max(0, pode);
          for (const c of cs) resto[c.insumo_id] = (resto[c.insumo_id] || 0) - c.qtd * pode;
          out.push({ ...f, pode, sem_composicao: !cs.length, blocos: cs.map(c => `${+(c.qtd * f.falta).toFixed(3)} × ${c.nome} (Pátio: ${+(+(saldo[c.insumo_id] || 0)).toFixed(3)})`).join(', ') });
        }
        const precisa = {};
        for (const f of out) for (const c of comps.filter(c => c.item_id === f.item_id)) precisa[c.insumo_id] = { nome: c.nome, q: ((precisa[c.insumo_id] || {}).q || 0) + c.qtd * f.falta, tem: saldo[c.insumo_id] || 0 };
        return json(req, { itens: out, madeira: Object.values(precisa).map(x => ({ ...x, falta: Math.max(0, x.q - x.tem) })).sort((a, b) => b.falta - a.falta) });
      }
      if (p === '/api/pcp' && req.method === 'GET') {
        return json(req, await all(DB, `select c.*, count(ci.id) itens, sum(ci.qtd) pecas,
            sum(case when o.status='finalizada' then ci.qtd else 0 end) prontas, sum(case when o.status='cancelada' then ci.qtd else 0 end) canceladas
          from pcp c left join pcp_item ci on ci.pcp_id=c.id left join op o on o.id=ci.op_id group by c.id order by c.id desc limit 30`));
      }
      if (p === '/api/pcp' && req.method === 'POST') {
        if (!body.inicio || !body.fim) return json(req, { erro: 'Período da quinzena' }, 400);
        const r = await DB.prepare('insert into pcp(inicio, fim, obs) values(?,?,?)').bind(body.inicio, body.fim, body.obs || null).run();
        return json(req, { id: r.meta.last_row_id });
      }
      if ((m = p.match(/^\/api\/pcp\/(\d+)$/)) && req.method === 'GET') {
        const c = await one(DB, 'select * from pcp where id=?', Number(m[1]));
        if (!c) return json(req, { erro: 'PCP não encontrado' }, 404);
        const itens = await all(DB, `select ci.*, i.nome, i.codigo, o.codigo op_codigo, o.status op_status, o.finalizado_em, e.nome estagio, pd.numero, pd.cliente
          from pcp_item ci join item i on i.id=ci.item_id left join op o on o.id=ci.op_id left join estagio e on e.id=o.estagio_id
          left join pedido_item pi on pi.id=ci.pedido_item_id left join pedido pd on pd.id=pi.pedido_id where ci.pcp_id=? order by ci.id`, c.id);
        return json(req, { ...c, itens });
      }
      if ((m = p.match(/^\/api\/pcp\/(\d+)\/item$/)) && req.method === 'POST') {
        // a OP já foi criada pelo /api/ops; aqui só registra no plano
        const op = await one(DB, 'select * from op where codigo=?', Number(body.op_codigo));
        if (!op) return json(req, { erro: 'OP não encontrada' }, 400);
        await DB.prepare('insert into pcp_item(pcp_id, item_id, pedido_item_id, qtd, op_id) values(?,?,?,?,?)').bind(Number(m[1]), op.item_id, op.pedido_item_id, op.qtd, op.id).run();
        return json(req, { ok: true });
      }

      // ---------- painel da fábrica
      if (p === '/api/painel') {
        const hoje = agora().slice(0, 10), seg = new Date(Date.now() - ((new Date().getUTCDay() + 6) % 7) * 864e5).toISOString().slice(0, 10);
        const [ops, atrasadas, pedidos, hojeProd, semanaProd, estagios, defeitos, faltas, parados, envios] = await Promise.all([
          one(DB, "select count(*) n, coalesce(sum(qtd),0) pecas from op where status='aberta' and tipo<>'TESTE'"),
          all(DB, `select op.codigo, op.qtd, op.previsao_fim, i.nome, e.nome estagio from op join item i on i.id=op.item_id join estagio e on e.id=op.estagio_id
            where op.status='aberta' and op.previsao_fim < ? order by op.previsao_fim limit 20`, hoje),
          all(DB, `select p.numero, p.cliente, p.prazo, p.status, (select sum(qtd) from pedido_item where pedido_id=p.id) pecas,
            (select sum(conferida) from pedido_item where pedido_id=p.id) conferidas, (select sum(enviada) from pedido_item where pedido_id=p.id) enviadas
            from pedido p where p.status in ('Em produção','Pronto / embalagem') and coalesce(p.tipo,'cliente')='cliente' and p.prazo is not null and p.prazo <= date(?, '+7 days') order by p.prazo`, hoje),
          one(DB, "select count(*) ops, coalesce(sum(o.qtd),0) pecas from op_operacao oo join op o on o.id=oo.op_id where oo.status='finalizado' and o.tipo<>'TESTE' and oo.fim >= ?", hoje + ' 00:00:00'),
          one(DB, "select count(*) n, coalesce(sum(qtd),0) pecas from op where status='finalizada' and tipo<>'TESTE' and finalizado_em >= ?", seg + ' 00:00:00'),
          all(DB, "select e.nome, count(op.id) ops, coalesce(sum(op.qtd),0) pecas from estagio e left join op on op.estagio_id=e.id and op.status='aberta' and op.tipo<>'TESTE' where e.ordem between 3 and 11 group by e.id order by e.ordem"),
          one(DB, 'select coalesce(sum(qtd),0) n from defeito where data >= ?', seg + ' 00:00:00'),
          all(DB, "select f.nome, pr.status, pr.minutos from presenca pr join funcionario f on f.id=pr.funcionario_id where pr.data=? and pr.status is not null", hoje),
          all(DB, `select o.codigo, i.nome, t.nome operacao, oo.inicio from op_operacao oo join op o on o.id=oo.op_id join item i on i.id=o.item_id join operacao_tipo t on t.id=oo.operacao_tipo_id
            where o.status='aberta' and t.espera=1 and oo.status='produzindo' and oo.inicio < datetime('now','-10 days') order by oo.inicio limit 15`),
          one(DB, `select (select coalesce(sum(ei.qtd),0) from envio e join envio_item ei on ei.envio_id=e.id where e.data >= ?)
            + (select coalesce(sum(qtd),0) from envio_manual where date(data, '-4 hours') >= ?) pecas`, seg, seg).catch(() => ({ pecas: 0 })),
        ]);

        // quem está produzindo agora (etapas iniciadas ou pausadas, fora as de espera)
        const agoraProd = await all(DB, `select oo.status, oo.minutos, oo.inicio_atual, (select x.motivo || coalesce(' – ' || x.obs, '') from op_pausa x where x.op_operacao_id=oo.id and x.fim is null order by x.id desc limit 1) pausa_motivo, (select x.inicio from op_pausa x where x.op_operacao_id=oo.id and x.fim is null order by x.id desc limit 1) pausa_inicio, oo.tempo_unit_min*o.qtd padrao, o.codigo, o.qtd, i.nome item, t.nome operacao, f.nome funcionario, s.nome setor
          from op_operacao oo join op o on o.id=oo.op_id join item i on i.id=o.item_id join operacao_tipo t on t.id=oo.operacao_tipo_id
          left join funcionario f on f.id=oo.funcionario_id left join setor s on s.id=t.setor_id
          where o.status='aberta' and o.tipo<>'TESTE' and t.espera=0 and oo.status in ('produzindo','pausado') order by oo.status='pausado', s.id, f.nome`);
        // evolução semanal: S39–S46 dos relatórios do Drive (historico_semana) + semanas medidas no sistema (desde 23/11/2026)
        const [hist, sis, dias] = await Promise.all([
          all(DB, 'select * from historico_semana order by semana'),
          all(DB, `select date(date(op.finalizado_em, '-4 hours'), '-' || ((cast(strftime('%w', date(op.finalizado_em, '-4 hours')) as int) + 6) % 7) || ' days') inicio,
              sum(op.qtd) pecas, sum(case when i.nome like 'Banco%' then op.qtd else 0 end) bancos
            from op join item i on i.id=op.item_id where op.status='finalizada' and op.tipo='OP' and date(op.finalizado_em, '-4 hours') >= '2026-11-23' group by inicio order by inicio`),
          all(DB, `select date(oo.fim, '-4 hours') dia, t.setor_id, count(*) etapas from op_operacao oo join operacao_tipo t on t.id=oo.operacao_tipo_id join op on op.id=oo.op_id
            where oo.status='finalizado' and t.espera=0 and t.setor_id is not null and date(oo.fim, '-4 hours') >= date('now', '-4 hours', '-13 days') group by dia, t.setor_id`),
        ]);
        const semanas = hist.map(h => ({ semana: h.semana, inicio: h.inicio, pecas: h.pecas_op || 0, bancos: h.bancos || 0, regularizacao: h.regularizacao || 0, fonte: 'relatorio', obs: h.obs }));
        const ultimo = hist.length ? hist[hist.length - 1] : null;
        sis.forEach(x => { if (ultimo && x.inicio <= ultimo.inicio) return; const n = ultimo ? ultimo.semana + Math.round((Date.parse(x.inicio) - Date.parse(ultimo.inicio)) / 6048e5) : 0;
          semanas.push({ semana: n, inicio: x.inicio, pecas: x.pecas || 0, bancos: x.bancos || 0, regularizacao: 0, fonte: 'sistema' }); });
        if (ultimo) { const segAtual = new Date(Date.now() - 4 * 36e5); segAtual.setUTCDate(segAtual.getUTCDate() - ((segAtual.getUTCDay() + 6) % 7)); const ini = segAtual.toISOString().slice(0, 10);
          if (ini > ultimo.inicio && !semanas.find(x => x.inicio === ini)) semanas.push({ semana: ultimo.semana + Math.round((Date.parse(ini) - Date.parse(ultimo.inicio)) / 6048e5), inicio: ini, pecas: 0, bancos: 0, regularizacao: 0, fonte: 'sistema' }); }
        const HS = Object.fromEntries((await horasPorSemana(DB, semanas.length ? semanas[0].inicio : '2026-09-01')).map(x => [x.inicio, x.horas]));
        semanas.forEach(s => { s.horas = HS[s.inicio] ?? null; });
        return json(req, { hoje, seg, ops, atrasadas, pedidos, hojeProd, semanaProd, estagios, defeitos: defeitos.n, faltas, parados, envios, agoraProd, semanas, dias });
      }

      // ---------- relatório semanal (junta tudo da semana)
      // ---------- custo e output da produção (planilhas CAPACIDADE e CUSTOS DE PRODUÇÃO 2026-11)
      if (p === '/api/custos/param' && req.method === 'POST') {
        const st = Object.entries(body || {}).filter(([k, v]) => /^[a-z_A-Z]+$/.test(k) && isFinite(Number(v))).map(([k, v]) => DB.prepare('insert or replace into custo_param(k, v) values(?,?)').bind(k, Number(v)));
        if (st.length) await DB.batch(st); return json(req, { ok: true });
      }
      if (p === '/api/iris' && req.method === 'POST') return json(req, await iris(req, env, usuario, body).catch(e => ({ erro: 'A Iris deu erro: ' + (e && e.message) })));
      if (p === '/api/custos/blocos' && req.method === 'POST') { // busca agora o custo dos blocos no cadastro do Sensio (só admin)
        if (!usuario.admin) return json(req, { erro: 'Só o administrador' }, 403);
        return json(req, { ok: true, blocos: await blocosSensio(DB, env, true) });
      }
      if (p === '/api/custos') {
        // 15/12/2026: custo da peça com o tempo medido onde tem (senão o padrão da etapa, que já é o "ao vivo" quando tem 5+ medições),
        // retrabalho (RT) no período, tempo real sem corte e a qualidade do apontamento (% medido e fechamentos em lote)
        const de = q('de'), ate = q('ate'), d0 = de + ' 04:00:00', d1 = new Date(Date.parse(ate + 'T04:00:00Z') + 864e5).toISOString().slice(0, 19).replace('T', ' ');
        const B = await custoBase(DB, de);
        const { P, hora, madeiraUn } = B;
        const fam = n => (n || '').replace(/ (Muiracatiara|Muirapiranga|Piquiá|Roxinho|Sucupira Preta|Sucupira Vermelha|Preciosa|Tatajuba|Jatobá|Cumaru Rosa|Cumaru|Pau Rainha|Angelim Pedra)( - .*)?$/, '');
        const [fin, abertas, opsAb, reais, gastos, rot, tpp, rts, apont, hist] = await Promise.all([
          all(DB, `select o.id, o.codigo, o.qtd, o.item_id, i.nome item, i.preco, o.finalizado_em from op o join item i on i.id=o.item_id where o.status='finalizada' and o.tipo='OP' and o.finalizado_em >= ? and o.finalizado_em < ?`, d0, d1),
          all(DB, `select o.id, o.codigo, o.qtd, o.item_id, i.nome item from op o join item i on i.id=o.item_id where o.status='aberta' and o.tipo='OP'`),
          all(DB, `select oo.id, oo.op_id, oo.status, oo.tempo_unit_min tu, oo.minutos, coalesce(oo.sem_registro,0) sr, t.nome etapa, t.espera, coalesce(t.so_clique,0) sc, oo.ordem from op_operacao oo join operacao_tipo t on t.id=oo.operacao_tipo_id join op o on o.id=oo.op_id where (o.status='aberta' and o.tipo='OP') or o.id in (select id from op where status='finalizada' and tipo='OP' and finalizado_em >= ? and finalizado_em < ?) order by oo.op_id, oo.ordem`, d0, d1),
          all(DB, `select i.nome item, t.nome etapa, oo.minutos, oo.tempo_unit_min tu, o.qtd from op_operacao oo join op o on o.id=oo.op_id join item i on i.id=o.item_id join operacao_tipo t on t.id=oo.operacao_tipo_id
            where oo.status='finalizado' and t.espera=0 and coalesce(t.so_clique,0)=0 and coalesce(oo.sem_registro,0)=0 and oo.minutos >= 1 and o.tipo='OP' and oo.fim >= ? and oo.fim < ? and oo.tempo_unit_min > 0`, d0, d1),
          all(DB, `select case when l.categoria_id in (9, 31) then 'madeira' when l.categoria_id = 8 then 'embalagem' when l.categoria_id = 14 then 'capex' when l.centro_id = 1 then 'operacoes' else 'outros' end grupo, round(sum(l.valor), 2) valor
            from fin_lancamento l where l.tipo='P' and l.status<>'cancelado' and coalesce(l.quitacao, l.vencimento) between ? and ? group by grupo`, de, ate).catch(() => []),
          all(DB, 'select r.item_id, sum(r.tempo_min) m from roteiro r join operacao_tipo t on t.id=r.operacao_tipo_id where t.espera=0 and coalesce(t.so_clique,0)=0 group by r.item_id'),
          all(DB, 'select op_operacao_id, sum(minutos) m from op_tempo_pessoa group by op_operacao_id').catch(() => []),
          all(DB, `select o.id, o.codigo, o.qtd, i.nome item, oo.minutos, coalesce(oo.sem_registro,0) sr, oo.tempo_unit_min tu, oo.id ooid from op o join item i on i.id=o.item_id join op_operacao oo on oo.op_id=o.id
            where o.tipo='RT' and o.status='finalizada' and o.finalizado_em >= ? and o.finalizado_em < ?`, d0, d1),
          apontQualidade(DB, de, ate),
          // 23/12/2026 (pedido do Mark): etapa sem medição entra no custo com a mediana do tempo real medido (últimos 180 dias), não com o padrão
          all(DB, `select i.nome item, t.nome etapa, (oo.minutos + coalesce((select sum(p.minutos) from op_tempo_pessoa p where p.op_operacao_id=oo.id), 0)) / o.qtd un, oo.tempo_unit_min tu
            from op_operacao oo join op o on o.id=oo.op_id join item i on i.id=o.item_id join operacao_tipo t on t.id=oo.operacao_tipo_id
            where oo.status='finalizado' and t.espera=0 and coalesce(t.so_clique,0)=0 and coalesce(oo.sem_registro,0)=0 and oo.minutos >= 1 and o.tipo='OP' and o.qtd > 0 and oo.fim >= datetime('now','-180 days')`).catch(() => []),
        ]);
        const ROT = Object.fromEntries(rot.map(x => [x.item_id, x.m])), TPP = Object.fromEntries(tpp.map(x => [x.op_operacao_id, x.m || 0]));
        const OO = {}; opsAb.forEach(x => (OO[x.op_id] = OO[x.op_id] || []).push(x));
        const trab = x => !x.espera && !x.sc;
        const medido = x => x.sr === 0 && (x.minutos || 0) + (TPP[x.id] || 0) >= 1;
        // minutos de uma etapa pra 1 peça: o medido (com o tempo de quem fez antes) ou, sem medição, o padrão da etapa
        // sem medição: a mediana do real medido da mesma peça (família) e etapa, com 3+ medições e sem os absurdos (fora de 0,3× a 3× o padrão); se não tiver, o padrão
        const MH = {}; hist.forEach(h => { if (h.tu > 0 && (h.un < 0.3 * h.tu || h.un > 3 * h.tu)) return; (MH[fam(h.item) + '|' + h.etapa] = MH[fam(h.item) + '|' + h.etapa] || []).push(h.un); });
        const medH = {}; Object.entries(MH).forEach(([k, v]) => { if (v.length < 3) return; v.sort((a, b) => a - b); const h = v.length >> 1; medH[k] = v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2; });
        const minEtapa = (x, qtd, item) => medido(x) ? ((x.minutos || 0) + (TPP[x.id] || 0)) / (qtd || 1) : (medH[fam(item) + '|' + x.etapa] ?? (x.tu || 0));
        const prodM = {}; let etTot = 0, etMed = 0;
        fin.forEach(o => { const et = (OO[o.id] || []).filter(trab), min = et.reduce((s, x) => s + minEtapa(x, o.qtd, o.item), 0), minPad = ROT[o.item_id] ?? et.reduce((s, x) => s + (x.tu || 0), 0);
          const nm = et.filter(medido).length; etTot += et.length; etMed += nm;
          const mad = madeiraUn(o.item_id), cu = mad + min / 60 * hora, k = o.item;
          const r = prodM[k] = prodM[k] || { item: k, qtd: 0, madeira_un: mad, min_padrao_un: minPad, custo_padrao_un: mad + minPad / 60 * hora, preco: o.preco || 0, total: 0, min_tot: 0, et: 0, et_med: 0 };
          r.qtd += o.qtd; r.total += cu * o.qtd; r.min_tot += min * o.qtd; r.et += et.length; r.et_med += nm; });
        const etapaAtual = id => { const x = (OO[id] || []).find(y => y.status !== 'finalizado'); return x ? x.etapa : 'Sem etapa'; };
        const encM = {}; let encTot = 0, encPecas = 0, encMad = 0, encMO = 0;
        abertas.forEach(o => { const feitos = (OO[o.id] || []).filter(x => trab(x) && x.status === 'finalizado').reduce((s, x) => s + minEtapa(x, o.qtd, o.item), 0), mad = madeiraUn(o.item_id) * o.qtd, mo = feitos / 60 * hora * o.qtd;
          const e = etapaAtual(o.id), r = encM[e] = encM[e] || { etapa: e, pecas: 0, madeira: 0, mao_obra: 0 }; r.pecas += o.qtd; r.madeira += mad; r.mao_obra += mo;
          encTot += mad + mo; encPecas += o.qtd; encMad += mad; encMO += mo; });
        // retrabalho finalizado no período: tempo medido (ou o padrão do RT) × custo da hora
        const RTM = {}; rts.forEach(x => { const m = medido({ ...x, id: x.ooid }) ? (x.minutos || 0) + (TPP[x.ooid] || 0) : (x.tu || 0) * (x.qtd || 1);
          const k = fam(x.item), r = RTM[k] = RTM[k] || { produto: k, rts: new Set(), min: 0, medidos: 0 }; r.rts.add(x.id); r.min += m; if (medido({ ...x, id: x.ooid })) r.medidos++; });
        const retrabalho = Object.values(RTM).map(r => ({ produto: r.produto, rts: r.rts.size, min: Math.round(r.min), medidos: r.medidos, custo: Math.round(r.min / 60 * hora * 100) / 100 })).sort((a, b) => b.custo - a.custo);
        const med = v => { v = [...v].sort((a, b) => a - b); const h = v.length >> 1; return v.length ? (v.length % 2 ? v[h] : (v[h - 1] + v[h]) / 2) : 0; };
        const TR = {}; reais.forEach(x => { const k = fam(x.item) + '|' + x.etapa, r = TR[k] = TR[k] || { produto: fam(x.item), etapa: x.etapa, n: 0, real: 0, padrao: 0, v: [], fora: 0 };
          const un = x.minutos / (x.qtd || 1); r.n += x.qtd; r.real += x.minutos; r.padrao += x.tu * x.qtd; r.v.push(un); if (un > 3 * x.tu || un < 0.3 * x.tu) r.fora++; });
        const rd = v => Math.round(v * 100) / 100;
        return json(req, { param: P, horas_mes: B.horasMes, hora: rd(hora), hora_planilha: rd(B.horaPlan), hora_real: rd(B.horaReal), operacoes_real: rd(B.opReal), mes_real: B.mesRef, usa_real: B.usaReal,
          produzido: Object.values(prodM).map(r => { const mu = r.min_tot / r.qtd; return { item: r.item, qtd: r.qtd, madeira_un: rd(r.madeira_un), min_un: rd(mu), custo_un: rd(r.madeira_un + mu / 60 * hora), min_padrao_un: rd(r.min_padrao_un), custo_padrao_un: rd(r.custo_padrao_un), preco: r.preco, total: rd(r.total), pct_medido: r.et ? Math.round(r.et_med / r.et * 100) : null }; }).sort((a, b) => b.total - a.total),
          pct_medido_pecas: etTot ? Math.round(etMed / etTot * 100) : null,
          encaminhado: { pecas: encPecas, madeira: rd(encMad), mao_obra: rd(encMO), total: rd(encTot), por_etapa: Object.values(encM).map(r => ({ ...r, madeira: rd(r.madeira), mao_obra: rd(r.mao_obra) })) },
          retrabalho, retrabalho_total: rd(retrabalho.reduce((s, r) => s + r.custo, 0)),
          tempos: Object.values(TR).map(r => ({ produto: r.produto, etapa: r.etapa, n: r.n, real: r.real, padrao: r.padrao, real_un: rd(r.real / r.n), mediana_un: rd(med(r.v)), padrao_un: rd(r.padrao / r.n), fora: r.fora })).sort((a, b) => a.produto.localeCompare(b.produto) || a.etapa.localeCompare(b.etapa)),
          apontamento: apont, gastos });
      }
      // ---------- custo por funcionário (15/12/2026): por dia e pessoa, as etapas que fez, horas (medidas ou estimadas), mão de obra em R$
      // e a madeira das peças que ela começou (quem fez a 1ª etapa de trabalho da OP é quem cortou o bloco)
      if (p === '/api/custos/pessoas') {
        const de = q('de'), ate = q('ate'), d0 = de + ' 04:00:00', d1 = new Date(Date.parse(ate + 'T04:00:00Z') + 864e5).toISOString().slice(0, 19).replace('T', ' ');
        const B = await custoBase(DB, de);
        const [et, tpp, prim] = await Promise.all([
          all(DB, `select oo.id, date(oo.fim, '-4 hours') dia, oo.funcionario_id fid, f.nome, o.codigo, o.tipo, o.qtd, i.nome item, t.nome etapa, oo.minutos, coalesce(oo.sem_registro,0) sr, oo.tempo_unit_min tu
            from op_operacao oo join op o on o.id=oo.op_id join item i on i.id=o.item_id join operacao_tipo t on t.id=oo.operacao_tipo_id join funcionario f on f.id=oo.funcionario_id
            where oo.status='finalizado' and t.espera=0 and coalesce(t.so_clique,0)=0 and o.tipo<>'TESTE' and oo.fim >= ? and oo.fim < ? order by oo.fim`, d0, d1),
          all(DB, `select date(x.data, '-4 hours') dia, x.funcionario_id fid, f.nome, o.codigo, o.tipo, i.nome item, t.nome etapa, x.minutos from op_tempo_pessoa x join funcionario f on f.id=x.funcionario_id
            join op_operacao oo on oo.id=x.op_operacao_id join op o on o.id=oo.op_id join item i on i.id=o.item_id join operacao_tipo t on t.id=oo.operacao_tipo_id where x.data >= ? and x.data < ?`, d0, d1).catch(() => []),
          all(DB, `select o.codigo, o.item_id, o.qtd, oo.funcionario_id fid, date(oo.fim, '-4 hours') dia from op o join op_operacao oo on oo.id=(select x.id from op_operacao x join operacao_tipo t on t.id=x.operacao_tipo_id
              where x.op_id=o.id and t.espera=0 and coalesce(t.so_clique,0)=0 order by x.ordem limit 1)
            where o.tipo='OP' and o.status<>'cancelada' and oo.status='finalizado' and oo.funcionario_id is not null and oo.fim >= ? and oo.fim < ?`, d0, d1)]);
        const L = {}, linha = (dia, fid, nome) => L[dia + '|' + fid] = L[dia + '|' + fid] || { dia, funcionario_id: fid, nome, min: 0, min_medido: 0, madeira: 0, pecas_iniciadas: 0, etapas: [] };
        et.forEach(x => { const m = x.sr === 0 && x.minutos >= 1, min = m ? x.minutos : (x.tu || 0) * (x.qtd || 1), r = linha(x.dia, x.fid, x.nome);
          r.min += min; if (m) r.min_medido += min; r.etapas.push({ op: x.codigo, tipo: x.tipo, item: x.item, etapa: x.etapa, min: Math.round(min), medido: m ? 1 : 0 }); });
        tpp.forEach(x => { if (!(x.minutos >= 1)) return; const r = linha(x.dia, x.fid, x.nome); r.min += x.minutos; r.min_medido += x.minutos;
          r.etapas.push({ op: x.codigo, tipo: x.tipo, item: x.item, etapa: x.etapa + ' (parte)', min: Math.round(x.minutos), medido: 1 }); });
        prim.forEach(x => { const r = L[x.dia + '|' + x.fid]; if (!r) return; r.madeira += B.madeiraUn(x.item_id) * (x.qtd || 1); r.pecas_iniciadas += x.qtd || 1; });
        const rd = v => Math.round(v * 100) / 100;
        return json(req, { hora: rd(B.hora), linhas: Object.values(L).map(r => ({ ...r, min: Math.round(r.min), min_medido: Math.round(r.min_medido), mao_obra: rd(r.min / 60 * B.hora), madeira: rd(r.madeira) }))
          .sort((a, b) => b.dia.localeCompare(a.dia) || a.nome.localeCompare(b.nome)) });
      }
      if (p === '/api/semana') {
        const de = q('de'), ate = q('ate'), d0 = de + ' 00:00:00', d1 = ate + ' 23:59:59';
        const [finalizadas, criadas, envios, entradas, inventarios] = await Promise.all([
          all(DB, `select o.codigo, o.qtd, i.nome, pd.numero, pd.tipo tipo_pedido from op o join item i on i.id=o.item_id left join pedido_item pi on pi.id=o.pedido_item_id left join pedido pd on pd.id=pi.pedido_id
            where o.status='finalizada' and o.tipo<>'TESTE' and o.finalizado_em between ? and ? order by o.finalizado_em`, d0, d1),
          one(DB, "select count(*) n, coalesce(sum(qtd),0) pecas from op where origem is null and tipo<>'TESTE' and criado_em between ? and ?", d0, d1),
          all(DB, `select e.id envio_id, e.data, p.numero, p.cliente, coalesce(p.tipo,'cliente') tipo_pedido, e.transportadora, (select sum(qtd) from envio_item where envio_id=e.id) pecas,
            (select count(*) from foto f where f.envio_id=e.id) fotos, case when exists (select 1 from foto f where f.envio_id=e.id) then 1 else 0 end tem_foto from envio e join pedido p on p.id=e.pedido_id
            where e.data between ? and ? order by e.data`, de, ate),
          all(DB, `select e.data, e.fornecedor, (select sum(qtd) from entrada_item where entrada_id=e.id) qtd from entrada e where e.data between ? and ?`, de, ate),
          all(DB, `select v.id, d.nome deposito, (select count(*) from inventario_item where inventario_id=v.id and abs(coalesce(ajuste,0))>0.0001) ajustes from inventario v join deposito d on d.id=v.deposito_id
            where v.status='fechado' and v.fechado_em between ? and ?`, d0, d1),
        ]);
        // histórico do Sensio no mesmo período (dia de Manaus); OPs que também existem aqui ficam de fora pra não contar duas vezes
        const [hf, hn, he] = await Promise.all([
          all(DB, `select h.codigo, h.qtd, h.item_nome nome, h.pedido_numero numero, (select v.tipo from hist_venda v where cast(v.codigo as text)=h.pedido_numero) tipo_pedido, datetime(h.finalizado_em,'-4 hours') finalizado_manaus, 'sensio' origem
            from hist_op h where h.status='FINALIZADO' and date(h.finalizado_em,'-4 hours') between ? and ? and not exists (select 1 from op o where o.codigo=h.codigo) order by h.finalizado_em`, de, ate),
          all(DB, `select n.numero nf, date(n.data,'-4 hours') data, n.valor, n.cliente, n.venda_codigo numero, v.tipo tipo_pedido, 'sensio' origem from hist_nfe n left join hist_venda v on v.sensio_id=n.venda_sensio_id
            where n.status='Autorizada' and date(n.data,'-4 hours') between ? and ? order by n.data`, de, ate),
          one(DB, `select count(*) movs, coalesce(sum(qtd),0) pecas from hist_estoque_mov where deposito='P.A.' and tipo='Entrada' and documento like 'OP %' and coalesce(cancelado,0)=0 and date(data,'-4 hours') between ? and ?`, de, ate)]);
        const envios_manuais = await all(DB, `select date(em.data, '-4 hours') data, p.numero, p.cliente, coalesce(p.tipo,'cliente') tipo_pedido, sum(em.qtd) pecas from envio_manual em
          join pedido_item pi on pi.id=em.pedido_item_id join pedido p on p.id=pi.pedido_id where date(em.data, '-4 hours') between ? and ? group by 1, 2 order by 1`, de, ate).catch(() => []);
        const [hsem, cap] = await Promise.all([horasPorSemana(DB, de), capacidade(DB, de, ate)]);
        const horas_entregues = hsem.reduce((s, x) => s + (x.inicio >= de && x.inicio <= ate ? x.horas : 0), 0);
        // horas de trabalho (tempo padrão) das etapas finalizadas na semana, por setor; e classes do controle de qualidade
        const [setores, qualidade] = await Promise.all([
          all(DB, `select t.setor_id, coalesce(s.nome, '—') setor, t.nome etapa, count(*) etapas, sum(o.qtd) pecas, round(sum(o.qtd * oo.tempo_unit_min) / 60.0, 1) horas from op_operacao oo join op o on o.id=oo.op_id
            join operacao_tipo t on t.id=oo.operacao_tipo_id left join setor s on s.id=t.setor_id where oo.status='finalizado' and t.espera=0 and coalesce(t.so_clique,0)=0 and o.tipo='OP'
            and date(oo.fim, '-4 hours') between ? and ? group by t.id order by s.nome, t.nome`, de, ate).catch(() => []),
          all(DB, `select upper(classe) classe, count(*) n from peca_qualidade where date(criado_em, '-4 hours') between ? and ? and op_id not in (select id from op where tipo='TESTE') group by upper(classe) order by 1`, de, ate).catch(() => [])]);
        return json(req, { horas_entregues: Math.round(horas_entregues * 10) / 10, capacidade: cap, setores, qualidade, finalizadas, criadas, envios, envios_manuais, entradas, inventarios, historico_sensio: { finalizadas: hf, faturamento: hn, entradas_pa_por_op: he } });
      }

      // ---------- orçamentos e tabela de preços (09/12/2026)
      if (p === '/api/precos' && req.method === 'GET') {
        return json(req, await all(DB, `select i.id, i.codigo, i.nome, i.madeira, i.preco, (select max(h.em) from preco_hist h where h.item_id=i.id) mudou_em
          from item i where i.tipo='Produto' and i.ativo=1 order by i.nome`));
      }
      if (p === '/api/precos' && req.method === 'POST') {
        const l = (body.itens || []).filter(x => x.id && x.preco !== '' && x.preco != null && Number(x.preco) >= 0);
        if (!l.length) return json(req, { erro: 'Nenhum preço pra salvar' }, 400);
        const at = await all(DB, `select id, preco from item where id in (${l.map(() => '?').join(',')})`, ...l.map(x => Number(x.id)));
        const st = [];
        for (const x of l) { const a = at.find(y => y.id === Number(x.id)), v = Math.round(Number(x.preco) * 100) / 100; if (!a || a.preco === v) continue;
          st.push(DB.prepare('update item set preco=? where id=?').bind(v, a.id), DB.prepare('insert into preco_hist(item_id, de, para) values(?,?,?)').bind(a.id, a.preco, v)); }
        for (let i = 0; i < st.length; i += 80) await DB.batch(st.slice(i, i + 80));
        return json(req, { ok: true, mudados: st.length / 2 });
      }
      // ---------- peças separadas (09/12/2026): peça guardada pra alguma coisa (pedido, venda, brinde…) ou esperando o comercial decidir ("A definir")
      if (p === '/api/separadas' && req.method === 'GET') {
        const l = await all(DB, `select s.*, i.codigo item_codigo, i.nome item_nome, o.codigo op_codigo, o.tipo op_tipo from peca_separada s left join item i on i.id=s.item_id left join op o on o.id=s.op_id
          where s.resolvido_em is null or s.resolvido_em >= datetime('now','-30 days') order by s.resolvido_em is not null, s.pra <> 'A definir', s.criado_em`);
        return json(req, l.map(x => { let h = []; try { h = JSON.parse(x.historico || '[]'); } catch (e) {} return { ...x, historico: h }; }));
      }
      if (p === '/api/separadas/salvar' && req.method === 'POST') {
        const b = body, quem = usuario.nome || usuario.login || null, t = v => String(v ?? '').trim() || null;
        const pra = t(b.pra) || 'A definir', qtd = Number(String(b.qtd ?? 1).replace(',', '.')) || 1;
        if (b.id) {
          const s = await one(DB, 'select * from peca_separada where id=?', Number(b.id));
          if (!s) return json(req, { erro: 'Não achei essa peça na lista' }, 404);
          let h = []; try { h = JSON.parse(s.historico || '[]'); } catch (e) {}
          const mud = [];
          if (pra !== s.pra) mud.push(`${s.pra} → ${pra}`);
          if (t(b.detalhe) !== s.detalhe) mud.push('detalhe: ' + (t(b.detalhe) || '—'));
          if (t(b.onde) !== s.onde) mud.push('onde: ' + (t(b.onde) || '—'));
          if (t(b.obs) !== s.obs) mud.push('obs: ' + (t(b.obs) || '—'));
          if (qtd !== Number(s.qtd)) mud.push('qtd: ' + qtd);
          if (mud.length) h.push({ d: agora(), u: quem, t: mud.join(' · ') });
          await DB.prepare("update peca_separada set pra=?, detalhe=?, onde=?, obs=?, qtd=?, atualizado_em=datetime('now'), atualizado_nome=?, historico=? where id=?")
            .bind(pra, t(b.detalhe), t(b.onde), t(b.obs), qtd, quem, JSON.stringify(h), s.id).run();
          return json(req, { ok: true, id: s.id });
        }
        let op = null, itemId = b.item_id ? Number(b.item_id) : null;
        const oc = String(b.op || '').trim();
        if (oc) { const mm = oc.match(/^rt\s*(\d+)$/i), cod = mm ? 100000 + Number(mm[1]) : Number(oc.replace(/\D/g, ''));
          op = cod ? await one(DB, 'select * from op where codigo=?', cod) : null;
          if (!op) return json(req, { erro: 'Não achei a OP ' + oc }, 400);
          itemId = op.item_id; }
        const it = itemId ? await one(DB, 'select id, nome from item where id=?', itemId) : null;
        if (!it && !t(b.descricao)) return json(req, { erro: 'Escolha a peça (pela OP ou pelo nome)' }, 400);
        const h = [{ d: agora(), u: quem, t: 'Separada · ' + pra + (t(b.detalhe) ? ' (' + t(b.detalhe) + ')' : '') }];
        const r = await DB.prepare('insert into peca_separada(item_id, op_id, descricao, qtd, pra, detalhe, onde, obs, criado_nome, historico) values(?,?,?,?,?,?,?,?,?,?)')
          .bind(it ? it.id : null, op ? op.id : null, it ? it.nome : t(b.descricao), qtd, pra, t(b.detalhe), t(b.onde), t(b.obs), quem, JSON.stringify(h)).run();
        if (op) await evento(DB, op.id, `Peça separada: ${pra}${t(b.detalhe) ? ' (' + t(b.detalhe) + ')' : ''}${t(b.obs) ? ' · ' + t(b.obs) : ''}`).run();
        return json(req, { ok: true, id: r.meta.last_row_id });
      }
      if ((m = p.match(/^\/api\/separadas\/(\d+)\/(tirar|voltar)$/)) && req.method === 'POST') {
        const s = await one(DB, 'select * from peca_separada where id=?', Number(m[1]));
        if (!s) return json(req, { erro: 'Não achei essa peça na lista' }, 404);
        const quem = usuario.nome || usuario.login || null; let h = []; try { h = JSON.parse(s.historico || '[]'); } catch (e) {}
        const tirar = m[2] === 'tirar', obs = String(body.obs || '').trim();
        h.push({ d: agora(), u: quem, t: (tirar ? 'Saiu da lista' : 'Voltou pra lista') + (obs ? ': ' + obs : '') });
        await DB.prepare('update peca_separada set resolvido_em=?, resolvido_nome=?, historico=? where id=?').bind(tirar ? agora() : null, tirar ? quem : null, JSON.stringify(h), s.id).run();
        if (s.op_id && tirar) await evento(DB, s.op_id, 'Peça saiu da lista de separadas' + (obs ? ': ' + obs : '')).run();
        return json(req, { ok: true });
      }
      if (p === '/api/orcamentos' && req.method === 'GET') {
        return json(req, await all(DB, `select o.*, (select count(*) from orcamento_item x where x.orcamento_id=o.id) n_itens,
            (select coalesce(sum(x.qtd*coalesce(x.preco,0)*(1-coalesce(x.desconto,0)/100.0)),0) from orcamento_item x where x.orcamento_id=o.id) - coalesce(o.desconto,0) + coalesce(o.frete,0) total
          from orcamento o order by o.id desc limit 500`));
      }
      if ((m = p.match(/^\/api\/orcamentos\/(\d+)$/)) && req.method === 'GET') {
        const o = await one(DB, 'select * from orcamento where id=?', Number(m[1]));
        if (!o) return json(req, { erro: 'Orçamento não encontrado' }, 404);
        o.itens = await all(DB, 'select x.*, i.codigo from orcamento_item x left join item i on i.id=x.item_id where x.orcamento_id=? order by x.id', o.id);
        o.cli = o.cliente_id ? await one(DB, 'select nome, razao, doc, email, telefone, endereco, numero, complemento, bairro, cep, cidade, uf from cliente where id=?', o.cliente_id) : null;
        return json(req, o);
      }
      if (p === '/api/orcamentos/salvar' && req.method === 'POST') {
        const b = body, itens = (b.itens || []).filter(x => Number(x.qtd) > 0 && (x.item_id || String(x.descricao || '').trim()));
        if (!itens.length) return json(req, { erro: 'Coloque pelo menos uma peça' }, 400);
        const cli = b.cliente_id ? await one(DB, 'select id, nome from cliente where id=?', Number(b.cliente_id)) : null;
        const nomeCli = (cli && cli.nome) || String(b.cliente || '').trim();
        if (!nomeCli) return json(req, { erro: 'Coloque o cliente' }, 400);
        const d = v => (v === '' || v == null) ? null : v, n = v => Number(String(v ?? '').replace(',', '.')) || 0;
        const cab = { cliente_id: cli ? cli.id : null, cliente: nomeCli, data: d(b.data) || agora().slice(0, 10), validade: d(b.validade), desconto: n(b.desconto), frete: n(b.frete),
          prazo_dias: b.prazo_dias ? Number(b.prazo_dias) : null, forma_pagamento: d(b.forma_pagamento), vendedor: d(b.vendedor), obs: d(b.obs) };
        let id = b.id ? Number(b.id) : null;
        if (id) { const o = await one(DB, 'select status from orcamento where id=?', id); if (!o) return json(req, { erro: 'Orçamento não encontrado' }, 404);
          if (o.status === 'convertido') return json(req, { erro: 'Esse orçamento já virou pedido' }, 400);
          const ks = Object.keys(cab); await DB.prepare(`update orcamento set ${ks.map(k => k + '=?').join(', ')}, atualizado_em=datetime('now') where id=?`).bind(...ks.map(k => cab[k]), id).run();
        } else {
          const nx = await one(DB, 'select coalesce(max(numero),0)+1 n from orcamento'), ks = Object.keys(cab);
          const r = await DB.prepare(`insert into orcamento(numero, criado_nome, ${ks.join(', ')}) values(?, ?, ${ks.map(() => '?').join(', ')})`).bind(nx.n, usuario.nome || null, ...ks.map(k => cab[k])).run(); id = r.meta.last_row_id;
        }
        await DB.batch([DB.prepare('delete from orcamento_item where orcamento_id=?').bind(id), ...itens.map(x => DB.prepare('insert into orcamento_item(orcamento_id, item_id, descricao, qtd, preco, desconto) values(?,?,?,?,?,?)')
          .bind(id, x.item_id ? Number(x.item_id) : null, String(x.descricao || '').trim() || '-', n(x.qtd), n(x.preco), n(x.desconto)))]);
        const o = await one(DB, 'select id, numero from orcamento where id=?', id);
        return json(req, { ok: true, ...o });
      }
      if ((m = p.match(/^\/api\/orcamentos\/(\d+)\/status$/)) && req.method === 'POST') {
        if (!['aberto', 'enviado', 'aprovado', 'recusado', 'convertido'].includes(body.status)) return json(req, { erro: 'Situação inválida' }, 400);
        await DB.prepare("update orcamento set status=?, pedido_numero=coalesce(?, pedido_numero), atualizado_em=datetime('now') where id=?").bind(body.status, body.pedido_numero ? String(body.pedido_numero) : null, Number(m[1])).run();
        return json(req, { ok: true });
      }

      // ---------- projeção de vendas (09/12/2026): vendas do Sensio (hist_venda, só "Venda") + pedidos lançados no Cerne que não estão no Sensio; recebimentos e a receber do Financeiro
      if (p === '/api/projecao' && req.method === 'GET') {
        const hoje = new Date(Date.now() - 4 * 3600e3).toISOString().slice(0, 10);
        const mes = /^\d{4}-\d{2}$/.test(q('mes') || '') ? q('mes') : hoje.slice(0, 7);
        const [y, mo] = mes.split('-').map(Number), iniMes = mes + '-01', fimMes = new Date(Date.UTC(y, mo, 0)).toISOString().slice(0, 10);
        const ini12 = new Date(Date.UTC(y, mo - 12, 1)).toISOString().slice(0, 7), fim3 = new Date(Date.UTC(y, mo + 3, 0)).toISOString().slice(0, 10);
        const vendas = await all(DB, `select substr(data,1,7) mes, data, cliente, total, origem, numero from (
            select v.data_venda data, v.cliente, coalesce(v.total,0) total, 'sensio' origem, cast(v.codigo as text) numero from hist_venda v
              where coalesce(v.tipo_sensio,'Venda')='Venda' and coalesce(v.status,'') not like 'Cancel%' and v.data_venda is not null
            union all
            select p.data_venda data, p.cliente, (select coalesce(sum(pi.qtd*coalesce(pi.preco,0)*(1-coalesce(pi.desconto,0)/100.0)),0) from pedido_item pi where pi.pedido_id=p.id) - coalesce(p.desconto,0) + coalesce(p.frete,0) total, 'cerne' origem, p.numero
              from pedido p where p.lancado=1 and p.tipo='cliente' and p.status not in ('Cancelado','Cancelada') and p.data_venda is not null
                and not exists (select 1 from hist_venda v where cast(v.codigo as text)=p.numero)
          ) where substr(data,1,7) between ? and ?`, ini12, mes);
        const VEN = `(l.categoria_id is null or exists (select 1 from fin_categoria c2 where c2.id=l.categoria_id and (c2.nome like '%Venda%' or c2.nome like '%Receita bruta%') and c2.nome not like '%Estorno%'))`;
        const rec = await all(DB, `select substr(l.quitacao,1,7) mes, sum(l.pago) v from fin_lancamento l where l.tipo='R' and l.status<>'cancelado' and l.quitacao is not null and l.pago>0 and ${VEN} and substr(l.quitacao,1,7) between ? and ? group by 1`, ini12, mes);
        const recCat = await all(DB, `select coalesce(c.nome,'Sem categoria') nome, sum(l.pago) v from fin_lancamento l left join fin_categoria c on c.id=l.categoria_id
            where l.tipo='R' and l.status<>'cancelado' and l.pago>0 and ${VEN} and l.quitacao between ? and ? group by 1 order by 2 desc`, iniMes, fimMes + ' 99');
        const ab = await one(DB, `select
            coalesce(sum(case when vencimento between ? and ? and vencimento>=? then valor-pago end),0) a_vencer_mes,
            coalesce(sum(case when vencimento between ? and ? and vencimento<? then valor-pago end),0) vencido_mes,
            coalesce(sum(case when vencimento<? then valor-pago end),0) vencido_total
          from fin_lancamento l where tipo='R' and status<>'cancelado' and valor-pago>0.009 and ${VEN}`, iniMes, fimMes, hoje, iniMes, fimMes, hoje, hoje);
        const prox = await all(DB, `select substr(vencimento,1,7) mes, sum(valor-pago) v from fin_lancamento l where tipo='R' and status<>'cancelado' and valor-pago>0.009 and ${VEN} and vencimento>? and vencimento<=? group by 1 order by 1`, fimMes, fim3);
        const ult = await one(DB, `select max(quitacao) q from fin_lancamento where tipo='R' and pago>0`).catch(() => ({}));
        const orc = await all(DB, `select o.status, count(*) n, sum((select coalesce(sum(x.qtd*coalesce(x.preco,0)*(1-coalesce(x.desconto,0)/100.0)),0) from orcamento_item x where x.orcamento_id=o.id) - coalesce(o.desconto,0) + coalesce(o.frete,0)) v
            from orcamento o where o.status in ('aberto','enviado','aprovado') group by 1`).catch(() => []);
        return json(req, { mes, hoje, ini12, ult_recebimento: ult && ult.q, vendas, recebido: rec, recebido_categoria: recCat, a_receber: { ...ab, proximos: prox }, orcamentos: orc });
      }

      if (p === '/api/plano-vendas' && req.method === 'GET') {
        const [l, fam] = await Promise.all([metasVenda(DB), all(DB, "select familia, count(*) n from item where tipo='Produto' and ativo=1 and familia is not null and familia<>'' group by familia order by familia")]);
        return json(req, { metas: l, familias: fam });
      }
      if (p === '/api/plano-vendas/salvar' && req.method === 'POST') {
        const b = body, ok = s => /^\d{4}-\d{2}-\d{2}$/.test(s || '');
        if (!['item', 'familia', 'valor'].includes(b.tipo)) return json(req, { erro: 'Tipo inválido' }, 400);
        if (!ok(b.inicio) || !ok(b.ate) || b.ate < b.inicio) return json(req, { erro: 'Confere as datas (de / até)' }, 400);
        if (b.tipo === 'item' && !b.item_id) return json(req, { erro: 'Escolha a peça' }, 400);
        if (b.tipo === 'familia' && !String(b.familia || '').trim()) return json(req, { erro: 'Escolha o modelo' }, 400);
        if (b.tipo === 'valor' ? !(Number(b.valor) > 0) : !(Number(b.qtd) > 0)) return json(req, { erro: b.tipo === 'valor' ? 'Coloque o valor' : 'Coloque a quantidade' }, 400);
        const v = [b.tipo, b.tipo === 'item' ? Number(b.item_id) : null, b.tipo === 'familia' ? String(b.familia).trim() : null, b.tipo === 'valor' ? null : Number(b.qtd), b.tipo === 'valor' ? Number(b.valor) : null, b.inicio, b.ate, b.obs || null];
        if (b.id) await DB.prepare('update venda_meta set tipo=?, item_id=?, familia=?, qtd=?, valor=?, inicio=?, ate=?, obs=? where id=?').bind(...v, Number(b.id)).run();
        else await DB.prepare('insert into venda_meta(tipo, item_id, familia, qtd, valor, inicio, ate, obs, criado_nome) values(?,?,?,?,?,?,?,?,?)').bind(...v, usuario.nome || null).run();
        return json(req, { ok: true });
      }
      if ((m = p.match(/^\/api\/plano-vendas\/(\d+)\/apagar$/)) && req.method === 'POST') {
        await DB.prepare('update venda_meta set ativo=0 where id=?').bind(Number(m[1])).run();
        return json(req, { ok: true });
      }

      if ((m = p.match(/^\/api\/pedidos\/([^/]+)\/caixas$/)) && req.method === 'GET') {
        const pd = await one(DB, 'select id from pedido where numero=?', decodeURIComponent(m[1]));
        if (!pd) return json(req, { erro: 'Pedido não encontrado' }, 404);
        return json(req, await all(DB, 'select caixa, pedido_item_id from pedido_caixa where pedido_id=? order by caixa', pd.id));
      }
      if ((m = p.match(/^\/api\/pedidos\/([^/]+)\/etiqueta$/)) && req.method === 'POST') {
        const pd = await one(DB, 'select * from pedido where numero=?', decodeURIComponent(m[1]));
        if (!pd) return json(req, { erro: 'Pedido não encontrado' }, 404);
        let tk = pd.etq_token;
        if (!tk) { const a = new Uint8Array(12); crypto.getRandomValues(a); const C = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'; tk = [...a].map(x => C[x % C.length]).join(''); }
        const vol = Math.max(1, Math.min(200, Number(body.volumes) || pd.etq_volumes || 1));
        let nf = (await one(DB, "select nf from envio where pedido_id=? and coalesce(nf,'')<>'' order by id desc limit 1", pd.id) || {}).nf || pd.nf_sensio, nfeId = pd.nfe_sensio_id;
        { const temEnvio = !!(await one(DB, "select 1 x from envio where pedido_id=? and coalesce(nf,'')<>'' limit 1", pd.id)); // 10/12: confere sempre no Sensio (nota cancelada e reemitida)
          const n = await nfDoSensio(env, pd.numero).catch(() => null); if (n) { nfeId = n.id; if (!temEnvio || !nf) nf = n.nNF; } }
        const idi = ETQ_IDI.includes(body.idioma) ? body.idioma : (ETQ_IDI.includes(pd.etq_idioma) ? pd.etq_idioma : 'pt');
        await DB.prepare('update pedido set etq_token=?, etq_volumes=?, etq_idioma=?, nfe_sensio_id=coalesce(?, nfe_sensio_id), nf_sensio=coalesce(?, nf_sensio) where id=?').bind(tk, vol, idi, nfeId || null, nf || null, pd.id).run();
        if (Array.isArray(body.caixas)) { const its = new Set((await all(DB, 'select id from pedido_item where pedido_id=?', pd.id)).map(x => x.id)); // qual banco vai em qual volume
          await DB.batch([DB.prepare('delete from pedido_caixa where pedido_id=?').bind(pd.id), ...body.caixas.filter(c => its.has(Number(c.pedido_item_id)) && Number(c.caixa) >= 1 && Number(c.caixa) <= vol)
            .map(c => DB.prepare('insert into pedido_caixa(pedido_id, caixa, pedido_item_id, qtd) values(?,?,?,1)').bind(pd.id, Number(c.caixa), Number(c.pedido_item_id)))]); }
        return json(req, { ok: true, token: tk, url: url.origin + '/e/' + tk, volumes: vol, pedido: pd.numero, cliente: pd.cliente, nf: nf || null, idioma: idi });
      }
      if ((m = p.match(/^\/api\/envios\/(\d+)\/etiqueta$/)) && req.method === 'POST') {
        const e = await one(DB, 'select e.*, p.numero, p.cliente from envio e join pedido p on p.id=e.pedido_id where e.id=?', Number(m[1]));
        if (!e) return json(req, { erro: 'Envio não encontrado' }, 404);
        let tk = e.token;
        if (!tk) { const a = new Uint8Array(12); crypto.getRandomValues(a); const C = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789'; tk = [...a].map(x => C[x % C.length]).join(''); }
        const vol = body.volumes ? Math.max(1, Math.min(200, Number(body.volumes) || 1)) : e.volumes;
        await DB.prepare('update envio set token=?, volumes=? where id=?').bind(tk, vol || null, e.id).run();
        return json(req, { ok: true, token: tk, url: url.origin + '/e/' + tk, volumes: vol, pedido: e.numero, cliente: e.cliente, nf: e.nf, data: e.data });
      }

      // ---------- fotos (guardadas no banco já reduzidas pelo navegador)
      if (p === '/api/drive/url' && req.method === 'GET') { const u = await one(DB, "select v from cfg where k='drive_url'"); return json(req, { configurado: !!(u && u.v) }); }
      if (p === '/api/drive/url' && req.method === 'POST') {
        const u = String(body.url || '').trim();
        if (!/^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(u)) return json(req, { erro: 'Cole a URL do app da web (termina em /exec)' }, 400);
        await DB.prepare("insert into cfg(k, v) values('drive_url', ?) on conflict(k) do update set v=excluded.v").bind(u).run();
        return json(req, { ok: true });
      }
      if ((m = p.match(/^\/api\/pedidos\/([^/]+)\/drive$/)) && req.method === 'POST') {
        const pd = await one(DB, 'select id from pedido where numero=?', decodeURIComponent(m[1]));
        if (!pd) return json(req, { erro: 'Pedido não encontrado' }, 404);
        const r = await driveFotos(env.DB, pd.id);
        if (r.erro) return json(req, { erro: r.erro }, 400);
        return json(req, r);
      }
      if (p === '/api/fotos' && req.method === 'GET') {
        const campo = q('op_id') ? 'op_id' : q('defeito_id') ? 'defeito_id' : q('pedido_item_id') ? 'pedido_item_id' : q('qualidade_id') ? 'qualidade_id' : q('envio_id') ? 'envio_id' : null;
        if (q('pedido')) return json(req, await all(DB, `select * from (
            select f.id, f.nome, f.criado_em, i.codigo, i.nome item, o.codigo op_codigo from foto f join op o on o.id=f.op_id join item i on i.id=o.item_id
              join pedido_item pi on pi.id=o.pedido_item_id join pedido pd on pd.id=pi.pedido_id where pd.numero=?
            union all
            select f.id, f.nome, f.criado_em, coalesce(i.codigo, pi.descricao) codigo, coalesce(i.nome, pi.descricao) item, null op_codigo from foto f join pedido_item pi on pi.id=f.pedido_item_id
              left join item i on i.id=pi.item_id join pedido pd on pd.id=pi.pedido_id where pd.numero=?
            union all
            select f.id, f.nome, f.criado_em, 'ENVIO' codigo, 'Envio de ' || e.data || coalesce(' · ' || e.transportadora, '') item, null op_codigo from foto f join envio e on e.id=f.envio_id
              join pedido pd on pd.id=e.pedido_id where pd.numero=?) order by codigo, id`, q('pedido'), q('pedido'), q('pedido')));
        if (!campo) return json(req, []);
        return json(req, await all(DB, `select id, nome, criado_em, drive_id from foto where ${campo}=? order by id`, Number(q(campo))));
      }
      // 19/12/2026: foto da pessoa (a do cadastro de rosto do ponto) pro "Quem vai fazer?"
      if ((m = p.match(/^\/api\/funcionarios\/(\d+)\/foto$/)) && req.method === 'GET') {
        const f = await one(DB, 'select foto from ponto_rosto where funcionario_id=? and foto is not null order by id limit 1', Number(m[1]));
        const mt = f && String(f.foto).match(/^data:(image\/[a-z]+);base64,(.+)$/);
        if (!mt) return new Response('sem foto', { status: 404, headers: cors(req) });
        return new Response(Uint8Array.from(atob(mt[2]), c => c.charCodeAt(0)), { headers: { ...cors(req), 'Content-Type': mt[1], 'Cache-Control': 'private, max-age=86400' } });
      }
      if ((m = p.match(/^\/api\/fotos\/(\d+)$/)) && req.method === 'GET') {
        const f = await one(DB, 'select dados from foto where id=?', Number(m[1]));
        if (!f) return new Response('não achei', { status: 404, headers: cors(req) });
        const b64 = f.dados.split(',')[1], bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
        return new Response(bin, { headers: { ...cors(req), 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' } });
      }
      if (p === '/api/fotos' && req.method === 'POST') {
        if (!String(body.dados || '').startsWith('data:image/jpeg;base64,') || body.dados.length > 1500000) return json(req, { erro: 'Foto inválida ou grande demais' }, 400);
        if (!body.op_id && !body.defeito_id && !body.pedido_item_id && !body.qualidade_id && !body.envio_id) return json(req, { erro: 'Foto sem OP/defeito/pedido/envio' }, 400);
        const r = await DB.prepare('insert into foto(op_id, defeito_id, pedido_item_id, qualidade_id, envio_id, nome, dados) values(?,?,?,?,?,?,?)').bind(body.op_id || null, body.defeito_id || null, body.pedido_item_id || null, body.qualidade_id || null, body.envio_id || null, body.nome || null, body.dados).run();
        if (body.pedido_item_id && ctx) { const pi = await one(DB, 'select pedido_id, embalada from pedido_item where id=?', Number(body.pedido_item_id)); if (pi && pi.embalada > 0) ctx.waitUntil(driveFotos(env.DB, pi.pedido_id).catch(() => null)); }
        return json(req, { ok: true, id: r.meta.last_row_id });
      }
      if ((m = p.match(/^\/api\/fotos\/(\d+)\/apagar$/)) && req.method === 'POST') {
        await DB.prepare('delete from foto where id=?').bind(Number(m[1])).run();
        return json(req, { ok: true });
      }

      // ---------- controle de qualidade: classificação A/B/C/D de cada peça das OPs finalizadas (só registro, não mexe no estoque)
      if (p === '/api/qualidade' && req.method === 'GET') {
        const dias = Math.min(365, Number(q('dias')) || 60);
        const l = await all(DB, `select o.codigo, o.qtd, o.finalizado_em, i.codigo item_codigo, i.nome item, pd.numero pedido_numero, pd.cliente pedido_cliente,
            (select count(*) from peca_qualidade q where q.op_id=o.id) feitas,
            (select group_concat(classe, '') from (select classe from peca_qualidade q where q.op_id=o.id order by numero)) classes,
            (select json_group_array(json_object('numero', numero, 'classe', classe, 'resultado', resultado, 'obs', obs, 'data_cq', coalesce(atualizado_em, criado_em)))
               from (select * from peca_qualidade q where q.op_id=o.id order by numero)) pecas_cq
          from op o join item i on i.id=o.item_id left join pedido_item pi on pi.id=o.pedido_item_id left join pedido pd on pd.id=pi.pedido_id
          where o.status='finalizada' and o.tipo='OP' and o.finalizado_em >= datetime('now', ?) order by o.finalizado_em desc`, `-${dias} days`);
        return json(req, l.map(o => ({ ...o, pecas: Math.max(1, Math.ceil(o.qtd - 1e-9)), pecas_cq: JSON.parse(o.pecas_cq || '[]') })));
      }
      if (p === '/api/qualidade/resumo') {
        const de = q('de') + ' 00:00:00', ate = q('ate') + ' 23:59:59';
        const [porClasse, porItem] = await Promise.all([
          all(DB, "select classe, count(*) n from peca_qualidade where criado_em between ? and ? and op_id not in (select id from op where tipo='TESTE') group by classe", de, ate),
          all(DB, `select i.nome item, sum(q.classe='A') A, sum(q.classe='B') B, sum(q.classe='C') C, sum(q.classe='D') D, count(*) n
            from peca_qualidade q join op o on o.id=q.op_id join item i on i.id=o.item_id where q.criado_em between ? and ? and o.tipo<>'TESTE' group by i.id order by n desc limit 30`, de, ate)]);
        return json(req, { porClasse, porItem });
      }
      // 18/12/2026: busca no site a foto oficial de cada modelo (admin) e lista o que tem
      if (p === '/api/modelo-ref' && req.method === 'GET') {
        await DB.prepare("create table if not exists modelo_ref (chave text primary key, url text, titulo text, dados text, atualizado_em text default (datetime('now')))").run();
        return json(req, { modelos: MODELOS_REF, refs: await all(DB, 'select chave, url, titulo, dados is not null tem_foto, atualizado_em from modelo_ref order by chave') });
      }
      if (p === '/api/modelo-ref/site' && req.method === 'POST') {
        if (!usuario.admin) return json(req, { erro: 'Só o administrador' }, 403);
        await DB.prepare("create table if not exists modelo_ref (chave text primary key, url text, titulo text, dados text, atualizado_em text default (datetime('now')))").run();
        // o site às vezes bloqueia o worker; aí o Cerne manda a lista pronta (chave, url, titulo) lida pelo navegador
        if (Array.isArray(body.lista) && body.lista.length) {
          const ok = [];
          for (const x of body.lista.slice(0, 60)) { if (!MODELOS_REF.includes(x.chave) || !/^https:\/\/cdn\.shopify\.com\//.test(String(x.url))) continue; await DB.prepare("insert into modelo_ref(chave, url, titulo, dados) values(?,?,?,null) on conflict(chave) do update set url=excluded.url, titulo=excluded.titulo, dados=null, atualizado_em=datetime('now')").bind(x.chave, String(x.url), String(x.titulo || '').slice(0, 120)).run(); ok.push(x.chave); }
          return json(req, { ok: true, achou: ok, faltou: MODELOS_REF.filter(k => !ok.includes(k)) });
        }
        const prods = []; for (let pg = 1; pg <= 4; pg++) { const rr = await fetch(`https://omamadesign.com/products.json?limit=250&page=${pg}`, { headers: { 'user-agent': 'Mozilla/5.0 Cerne' } }); if (!rr.ok) break; const j = await rr.json(); if (!j.products || !j.products.length) break; prods.push(...j.products); }
        const achou = [];
        for (const k of MODELOS_REF) {
          const c = prods.filter(x => String(x.title).toLowerCase().includes(k) && x.images && x.images.length);
          const pr = c.find(x => /muirapiranga/i.test(x.title)) || c[0]; if (!pr) continue;
          const img = pr.images[0].src, url = img + (img.includes('?') ? '&' : '?') + 'width=640';
          await DB.prepare('insert into modelo_ref(chave, url, titulo, dados) values(?,?,?,null) on conflict(chave) do update set url=excluded.url, titulo=excluded.titulo, dados=null, atualizado_em=datetime(\'now\')').bind(k, url, pr.title).run();
          achou.push(k);
        }
        return json(req, { ok: true, produtos: prods.length, achou, faltou: MODELOS_REF.filter(k => !achou.includes(k)) });
      }
      if (p === '/api/qualidade/exemplos' && req.method === 'GET') {
        await DB.prepare(EXEMPLO_DDL).run();
        return json(req, await all(DB, 'select id, classe, obs, ativo, criado_em, length(dados) tam from classe_exemplo order by classe, id'));
      }
      if (p === '/api/qualidade/exemplos' && req.method === 'POST') {
        if (!usuario.admin) return json(req, { erro: 'Só o administrador' }, 403);
        if (!['A', 'B', 'C', 'D'].includes(body.classe)) return json(req, { erro: 'Classe A, B, C ou D' }, 400);
        if (!String(body.dados || '').startsWith('data:image/jpeg;base64,') || body.dados.length > 600000) return json(req, { erro: 'Foto inválida ou grande demais' }, 400);
        await DB.prepare(EXEMPLO_DDL).run();
        const r = await DB.prepare('insert into classe_exemplo(classe, dados, obs) values(?,?,?)').bind(body.classe, body.dados, body.obs || null).run();
        return json(req, { ok: true, id: r.meta.last_row_id });
      }
      // 21/12/2026: "Conversar com a câmera" (tela Qualidade). Ideia do Emanuel: ensinar a IA a classificar falando com ela e mostrando a peça.
      // O celular manda o que a pessoa falou + as últimas fotos da câmera (1 por segundo); a IA responde curto (o celular lê em voz alta).
      // Quando a pessoa ensina uma regra ("isso aqui é B porque..."), a IA devolve a lição e ela fica em qual_licao, junto com a foto.
      // As lições entram nas próximas conversas. Não mexe em OP nem estoque.
      if (p === '/api/qualidade/conversa' && req.method === 'POST') {
        const texto = String(body.texto || '').trim().slice(0, 600);
        if (!texto) return json(req, { erro: 'Fale alguma coisa' }, 400);
        const fotos = (Array.isArray(body.fotos) ? body.fotos : []).filter(f => String(f).startsWith('data:image/jpeg;base64,') && f.length < 900000).slice(-3);
        await DB.prepare("create table if not exists qual_licao (id integer primary key, classe text, licao text not null, foto text, usuario_nome text, ativo int not null default 1, criado_em text default (datetime('now')))").run();
        const lic = await all(DB, 'select classe, licao from qual_licao where ativo=1 order by id desc limit 40');
        const hist = (Array.isArray(body.hist) ? body.hist : []).slice(-8).map(h => ({ role: h.r === 'ia' ? 'assistant' : 'user', content: String(h.t || '').slice(0, 400) }));
        const sys = `Você é a assistente de qualidade da OMAMA, fábrica de peças de madeira em Manaus. Você está numa conversa por voz com ${usuario.nome || 'alguém da fábrica'}, que te mostra peças pela câmera do celular. As imagens que chegam são da câmera agora (da mais antiga pra mais nova).
${SCAN_REGRA}
${lic.length ? 'O que a fábrica já te ensinou (vale mais que a regra geral):\n' + lic.map(l => '- ' + (l.classe ? '[' + l.classe + '] ' : '') + l.licao).join('\n') : ''}
Como responder:
- Português do Brasil, informal, frases curtas, no máximo 2 ou 3 frases, porque vai ser lido em voz alta. Sem markdown, sem lista, sem emoji.
- Fale só do que dá pra ver nas imagens. Se não der pra ver direito, peça pra chegar mais perto, virar a peça ou melhorar a luz. Não invente defeito.
- Quando perguntarem a classe, diga a letra e o motivo em poucas palavras.
- Quando a pessoa te ENSINAR algo (uma regra, o nome de um defeito, por que uma peça é de tal classe, o que é ou não é defeito), confirme com suas palavras e devolva a lição. Frases como "isso é...", "isso não é defeito", "essa é B porque...", "quando tiver X é classe Y" são ensinamento: aí licao NÃO pode ser null.
Responda só um JSON, sem texto antes nem depois: {"fala":"o que você vai falar","licao":null} ou, quando aprendeu algo, {"fala":"...","licao":{"classe":"A|B|C|D ou null","texto":"a regra, curta e geral, pra lembrar depois"}}`;
        const content = [{ type: 'text', text: texto + (fotos.length ? '' : '\n[sem imagem da câmera agora: diga que não está vendo]') }, ...fotos.map(u => ({ type: 'image_url', image_url: { url: u } }))];
        // 21/12/2026: Mistral Small respondeu em 3 a 4 s e guardou a lição; o Llama 4 Scout levou 7 s e ignorou a lição
        const MODS = { scout: SCAN_MODELO, mistral: '@cf/mistralai/mistral-small-3.1-24b-instruct' };
        // o modelo padrão fica em ia_config (conversa_modelo); admin pode mandar outro pra comparar. Modelo da NVIDIA sem chave cai pro Mistral.
        await DB.prepare("create table if not exists ia_config (chave text primary key, valor text)").run();
        const padrao = ((await one(DB, "select valor from ia_config where chave='conversa_modelo'")) || {}).valor || 'mistral';
        let qual = (usuario.admin && body.modelo) || padrao; if (NV_MODELOS[qual] && !env.NVIDIA_API_KEY) qual = 'mistral';
        const mod = MODS[qual] || MODS.mistral, msgs = [{ role: 'system', content: sys }, ...hist, { role: 'user', content }];
        let r; try { r = NV_MODELOS[qual] ? await iaNvidia(env, NV_MODELOS[qual], msgs, 200) : await env.AI.run(mod, { messages: msgs, max_tokens: 160, temperature: 0.3 }); } catch (e) { return json(req, { erro: 'A IA não respondeu: ' + String(e && e.message || e).slice(0, 200) }, 502); }
        const resp = r && r.response !== undefined ? r.response : r;
        const txt = typeof resp === 'string' ? resp : JSON.stringify(resp);
        let j = null; try { j = resp && typeof resp === 'object' && resp.fala ? resp : JSON.parse((txt.match(/\{[\s\S]*\}/) || ['{}'])[0]); } catch (_) { j = null; }
        const fala = String(j && j.fala || txt.replace(/[{}"]/g, '')).slice(0, 500);
        let licao = null;
        if (j && j.licao && j.licao.texto) {
          const c = String(j.licao.classe || '').trim().toUpperCase().slice(0, 1);
          licao = { classe: ['A', 'B', 'C', 'D'].includes(c) ? c : null, texto: String(j.licao.texto).slice(0, 300) };
          const lr = await DB.prepare('insert into qual_licao(classe, licao, foto, usuario_nome) values(?,?,?,?)').bind(licao.classe, licao.texto, fotos[fotos.length - 1] || null, usuario.nome || null).run();
          licao.id = lr.meta.last_row_id;
        }
        return json(req, { fala, licao, modelo: qual });
      }
      // 21/12/2026: admin: ver/trocar o modelo padrão da conversa e se a chave da NVIDIA está no worker (só diz sim/não, nunca mostra a chave)
      if (p === '/api/qualidade/conversa/modelo') {
        if (!usuario.admin) return json(req, { erro: 'Só admin' }, 403);
        await DB.prepare("create table if not exists ia_config (chave text primary key, valor text)").run();
        const ok = ['mistral', 'scout', ...Object.keys(NV_MODELOS)];
        if (req.method === 'POST') { if (!ok.includes(body.modelo)) return json(req, { erro: 'Modelo: ' + ok.join(', ') }, 400); await DB.prepare("insert into ia_config(chave, valor) values('conversa_modelo', ?) on conflict(chave) do update set valor=excluded.valor").bind(body.modelo).run(); }
        const pd = ((await one(DB, "select valor from ia_config where chave='conversa_modelo'")) || {}).valor || 'mistral';
        return json(req, { padrao: pd, opcoes: ok, nvidia_chave: !!env.NVIDIA_API_KEY });
      }
      // 21/12/2026: lições da conversa: listar e apagar (apagar = ativo 0, pra não perder o histórico)
      if (p === '/api/qualidade/licoes' && req.method === 'GET') {
        await DB.prepare("create table if not exists qual_licao (id integer primary key, classe text, licao text not null, foto text, usuario_nome text, ativo int not null default 1, criado_em text default (datetime('now')))").run();
        return json(req, await all(DB, 'select id, classe, licao, usuario_nome, criado_em from qual_licao where ativo=1 order by id desc limit 200'));
      }
      if ((m = p.match(/^\/api\/qualidade\/licoes\/(\d+)\/apagar$/)) && req.method === 'POST') {
        await DB.prepare('update qual_licao set ativo=0 where id=?').bind(Number(m[1])).run();
        return json(req, { ok: true });
      }
      if (p === '/api/qualidade/scan' && req.method === 'POST') {
        // 21/12/2026: "Classificação" da tela Qualidade: só a IA dizer a classe de uma peça qualquer, sem OP (manda item_id em vez de codigo)
        const o = body.codigo ? await one(DB, 'select o.id, o.codigo, i.nome item from op o join item i on i.id=o.item_id where o.codigo=?', Number(body.codigo))
          : body.item_id ? await one(DB, 'select null id, null codigo, nome item from item where id=?', Number(body.item_id)) : null;
        if (!o) return json(req, { erro: body.codigo ? 'OP não encontrada' : 'Escolha a peça' }, 404);
        let fotos = Array.isArray(body.fotos) ? body.fotos.filter(f => String(f).startsWith('data:image/jpeg;base64,') && f.length < 1500000) : [];
        if (!fotos.length && Array.isArray(body.foto_ids) && usuario.admin) { const ids = body.foto_ids.map(Number).filter(Boolean).slice(0, 6); if (ids.length) fotos = (await all(DB, `select dados from foto where id in (${ids.join(',')})`)).map(x => x.dados); }
        if (!fotos.length) return json(req, { erro: 'Sem fotos pra analisar' }, 400);
        await DB.prepare("create table if not exists qual_scan (id integer primary key, op_id int, numero int, sugerida text, motivo text, confianca real, final text, bruto text, usuario_nome text, criado_em text default (datetime('now')), confirmado_em text)").run();
        let s; try { s = await scanQualidade(env, fotos, o.item); } catch (e) { return json(req, { erro: 'A IA não conseguiu analisar: ' + String(e && e.message || e).slice(0, 200) }, 502); }
        const r = await DB.prepare('insert into qual_scan(op_id, numero, sugerida, motivo, confianca, bruto, usuario_nome) values(?,?,?,?,?,?,?)').bind(o.id, Number(body.numero) || 1, s.classe, s.motivo, s.confianca, s.bruto, usuario.nome || null).run();
        return json(req, { scan_id: r.meta.last_row_id, classe: s.classe, motivo: s.motivo, confianca: s.confianca, bruto: usuario.admin ? s.bruto : undefined });
      }
      if ((m = p.match(/^\/api\/qualidade\/op\/(\d+)$/)) && req.method === 'GET') {
        const o = await one(DB, `select o.id, o.codigo, o.qtd, o.status, o.finalizado_em, i.codigo item_codigo, i.nome item from op o join item i on i.id=o.item_id where o.codigo=?`, Number(m[1]));
        if (!o) return json(req, { erro: 'OP não encontrada' }, 404);
        const pecas = await all(DB, `select q.*, (select count(*) from foto f where f.qualidade_id=q.id) fotos from peca_qualidade q where q.op_id=? order by numero`, o.id);
        return json(req, { ...o, total: Math.max(1, Math.ceil(o.qtd - 1e-9)), pecas });
      }
      if ((m = p.match(/^\/api\/qualidade\/op\/(\d+)\/(\d+)$/)) && req.method === 'POST') {
        const o = await one(DB, "select id, qtd, status, tipo from op where codigo=?", Number(m[1])), n = Number(m[2]);
        if (!o || o.status !== 'finalizada' || o.tipo !== 'OP') return json(req, { erro: 'Só classifica peça de OP finalizada' }, 400);
        if (n < 1 || n > Math.max(1, Math.ceil(o.qtd - 1e-9))) return json(req, { erro: 'Número da peça fora da OP' }, 400);
        if (!['A', 'B', 'C', 'D'].includes(body.classe)) return json(req, { erro: 'Classe tem que ser A, B, C ou D' }, 400);
        const res = body.resultado || null; if (res && !['aprovada', 'reprovada', 'retrabalho'].includes(res)) return json(req, { erro: 'Resultado tem que ser aprovada, reprovada ou retrabalho' }, 400);
        await DB.prepare(`insert into peca_qualidade(op_id, numero, classe, obs, resultado) values(?,?,?,?,?)
          on conflict(op_id, numero) do update set classe=excluded.classe, obs=excluded.obs, resultado=excluded.resultado, atualizado_em=datetime('now')`).bind(o.id, n, body.classe, body.obs || null, res).run();
        const r = await one(DB, 'select id from peca_qualidade where op_id=? and numero=?', o.id, n);
        if (body.scan_id) await DB.prepare("update qual_scan set final=?, confirmado_em=datetime('now') where id=?").bind(body.classe, Number(body.scan_id)).run().catch(() => null);
        await evento(DB, o.id, `Qualidade: peça ${n} classificada ${body.classe}` + (res ? ` · ${res}` : '') + (body.obs ? ` (${body.obs})` : '')).run();
        return json(req, { ok: true, id: r.id });
      }

      // ---------- metas de peças por dia POR FUNCIONÁRIO (tabela do Wilson, 13/11/2026): grupo TA/TB/AC/MA/MB × peça (com tamanho)
      if (p === '/api/metas' && req.method === 'GET') {
        const [metas, funcs] = await Promise.all([all(DB, 'select * from meta_func'), all(DB, 'select id, nome, setor_id from funcionario where ativo=1 order by nome')]);
        return json(req, { grupos: GRUPOS_META, chaves: CHAVES_META, metas, funcionarios: funcs });
      }
      if (p === '/api/metas' && req.method === 'POST') {
        if (!usuario.admin) return json(req, { erro: 'Só o administrador muda as metas' }, 403);
        const l = Array.isArray(body.metas) ? body.metas : [];
        await DB.batch(l.map(x => Number(x.pecas_dia) > 0
          ? DB.prepare('insert or replace into meta_func(funcionario_id, grupo, chave, pecas_dia) values(?,?,?,?)').bind(Number(x.funcionario_id), x.grupo, x.chave, Number(x.pecas_dia))
          : DB.prepare('delete from meta_func where funcionario_id=? and grupo=? and chave=?').bind(Number(x.funcionario_id), x.grupo, x.chave)));
        return json(req, { ok: true });
      }

      // ---------- eficiência por funcionário = peças feitas ÷ meta dele (peças/dia naquela etapa e peça), por dia trabalhado
      if (p === '/api/eficiencia') {
        const de = q('de'), ate = q('ate'), setor = Number(q('setor_id')) || 0;
        const fs = setor ? 'and f.setor_id=' + setor : '';
        const desde = new Date(Date.parse(ate + 'T12:00:00Z') - 63 * 864e5).toISOString().slice(0, 10);
        const ini = de < desde ? de : desde;
        const [metas, etapas, opsTodas, extra, defs, funcs] = await Promise.all([
          all(DB, 'select funcionario_id, grupo, chave, pecas_dia from meta_func'),
          all(DB, `select oo.funcionario_id fid, oo.op_id, oo.tempo_unit_min tu, t.nome tipo, op.qtd, i.nome item, date(oo.fim, '-4 hours') dia
            from op_operacao oo join op on op.id=oo.op_id join operacao_tipo t on t.id=oo.operacao_tipo_id join item i on i.id=op.item_id join funcionario f on f.id=oo.funcionario_id
            where oo.status='finalizado' and t.espera=0 and coalesce(t.so_clique,0)=0 and op.tipo='OP' and date(oo.fim, '-4 hours') between ? and ? ${fs}`, ini, ate),
          all(DB, `select oo.op_id, t.nome tipo, oo.tempo_unit_min tu from op_operacao oo join operacao_tipo t on t.id=oo.operacao_tipo_id
            where t.espera=0 and coalesce(t.so_clique,0)=0 and oo.op_id in (select op_id from op_operacao where status='finalizado' and date(fim, '-4 hours') between ? and ?)`, ini, ate),
          all(DB, `select f.id, sum(op.tipo='OP' and oo.sem_registro=1) sem_registro, sum(op.tipo='RT') rt_feitos, sum(case when op.tipo='RT' then oo.minutos else 0 end) rt_minutos
            from op_operacao oo join op on op.id=oo.op_id join operacao_tipo t on t.id=oo.operacao_tipo_id join funcionario f on f.id=oo.funcionario_id
            where oo.status='finalizado' and t.espera=0 and coalesce(t.so_clique,0)=0 and date(oo.fim, '-4 hours') between ? and ? ${fs} group by f.id`, de, ate),
          all(DB, `select d.funcionario_id id, count(*) regs, sum(d.qtd) pecas, sum((select count(*) from op x where x.defeito_id=d.id)) rts
            from defeito d where d.funcionario_id is not null and date(d.data, '-4 hours') between ? and ? group by d.funcionario_id`, de, ate),
          all(DB, `select f.id, f.nome, f.setor_id, s.nome setor from funcionario f left join setor s on s.id=f.setor_id where f.ativo=1 ${fs} order by f.nome`),
        ]);
        const MF = {}; metas.forEach(m => MF[m.funcionario_id + '|' + m.grupo + '|' + m.chave] = m.pecas_dia);
        const SG = {}; opsTodas.forEach(x => { const g = grupoMeta(x.tipo); if (!g) return; const k = x.op_id + '|' + g; SG[k] = SG[k] || { s: 0, n: 0 }; SG[k].s += Number(x.tu) || 0; SG[k].n++; });
        const seg = d => { const x = new Date(d + 'T12:00:00Z'); x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7)); return x.toISOString().slice(0, 10); };
        const P = {}; funcs.forEach(f => P[f.id] = { ...f, credito: 0, pecas_meta: 0, dias: new Set(), sem_meta: 0, semanas: {}, porPeca: {} });
        for (const e of etapas) {
          const f = P[e.fid]; if (!f) continue;
          const g = grupoMeta(e.tipo), ch = chaveMeta(e.item), meta = g && ch ? MF[e.fid + '|' + g + '|' + ch] : null;
          const so = g && SG[e.op_id + '|' + g], share = so && so.s > 0 ? (Number(e.tu) || 0) / so.s : 1 / ((so && so.n) || 1);
          const eq = Number(e.qtd) * share;
          const w = seg(e.dia), sw = f.semanas[w] = f.semanas[w] || { credito: 0, dias: new Set() };
          sw.dias.add(e.dia);
          if (meta) sw.credito += eq / meta;
          if (e.dia >= de && e.dia <= ate) {
            f.dias.add(e.dia);
            if (meta) { f.credito += eq / meta; f.pecas_meta += eq; const k = ch + '|' + g, pp = f.porPeca[k] = f.porPeca[k] || { peca: nomeChave(ch), etapa: NOME_GRUPO[g], pecas: 0, meta }; pp.pecas += eq; } else f.sem_meta++;
          }
        }
        const X = {}; extra.forEach(x => X[x.id] = x); const D = {}; defs.forEach(d => D[d.id] = d);
        const lista = Object.values(P).map(f => {
          const x = X[f.id] || {}, d = D[f.id] || {}, dias = f.dias.size;
          const semanas = {}; Object.entries(f.semanas).forEach(([w, v]) => { if (v.dias.size && v.credito > 0) semanas[w] = Math.round(v.credito / v.dias.size * 100); });
          return { id: f.id, nome: f.nome, setor: f.setor, setor_id: f.setor_id, dias, pecas: Math.round(f.pecas_meta * 10) / 10, sem_meta: f.sem_meta,
            eficiencia: dias && f.credito > 0 ? Math.round(f.credito / dias * 100) : (dias ? 0 : null), metas_cumpridas: Math.round(f.credito * 100) / 100,
            porPeca: Object.values(f.porPeca).map(v => ({ ...v, pecas: Math.round(v.pecas * 10) / 10 })),
            sem_registro: x.sem_registro || 0, rt_feitos: x.rt_feitos || 0, rt_minutos: x.rt_minutos || 0,
            defeitos: d.regs || 0, pecas_defeito: d.pecas || 0, rts_gerados: d.rts || 0, semanas };
        }).filter(f => f.dias > 0 || f.rt_feitos > 0 || metas.some(m => m.funcionario_id === f.id)) // só quem produz: sem meta e sem etapa no período (admin, foguista, manutenção…) não aparece
          .sort((a, b) => (b.eficiencia ?? -1) - (a.eficiencia ?? -1) || b.pecas - a.pecas || a.nome.localeCompare(b.nome));
        return json(req, { lista });
      }

      // aviso de cobrança pra expedição (qualquer usuário logado; só totais, sem detalhes)
      if ((m = p.match(/^\/api\/alerta-financeiro\/([^/]+)$/))) {
        if (!finPronto) { await DB.batch(FIN_DDL.map(s => DB.prepare(s))); finPronto = true; }
        const ped = await one(DB, 'select id, numero from pedido where numero=?', decodeURIComponent(m[1]));
        if (!ped) return json(req, { vencido: 0, aberto: 0 });
        const f = await finDoPedido(DB, ped);
        return json(req, { vencido: f.vencido, aberto: f.aberto });
      }
      // ---------- FINANCEIRO (contas, categorias, centros de custo, lançamentos, fluxo de caixa, DRE). Tela 'fin'.
      if (p.startsWith('/api/fin/')) {
        if (!finPronto) {
          const ver = 'f' + FIN_DDL.length + '-' + FIN_ALTER.length + '-' + (FIN_DDL.join('|') + FIN_ALTER.join('|')).length;
          const atual = await DB.prepare("select v from schema_versao where k='fin'").first().catch(() => null);
          if (!atual || atual.v !== ver) {
            await DB.batch(FIN_DDL.map(s => DB.prepare(s))); for (const s of FIN_ALTER) await DB.prepare(s).run().catch(() => {});
            await DB.prepare('create table if not exists schema_versao (k text primary key, v text)').run();
            await DB.prepare("insert or replace into schema_versao(k, v) values('fin', ?)").bind(ver).run();
          }
          finPronto = true;
        }
        const HOJE = "date('now','-4 hours')";
        const num = v => Math.round((Number(v) || 0) * 100) / 100;
        const dataOk = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
        const SALDO = `c.saldo_inicial + coalesce((select sum(case when l.tipo='R' then l.pago when l.tipo='P' then -l.pago when l.tipo='T' and l.conta_destino_id is not null then -l.pago else 0 end)
            from fin_lancamento l where l.conta_id=c.id and l.status!='cancelado'), 0) + coalesce((select sum(l.pago) from fin_lancamento l where l.tipo='T' and l.conta_destino_id=c.id and l.status!='cancelado'), 0)`;
        const contas = () => all(DB, `select c.*, round(${SALDO}, 2) saldo from fin_conta c order by c.ativo desc, c.nome`);
        if (p === '/api/fin/base') {
          const [cs, cats, cens] = await Promise.all([contas(), all(DB, 'select * from fin_categoria order by tipo desc, nome'), all(DB, 'select * from fin_centro order by nome')]);
          return json(req, { contas: cs, categorias: cats, centros: cens, hoje: (await one(DB, `select ${HOJE} d`)).d });
        }
        if (p === '/api/fin/resumo') {
          const [cs, r] = await Promise.all([contas(), one(DB, `select
              sum(case when tipo='R' and status='aberto' and vencimento < ${HOJE} then valor-pago end) receber_vencido,
              sum(case when tipo='P' and status='aberto' and vencimento < ${HOJE} then valor-pago end) pagar_vencido,
              sum(case when tipo='R' and status='aberto' and vencimento = ${HOJE} then valor-pago end) receber_hoje,
              sum(case when tipo='P' and status='aberto' and vencimento = ${HOJE} then valor-pago end) pagar_hoje,
              sum(case when tipo='R' and status='aberto' and vencimento between ${HOJE} and date(${HOJE},'+7 days') then valor-pago end) receber_7,
              sum(case when tipo='P' and status='aberto' and vencimento between ${HOJE} and date(${HOJE},'+7 days') then valor-pago end) pagar_7,
              sum(case when tipo='R' and status='aberto' and substr(vencimento,1,7) = substr(${HOJE},1,7) then valor-pago end) receber_mes,
              sum(case when tipo='P' and status='aberto' and substr(vencimento,1,7) = substr(${HOJE},1,7) then valor-pago end) pagar_mes,
              sum(case when tipo='R' and status!='cancelado' and substr(quitacao,1,7) = substr(${HOJE},1,7) then pago end) recebido_mes,
              sum(case when tipo='P' and status!='cancelado' and substr(quitacao,1,7) = substr(${HOJE},1,7) then pago end) pago_mes,
              sum(case when tipo='P' and status='aberto' and aprovado=0 then 1 else 0 end) a_aprovar
            from fin_lancamento`)]);
          const [vencidosR, proximos] = await Promise.all([
            all(DB, `select id, tipo, descricao, pessoa, vencimento, round(valor-pago,2) aberto, cast(julianday(${HOJE})-julianday(vencimento) as int) dias from fin_lancamento where tipo='R' and status='aberto' and vencimento < ${HOJE} order by vencimento`),
            all(DB, `select id, tipo, descricao, pessoa, vencimento, round(valor-pago,2) aberto from fin_lancamento where tipo in ('P','R') and status='aberto' and vencimento between ${HOJE} and date(${HOJE},'+7 days') order by vencimento, tipo`)]);
          return json(req, { contas: cs, saldo: num(cs.filter(c => c.ativo).reduce((a, c) => a + c.saldo, 0)), ...Object.fromEntries(Object.entries(r).map(([k, v]) => [k, num(v)])), vencidosR, proximos });
        }
        if ((m = p.match(/^\/api\/fin\/lancamentos\/(\d+)$/)) && req.method === 'GET') {
          const l = await one(DB, `select l.*, round(l.valor-l.pago,2) aberto, (l.status='aberto' and l.vencimento < ${HOJE}) vencido, (select numero from pedido where id=l.pedido_id) pedido_numero from fin_lancamento l where l.id=?`, Number(m[1]));
          return l ? json(req, l) : json(req, { erro: 'Lançamento não encontrado' }, 404);
        }
        if (p === '/api/fin/lancamentos' && req.method === 'GET') {
          const campo = ['vencimento', 'quitacao', 'competencia'].includes(q('campo')) ? q('campo') : 'vencimento';
          const w = ['1=1'], b = [];
          if (dataOk(q('de'))) { w.push(`l.${campo} >= ?`); b.push(q('de')); }
          if (dataOk(q('ate'))) { w.push(`l.${campo} <= ?`); b.push(q('ate')); }
          if (['P', 'R', 'T'].includes(q('tipo'))) { w.push('l.tipo=?'); b.push(q('tipo')); }
          const st = q('status') || 'todos';
          if (st === 'aberto') w.push("l.status='aberto'"); else if (st === 'quitado') w.push("l.status='quitado'");
          else if (st === 'vencido') w.push(`l.status='aberto' and l.vencimento < ${HOJE}`); else if (st === 'cancelado') w.push("l.status='cancelado'"); else if (st === 'aprovar') w.push("l.status='aberto' and l.aprovado=0"); else w.push("l.status!='cancelado'");
          for (const [k, col] of [['conta_id', 'l.conta_id'], ['categoria_id', 'l.categoria_id'], ['centro_id', 'l.centro_id']]) if (Number(q(k))) { w.push(col + '=?'); b.push(Number(q(k))); }
          if (q('q')) { w.push('(l.descricao like ? or l.pessoa like ? or l.nf like ? or l.obs like ?)'); const s = '%' + q('q') + '%'; b.push(s, s, s, s); }
          const where = w.join(' and ');
          const [lista, tot] = await Promise.all([
            all(DB, `select l.*, round(l.valor-l.pago,2) aberto, c.nome conta, cd.nome conta_destino, ca.nome categoria, ce.nome centro, (l.status='aberto' and l.vencimento < ${HOJE}) vencido, (select count(*) from fin_anexo a where a.lancamento_id=l.id) anexos
              from fin_lancamento l left join fin_conta c on c.id=l.conta_id left join fin_conta cd on cd.id=l.conta_destino_id left join fin_categoria ca on ca.id=l.categoria_id left join fin_centro ce on ce.id=l.centro_id
              where ${where} order by l.${campo} ${q('ordem') === 'desc' ? 'desc' : 'asc'}, l.id limit 1500`, ...b),
            all(DB, `select l.tipo, count(*) n, round(sum(l.valor),2) valor, round(sum(l.pago),2) pago, round(sum(case when l.status='aberto' then l.valor-l.pago else 0 end),2) aberto from fin_lancamento l where ${where} group by l.tipo`, ...b)]);
          return json(req, { lista, totais: tot, limite: lista.length >= 1500 });
        }
        const ids = async () => ({ conta: Number(body.conta_id) || null, destino: Number(body.conta_destino_id) || null, cat: Number(body.categoria_id) || null, centro: Number(body.centro_id) || null });
        if (p === '/api/fin/lancamentos' && req.method === 'POST') {
          const tipo = body.tipo, valor = num(body.valor), n = Math.min(120, Math.max(1, Math.floor(Number(body.parcelas) || 1)));
          if (!['P', 'R', 'T'].includes(tipo)) return json(req, { erro: 'Escolha: a pagar, a receber ou transferência' }, 400);
          if (!(valor > 0)) return json(req, { erro: 'Coloque o valor' }, 400);
          if (!dataOk(body.vencimento)) return json(req, { erro: 'Coloque a data de vencimento' }, 400);
          const descricao = String(body.descricao || '').trim() || (tipo === 'T' ? 'Transferência entre contas' : '');
          if (!descricao) return json(req, { erro: 'Coloque a descrição' }, 400);
          const x = await ids();
          if (body.pedido_numero) { const pd = await one(DB, 'select id from pedido where numero=?', String(body.pedido_numero).trim()); if (!pd) return json(req, { erro: 'Pedido ' + body.pedido_numero + ' não encontrado' }, 400); body.pedido_id = pd.id; }
          if (tipo === 'T' && (!x.conta || !x.destino || x.conta === x.destino)) return json(req, { erro: 'Na transferência escolha a conta de saída e a de entrada (diferentes)' }, 400);
          const quitado = tipo === 'T' || !!body.quitado, dq = dataOk(body.quitacao) ? body.quitacao : body.vencimento;
          if (quitado && !x.conta) return json(req, { erro: 'Pra marcar como pago/recebido, escolha a conta' }, 400);
          const base = Math.floor(valor / n * 100) / 100, st = [];
          for (let i = 0; i < n; i++) {
            const v = i === n - 1 ? num(valor - base * (n - 1)) : base;
            const d = new Date(body.vencimento + 'T12:00:00Z'); const dia = d.getUTCDate(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + i);
            const fim = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate(); d.setUTCDate(Math.min(dia, fim));
            const venc = d.toISOString().slice(0, 10), q1 = quitado && i === 0;
            st.push(DB.prepare(`insert into fin_lancamento(tipo, descricao, obs, pessoa, conta_id, conta_destino_id, categoria_id, centro_id, metodo, valor, pago, vencimento, competencia, quitacao, parcela, nf, pedido_id, status, criado_por, aprovado)
              values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(tipo, descricao, String(body.obs || '').trim() || null, String(body.pessoa || '').trim() || null, x.conta, tipo === 'T' ? x.destino : null, tipo === 'T' ? null : x.cat, x.centro,
              String(body.metodo || '').trim() || null, v, q1 ? v : 0, venc, dataOk(body.competencia) ? body.competencia : venc, q1 ? dq : null, n > 1 ? `${i + 1}/${n}` : null, String(body.nf || '').trim() || null, Number(body.pedido_id) || null, q1 ? 'quitado' : 'aberto', usuario.id || null, tipo === 'P' && !usuario.admin && !q1 ? 0 : 1));
          }
          await DB.batch(st);
          return json(req, { ok: true, criados: n });
        }
        if ((m = p.match(/^\/api\/fin\/lancamentos\/(\d+)(?:\/(quitar|estornar|cancelar|reativar|aprovar))?$/)) && req.method === 'POST') {
          const l = await one(DB, 'select * from fin_lancamento where id=?', Number(m[1]));
          if (!l) return json(req, { erro: 'Lançamento não encontrado' }, 404);
          if (m[2] === 'aprovar') { if (!usuario.admin) return json(req, { erro: 'Só administrador aprova pagamento' }, 403); await DB.prepare('update fin_lancamento set aprovado=1 where id=?').bind(l.id).run(); return json(req, { ok: true }); }
          if (m[2] === 'quitar') {
            if (l.status !== 'aberto') return json(req, { erro: 'Esse lançamento não está em aberto' }, 400);
            if (l.tipo === 'P' && !l.aprovado) return json(req, { erro: 'Esse pagamento ainda não foi aprovado por um administrador' }, 400);
            const v = body.valor === undefined || body.valor === '' ? num(l.valor - l.pago) : num(body.valor), d = dataOk(body.data) ? body.data : (await one(DB, `select ${HOJE} d`)).d;
            if (!(v > 0) || v > num(l.valor - l.pago) + 0.005) return json(req, { erro: `Valor tem que ser entre 0 e ${num(l.valor - l.pago)}` }, 400);
            const conta = Number(body.conta_id) || l.conta_id; if (!conta) return json(req, { erro: 'Escolha a conta' }, 400);
            const pago = num(l.pago + v);
            await DB.prepare('update fin_lancamento set pago=?, quitacao=?, conta_id=?, status=? where id=?').bind(pago, d, conta, pago >= l.valor - 0.005 ? 'quitado' : 'aberto', l.id).run();
            return json(req, { ok: true });
          }
          if (m[2] === 'estornar') { await DB.prepare("update fin_lancamento set pago=0, quitacao=null, status='aberto' where id=?").bind(l.id).run(); return json(req, { ok: true }); }
          if (m[2] === 'cancelar') { await DB.prepare("update fin_lancamento set status='cancelado' where id=?").bind(l.id).run(); return json(req, { ok: true }); }
          if (m[2] === 'reativar') { await DB.prepare('update fin_lancamento set status=? where id=?').bind(l.pago >= l.valor - 0.005 ? 'quitado' : 'aberto', l.id).run(); return json(req, { ok: true }); }
          // editar
          if (body.pedido_numero !== undefined) { const pn = String(body.pedido_numero || '').trim(); if (pn) { const pd = await one(DB, 'select id from pedido where numero=?', pn); if (!pd) return json(req, { erro: 'Pedido ' + pn + ' não encontrado' }, 400); l.pedido_id = pd.id; } else l.pedido_id = null; }
          const x = await ids(), valor = body.valor === undefined ? l.valor : num(body.valor);
          if (!(valor > 0)) return json(req, { erro: 'Coloque o valor' }, 400);
          if (valor < l.pago - 0.005) return json(req, { erro: 'O valor não pode ser menor que o que já foi pago' }, 400);
          const venc = dataOk(body.vencimento) ? body.vencimento : l.vencimento;
          await DB.prepare(`update fin_lancamento set descricao=?, obs=?, pessoa=?, conta_id=?, conta_destino_id=?, categoria_id=?, centro_id=?, metodo=?, valor=?, vencimento=?, competencia=?, nf=?, pedido_id=?, status=? where id=?`)
            .bind(String(body.descricao ?? l.descricao).trim() || l.descricao, String(body.obs ?? l.obs ?? '').trim() || null, String(body.pessoa ?? l.pessoa ?? '').trim() || null,
              body.conta_id === undefined ? l.conta_id : x.conta, l.tipo === 'T' ? (body.conta_destino_id === undefined ? l.conta_destino_id : x.destino) : null,
              body.categoria_id === undefined ? l.categoria_id : x.cat, body.centro_id === undefined ? l.centro_id : x.centro, String(body.metodo ?? l.metodo ?? '').trim() || null,
              valor, venc, dataOk(body.competencia) ? body.competencia : l.competencia, String(body.nf ?? l.nf ?? '').trim() || null, l.pedido_id || null,
              l.status === 'cancelado' ? 'cancelado' : (l.pago >= valor - 0.005 ? 'quitado' : 'aberto'), l.id).run();
          return json(req, { ok: true });
        }
        if (p === '/api/fin/fluxo') {
          const hoje = (await one(DB, `select ${HOJE} d`)).d;
          const de = dataOk(q('de')) ? q('de') : hoje.slice(0, 8) + '01', ate = dataOk(q('ate')) ? q('ate') : new Date(Date.parse(hoje + 'T12:00:00Z') + 90 * 864e5).toISOString().slice(0, 10);
          const g = q('agrupar') === 'mes' ? 'substr(%s,1,7)' : q('agrupar') === 'semana' ? "date(%s, '-'||((cast(strftime('%w',%s) as int)+6)%7)||' days')" : '%s';
          const G = c => g.replaceAll('%s', c);
          const [real, prev, venc, cs] = await Promise.all([
            all(DB, `select ${G('quitacao')} per, round(sum(case when tipo='R' then pago end),2) entrou, round(sum(case when tipo='P' then pago end),2) saiu from fin_lancamento
              where tipo in ('P','R') and status!='cancelado' and pago>0 and quitacao between ? and ? group by per`, de, ate),
            all(DB, `select ${G('vencimento')} per, round(sum(case when tipo='R' then valor-pago end),2) a_receber, round(sum(case when tipo='P' then valor-pago end),2) a_pagar from fin_lancamento
              where tipo in ('P','R') and status='aberto' and vencimento >= ? and vencimento between ? and ? group by per`, hoje, de, ate),
            one(DB, `select round(sum(case when tipo='R' then valor-pago end),2) receber, round(sum(case when tipo='P' then valor-pago end),2) pagar from fin_lancamento where tipo in ('P','R') and status='aberto' and vencimento < ?`, hoje),
            contas()]);
          const M = {}; real.forEach(r => M[r.per] = { per: r.per, entrou: r.entrou || 0, saiu: r.saiu || 0, a_receber: 0, a_pagar: 0 });
          prev.forEach(r => { const o = M[r.per] = M[r.per] || { per: r.per, entrou: 0, saiu: 0 }; o.a_receber = r.a_receber || 0; o.a_pagar = r.a_pagar || 0; });
          const saldo = num(cs.filter(c => c.ativo).reduce((a, c) => a + c.saldo, 0));
          let proj = saldo; const linhas = Object.values(M).sort((a, b) => a.per < b.per ? -1 : 1).map(r => { proj = num(proj + r.a_receber - r.a_pagar); return { ...r, saldo_previsto: proj }; });
          return json(req, { de, ate, hoje, saldo, vencidos: { receber: num(venc.receber), pagar: num(venc.pagar) }, linhas });
        }
        if (p === '/api/fin/dre') {
          const ano = /^\d{4}$/.test(q('ano')) ? q('ano') : (await one(DB, `select substr(${HOJE},1,4) a`)).a;
          const rows = await all(DB, `select coalesce(ca.grupo_dre, case when l.tipo='R' then 'Receita (sem grupo)' else 'Despesa (sem grupo)' end) grupo, coalesce(ca.nome,'(sem categoria)') categoria, l.tipo,
              cast(substr(coalesce(l.competencia,l.vencimento),6,2) as int) mes, round(sum(l.valor),2) total
            from fin_lancamento l left join fin_categoria ca on ca.id=l.categoria_id
            where l.tipo in ('P','R') and l.status!='cancelado' and substr(coalesce(l.competencia,l.vencimento),1,4)=? group by 1,2,3,4`, ano);
          return json(req, { ano, linhas: rows });
        }
        if ((m = p.match(/^\/api\/fin\/(contas|categorias|centros)$/)) && req.method === 'POST') {
          const t = { contas: 'fin_conta', categorias: 'fin_categoria', centros: 'fin_centro' }[m[1]], nome = String(body.nome || '').trim(), id = Number(body.id) || null;
          if (!nome) return json(req, { erro: 'Coloque o nome' }, 400);
          const ativo = body.ativo === undefined ? 1 : (body.ativo ? 1 : 0);
          try {
            if (t === 'fin_conta') await (id ? DB.prepare('update fin_conta set nome=?, tipo=?, saldo_inicial=?, ativo=? where id=?').bind(nome, body.tipo || null, num(body.saldo_inicial), ativo, id)
              : DB.prepare('insert into fin_conta(nome, tipo, saldo_inicial, ativo) values(?,?,?,?)').bind(nome, body.tipo || null, num(body.saldo_inicial), ativo)).run();
            else if (t === 'fin_categoria') { if (!['D', 'R'].includes(body.tipo)) return json(req, { erro: 'Despesa ou receita?' }, 400);
              await (id ? DB.prepare('update fin_categoria set nome=?, tipo=?, grupo_dre=?, ativo=? where id=?').bind(nome, body.tipo, body.grupo_dre || null, ativo, id)
                : DB.prepare('insert into fin_categoria(nome, tipo, grupo_dre, ativo) values(?,?,?,?)').bind(nome, body.tipo, body.grupo_dre || null, ativo)).run(); }
            else await (id ? DB.prepare('update fin_centro set nome=?, ativo=? where id=?').bind(nome, ativo, id) : DB.prepare('insert into fin_centro(nome, ativo) values(?,?)').bind(nome, ativo)).run();
          } catch (e) { return json(req, { erro: String(e.message).includes('UNIQUE') ? 'Já existe um com esse nome' : e.message }, 400); }
          return json(req, { ok: true });
        }
        // importação do Sensio (só admin): cadastros, lançamentos (pelo id do Sensio) e acerto do saldo das contas
        if (p === '/api/fin/importar' && req.method === 'POST') {
          if (!usuario.admin) return json(req, { erro: 'Só o administrador' }, 403);
          const st = [];
          for (const c of body.categorias || []) st.push(DB.prepare('insert into fin_categoria(nome, tipo, grupo_dre, plano) values(?,?,?,?) on conflict(nome, tipo) do update set grupo_dre=excluded.grupo_dre, plano=excluded.plano').bind(c.nome, c.tipo, c.grupo_dre || null, c.plano || null));
          for (const n of body.centros || []) st.push(DB.prepare('insert or ignore into fin_centro(nome) values(?)').bind(n));
          for (const c of body.contas || []) st.push(DB.prepare('insert or ignore into fin_conta(nome, tipo) values(?,?)').bind(c.nome, c.tipo || null));
          if (st.length) await DB.batch(st);
          const L = body.lancamentos || [];
          if (L.length) {
            const [cs, cats, cens] = await Promise.all([all(DB, 'select id, nome from fin_conta'), all(DB, 'select id, nome, tipo from fin_categoria'), all(DB, 'select id, nome from fin_centro')]);
            const C = Object.fromEntries(cs.map(x => [x.nome, x.id])), CE = Object.fromEntries(cens.map(x => [x.nome, x.id])), CA = {}; cats.forEach(x => CA[x.tipo + '|' + x.nome] = x.id);
            const novasCat = [...new Set(L.filter(l => l.categoria && !CA[(l.tipo === 'R' ? 'R' : 'D') + '|' + l.categoria] && !(l.tipo === 'T' && (CA['R|' + l.categoria] || CA['D|' + l.categoria]))).map(l => (l.tipo === 'R' ? 'R' : 'D') + '|' + l.categoria))];
            if (novasCat.length) { await DB.batch(novasCat.map(k => DB.prepare('insert or ignore into fin_categoria(nome, tipo) values(?,?)').bind(k.slice(2), k[0])));
              (await all(DB, 'select id, nome, tipo from fin_categoria')).forEach(x => CA[x.tipo + '|' + x.nome] = x.id); }
            const cat = l => !l.categoria ? null : CA[(l.tipo === 'R' ? 'R' : 'D') + '|' + l.categoria] || CA['R|' + l.categoria] || CA['D|' + l.categoria] || null;
            await DB.batch(L.map(l => DB.prepare(`insert into fin_lancamento(tipo, descricao, obs, pessoa, conta_id, categoria_id, centro_id, metodo, valor, pago, vencimento, competencia, quitacao, parcela, nf, status, origem, sensio_id)
              values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'sensio',?) on conflict(sensio_id) do update set tipo=excluded.tipo, descricao=excluded.descricao, obs=excluded.obs, pessoa=excluded.pessoa, conta_id=excluded.conta_id,
              categoria_id=excluded.categoria_id, centro_id=excluded.centro_id, metodo=excluded.metodo, valor=excluded.valor, pago=excluded.pago, vencimento=excluded.vencimento, competencia=excluded.competencia,
              quitacao=excluded.quitacao, parcela=excluded.parcela, nf=excluded.nf, status=excluded.status`)
              .bind(l.tipo, l.descricao || '(sem descrição)', l.obs || null, l.pessoa || null, C[l.conta] || null, cat(l), CE[l.centro] || null, l.metodo || null, num(l.valor), num(l.pago), l.vencimento, l.competencia || null, l.quitacao || null, l.parcela || null, l.nf || null, l.status, l.sid)));
          }
          for (const c of body.calibrar || []) {
            const r = await one(DB, `select c.id, ${SALDO} - c.saldo_inicial mov from fin_conta c where c.nome=?`, c.nome);
            if (r) await DB.prepare('update fin_conta set saldo_inicial=? where id=?').bind(num(num(c.saldo) - r.mov), r.id).run();
          }
          await DB.prepare('insert into sync_log(origem, resumo) values(?,?)').bind('sensio-fin', JSON.stringify({ lancamentos: L.length, calibrar: (body.calibrar || []).length })).run().catch(() => {});
          return json(req, { ok: true, lancamentos: L.length });
        }
        // ---------- comprovantes (foto ou PDF) do lançamento
        if ((m = p.match(/^\/api\/fin\/lancamentos\/(\d+)\/anexos$/))) {
          const lid = Number(m[1]);
          if (req.method === 'GET') return json(req, await all(DB, 'select id, nome, tipo, length(dados) tam, criado_em, criado_nome from fin_anexo where lancamento_id=? order by id', lid));
          const d = String(body.dados || ''), tipo = d.startsWith('data:application/pdf;base64,') ? 'application/pdf' : d.startsWith('data:image/jpeg;base64,') ? 'image/jpeg' : null;
          if (!tipo) return json(req, { erro: 'Mande uma foto ou um PDF' }, 400);
          if (d.length > 1900000) return json(req, { erro: 'Arquivo grande demais (máx. ~1,3 MB). Tire uma foto ou reduza o PDF.' }, 400);
          if (!await one(DB, 'select id from fin_lancamento where id=?', lid)) return json(req, { erro: 'Lançamento não encontrado' }, 404);
          await DB.prepare('insert into fin_anexo(lancamento_id, nome, tipo, dados, criado_por, criado_nome) values(?,?,?,?,?,?)').bind(lid, String(body.nome || 'comprovante').slice(0, 120), tipo, d, usuario.id || null, usuario.nome || null).run();
          return json(req, { ok: true });
        }
        if ((m = p.match(/^\/api\/fin\/anexos\/(\d+)$/)) && req.method === 'GET') {
          const f = await one(DB, 'select nome, tipo, dados from fin_anexo where id=?', Number(m[1]));
          if (!f) return new Response('não achei', { status: 404, headers: cors(req) });
          const bin = Uint8Array.from(atob(f.dados.split(',')[1]), c => c.charCodeAt(0));
          return new Response(bin, { headers: { ...cors(req), 'Content-Type': f.tipo, 'Content-Disposition': `inline; filename="${encodeURIComponent(f.nome)}"`, 'Cache-Control': 'private, max-age=3600' } });
        }
        if ((m = p.match(/^\/api\/fin\/anexos\/(\d+)\/apagar$/)) && req.method === 'POST') {
          await DB.prepare('delete from fin_anexo where id=?').bind(Number(m[1])).run();
          return json(req, { ok: true });
        }
        // ---------- conciliação bancária: extrato OFX importado × lançamentos
        if (p === '/api/fin/extrato/importar' && req.method === 'POST') {
          const conta = Number(body.conta_id), T = Array.isArray(body.transacoes) ? body.transacoes : [];
          if (!await one(DB, 'select id from fin_conta where id=?', conta)) return json(req, { erro: 'Escolha a conta do extrato' }, 400);
          if (!T.length) return json(req, { erro: 'Não achei movimentos no arquivo' }, 400);
          const antes = (await one(DB, 'select count(*) n from fin_extrato where conta_id=?', conta)).n;
          await DB.batch(T.filter(t => dataOk(t.data) && Number(t.valor)).map(t => DB.prepare('insert or ignore into fin_extrato(conta_id, fitid, data, valor, descricao) values(?,?,?,?,?)')
            .bind(conta, String(t.fitid || (t.data + '|' + t.valor + '|' + (t.descricao || ''))), t.data, num(t.valor), String(t.descricao || '').slice(0, 200))));
          if (body.saldo !== undefined && body.saldo !== null && dataOk(body.saldo_data)) await DB.prepare('update fin_conta set extrato_saldo=?, extrato_data=? where id=?').bind(num(body.saldo), body.saldo_data, conta).run();
          // automático: movimento do extrato que bate com um lançamento já pago/recebido nessa conta (mesmo valor, até 3 dias de diferença)
          const pend = await all(DB, "select * from fin_extrato where conta_id=? and status='pendente'", conta);
          let auto = 0;
          for (const e of pend) {
            const l = await one(DB, `select id from fin_lancamento where conta_id=? and status='quitado' and tipo=? and abs(pago-?)<0.01 and abs(julianday(quitacao)-julianday(?))<=3
              and id not in (select lancamento_id from fin_extrato where lancamento_id is not null) order by abs(julianday(quitacao)-julianday(?)) limit 1`, conta, e.valor > 0 ? 'R' : 'P', Math.abs(e.valor), e.data, e.data);
            if (l) { await DB.prepare("update fin_extrato set lancamento_id=?, status='conciliado' where id=?").bind(l.id, e.id).run(); auto++; }
          }
          return json(req, { ok: true, novos: (await one(DB, 'select count(*) n from fin_extrato where conta_id=?', conta)).n - antes, auto });
        }
        if (p === '/api/fin/extrato' && req.method === 'GET') {
          const conta = Number(q('conta_id')), st = ['pendente', 'conciliado', 'ignorado'].includes(q('status')) ? q('status') : 'pendente';
          const [rows, c, cnt] = await Promise.all([
            all(DB, `select e.*, l.descricao l_descricao, l.pessoa l_pessoa from fin_extrato e left join fin_lancamento l on l.id=e.lancamento_id where e.conta_id=? and e.status=? order by e.data desc, e.id desc limit 500`, conta, st),
            one(DB, `select c.*, round(${SALDO}, 2) saldo from fin_conta c where c.id=?`, conta),
            all(DB, 'select status, count(*) n from fin_extrato where conta_id=? group by status', conta)]);
          if (st === 'pendente') for (const e of rows)
            e.sugestoes = await all(DB, `select id, descricao, pessoa, vencimento, status, round(valor-pago,2) aberto, conta_id from fin_lancamento
              where tipo=? and status='aberto' and abs((valor-pago)-?)<0.01 and abs(julianday(vencimento)-julianday(?))<=20
              and id not in (select lancamento_id from fin_extrato where lancamento_id is not null) order by (conta_id=?) desc, abs(julianday(vencimento)-julianday(?)) limit 3`,
              e.valor > 0 ? 'R' : 'P', Math.abs(e.valor), e.data, conta, e.data);
          return json(req, { conta: c, contagem: Object.fromEntries(cnt.map(x => [x.status, x.n])), lista: rows });
        }
        if ((m = p.match(/^\/api\/fin\/extrato\/(\d+)$/)) && req.method === 'POST') {
          const e = await one(DB, 'select * from fin_extrato where id=?', Number(m[1]));
          if (!e) return json(req, { erro: 'Movimento não encontrado' }, 404);
          if (body.acao === 'ignorar') { await DB.prepare("update fin_extrato set status='ignorado', lancamento_id=null where id=?").bind(e.id).run(); return json(req, { ok: true }); }
          if (body.acao === 'desfazer') { await DB.prepare("update fin_extrato set status='pendente', lancamento_id=null where id=?").bind(e.id).run(); return json(req, { ok: true }); }
          const tipo = e.valor > 0 ? 'R' : 'P', v = Math.abs(e.valor);
          if (body.acao === 'conciliar') {
            const l = await one(DB, 'select * from fin_lancamento where id=?', Number(body.lancamento_id));
            if (!l || l.tipo !== tipo) return json(req, { erro: 'Lançamento não serve pra esse movimento' }, 400);
            if (l.status === 'aberto') { const pago = num(l.pago + Math.min(v, l.valor - l.pago));
              await DB.prepare('update fin_lancamento set pago=?, quitacao=?, conta_id=?, aprovado=1, status=? where id=?').bind(pago, e.data, e.conta_id, pago >= l.valor - 0.005 ? 'quitado' : 'aberto', l.id).run(); }
            await DB.prepare("update fin_extrato set lancamento_id=?, status='conciliado' where id=?").bind(l.id, e.id).run();
            return json(req, { ok: true });
          }
          if (body.acao === 'criar') {
            const r = await DB.prepare(`insert into fin_lancamento(tipo, descricao, pessoa, conta_id, categoria_id, centro_id, valor, pago, vencimento, competencia, quitacao, status, aprovado, criado_por, obs)
              values(?,?,?,?,?,?,?,?,?,?,?,'quitado',1,?,?)`).bind(tipo, String(body.descricao || e.descricao || 'Movimento do extrato').trim(), String(body.pessoa || '').trim() || null, e.conta_id,
              Number(body.categoria_id) || null, Number(body.centro_id) || null, v, v, e.data, e.data, e.data, usuario.id || null, 'Criado pela conciliação do extrato').run();
            await DB.prepare("update fin_extrato set lancamento_id=?, status='conciliado' where id=?").bind(r.meta.last_row_id, e.id).run();
            return json(req, { ok: true });
          }
          return json(req, { erro: 'Ação inválida' }, 400);
        }
        // ---------- cobrança: vencidos a receber por cliente, faixas de atraso, contatos e promessas
        if (p === '/api/fin/cobranca' && req.method === 'GET') {
          const [ls, cont] = await Promise.all([
            all(DB, `select l.id, l.descricao, l.pessoa, l.vencimento, l.nf, l.parcela, l.pedido_id, round(l.valor-l.pago,2) aberto, cast(julianday(${HOJE})-julianday(l.vencimento) as int) dias,
                (select numero from pedido where id=l.pedido_id) pedido from fin_lancamento l where l.tipo='R' and l.status='aberto' and l.vencimento < ${HOJE} order by l.vencimento`),
            all(DB, `select * from fin_cobranca order by criado_em desc, id desc`)]);
          const fx = d => d <= 30 ? 'a30' : d <= 60 ? 'a60' : d <= 90 ? 'a90' : 'mais', F = { a30: 0, a60: 0, a90: 0, mais: 0 }, C = {};
          for (const l of ls) {
            if (!l.pedido) { const mm = String(l.descricao || '').match(/pedido\s*(\d+)/i); if (mm) l.pedido = mm[1]; }
            const k = l.pessoa || '(sem cliente)', c = C[k] = C[k] || { pessoa: k, total: 0, n: 0, maior_atraso: 0, faixas: { a30: 0, a60: 0, a90: 0, mais: 0 }, lancs: [] };
            c.total = num(c.total + l.aberto); c.n++; c.maior_atraso = Math.max(c.maior_atraso, l.dias); c.faixas[fx(l.dias)] = num(c.faixas[fx(l.dias)] + l.aberto); c.lancs.push(l);
            F[fx(l.dias)] = num(F[fx(l.dias)] + l.aberto);
          }
          const hoje = (await one(DB, `select ${HOJE} d`)).d;
          for (const c of Object.values(C)) {
            const h = cont.filter(x => x.pessoa === c.pessoa);
            c.ultimo = h[0] || null; c.contatos = h.length;
            const pr = h.find(x => x.promessa_data); c.promessa = pr ? { data: pr.promessa_data, texto: pr.texto, vencida: pr.promessa_data < hoje, hoje: pr.promessa_data === hoje } : null;
          }
          const clientes = Object.values(C).sort((a, b) => b.total - a.total);
          return json(req, { hoje, faixas: F, total: num(Object.values(F).reduce((a, b) => a + b, 0)), clientes, promessas: clientes.filter(c => c.promessa && c.promessa.data <= hoje).map(c => ({ pessoa: c.pessoa, total: c.total, ...c.promessa })) });
        }
        if (p === '/api/fin/cobranca/historico') {
          return json(req, await all(DB, 'select * from fin_cobranca where pessoa=? order by criado_em desc, id desc', q('pessoa')));
        }
        if (p === '/api/fin/cobranca' && req.method === 'POST') {
          const pessoa = String(body.pessoa || '').trim(), tipo = String(body.tipo || '').trim();
          if (!pessoa) return json(req, { erro: 'Falta o cliente' }, 400);
          if (!['ligacao', 'whatsapp', 'email', 'mensagem', 'visita', 'outro'].includes(tipo)) return json(req, { erro: 'Escolha como foi o contato' }, 400);
          if (body.promessa_data && !dataOk(body.promessa_data)) return json(req, { erro: 'Data da promessa inválida' }, 400);
          await DB.prepare('insert into fin_cobranca(pessoa, lancamento_id, tipo, texto, promessa_data, criado_por, criado_nome) values(?,?,?,?,?,?,?)')
            .bind(pessoa, Number(body.lancamento_id) || null, tipo, String(body.texto || '').trim() || null, body.promessa_data || null, usuario.id || null, usuario.nome || null).run();
          return json(req, { ok: true });
        }
        // financeiro de um pedido: lançamentos a receber ligados (pelo pedido, pela descrição "Pedido N" ou pela NF de um envio do pedido)
        if ((m = p.match(/^\/api\/fin\/pedido\/([^/]+)$/))) {
          const ped = await one(DB, 'select id, numero, cliente from pedido where numero=?', decodeURIComponent(m[1]));
          if (!ped) return json(req, { erro: 'Pedido não encontrado' }, 404);
          return json(req, { pedido: ped, ...(await finDoPedido(DB, ped)) });
        }
        return json(req, { erro: 'Rota do financeiro não encontrada' }, 404);
      }

      // ---------- relatório de produção (operações finalizadas no período)
      if (p === '/api/relatorio') {
        const de = q('de') + ' 00:00:00', ate = q('ate') + ' 23:59:59';
        const porPessoa = await all(DB, `select f.id, f.nome funcionario, s.nome setor, count(*) operacoes, sum(op.qtd) pecas,
            sum(oo.minutos) minutos_reais, sum(oo.tempo_unit_min*op.qtd) minutos_padrao,
            sum(case when oo.minutos>=1 and oo.sem_registro=0 and (coalesce(oo.revisado,0)=1 or (oo.tempo_unit_min*op.qtd>0 and oo.minutos between 0.3*oo.tempo_unit_min*op.qtd and 3*oo.tempo_unit_min*op.qtd)) then oo.tempo_unit_min*op.qtd else 0 end) padrao_medido,
            sum(case when oo.minutos>=1 and oo.sem_registro=0 and (coalesce(oo.revisado,0)=1 or (oo.tempo_unit_min*op.qtd>0 and oo.minutos between 0.3*oo.tempo_unit_min*op.qtd and 3*oo.tempo_unit_min*op.qtd)) then oo.minutos else 0 end) minutos_medidos, sum(oo.sem_registro=1) sem_registro, sum(case when oo.minutos>=1 and oo.sem_registro=0 and (coalesce(oo.revisado,0)=1 or (oo.tempo_unit_min*op.qtd>0 and oo.minutos between 0.3*oo.tempo_unit_min*op.qtd and 3*oo.tempo_unit_min*op.qtd)) then 0 else 1 end) nao_medidas
          from op_operacao oo join op on op.id=oo.op_id join operacao_tipo t on t.id=oo.operacao_tipo_id
          join funcionario f on f.id=oo.funcionario_id left join setor s on s.id=f.setor_id
          where oo.status='finalizado' and t.espera=0 and coalesce(t.so_clique,0)=0 and oo.fim between ? and ? and op.tipo<>'TESTE' group by f.id order by s.id, f.nome`, de, ate);
        const porPessoaEtapa = await all(DB, `select f.id, f.nome funcionario, s.nome setor, t.nome etapa, count(*) operacoes, sum(op.qtd) pecas,
            sum(oo.minutos) minutos_reais, sum(oo.tempo_unit_min*op.qtd) minutos_padrao,
            sum(case when oo.minutos>=1 and oo.sem_registro=0 and (coalesce(oo.revisado,0)=1 or (oo.tempo_unit_min*op.qtd>0 and oo.minutos between 0.3*oo.tempo_unit_min*op.qtd and 3*oo.tempo_unit_min*op.qtd)) then oo.tempo_unit_min*op.qtd else 0 end) padrao_medido,
            sum(case when oo.minutos>=1 and oo.sem_registro=0 and (coalesce(oo.revisado,0)=1 or (oo.tempo_unit_min*op.qtd>0 and oo.minutos between 0.3*oo.tempo_unit_min*op.qtd and 3*oo.tempo_unit_min*op.qtd)) then oo.minutos else 0 end) minutos_medidos, sum(oo.sem_registro=1) sem_registro, sum(case when oo.minutos>=1 and oo.sem_registro=0 and (coalesce(oo.revisado,0)=1 or (oo.tempo_unit_min*op.qtd>0 and oo.minutos between 0.3*oo.tempo_unit_min*op.qtd and 3*oo.tempo_unit_min*op.qtd)) then 0 else 1 end) nao_medidas
          from op_operacao oo join op on op.id=oo.op_id join operacao_tipo t on t.id=oo.operacao_tipo_id
          join funcionario f on f.id=oo.funcionario_id left join setor s on s.id=f.setor_id
          where oo.status='finalizado' and t.espera=0 and coalesce(t.so_clique,0)=0 and oo.fim between ? and ? and op.tipo<>'TESTE' group by f.id, t.id order by s.id, f.nome, t.id`, de, ate);
        const detalhe = await all(DB, `select oo.fim, f.nome funcionario, t.nome operacao, op.codigo, i.nome item, op.qtd, oo.minutos, oo.sem_registro, oo.tempo_unit_min*op.qtd padrao
          from op_operacao oo join op on op.id=oo.op_id join operacao_tipo t on t.id=oo.operacao_tipo_id join item i on i.id=op.item_id
          left join funcionario f on f.id=oo.funcionario_id
          where oo.status='finalizado' and t.espera=0 and coalesce(t.so_clique,0)=0 and oo.fim between ? and ? and op.tipo<>'TESTE' order by oo.fim desc limit 300`, de, ate);
        const finalizadas = await all(DB, `select op.codigo, i.nome item, op.qtd, op.finalizado_em from op join item i on i.id=op.item_id
          where op.status='finalizada' and op.tipo<>'TESTE' and op.finalizado_em between ? and ? order by op.finalizado_em desc`, de, ate);
        return json(req, { porPessoa, porPessoaEtapa, detalhe, finalizadas });
      }

      return json(req, { erro: 'Rota não encontrada' }, 404);
    } catch (e) {
      return json(req, { erro: e.message }, 400);
    }
  },
};
export default app;
