/**
 * Importador de tabelas — Painel UBS Planifica
 *
 * Funções puras (sem tela), usadas pelo index.html e testadas em Node
 * (scripts/import-test.mjs). Duas tabelas alimentam o painel:
 *
 *   LADO DIREITO (base)      → ações-modelo de cada OT (o que DEVERIA existir)
 *   LADO ESQUERDO (planner)  → realidade da UBS (o que foi inserido no Planner)
 *
 * Regra de status de cada ação da base, comparada com o planner:
 *   - não aparece no planner                       → Não inserida
 *   - progresso "Concluído"                        → Concluída
 *   - qualquer outro progresso e prazo já vencido  → Atrasada
 *   - qualquer outro progresso (em andamento,
 *     não iniciado…) dentro do prazo               → Não concluída
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.Importador = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------- texto ----------
  function normText(s) {
    return String(s == null ? '' : s)
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  /**
   * Texto vindo de planilha é dado, nunca HTML: tira caracteres de controle e < >,
   * junta quebras de linha e limita o tamanho. (A tela ainda escapa tudo na saída.)
   */
  function cleanText(v, max) {
    return String(v == null ? '' : v)
      .replace(/[\u0000-\u001f\u007f<>]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, max || 600);
  }

  /** Lê bytes de um arquivo de texto: UTF-8 se for válido, senão Windows-1252 (Excel BR). */
  function decodeBytes(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(u8).replace(/^﻿/, '');
    } catch (e) {
      return new TextDecoder('windows-1252').decode(u8);
    }
  }

  // ---------- CSV ----------
  function detectDelimiter(text) {
    const counts = { ';': 0, ',': 0, '\t': 0 };
    let inQ = false;
    const sample = text.slice(0, 8000);
    for (let i = 0; i < sample.length; i++) {
      const ch = sample[i];
      if (ch === '"') inQ = !inQ;
      else if (!inQ) {
        if (ch === '\n') break;
        if (ch in counts) counts[ch]++;
      }
    }
    const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    return best[1] > 0 ? best[0] : ';';
  }

  /** CSV com aspas, "" escapado e quebras de linha DENTRO do campo (ex.: participantes). */
  function parseCsv(text) {
    text = String(text || '').replace(/^﻿/, '');
    const d = detectDelimiter(text);
    const rows = [];
    let row = [];
    let cur = '';
    let inQ = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (inQ) {
        if (ch === '"') {
          if (text[i + 1] === '"') { cur += '"'; i++; } else inQ = false;
        } else cur += ch;
      } else if (ch === '"' && cur === '') {
        inQ = true;
      } else if (ch === d) {
        row.push(cur); cur = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(cur); cur = '';
        if (row.length > 1 || row[0] !== '') rows.push(row);
        row = [];
      } else cur += ch;
    }
    if (cur !== '' || row.length) {
      row.push(cur);
      if (row.length > 1 || row[0] !== '') rows.push(row);
    }
    return rows;
  }

  // ---------- XLSX (1ª planilha) ----------
  async function inflateRaw(u8) {
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([u8]).stream().pipeThrough(ds);
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function unzip(buf) {
    const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let e = u8.length - 22;
    while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
    if (e < 0) throw new Error('Arquivo .xlsx inválido (não é um zip).');
    const n = dv.getUint16(e + 10, true);
    let p = dv.getUint32(e + 16, true);
    const files = {};
    for (let i = 0; i < n; i++) {
      if (dv.getUint32(p, true) !== 0x02014b50) break;
      const method = dv.getUint16(p + 10, true);
      const csize = dv.getUint32(p + 20, true);
      const nlen = dv.getUint16(p + 28, true);
      const elen = dv.getUint16(p + 30, true);
      const clen = dv.getUint16(p + 32, true);
      const lho = dv.getUint32(p + 42, true);
      const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nlen));
      files[name] = { method, csize, lho };
      p += 46 + nlen + elen + clen;
    }
    async function read(name) {
      const f = files[name];
      if (!f) return null;
      const ln = dv.getUint16(f.lho + 26, true);
      const le = dv.getUint16(f.lho + 28, true);
      const start = f.lho + 30 + ln + le;
      const data = u8.subarray(start, start + f.csize);
      return f.method === 0 ? data : inflateRaw(data);
    }
    return { files, read };
  }

  function xmlDecode(s) {
    return s
      .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
      .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
      .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
      .replace(/&amp;/g, '&');
  }

  function colIndex(ref) {
    const letters = (ref.match(/^[A-Z]+/i) || ['A'])[0].toUpperCase();
    let n = 0;
    for (const c of letters) n = n * 26 + (c.charCodeAt(0) - 64);
    return n - 1;
  }

  async function readXlsx(buf) {
    const zip = await unzip(buf);
    const dec = new TextDecoder('utf-8');
    const shared = [];
    const ssBytes = await zip.read('xl/sharedStrings.xml');
    if (ssBytes) {
      const xml = dec.decode(ssBytes);
      for (const m of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
        let t = '';
        for (const tm of m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) t += tm[1];
        shared.push(xmlDecode(t));
      }
    }
    const sheetName = Object.keys(zip.files)
      .filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n))
      .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10))[0];
    if (!sheetName) throw new Error('Nenhuma planilha encontrada no .xlsx.');
    const xml = dec.decode(await zip.read(sheetName));
    const rows = [];
    for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const row = [];
      for (const cm of rm[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const attrs = cm[1];
        const ref = (attrs.match(/\br="([^"]+)"/) || [])[1] || 'A1';
        const type = (attrs.match(/\bt="([^"]+)"/) || [])[1] || 'n';
        const inner = cm[2] || '';
        let val = '';
        if (type === 'inlineStr') {
          for (const tm of inner.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)) val += tm[1];
          val = xmlDecode(val);
        } else {
          const v = (inner.match(/<v>([\s\S]*?)<\/v>/) || [])[1];
          if (v != null) val = type === 's' ? (shared[Number(v)] || '') : xmlDecode(v);
        }
        row[colIndex(ref)] = val;
      }
      for (let i = 0; i < row.length; i++) if (row[i] == null) row[i] = '';
      if (row.some((c) => c !== '')) rows.push(row);
    }
    return rows;
  }

  // ---------- tabela com cabeçalho ----------
  const ALIAS = {
    ubs: ['nomecnes', 'nome cnes', 'nome da ubs', 'ubs', 'unidade', 'unidade de saude', 'estabelecimento'],
    ot: ['grupo', 'ot', 'eixo', 'oficina', 'macroprocesso'],
    acao: ['acao', 'acoes', 'atividade', 'acao base'],
    progresso: ['progresso', 'status', 'situacao'],
    prazo: ['prazo conclusao', 'prazo de conclusao', 'prazo', 'data limite', 'data prazo'],
    editado: ['dt ult edicao'],
    eixoNome: ['nome do eixo', 'nome eixo', 'titulo do eixo']
  };

  function findCol(headersNorm, aliases) {
    for (const a of aliases) {
      const i = headersNorm.indexOf(a);
      if (i >= 0) return i;
    }
    for (const a of aliases) {
      if (a.length < 4) continue;
      const i = headersNorm.findIndex((h) => (' ' + h + ' ').includes(' ' + a + ' '));
      if (i >= 0) return i;
    }
    return -1;
  }

  /** Procura a linha de cabeçalho (nas 15 primeiras) e devolve {headers, cols, rows}. */
  function toTable(rows) {
    for (let r = 0; r < Math.min(rows.length, 15); r++) {
      const hn = rows[r].map(normText);
      const cols = {};
      for (const k of Object.keys(ALIAS)) cols[k] = findCol(hn, ALIAS[k]);
      if (cols.acao >= 0 && (cols.ot >= 0 || cols.progresso >= 0)) {
        return { headerRow: r, headers: rows[r], cols, rows: rows.slice(r + 1) };
      }
    }
    return { headerRow: -1, headers: rows[0] || [], cols: null, rows };
  }

  // ---------- OT: número, romano ----------
  const ROMAN_VAL = { I: 1, V: 5, X: 10, L: 50 };
  function romanToInt(s) {
    s = String(s).toUpperCase();
    let total = 0;
    for (let i = 0; i < s.length; i++) {
      const v = ROMAN_VAL[s[i]];
      const nx = ROMAN_VAL[s[i + 1]];
      if (!v) return null;
      total += nx && nx > v ? -v : v;
    }
    return total > 0 && total < 40 ? total : null;
  }
  function intToRoman(n) {
    const map = [[10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
    let out = '';
    for (const [v, r] of map) while (n >= v) { out += r; n -= v; }
    return out;
  }

  const OT_RE = /\bOT\s*[-–—.:]*\s*(\d{1,2}|[IVXL]{1,5})\b/i;

  /** "OT 1 EVENTOS AGUDOS", "OT4 …", "OT- XI …", "OT I — Macro…" → {num, label, rest} */
  function parseOtRef(text) {
    const t = String(text == null ? '' : text);
    const m = t.match(OT_RE);
    if (!m) return { num: null, label: null, rest: t.trim() };
    const raw = m[1];
    const num = /^\d+$/.test(raw) ? parseInt(raw, 10) : romanToInt(raw);
    if (!num) return { num: null, label: null, rest: t.trim() };
    const rest = (t.slice(0, m.index) + ' ' + t.slice(m.index + m[0].length))
      .replace(/^[\s\-–—:.]+/, '').replace(/\s+/g, ' ').trim();
    return { num, label: 'OT ' + intToRoman(num), rest };
  }
  function otNumber(name) { return parseOtRef(name).num; }

  // ---------- datas e status ----------
  function pad(n) { return String(n).padStart(2, '0'); }
  function todayIso(d) {
    d = d || new Date();
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  /** dd/mm/aaaa [hh:mm[:ss]], aaaa-mm-dd ou número de série do Excel → 'AAAA-MM-DD' (ou null). */
  function parseDateIso(v) {
    if (v == null) return null;
    const s = String(v).trim();
    if (!s) return null;
    let m = s.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{2,4})/);
    if (m) {
      let y = Number(m[3]);
      if (y < 100) y += 2000;
      return valid(y, Number(m[2]), Number(m[1]));
    }
    m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (m) return valid(Number(m[1]), Number(m[2]), Number(m[3]));
    if (/^\d{5}(\.\d+)?$/.test(s)) {
      const serial = Math.floor(Number(s));
      if (serial > 20000 && serial < 80000) {
        const d = new Date(Date.UTC(1899, 11, 30) + serial * 86400000);
        return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
      }
    }
    return null;
  }
  function valid(y, mo, d) {
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCMonth() !== mo - 1) return null;
    return y + '-' + pad(mo) + '-' + pad(d);
  }

  /** Data/hora de edição do planner → ISO completo (para ordenar o histórico). */
  function parseDateTimeIso(v) {
    const day = parseDateIso(v);
    if (!day) return null;
    const t = String(v).match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    return day + 'T' + (t ? pad(+t[1]) + ':' + t[2] + ':' + pad(+(t[3] || 0)) : '12:00:00');
  }

  /** A regra central. todayIso e prazoIso no formato 'AAAA-MM-DD'. */
  function statusFromPlanner(progresso, prazoIso, today) {
    const p = normText(progresso);
    if (p.startsWith('conclu')) return 'concluida';
    if (prazoIso && prazoIso < (today || todayIso())) return 'atrasada';
    return 'nao_concluida';
  }

  // ---------- semelhança de texto de ação ----------
  function bigrams(s) {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.substr(i, 2);
      m.set(g, (m.get(g) || 0) + 1);
    }
    return m;
  }
  function dice(a, b) {
    if (a === b) return 1;
    if (a.length < 2 || b.length < 2) return 0;
    const A = bigrams(a), B = bigrams(b);
    let inter = 0;
    for (const [g, c] of A) {
      const d = B.get(g);
      if (d) inter += Math.min(c, d);
    }
    return (2 * inter) / ((a.length - 1) + (b.length - 1));
  }
  /** Entre 0 e 1. Entradas já normalizadas com normText. */
  function actionScore(a, b) {
    if (a === b) return 1;
    const [s, l] = a.length <= b.length ? [a, b] : [b, a];
    const d = dice(a, b);
    if (s.length >= 25 && l.includes(s)) return Math.max(0.9, d);
    return d;
  }
  const MATCH_MIN = 0.8;

  // ---------- UBS ----------
  function ubsKey(name) {
    return normText(name)
      .replace(/^unidade basica de saude\b/, 'ubs')
      .replace(/^unidade basica\b/, 'ubs')
      .replace(/^ubs\b/, 'ubs')
      .replace(/\s+/g, ' ');
  }
  /** Usa o nome já cadastrado quando for a mesma UBS escrita de outro jeito. */
  function canonUbs(name, existing) {
    const clean = String(name || '').replace(/\s+/g, ' ').trim();
    const k = ubsKey(clean);
    const hit = (existing || []).find((u) => ubsKey(u) === k || ubsKey(u).replace(/^ubs /, '') === k.replace(/^ubs /, ''));
    return hit || clean;
  }

  // ---------- OT alvo ----------
  function bankEntryByNumber(bank, num) {
    return num ? (bank || []).find((e) => otNumber(e.label) === num) || null : null;
  }

  /**
   * Decide em qual eixo (OT) cadastrado uma linha cai:
   * 1) eixo já existente com o mesmo número; 2) nome completo da base; 3) novo eixo.
   */
  function resolveOtTarget(ref, ctx) {
    if (ref.num) {
      const existing = (ctx.ots || []).find((n) => otNumber(n) === ref.num);
      const entry = bankEntryByNumber(ctx.bank, ref.num);
      if (existing) return { name: existing, num: ref.num, entry };
      if (entry) return { name: entry.fullLabel, num: ref.num, entry };
      return { name: ref.rest ? ref.label + ' — ' + ref.rest : ref.label, num: ref.num, entry: null };
    }
    const txt = ref.rest || 'Sem eixo';
    const k = normText(txt);
    const existing = (ctx.ots || []).find((n) => normText(n) === k);
    return { name: existing || txt, num: null, entry: null };
  }

  // ---------- PLANNER (lado esquerdo) ----------
  /**
   * @param table  resultado de toTable()
   * @param ctx    { bank, ots:[nomes], knownUbs:[nomes], today:'AAAA-MM-DD', defaultUbs }
   */
  function planPlanner(table, ctx) {
    const c = table.cols;
    const today = ctx.today || todayIso();
    const out = { items: [], perUbs: [], unmatched: [], duplicates: 0, skipped: 0, newOts: [], needsUbs: false };
    if (!c || c.acao < 0) return out;
    if (c.ubs < 0 && !ctx.defaultUbs) out.needsUbs = true;

    const cell = (r, i) => (i >= 0 && r[i] != null ? cleanText(r[i]) : '');
    const rows = [];
    for (const r of table.rows) {
      const acao = cell(r, c.acao).replace(/\s+/g, ' ');
      if (!acao) { out.skipped++; continue; }
      const ubsRaw = c.ubs >= 0 ? cell(r, c.ubs) : ctx.defaultUbs || '';
      if (!ubsRaw) { out.skipped++; continue; }
      rows.push({
        ubs: canonUbs(ubsRaw, ctx.knownUbs),
        ref: parseOtRef(cell(r, c.ot)),
        acao,
        norm: normText(acao),
        progresso: cell(r, c.progresso),
        prazo: parseDateIso(cell(r, c.prazo)),
        edit: c.editado >= 0 ? parseDateTimeIso(cell(r, c.editado)) : null
      });
    }

    // agrupa por UBS e por eixo
    const byUbs = new Map();
    for (const row of rows) {
      if (!byUbs.has(row.ubs)) byUbs.set(row.ubs, []);
      byUbs.get(row.ubs).push(row);
    }

    const otsKnown = [...(ctx.ots || [])];
    const targetCache = new Map();
    const target = (ref) => {
      const key = ref.num ? 'n' + ref.num : 't' + normText(ref.rest);
      if (!targetCache.has(key)) {
        const t = resolveOtTarget(ref, { bank: ctx.bank, ots: otsKnown });
        targetCache.set(key, t);
        if (!otsKnown.includes(t.name)) { otsKnown.push(t.name); out.newOts.push(t.name); }
      }
      return targetCache.get(key);
    };

    for (const [ubs, list] of byUbs) {
      const counts = { concluida: 0, nao_concluida: 0, atrasada: 0 };
      const matchedBase = new Map(); // otName -> Set(texto base)
      let extras = 0;

      // por eixo, casa linha ↔ ação base, melhor pontuação primeiro
      const byOt = new Map();
      for (const row of list) {
        const t = target(row.ref);
        row.target = t;
        if (!byOt.has(t.name)) byOt.set(t.name, []);
        byOt.get(t.name).push(row);
      }

      for (const [otName, otRows] of byOt) {
        const t = otRows[0].target;
        const base = t.entry ? t.entry.actions.map((a) => ({ text: a, norm: normText(a) })) : [];
        const pairs = [];
        otRows.forEach((row, ri) => {
          base.forEach((b, bi) => {
            const sc = actionScore(row.norm, b.norm);
            if (sc >= MATCH_MIN) pairs.push({ ri, bi, sc });
          });
        });
        const recency = (ri) => Date.parse(otRows[ri].edit || 0) || 0;
        pairs.sort((x, y) => y.sc - x.sc || recency(y.ri) - recency(x.ri));
        const rowDone = new Set(), baseDone = new Set();
        const chosen = new Map(); // ri -> bi
        for (const p of pairs) {
          if (rowDone.has(p.ri) || baseDone.has(p.bi)) continue;
          rowDone.add(p.ri); baseDone.add(p.bi); chosen.set(p.ri, p.bi);
        }
        const set = new Set();
        matchedBase.set(otName, set);

        otRows.forEach((row, ri) => {
          const status = statusFromPlanner(row.progresso, row.prazo, today);
          let actionText = row.acao;
          if (chosen.has(ri)) {
            actionText = base[chosen.get(ri)].text;
            set.add(actionText);
          } else {
            // sobra: duplicata de uma ação já casada? (mesmo texto) → ignora; senão é extra
            const dup = base.some((b, bi) => baseDone.has(bi) && actionScore(row.norm, b.norm) >= MATCH_MIN);
            if (dup) { out.duplicates++; return; }
            extras++;
            out.unmatched.push({ ubs, ot: otName, acao: row.acao });
          }
          counts[status]++;
          out.items.push({
            ubs, otName, action: actionText, status,
            progresso: row.progresso, prazo: row.prazo,
            date: row.edit, matched: chosen.has(ri)
          });
        });
      }

      // não inseridas: ação-modelo sem correspondência no planner (em todos os eixos cadastrados)
      let naoInserida = 0;
      for (const otName of otsKnown) {
        const entry = bankEntryByNumber(ctx.bank, otNumber(otName));
        if (!entry) continue;
        const got = matchedBase.get(otName) || new Set();
        for (const a of entry.actions) if (!got.has(a)) naoInserida++;
      }
      const total = counts.concluida + counts.nao_concluida + counts.atrasada;
      out.perUbs.push({ ubs, total, ...counts, extras, naoInserida });
    }
    return out;
  }

  // ---------- BASE (lado direito) ----------
  /** Lê a tabela da base: agrupa as ações por OT, sem repetir. */
  function planBase(table, ctx) {
    const out = { entries: [], diff: [], error: null };
    const c = table.cols;
    if (!c || c.acao < 0 || c.ot < 0) {
      out.error = 'Não achei as colunas de eixo (OT) e de ação. O cabeçalho precisa ter algo como "grupo" (ou "OT"/"eixo") e "acao".';
      return out;
    }
    const cell = (r, i) => (i >= 0 && r[i] != null ? cleanText(r[i]) : '');
    const groups = new Map();
    for (const r of table.rows) {
      const acao = cell(r, c.acao).replace(/\s+/g, ' ');
      const otText = cell(r, c.ot);
      if (!acao || !otText) continue;
      const ref = parseOtRef(otText);
      const key = ref.num ? 'n' + ref.num : 't' + normText(ref.rest);
      if (!groups.has(key)) {
        let name = ref.rest;
        if (!name && c.eixoNome >= 0) name = cell(r, c.eixoNome);
        groups.set(key, { ref, name, actions: [], seen: new Set() });
      }
      const g = groups.get(key);
      if (!g.name && c.eixoNome >= 0) g.name = cell(r, c.eixoNome);
      const n = normText(acao);
      if (g.seen.has(n)) continue;
      g.seen.add(n);
      g.actions.push(acao);
    }
    const sorted = [...groups.values()].sort((a, b) => (a.ref.num || 999) - (b.ref.num || 999));
    for (const g of sorted) {
      const current = bankEntryByNumber(ctx.bank, g.ref.num);
      const label = g.ref.label || g.ref.rest;
      const name = g.ref.num ? (g.name || (current && current.name) || '') : '';
      const fullLabel = current ? current.fullLabel : (name ? label + ' — ' + name : label);
      const entry = { label, name, actions: g.actions, fullLabel };
      out.entries.push(entry);
      const before = current ? current.actions : [];
      const bn = new Set(before.map(normText));
      const an = new Set(g.actions.map(normText));
      out.diff.push({
        fullLabel,
        before: before.length,
        after: g.actions.length,
        added: g.actions.filter((a) => !bn.has(normText(a))).length,
        removed: before.filter((a) => !an.has(normText(a))).length,
        isNew: !current
      });
    }
    return out;
  }

  return {
    normText, cleanText, decodeBytes, parseCsv, readXlsx, toTable,
    parseOtRef, otNumber, intToRoman, romanToInt,
    todayIso, parseDateIso, parseDateTimeIso, statusFromPlanner,
    actionScore, MATCH_MIN, canonUbs, ubsKey, bankEntryByNumber, resolveOtTarget,
    planPlanner, planBase
  };
});
