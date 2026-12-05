/**
 * Testes do importador (planner × base) — roda em Node.
 *   node scripts/import-test.mjs [caminho/do/planner.csv]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const I = require(path.join(here, '..', 'src', 'importador.js'));

const html = fs.readFileSync(path.join(here, '..', 'src', 'app.js'), 'utf8');
const bank = JSON.parse(html.match(/(?:const|let) OT_BANK = (\[.*?\]);\s*\n/s)[1]);

let failed = 0;
function assert(name, cond, extra) {
  if (cond) console.log('  OK ', name);
  else { console.error(' FAIL', name, extra ?? ''); failed++; }
}

console.log('— status (regra do planner) —');
const hoje = '2026-12-05';
assert('Concluído', I.statusFromPlanner('Concluído', '2026-01-01', hoje) === 'concluida');
assert('Concluído com prazo vencido continua concluída', I.statusFromPlanner('Concluído', '2025-01-01', hoje) === 'concluida');
assert('Em andamento vencido = atrasada', I.statusFromPlanner('Em andamento', '2026-09-10', hoje) === 'atrasada');
assert('Em andamento no prazo = não concluída', I.statusFromPlanner('Em andamento', '2026-12-10', hoje) === 'nao_concluida');
assert('Não iniciado no prazo = não concluída', I.statusFromPlanner('Não iniciado', '2026-12-31', hoje) === 'nao_concluida');
assert('Não iniciado vencido = atrasada', I.statusFromPlanner('Não iniciado', '2026-04-30', hoje) === 'atrasada');
assert('prazo hoje ainda não é atraso', I.statusFromPlanner('Em andamento', hoje, hoje) === 'nao_concluida');
assert('sem prazo = não concluída', I.statusFromPlanner('Em andamento', null, hoje) === 'nao_concluida');

console.log('— OT por número —');
for (const [t, n] of [['OT 1 EVENTOS AGUDOS', 1], ['OT4 CUIDADOS PALIATIVOS', 4], ['OT-9 CONDIÇÕES CRONICAS II', 9],
  ['OT- XI CONDIÇÕES CORNIVAS IV', 11], ['OT- 6 CUIDADOS PALIATIVOS II', 6], ['OT I — Macroprocesso dos Eventos Agudos', 1],
  ['OT XI Condições Crônicas 4', 11], ['OT X', 10], ['OT-8 CONDIÇÕES CRÔNICAS', 8]]) {
  assert(`${t} → ${n}`, I.otNumber(t) === n, I.otNumber(t));
}
assert('texto sem OT → null', I.otNumber('Vigilância') === null);

console.log('— datas —');
assert('dd/mm/aaaa', I.parseDateIso('10/09/2026') === '2026-09-10');
assert('com hora', I.parseDateIso('18/08/2026 16:55:17') === '2026-08-18');
assert('serial Excel', I.parseDateIso('46275') === '2026-09-10');
assert('inválida', I.parseDateIso('31/02/2026') === null);

console.log('— CSV com campo de várias linhas —');
const rows = I.parseCsv('a;b;c\r\n"x\ny";2;"z ""q"""\r\n\r\n3;4;5\r\n');
assert('3 linhas', rows.length === 3, rows.length);
assert('quebra dentro do campo', rows[1][0] === 'x\ny');
assert('aspas duplas', rows[1][2] === 'z "q"');

console.log('— texto importado é dado, não HTML —');
const sujo = '<img src=x onerror=alert(1)>\u0000oi\n  tudo';
assert('tira < > e caracteres de controle', I.cleanText(sujo) === 'img src=x onerror=alert(1) oi tudo', I.cleanText(sujo));
assert('limita o tamanho', I.cleanText('a'.repeat(5000)).length === 600);
const evil = I.toTable(I.parseCsv('nomeCNES;grupo;acao;progresso;prazo_conclusao\r\n"<b>UBS</b>";"OT 1 <script>";"<img src=x onerror=1>Capacitar";"Concluído";10/09/2026\r\n'));
const eplan = I.planPlanner(evil, { bank, ots: bank.map((e) => e.fullLabel), knownUbs: [], today: hoje });
const eJson = JSON.stringify(eplan);
assert('nenhum < ou > chega ao plano', !eJson.includes('<') && !eJson.includes('>'), eJson.slice(0, 200));

console.log('— UBS —');
const conhecidas = ['UBS ALTA LEITE', 'UBS LÁZARO BANDEIRA', 'Unidade Básica de Saúde Cohab'];
assert('mesma UBS com acento diferente', I.canonUbs('UBS LAZARO BANDEIRA', conhecidas) === 'UBS LÁZARO BANDEIRA');
assert('UBS por extenso', I.canonUbs('UNIDADE BASICA DE SAUDE COHAB', conhecidas) === 'Unidade Básica de Saúde Cohab');
assert('UBS nova mantém o nome', I.canonUbs('UBS Nova', conhecidas) === 'UBS Nova');

console.log('— XLSX (zip montado à mão, sem compressão) —');
function zipStore(files) {
  const parts = [], central = [];
  let offset = 0;
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc32 = (b) => { let c = 0xFFFFFFFF; for (const x of b) c = crcTable[(c ^ x) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  for (const [name, text] of Object.entries(files)) {
    const nb = Buffer.from(name), data = Buffer.from(text, 'utf8'), crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    parts.push(lh, nb, data);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(offset, 42);
    central.push(ch, nb);
    offset += 30 + nb.length + data.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8); eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, eocd]);
}
const ss = '<sst><si><t>grupo</t></si><si><t>acao</t></si><si><t>progresso</t></si><si><t>prazo_conclusao</t></si><si><t>OT 1 EVENTOS AGUDOS</t></si><si><t>Implantar sala de hidratação oral/venosa</t></si><si><t>Em andamento</t></si></sst>';
const sheet = '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row>' +
  '<row r="2"><c r="A2" t="s"><v>4</v></c><c r="B2" t="s"><v>5</v></c><c r="C2" t="s"><v>6</v></c><c r="D2"><v>46275</v></c></row></sheetData></worksheet>';
const xl = zipStore({ 'xl/sharedStrings.xml': ss, 'xl/worksheets/sheet1.xml': sheet });
const xrows = await I.readXlsx(xl);
assert('xlsx: 2 linhas', xrows.length === 2, JSON.stringify(xrows));
assert('xlsx: texto e acentos', xrows[1][1] === 'Implantar sala de hidratação oral/venosa');
const xt = I.toTable(xrows);
const xplan = I.planPlanner(xt, { bank, ots: bank.map((e) => e.fullLabel), knownUbs: [], today: hoje, defaultUbs: 'UBS Teste' });
assert('xlsx: data serial vira prazo vencido → atrasada', xplan.items[0] && xplan.items[0].status === 'atrasada' && xplan.items[0].prazo === '2026-09-10', JSON.stringify(xplan.items[0]));
assert('xlsx: casou com a ação-modelo', xplan.items[0] && xplan.items[0].matched === true);

const csvPath = process.argv[2] || 'C:/Users/Yuri/Downloads/planner_ciclo.csv';
if (fs.existsSync(csvPath)) {
  console.log('— planner real: ' + csvPath + ' —');
  const text = I.decodeBytes(fs.readFileSync(csvPath));
  assert('acentos decodificados', text.includes('LÁZARO') && !text.includes('\uFFFD'));
  const table = I.toTable(I.parseCsv(text));
  assert('cabeçalho achado', table.cols && table.cols.acao >= 0 && table.cols.ot >= 0 && table.cols.ubs >= 0 && table.cols.progresso >= 0 && table.cols.prazo >= 0, JSON.stringify(table.cols));
  assert('113 linhas', table.rows.length === 113, table.rows.length);
  const ots = bank.map((e) => e.fullLabel);
  const plan = I.planPlanner(table, { bank, ots, knownUbs: conhecidas, today: hoje });
  const u = plan.perUbs[0];
  console.log('   ', JSON.stringify(u));
  console.log('    duplicadas ignoradas:', plan.duplicates, '| fora da base:', plan.unmatched.length, '| eixos novos:', plan.newOts.join(', ') || '-');
  assert('uma UBS só, nome canônico', plan.perUbs.length === 1 && u.ubs === 'UBS LÁZARO BANDEIRA');
  assert('todas as linhas viraram item (ou duplicata)', plan.items.length + plan.duplicates === 113, plan.items.length + '+' + plan.duplicates);
  assert('Concluídas batem com o CSV (61, menos duplicatas ignoradas)', u.concluida <= 61 && u.concluida + plan.duplicates >= 61, u.concluida);
  assert('concluídas+atrasadas+não concl. = total', u.concluida + u.atrasada + u.nao_concluida === u.total);
  assert('nenhum "em andamento" vencido ficou como não concluída', plan.items.every((i) => !(i.status === 'nao_concluida' && i.prazo && i.prazo < hoje)));
  const casadas = plan.items.filter((i) => i.matched).length;
  console.log('    casadas com a base:', casadas, 'de', plan.items.length);
  for (const x of plan.unmatched.slice(0, 40)) console.log('     fora da base:', x.ot.slice(0, 8), '|', x.acao.slice(0, 90));
  assert('maioria casa com a base', casadas / plan.items.length > 0.7, casadas);

  console.log('— base a partir do mesmo formato —');
  const pb = I.planBase(table, { bank });
  assert('sem erro', !pb.error, pb.error);
  assert('12 eixos', pb.entries.length === 12, pb.entries.length);
  console.log('   ', pb.diff.map((d) => `${d.fullLabel.slice(0, 7)}:${d.before}→${d.after}(+${d.added}/-${d.removed})`).join('  '));
} else {
  console.log('(planner_ciclo.csv não encontrado — teste real pulado)');
}

if (failed) { console.error('\n' + failed + ' teste(s) falharam'); process.exit(1); }
console.log('\nTodos os testes passaram.');
