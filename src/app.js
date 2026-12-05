const OT_PREFIX = 'ot:';
const otNumber = Importador.otNumber;
const ACTION_PREFIX = 'action:';
const APP_VERSION = (window.painelApp && window.painelApp.version) || '3.2.0';
const hasDesktopBackup = !!(window.painelApp && window.painelApp.backup);

// Persistência local (app desktop / navegador) — localStorage + backup JSON no Electron
(function ensureStorage(){
  if (typeof window !== 'undefined' && window.storage) return;
  window.storage = {
    async set(key, value){
      try{ localStorage.setItem(key, String(value)); return true; }catch(e){ return null; }
    },
    async get(key){
      try{
        const v = localStorage.getItem(key);
        return v === null ? null : { value: v };
      }catch(e){ return null; }
    },
    async delete(key){
      try{ localStorage.removeItem(key); return true; }catch(e){ return null; }
    },
    async list(prefix){
      try{
        const keys = [];
        for(let i = 0; i < localStorage.length; i++){
          const k = localStorage.key(i);
          if(k && k.startsWith(prefix)) keys.push(k);
        }
        return { keys };
      }catch(e){ return { keys: [] }; }
    }
  };
})();

const hasStorage = (typeof window !== 'undefined') && !!window.storage;
let persistTimer = null;
let persistInFlight = null;
let lastBackupInfo = null;
let lastSavedAt = null;
let saveState = 'idle'; // idle | saving | ok | err
let pendingRecover = null;
let backupSchedulePaused = false; // true durante salvamentos em lote
let editPickQuery = '';
let editPickCache = [];
let renderAllTimer = null;
let promptResolver = null;

/** Electron NÃO implementa window.prompt — usamos modal HTML. */
function appPrompt(opts){
  const options = typeof opts === 'string' ? { message: opts } : (opts || {});
  const title = options.title || 'Editar';
  const message = options.message || '';
  const label = options.label || 'Valor';
  const defaultValue = options.defaultValue != null ? String(options.defaultValue) : '';
  const okText = options.okText || 'Salvar';
  const cancelText = options.cancelText || 'Cancelar';
  const validate = typeof options.validate === 'function' ? options.validate : null;

  return new Promise((resolve) => {
    const modal = document.getElementById('promptModal');
    const titleEl = document.getElementById('promptTitle');
    const bodyEl = document.getElementById('promptBody');
    const labelEl = document.getElementById('promptLabel');
    const input = document.getElementById('promptInput');
    const errEl = document.getElementById('promptError');
    const okBtn = document.getElementById('promptOkBtn');
    const cancelBtn = document.getElementById('promptCancelBtn');
    if(!modal || !input || !okBtn || !cancelBtn){
      // Fallback extremo (não deve ocorrer)
      resolve(null);
      return;
    }

    // Cancela prompt anterior se reentrante
    if(promptResolver){
      const prev = promptResolver;
      promptResolver = null;
      prev(null);
    }
    promptResolver = resolve;

    titleEl.textContent = title;
    bodyEl.textContent = message;
    bodyEl.style.display = message ? '' : 'none';
    labelEl.textContent = label;
    input.value = defaultValue;
    okBtn.textContent = okText;
    cancelBtn.textContent = cancelText;
    if(errEl){
      errEl.textContent = '';
      errEl.classList.remove('show');
    }
    modal.hidden = false;

    const cleanup = (value) => {
      modal.hidden = true;
      input.onkeydown = null;
      okBtn.onclick = null;
      cancelBtn.onclick = null;
      modal.onclick = null;
      const res = promptResolver;
      promptResolver = null;
      if(res) res(value);
    };

    const trySubmit = () => {
      const raw = input.value;
      const trimmed = raw.trim();
      if(validate){
        const err = validate(trimmed, raw);
        if(err){
          if(errEl){
            errEl.textContent = err;
            errEl.classList.add('show');
          }
          input.focus();
          input.select();
          return;
        }
      }
      cleanup(trimmed);
    };

    okBtn.onclick = (e) => { e.preventDefault(); trySubmit(); };
    cancelBtn.onclick = (e) => { e.preventDefault(); cleanup(null); };
    modal.onclick = (e) => { if(e.target === modal) cleanup(null); };
    input.onkeydown = (e) => {
      if(e.key === 'Enter'){ e.preventDefault(); trySubmit(); }
      if(e.key === 'Escape'){ e.preventDefault(); cleanup(null); }
    };
    setTimeout(() => {
      try{
        input.focus();
        input.select();
      }catch(_e){}
    }, 40);
  });
}

function setBackupSchedulePaused(paused){
  backupSchedulePaused = !!paused;
}

function currentPageName(){
  const active = document.querySelector('.page.active');
  if(!active || !active.id) return 'cadastro';
  return active.id.replace(/^page-/, '') || 'cadastro';
}

function formatTimeHm(isoOrDate){
  try{
    const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
    if(Number.isNaN(d.getTime())) return '—';
    return d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  }catch(e){ return '—'; }
}

function formatDateTimeBr(isoOrDate){
  try{
    const d = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
    if(Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('pt-BR') + ' ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  }catch(e){ return '—'; }
}

function updateSaveStatus(){
  const el = document.getElementById('saveStatus');
  if(!el) return;
  el.classList.remove('saving','ok','err');
  if(!hasDesktopBackup){
    el.textContent = 'Armazenamento local';
    return;
  }
  if(saveState === 'saving'){
    el.classList.add('saving');
    el.textContent = 'Salvando…';
    return;
  }
  if(saveState === 'err'){
    el.classList.add('err');
    el.textContent = 'Falha ao salvar';
    return;
  }
  if(lastSavedAt){
    el.classList.add('ok');
    el.textContent = 'Salvo às ' + formatTimeHm(lastSavedAt);
    return;
  }
  el.textContent = 'Aguardando primeira gravação';
}

function buildSnapshot(){
  let seedAlta = false;
  try{ seedAlta = localStorage.getItem('meta:seedAltaLeiteV1') === '1'; }catch(e){}
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    seedFlags: { altaLeiteV1: seedAlta },
    ots: ots.map(o => ({ key: o.key, name: o.name })),
    bank: OT_BANK,
    actions: actions.map(a => ({ key: a.key, ...actionPayload(a) }))
  };
}

async function mirrorLocalStorageFromMemory(){
  // localStorage é apenas espelho; a fonte da verdade é o JSON no desktop
  try{
    const toRemove = [];
    for(let i = 0; i < localStorage.length; i++){
      const k = localStorage.key(i);
      if(k && (k.startsWith(OT_PREFIX) || k.startsWith(ACTION_PREFIX))) toRemove.push(k);
    }
    toRemove.forEach(k => localStorage.removeItem(k));
  }catch(e){}
  for(const o of ots){
    try{ localStorage.setItem(o.key, o.name); }catch(e){}
  }
  for(const a of actions){
    try{
      localStorage.setItem(a.key, JSON.stringify(actionPayload(a)));
    }catch(e){}
  }
  try{ localStorage.setItem('meta:bank', JSON.stringify(OT_BANK)); }catch(e){}
}

async function flushBackupNow(){
  const run = async () => {
    if(!hasDesktopBackup){
      await mirrorLocalStorageFromMemory();
      lastSavedAt = new Date();
      saveState = 'ok';
      updateSaveStatus();
      updatePersistBanner();
      return { ok: true, localOnly: true };
    }
    saveState = 'saving';
    updateSaveStatus();
    const snapshot = buildSnapshot();
    try{
      await mirrorLocalStorageFromMemory();
      const res = await window.painelApp.backup.save(snapshot);
      if(res && res.ok){
        lastBackupInfo = res;
        lastSavedAt = res.updatedAt ? new Date(res.updatedAt) : new Date();
        saveState = 'ok';
      } else {
        saveState = 'err';
      }
      updateSaveStatus();
      updatePersistBanner();
      return res;
    }catch(e){
      console.error('flushBackupNow', e);
      saveState = 'err';
      updateSaveStatus();
      return null;
    }
  };
  // Fila: nunca duas gravações em paralelo
  persistInFlight = Promise.resolve(persistInFlight).then(run, run);
  return persistInFlight;
}

function scheduleBackup(){
  if(backupSchedulePaused) return;
  if(persistTimer) clearTimeout(persistTimer);
  if(hasDesktopBackup){
    saveState = 'saving';
    updateSaveStatus();
  }
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistInFlight = flushBackupNow();
  }, 180);
}

async function safeSet(key, value, shared=false){
  if(!hasStorage) return null;
  try{
    // Espelho imediato no localStorage (síncrono); JSON formal via scheduleBackup
    try{ localStorage.setItem(key, String(value)); }catch(_e){}
    const r = await window.storage.set(key, value, shared);
    scheduleBackup();
    return r;
  }catch(e){ return null; }
}
async function safeGet(key, shared=false){
  if(!hasStorage) return null;
  try{ return await window.storage.get(key, shared); }catch(e){ return null; }
}
async function safeDelete(key, shared=false){
  if(!hasStorage) return null;
  try{
    try{ localStorage.removeItem(key); }catch(_e){}
    const r = await window.storage.delete(key, shared);
    scheduleBackup();
    return r;
  }catch(e){ return null; }
}
async function safeList(prefix, shared=false){
  if(!hasStorage) return null;
  try{ return await window.storage.list(prefix, shared); }catch(e){ return null; }
}

let ots = [];       // {key, name}
let actions = [];   // {key, ubs, otKey, otName, action, status, date, [source, progresso, prazo]}

/** O que vai para o disco. Ações vindas do planner guardam progresso e prazo para o status acompanhar o calendário. */
function actionPayload(a){
  const p = { ubs:a.ubs, otKey:a.otKey, otName:a.otName, action:a.action, status:a.status, date:a.date };
  if(a.source){ p.source = a.source; p.progresso = a.progresso || ''; p.prazo = a.prazo || null; }
  return p;
}
let showOnlyPending = false;
let dataSourceLabel = '';
let historyQuery = '';
let undoTimer = null;
let undoHandler = null;

const knownUbs = [
  "UBS ALTA LEITE","UBS LÁZARO BANDEIRA","Unidade Básica de Saúde Aeroporto",
  "UNIDADE BASICA DE SAUDE CENTRO","Unidade Básica de Saúde Cohab","Unidade Básica de Saúde Gato",
  "Unidade Básica de Saúde Isabel Maria de Jesus","Unidade Básica de Saúde Mutirão","Unidade Básica de Saúde Nazaré"
];

// ---------- OT reference bank (extracted from the tutor action-plan base document) ----------
let OT_BANK = [{"label": "OT I", "name": "Macroprocesso dos Eventos Agudos", "actions": ["Definir tutor e suplente UBS", "Definir horário protegido da equipe", "Assegurar o horário protegido para educação permanente dos profisisonais", "Definir o guardião do plano de ação UBS", "Elaborar Plano de Ação customizando com a equipe e monitorar durante as reuniões. (Toda UBS deve ter seu plano de ação).", "Implantar e/ou Atualizar o Mapa Dinâmico do território em todas as UBS", "Relação de profisisonais que compõe a ESF, ESF-SB, NASF e Equipes de Apoio, com dados sobre categoria profissional, formação específica em saúde da família, tempo de atuação na APS e na UBS, tipo de contrato, carag horária semanal e horário de atendimento.", "Resgatar e/ou implantar os fluxos internos da unidade (para atendimento agendado, demanda espontânea e serviços específicos) desenhados, apropriados pela equipe e de conhecimento da população", "Avaliar os macroprocessos da APS e traçar estratégias para as ações que estão de forma parcial ou não implantados", "Capacitar os profissionais da recepção sobre a identificação dos usuários com um evento agudo;", "Qualificar e/ou implantar o Acolhimento com Classificação de Risco na UBS", "Implantar/implementar Fluxo com a RUE de forma pactuada, deixando esse fluxograma de fácil acesso com todas as equipes.", "Implantar Time de Resposta Rápida (TRR) formalizado", "Realizar curso sobre manejo da Dengue", "Implantar sala de hidratação oral/venosa", "Implantar e/ou Revisar a caixa de emergência e definir responsável para sua manutenção", "Capacitar os profissionais e implantar o POP de manejo de hipoglicemia", "Replicar a OT 1 para os profissionais da UBS", "Apresentar o fluxo da Rede de Urgência e Emergência para os profissionais da UBS (após a definição e pactuação da gestão)", "Inserir ações e atualizar plano de ação na plataforma e-planifica."], "fullLabel": "OT I — Macroprocesso dos Eventos Agudos"}, {"label": "OT II", "name": "Macroprocesso Qualidade e Segurança do Paciente", "actions": ["Implantar o roteiro da Visita Domiciliar dos ACS,após revisão do coordenador da APS e profissionais das equipes", "Capacitar os ACS com o POP e roteiro de visita domiciliar", "Realizar o estudo e implantar com os profissionais das equipes as 06 metas de Segurança do Paciente, conforme proposto no guia orientador", "Definir e implantar o time de segurança do paciente.", "Checar as questões disparadoras, que estão no Guia Orientador(Apendice 8 da pag. 62 a 66), sobre a Segurança do Paciente, implementando as ações necessárias", "Organizar a agenda para atenção à demanda espontânea e programada por meio do bloco de horas, possibilitando o acesso do usuário em todos os turnos de funcionamento da UBS", "Replicar a OT para os profissionais da UBS"], "fullLabel": "OT II — Macroprocesso Qualidade e Segurança do Paciente"}, {"label": "OT III", "name": "Macroprocessos Básicos da APS", "actions": ["Replicar a OT para os profissionais da UBS", "Atualizar o Território da UBS (área e microárea), caso seja necessário", "Cadastrar 100% das pessoas e domicílios no e-SUS", "Capacitar os ACS utilizando a escala de Coelho Savassi para estratificação de risco familiar", "Estratificar o risco familiar de 100% das famílias, cadastradas no e-SUS", "Implantar e/ou implementar o plano de cuidado para famílias estratificadas com R3", "Incluir 100% das gestantes no instrumento de Registro Coletivo", "Implantar 100% POP’s dos Microprocessos Básicos conforme orientação do guia III", "Capacitar 100% da equipe sobre os POPs elaborados/atualizados", "Implantar 100% dos Microprocessos Básicos", "Implantar/Implementar 100% do Macroprocesso Segurança do Paciente na APS - Meta - 1.", "Trabalhar as atividades: Atividade 1 - Sherlock Holmes em Ação e Atividade 2 – O Drone está filmando, que estão no caderno de atividades integrativas da oficina III", "Inserir as atividades propostas nas Oficinas Tutoriais no Plano de Ação do e-Planifica", "Realizar a autoavaliação (checklist) dos Macros e Microprocessos no e-Planifica"], "fullLabel": "OT III — Macroprocessos Básicos da APS"}, {"label": "OT IV", "name": "Cuidados Paliativos I", "actions": ["Replicar a oficina para os profissionais da UBS,", "Identificar as subpopulações elegíveis para cuidados paliativos", "Identificas as pessoas usuárias que necessitam de abordagem paliativa completa", "Resgatar as metas 1 e 2 de segurança do paciente e verificar como estão sendo realizadas", "Registrar as pessoas usuárias que necessitam de abordagem paliativa completa - por meio de registro e acompanhamento dos usuários elegíveis", "Realizar o curso de atualização em Cuidados Paliativos fundamentos para aprática na plataforma EAD.", "Preencher o instrumento de levantamento dos usuários elegíveis, no território, para abordagem paliativa", "Escolher um caso clínico SPICT-BR positivo, ou seja, uma pessoa elegível para abordagem paliativa completa de seu território, para ter o caso trabalhado nas oficinas tutoriais subsequentes"], "fullLabel": "OT IV — Cuidados Paliativos I"}, {"label": "OT V", "name": "Resgate dos Macroprocessos", "actions": ["Atividades não concluidas nas OT I,II, III e IV.", "Preencher o instrumento de autoavaliação dos macroprocessos da APS - Checklist na plataforma e-Planifica (para as UBS dos municípios que não realizaram em 2024", "- Inserir e/ou atualizar o plano de ação dos tutores de UBS na plataforma e-Planifica", "- Realizar o curso Educa DTN-VE: Módulo Emergencial de Enfrentamento da Dengue Módulo Emergencial de Enfrentamento da Dengue (EAD) – 100% dos profissionais;", "Organizar Sala de Hidratação oral/venosa (de acordo com cenário epidemiológico);", "- Implantar e/ou revisar a Caixa de Emergência, definindo responsável pela manutenção;", "- Atualizar o Plano de Ação na plataforma e-Planifica;"], "fullLabel": "OT V — Resgate dos Macroprocessos"}, {"label": "OT VI", "name": "Cuidados Paliativos II", "actions": ["Replicar a OT para os profissionais da UBS", "Completar a Abordagem Paliativa do caso SPICT-BR positivo de acordo com a ficha escolhida para seguimento nas Ots de CP na APS", "Realizar e/ou finalizar curso EaD Cuidados Paliativos: fundamentos para a prática, que apresenta as ferramentas.", "Preencher planilhas de registro dos casos elegíveis para Abordagem Paliativa Completa:", "Realizar a pergunta surpresa em 100% dos caos registrados na Planilha: Abordagem Paliativa completa", "Atualizar o Plano de Ação na Plataforma e-Planifica", "Realizar a autoavaliação (checklist) dos Macros e Microprocessos no e-Planifica até 30 de maio."], "fullLabel": "OT VI — Cuidados Paliativos II"}, {"label": "OT VII", "name": "Cuidados Paliativos III", "actions": ["Replicar a oficina VII para todos os profissionais da UBS", "Implantar a abordagem paliativa às pessoas elegíveis de forma sistemática, integrada à rotina das equipes de saúde, com foco na continuidade do cuidado e respeito às necessidades e desejos dos usuários e suas famílias;", "Sensibilizar ao menos 80% dos participantes sobre a viabilidade e os benefícios do falecimento no domicílio em situações elegíveis, promovendo conforto e respeito à história de vida do usuário.", "Preencher o instrumento de Abordagem Paliativa para os casos elegíveis para Cuidados Paliativos com SPICT BR +;", "Preencher planilha de registro dos casos elegíveis para Abordagem Paliativa Completa ( SPICT BR +) : Abordagem Paliativa Completa - Registro e Acompanhamento dos Usuários Elegíveis", "Realizar a pergunta surpresa em 100% dos casos registados na Planilha: Abordagem Paliativa Completa - Registro e Acompanhamento dos Usuários Elegíveis;", "Realizar e/ou Finalizar o curso EAD “Cuidados Paliativos: fundamentos para a prática, que apresenta as ferramentas”.", "Inserir as atividades propostas no Plano de Ação na plataforma e-Planifica, grupo OT VII - Cuidados Paliativos III, revisitar os outros grupos e atualizar datas, se necessário.", "Apresentar à equipe de saúde o fluxo para óbito no domicílio pactuado pela gestão", "Atualizar o plano de ação de todas as Oficinas Tutorias na plataforma e-planifica na aba de ciclo de planificação até o dia 15/07/25"], "fullLabel": "OT VII — Cuidados Paliativos III"}, {"label": "OT VIII", "name": "Macroprocesso de Atenção às Condições Crônicas", "actions": ["Replicar a Oficina Tutorial VIII para os profissionais da UBS.", "Identificar as pessoas usuárias com condições crônicas na linha de cuidado priorizada e realizar a estratificação de risco (seguindo as metas propostas – gestante: 100%, crianças: 30%, pessoa com hipertensão e diabetes – 20%) conforme critérios definidos na Nota Técnica de Referência (NTR).", "Realizar um ciclo completo de Atenção Contínua (AC) às pessoas usuárias com condições crônicas na linha de cuidado priorizada, com participação ativa da equipe multiprofissional da unidade para construção compartilhada de metas e acompanhamento.", "Atualizar e/ou instituir o registro coletivo para monitoramento e manejo das pessoas usuárias com condições crônicas conforme NTR (gestantes, crianças, pessoas com hipertensão e diabetes)."], "fullLabel": "OT VIII — Macroprocesso de Atenção às Condições Crônicas"}, {"label": "OT IX", "name": "", "actions": ["Implantar o instrumento para análise do balanço do atendimento semanal para organização da agenda", "Implantar o instrumento para mapeamento dos processos da recepção da unidade básica de saúde para organização do setor", "Organizar a agenda de atividades da equipe de saúde", "Elaborar uma agenda equilibrada entre a demanda espontânea e programada: sugestão (iniciar com 50% espontânea e 50% programada, avançando gradualmente 40% - 60% respectivamente, até alcançar 30% espontânea e 70% programada);", "Realizar a Promoção à assistência às pessoas com condições crônicas conforme a estratificação de risco e as orientações da NTR;", "Implantar a agenda por bloco de horas;", "Fortalecer o fluxo de compartilhamento do cuidado entre a APS e AAE", "Inserir 100% das gestantes e crianças menores de 2 anos com consultas programadas na agenda;", "Acompanhar e inserir na programação pessoas com HAS e DM estratificadas como alto risco conforme protocolos (ex.: pessoas com hipertensão arterial e diabetes mellitus ≥ 3 consultas/ano);", "Atualizar o plano de ação (inserir as ações da OT 9 e atualizar os prazos das ações não concluídas) da UBS na plataforma e-Planifica.", "Preencher o instrumento de autoavaliação dos macroprocessos da APS - Checklist na plataforma e-Planifica Prazo: 01 a 25/11/2025"], "fullLabel": "OT IX"}, {"label": "OT X", "name": "Gestão do autocuidado e autocuidado apoiado", "actions": ["Replicação da OT X para os profissionais da UBS: Mcroprocesso das Condições Crônicas III: Gestão do autocuidado e autocuidado Apoiado com enfoque na mudança de comportamento", "Elaborar o Plano de Autocuidado Apoiado para as pessoas usuárias de alto e muito alto risco na linha de cuidado prioritária, incluindo metas para mudança de comportamento, avaliação e monitoramento do referido plano.", "Elaborar o Plano de Autocuidado Apoiado para as pessoas usuárias que apresentam dificuldades de autocuidado em saúde bucal. , incluindo metas para mudança de comportamento, avaliação e monitoramento do referido plano.", "Implantar a Meta 2 de Segurança do Paciente na APS na operacionalização dos Planos de Autocuidado Apoiado.", "Revisar o Plano de Ação da equipe com enfoque na conclusão das ações \"não iniciadas\" e \"em andamento\", assim como dos processos de trabalho referentes às Oficinas Tutoriais anteriores."], "fullLabel": "OT X — Gestão do autocuidado e autocuidado apoiado"}, {"label": "OT XI", "name": "", "actions": ["Replicação da Oficina Tutorial 11 para os profissionais da UBS;", "Registro coletivo das pessoas idosas e das pessoas com HAS e/ou DM do território atualizado com programação do cuidado conforme nota técnica;", "Realização da avaliação das pessoas idosa através do índice de vulnerabilidade clínico-funcional (IVCF-20).", "Realização da estratificação de riscos na linha prioritária e das pessoas com HAS e/ou DM conforme nota técnica estabelecida", "Agenda programada organizada por estrato de risco", "Realização da identificação e classificação do estágio da DRC.", "Realização da estratificação de riscos em saúde bucal.", "Orientação das pessoas usuárias e das equipes da APS sobre os critérios de acesso aos medicamentos do componente especializado.", "Qualificação dos indicadores do Saúde Brasil 360 pelas equipes e gestão.", "Implementação das tecnologias de atenção (atenção contínua, atenção compartilhada em grupo e grupo operativo)."], "fullLabel": "OT XI"}, {"label": "OT XII", "name": "", "actions": ["Replicação da Oficina Tutoria 12", "Gestantes e crianças cadastradas com estratificação de risco realizada e registrada, assegurando o manejo clínico adequado a partir do risco identificado.", "Agenda programada organizada conforme estrato de risco, com garantia de acompanhamento subsequente.", "Acompanhamento de puericultura implantado para crianças menores de dois anos.", "Compartilhamento do cuidado de gestantes e crianças de alto risco com a AAE.", "Indicadores da linha materno-infantil do Programa Saúde Brasil 360 e discutidos pela equipe.", "Estratégias de intensificação vacinal implementadas para alcance das metas de cobertura.", "Realização do curso de Qualificação do Cuidado Integral à Gestante e Puérpera na APS e AAE.", "Plano de ação atualizado e monitorado durante as oficinas tutoriais e intertutorias."], "fullLabel": "OT XII"}];

function findOtBankEntry(name){
  if(!name) return null;
  const exact = OT_BANK.find(o => o.fullLabel === name);
  if(exact) return exact;
  // eixo renomeado ("OT XI Condições Crônicas 4") continua achando as ações-modelo pelo número
  const n = otNumber(name);
  return n ? (OT_BANK.find(o => otNumber(o.label) === n) || null) : null;
}
function actionsForOt(fullLabel){
  const entry = findOtBankEntry(fullLabel);
  return entry ? entry.actions : [];
}

const ROMAN_BY_NUMBER = {1:'I',2:'II',3:'III',4:'IV',5:'V',6:'VI',7:'VII',8:'VIII',9:'IX',10:'X',11:'XI',12:'XII'};

// Resolves loose/typo'd OT input ("ot-1", "OT1", "ot i", "OT VIII") to the canonical
// fullLabel used in OT_BANK, so the right action list is always found —
// regardless of whether the person clicked a chip or typed it in free text.
function resolveOtName(text){
  if(!text) return null;
  let t = text.trim().toLowerCase().replace(/[-_.]/g, ' ').replace(/\s+/g, ' ').trim();
  // exact match against a fullLabel or label already known (case-insensitive)
  for(const entry of OT_BANK){
    if(entry.fullLabel.toLowerCase() === t || entry.label.toLowerCase() === t) return entry.fullLabel;
  }
  // also match against any already-registered custom OT name
  const customMatch = ots.find(o => o.name.toLowerCase() === t);
  if(customMatch) return customMatch.name;
  // "ot 1", "ot01", "ot 12" -> map arabic number to roman numeral
  const m = t.match(/^ot\s*0*(\d{1,2})$/);
  if(m){
    const roman = ROMAN_BY_NUMBER[Number(m[1])];
    if(roman){
      const found = OT_BANK.find(e => e.label === ('OT ' + roman));
      if(found) return found.fullLabel;
    }
  }
  return null;
}

// ---------- OT manager ----------
const otInput = document.getElementById('otInput');
const otAddBtn = document.getElementById('otAddBtn');
const otListEl = document.getElementById('otList');

async function addOt(name){
  name = name.trim();
  if(!name) return;
  if(ots.some(o => o.name.toLowerCase() === name.toLowerCase())) return;
  const key = OT_PREFIX + Date.now();
  await safeSet(key, name, false);
  ots.push({key, name});
  renderOtList();
  scheduleRenderAll();
}

if(otAddBtn) otAddBtn.onclick = () => { addOt(otInput.value); otInput.value=''; };
if(otInput) otInput.addEventListener('keydown', e => { if(e.key==='Enter'){ addOt(otInput.value); otInput.value=''; }});

async function seedDefaultOts(){
  // Só preenche eixos se a lista estiver vazia. Não grava sozinho —
  // finishLoadUI / scheduleBackup cuidam da persistência (evita corrida no boot).
  if(ots.length > 0) return false;
  for(const entry of OT_BANK){
    const key = OT_PREFIX + Date.now() + '_' + Math.random().toString(36).slice(2,7);
    ots.push({key, name: entry.fullLabel});
  }
  return true;
}

function renderOtList(){
  if(!otListEl) return;
  otListEl.innerHTML = '';
  if(ots.length === 0){
    otListEl.innerHTML = '<p class="empty-note">Nenhum eixo cadastrado.</p>';
    return;
  }
  // contagem por OT com um único passe (sem filter N vezes)
  const countByOt = new Map();
  actions.forEach(a => {
    const k = a.otName || '';
    countByOt.set(k, (countByOt.get(k) || 0) + 1);
  });
  const frag = document.createDocumentFragment();
  ots.forEach(o=>{
    const row = document.createElement('div');
    row.className = 'ot-item';
    const n = countByOt.get(o.name) || 0;
    const bank = findOtBankEntry(o.name);
    const code = bank ? bank.label : (o.name.split('—')[0] || 'OT').trim();
    const nameOnly = bank ? (bank.name || o.name) : o.name.replace(/^OT\s+[IVXLC]+\s*—\s*/i, '');
    row.innerHTML = `<div class="ot-main">
        <span class="ot-code"></span>
        <span class="ot-name"></span>
        <span class="ot-meta">${n > 0 ? n + ' ações' : 'sem modelo'}</span>
      </div>
      <div class="ot-actions">
        <button type="button" class="edit-ot" data-key="${escHtml(o.key)}" title="Editar nome do eixo" aria-label="Editar eixo ${escHtml(code)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
        </button>
        <button type="button" class="del-btn" data-key="${escHtml(o.key)}" title="Excluir eixo" aria-label="Excluir eixo ${escHtml(code)}">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 6l12 12M18 6L6 18"/></svg>
        </button>
      </div>`;
    row.querySelector('.ot-code').textContent = code;
    row.querySelector('.ot-name').textContent = nameOnly || o.name;
    frag.appendChild(row);
  });
  otListEl.appendChild(frag);

  otListEl.querySelectorAll('.del-btn').forEach(btn=>{
    btn.onclick = async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const key = btn.getAttribute('data-key');
      const ot = ots.find(o => o.key === key);
      const label = ot ? ot.name : 'este eixo';
      if(!confirm('Excluir o eixo?\n\n' + label + '\n\nOs cadastros de ações dele permanecem no histórico.')) return;
      await safeDelete(key, false);
      ots = ots.filter(o=>o.key!==key);
      renderOtList();
      scheduleRenderAll();
    };
  });

  otListEl.querySelectorAll('.edit-ot').forEach(btn=>{
    btn.onclick = async (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const key = btn.getAttribute('data-key');
      const ot = ots.find(o=>o.key===key);
      if(!ot){
        alert('Eixo não encontrado. Recarregue o painel e tente de novo.');
        return;
      }
      // Nunca use window.prompt no Electron — não funciona
      const novo = await appPrompt({
        title: 'Editar eixo (OT)',
        message: 'Altere o nome do eixo. Os cadastros ligados a este OT serão atualizados.',
        label: 'Nome do eixo',
        defaultValue: ot.name,
        okText: 'Salvar nome',
        validate: (trimmed) => {
          if(!trimmed) return 'Informe um nome para o eixo.';
          if(trimmed === ot.name) return null; // sem mudança: allow but handler exits
          if(ots.some(o => o.key !== key && o.name.toLowerCase() === trimmed.toLowerCase())){
            return 'Já existe um eixo com esse nome.';
          }
          return null;
        }
      });
      if(novo == null) return; // cancelou
      const name = novo.trim();
      if(!name || name === ot.name) return;
      if(ots.some(o => o.key !== key && o.name.toLowerCase() === name.toLowerCase())){
        alert('Já existe um eixo com esse nome.');
        return;
      }
      const oldName = ot.name;
      setBackupSchedulePaused(true);
      try{
        await safeSet(key, name, false);
        ot.name = name;
        for(const a of actions.filter(x => x.otKey === key || x.otName === oldName)){
          a.otName = name;
          a.otKey = key;
          await safeSet(a.key, JSON.stringify(actionPayload(a)), false);
        }
      } finally {
        setBackupSchedulePaused(false);
      }
      await flushBackupNow();
      renderOtList();
      scheduleRenderAll();
      // Feedback no chat se estiver no cadastro
      try{
        if(currentPageName() === 'cadastro' && chatBody){
          addMsg(`Eixo renomeado: "${oldName}" → "${name}".`, 'bot');
        }
      }catch(_e){}
    };
  });
}

// ---------- chat / multi-cadastro ----------
let step = 'ubs';
let draft = {};
const chatBody = document.getElementById('chatBody');
const chipRow = document.getElementById('chipRow');
const chatInput = document.getElementById('chatInput');
const sendBtn = document.getElementById('sendBtn');
const actionPanel = document.getElementById('actionPanel');
const classifyBar = document.getElementById('classifyBar');
const btnBack = document.getElementById('btnBack');
const btnNew = document.getElementById('btnNew');
const btnEditMode = document.getElementById('btnEditMode');

const STATUS_LABEL = {
  concluida: 'Concluída',
  nao_concluida: 'Não concluída',
  atrasada: 'Atrasada'
};

function addMsg(text, who){
  const d = document.createElement('div');
  d.className = 'msg ' + who;
  d.textContent = text;
  chatBody.appendChild(d);
  chatBody.scrollTop = chatBody.scrollHeight;
}
function clearChips(){ chipRow.innerHTML = ''; chipRow.className = 'chip-row'; }
function hideActionUI(){
  actionPanel.style.display = 'none';
  actionPanel.innerHTML = '';
  classifyBar.style.display = 'none';
  classifyBar.innerHTML = '';
}
function addChip(label, onClick, cls){
  const b = document.createElement('button');
  b.className = 'chip' + (cls ? ' '+cls : '');
  b.textContent = label;
  b.title = label;
  b.onclick = onClick;
  chipRow.appendChild(b);
}
function setChipRowMode(mode){
  chipRow.className = 'chip-row' + (mode === 'status' ? ' horizontal' : '');
}

function updateNavButtons(){
  if(btnBack) btnBack.disabled = step === 'ubs' || step === 'idle' || step === 'edit_pick';
  if(btnEditMode) btnEditMode.classList.toggle('active-mode', step === 'edit_pick');
}

function resetCadastro(clearChat=true){
  draft = { classifications: {}, checked: {} };
  hideActionUI();
  clearChips();
  if(clearChat) chatBody.innerHTML = '';
  step = 'ubs';
  editPickQuery = '';
  editPickCache = [];
  updateNavButtons();
}

function startNewCadastro(){
  resetCadastro(true);
  askUbs();
}

function goBack(){
  if(step === 'ot'){
    resetCadastro(true);
    askUbs();
  } else if(step === 'confirm_batch'){
    step = 'action_select';
    clearChips();
    renderActionChecklist(actionsForOt(draft.otName));
    updateNavButtons();
  } else if(step === 'action_select'){
    const ubs = draft.ubs;
    resetCadastro(true);
    draft.ubs = ubs;
    addMsg(`Voltando. UBS: ${ubs}`, 'bot');
    askOt();
  } else if(step === 'status_single' || step === 'confirm'){
    if(draft.editKey && draft.action){
      askStatusSingle();
      return;
    }
    if(draft.otName){
      const ubs = draft.ubs, otName = draft.otName;
      const classifications = draft.classifications || {};
      const checked = draft.checked || {};
      resetCadastro(true);
      draft.ubs = ubs; draft.otName = otName;
      draft.classifications = classifications; draft.checked = checked;
      askActionMulti();
    } else {
      startNewCadastro();
    }
  } else if(step === 'edit_pick'){
    startNewCadastro();
  }
}

function askUbs(){
  step = 'ubs';
  draft = { classifications: {}, checked: {} };
  hideActionUI();
  addMsg('Qual UBS deseja atualizar?', 'bot');
  clearChips();
  knownUbs.forEach(n => addChip(n, () => submitUserText(n)));
  updateNavButtons();
}

function askOt(){
  step = 'ot';
  hideActionUI();
  addMsg(`UBS: ${draft.ubs}. Selecione o eixo (OT).`, 'bot');
  clearChips();
  if(ots.length === 0){
    addMsg('Nenhum eixo cadastrado. Informe o OT ou adicione no painel ao lado.', 'bot');
  } else {
    ots.forEach(o => addChip(o.name, () => submitUserText(o.name)));
  }
  updateNavButtons();
}

function askActionMulti(){
  step = 'action_select';
  if(!draft.classifications) draft.classifications = {};
  if(!draft.checked) draft.checked = {};
  // Carrega status já salvos, mas NÃO marca checkbox —
  // checkbox é só para o próximo lote a classificar.
  actions.filter(a => a.ubs === draft.ubs && a.otName === draft.otName).forEach(a=>{
    if(draft.classifications[a.action] == null){
      draft.classifications[a.action] = a.status;
    }
  });
  // limpa seleção visual ao entrar
  draft.checked = {};
  clearChips();
  const list = actionsForOt(draft.otName);
  addMsg(`${draft.otName}: marque as ações e classifique o status antes de salvar.`, 'bot');
  renderActionChecklist(list);
  updateNavButtons();
}

function countClassifications(){
  const c = { concluida:0, nao_concluida:0, atrasada:0 };
  Object.values(draft.classifications || {}).forEach(st=>{
    if(c[st] != null) c[st]++;
  });
  return c;
}

function renderActionChecklist(list){
  actionPanel.style.display = 'block';
  classifyBar.style.display = 'flex';

  const customOnes = [...new Set([
    ...Object.keys(draft.classifications || {}),
    ...Object.keys(draft.checked || {})
  ])].filter(a => !list.includes(a));
  const all = [...list, ...customOnes];
  const counts = countClassifications();
  const totalClassified = counts.concluida + counts.nao_concluida + counts.atrasada;

  let html = `<p class="action-panel-hint">Marque as ações, defina o status e salve ao final. Sem status = não inserida.</p>
  <div class="class-summary" id="classSummary">
    <span class="cs cs-ok">Concluída: <b>${counts.concluida}</b></span>
    <span class="cs cs-partial">Não concluída: <b>${counts.nao_concluida}</b></span>
    <span class="cs cs-pend">Atrasada: <b>${counts.atrasada}</b></span>
    <span class="cs cs-total">A salvar: <b>${totalClassified}</b></span>
  </div>`;

  if(all.length === 0){
    html += `<p class="empty-note">Nenhuma ação na lista. Digite uma personalizada abaixo.</p>`;
  } else {
    all.forEach((actionText, i) => {
      const st = draft.classifications[actionText] || null;
      const checked = !!draft.checked[actionText];
      const stCls = st || 'none';
      const stLabel = st ? STATUS_LABEL[st] : 'Sem status';
      html += `<label class="action-check ${checked?'checked':''} ${st?'classified st-'+st:''}">
        <input type="checkbox" data-idx="${i}" ${checked?'checked':''}/>
        <span class="ac-text"></span>
        <span class="ac-status ${stCls}">${stLabel}</span>
      </label>`;
    });
  }
  actionPanel.innerHTML = html;
  actionPanel.querySelectorAll('.action-check').forEach((row, i)=>{
    const actionText = all[i];
    row.querySelector('.ac-text').textContent = actionText;
    const cb = row.querySelector('input[type=checkbox]');
    cb.addEventListener('change', () => {
      // checkbox = apenas seleção do lote; NÃO remove classificação
      if(cb.checked) draft.checked[actionText] = true;
      else delete draft.checked[actionText];
      row.classList.toggle('checked', cb.checked);
    });
  });

  classifyBar.innerHTML = `
    <span class="lbl">Aplicar às marcadas:</span>
    <button type="button" class="status-btn ok" data-st="concluida">Concluída</button>
    <button type="button" class="status-btn partial" data-st="nao_concluida">Não concluída</button>
    <button type="button" class="status-btn pend" data-st="atrasada">Atrasada</button>
    <button type="button" class="status-btn clear" id="btnClearStatus" title="Remove o status das ações marcadas">Limpar status</button>
    <button type="button" class="nav-btn" id="btnSelectNone">Desmarcar todas</button>
    <button type="button" class="nav-btn primary" id="btnSaveBatch" style="margin-left:auto;">Salvar tudo</button>
  `;

  classifyBar.querySelectorAll('.status-btn[data-st]').forEach(btn=>{
    btn.onclick = () => applyStatusToChecked(btn.getAttribute('data-st'), all);
  });
  classifyBar.querySelector('#btnClearStatus').onclick = () => clearStatusFromChecked(all);
  classifyBar.querySelector('#btnSelectNone').onclick = () => {
    draft.checked = {};
    renderActionChecklist(actionsForOt(draft.otName));
  };
  classifyBar.querySelector('#btnSaveBatch').onclick = () => confirmBatch();
}

function applyStatusToChecked(statusKey, allList){
  const boxes = actionPanel.querySelectorAll('input[type=checkbox]:checked');
  if(boxes.length === 0){
    addMsg('Marque pelo menos uma ação antes de classificar.', 'bot');
    return;
  }
  const names = [];
  boxes.forEach(cb=>{
    const idx = Number(cb.getAttribute('data-idx'));
    const action = allList[idx];
    if(!action) return;
    draft.classifications[action] = statusKey;
    names.push(action);
  });
  // libera os checkboxes para o próximo grupo com outro status
  names.forEach(a => { delete draft.checked[a]; });
  addMsg(`${names.length} ação(ões) classificadas como ${STATUS_LABEL[statusKey]}. Pode marcar outras com outro status — o anterior fica guardado até salvar.`, 'bot');
  renderActionChecklist(actionsForOt(draft.otName));
}

function clearStatusFromChecked(allList){
  const boxes = actionPanel.querySelectorAll('input[type=checkbox]:checked');
  if(boxes.length === 0){
    addMsg('Marque as ações cujo status deseja limpar.', 'bot');
    return;
  }
  let n = 0;
  boxes.forEach(cb=>{
    const idx = Number(cb.getAttribute('data-idx'));
    const action = allList[idx];
    if(!action) return;
    if(draft.classifications[action]){
      delete draft.classifications[action];
      n++;
    }
    delete draft.checked[action];
  });
  addMsg(n ? `${n} status removido(s). Ficarão como Não inserida ao salvar.` : 'Nenhuma das marcadas tinha status.', 'bot');
  renderActionChecklist(actionsForOt(draft.otName));
}

function confirmBatch(){
  const entries = Object.entries(draft.classifications || {});
  if(entries.length === 0){
    addMsg('Classifique ao menos uma ação para salvar. As demais do plano ficam como Não inserida.', 'bot');
    return;
  }
  const counts = countClassifications();
  step = 'confirm_batch';
  hideActionUI();
  const byStatus = {
    concluida: entries.filter(([,s]) => s==='concluida').map(([a]) => a),
    nao_concluida: entries.filter(([,s]) => s==='nao_concluida').map(([a]) => a),
    atrasada: entries.filter(([,s]) => s==='atrasada').map(([a]) => a)
  };
  let lines = `Resumo antes de salvar (${entries.length} ações):\n`;
  lines += `• Concluída: ${counts.concluida}\n• Não concluída: ${counts.nao_concluida}\n• Atrasada: ${counts.atrasada}\n`;
  if(byStatus.atrasada.length) lines += `\nAtrasadas:\n` + byStatus.atrasada.map(a=>`  – ${a}`).join('\n');
  if(byStatus.concluida.length) lines += `\nConcluídas:\n` + byStatus.concluida.slice(0,8).map(a=>`  – ${a}`).join('\n') + (byStatus.concluida.length>8?`\n  … +${byStatus.concluida.length-8}`:'');
  if(byStatus.nao_concluida.length) lines += `\nNão concluídas:\n` + byStatus.nao_concluida.slice(0,8).map(a=>`  – ${a}`).join('\n') + (byStatus.nao_concluida.length>8?`\n  … +${byStatus.nao_concluida.length-8}`:'');
  lines += `\n\nAs não listadas deste OT ficam Não inserida.`;
  addMsg(lines, 'bot');
  clearChips();
  setChipRowMode('status');
  addChip('Confirmar e salvar', () => {
    saveBatch().catch((err) => {
      console.error('saveBatch', err);
      addMsg('Não foi possível salvar o lote. Tente de novo.', 'bot');
    });
  }, 'status-ok');
  addChip('Voltar e ajustar', () => {
    step = 'action_select';
    clearChips();
    renderActionChecklist(actionsForOt(draft.otName));
    updateNavButtons();
  });
  updateNavButtons();
}

async function ensureOtMatch(otName){
  let otMatch = ots.find(o => o.name.toLowerCase() === otName.toLowerCase());
  if(!otMatch){
    const key = OT_PREFIX + Date.now();
    await safeSet(key, otName, false);
    otMatch = {key, name: otName};
    ots.push(otMatch);
    renderOtList();
  }
  return otMatch;
}

async function upsertActionRecord({ubs, otMatch, actionText, status, editKey, date}){
  const prev = editKey ? actions.find(a => a.key === editKey) : null;
  const record = {
    ubs,
    otKey: otMatch.key,
    otName: otMatch.name,
    action: actionText,
    status,
    // Em edição, preserva a data original a menos que uma nova seja passada
    date: date || (prev && prev.date) || new Date().toISOString()
  };
  let key = editKey;
  if(!key){
    const existing = actions.find(a => a.ubs === ubs && a.otName === otMatch.name && a.action === actionText);
    key = existing ? existing.key : (ACTION_PREFIX + Date.now() + '_' + Math.random().toString(36).slice(2,7));
  }
  await safeSet(key, JSON.stringify(record), false);
  const idx = actions.findIndex(a=>a.key===key);
  if(idx >= 0) actions[idx] = {key, ...record};
  else actions.push({key, ...record});
  return key;
}

async function saveBatch(){
  const otMatch = await ensureOtMatch(draft.otName);
  const entries = Object.entries(draft.classifications || {});
  const classifiedSet = new Set(entries.map(([a]) => a));

  setBackupSchedulePaused(true);
  try{
    for(const [actionText, status] of entries){
      await upsertActionRecord({
        ubs: draft.ubs,
        otMatch,
        actionText,
        status
      });
    }

    // o que não ficou classificado neste salvamento volta a ser "não inserida" (remove do banco)
    const toRemove = actions.filter(a =>
      a.ubs === draft.ubs &&
      a.otName === otMatch.name &&
      !classifiedSet.has(a.action)
    );
    for(const a of toRemove){
      try{ await safeDelete(a.key, false); }catch(e){}
    }
    actions = actions.filter(a => !(a.ubs === draft.ubs && a.otName === otMatch.name && !classifiedSet.has(a.action)));
  } finally {
    setBackupSchedulePaused(false);
  }
  const batchFlush = await flushBackupNow();
  const batchOk = !!(batchFlush && batchFlush.ok);

  scheduleRenderAll();
  hideActionUI();
  clearChips();
  if(!batchOk){
    addMsg(`${entries.length} ação(ões) atualizadas na tela, mas o backup em arquivo falhou. Tente Ctrl+S.`, 'bot');
  } else {
    addMsg(`${entries.length} ação(ões) salvas. As demais deste OT/UBS ficam como Não inserida.`, 'bot');
  }
  addChip('Novo cadastro', () => startNewCadastro());
  addChip('Dashboard', () => showPage('dashboard'));
  addChip('Mesma UBS, outro OT', () => {
    const ubs = draft.ubs;
    resetCadastro(true);
    draft.ubs = ubs;
    addMsg(`UBS mantida: ${ubs}`, 'bot');
    askOt();
  });
  step = 'idle';
  updateNavButtons();
}

function statusKeyFromLabel(labelOrKey){
  if(!labelOrKey) return 'nao_concluida';
  const s = String(labelOrKey).toLowerCase().trim();
  if(s === 'concluida' || s.startsWith('conclu')) return 'concluida';
  if(s === 'atrasada' || s.startsWith('atras')) return 'atrasada';
  if(s === 'nao_concluida' || s.includes('não conclu') || s.includes('nao conclu')) return 'nao_concluida';
  return 'nao_concluida';
}

function askStatusSingle(){
  step = 'status_single';
  hideActionUI();
  const current = draft.editKey
    ? (STATUS_LABEL[statusKeyFromLabel(draft.currentStatus)] || draft.currentStatus || null)
    : null;
  if(current){
    addMsg(`Editando: "${draft.action}". Status atual: ${current}. Escolha o novo status.`, 'bot');
  } else {
    addMsg(`Ação: "${draft.action}". Qual o status?`, 'bot');
  }
  clearChips();
  setChipRowMode('status');
  addChip('Concluída', () => { draft.status = 'concluida'; confirmEntry(); }, 'status-ok');
  addChip('Não concluída', () => { draft.status = 'nao_concluida'; confirmEntry(); }, 'status-partial');
  addChip('Atrasada', () => { draft.status = 'atrasada'; confirmEntry(); }, 'status-pend');
  if(draft.editKey){
    addChip('Cancelar edição', () => { addMsg('Edição cancelada.', 'bot'); startNewCadastro(); });
  }
  updateNavButtons();
}

function confirmEntry(){
  step = 'confirm';
  const statusLabel = STATUS_LABEL[statusKeyFromLabel(draft.status)] || draft.status;
  addMsg(`Confirma? UBS: ${draft.ubs} | OT: ${draft.otName} | Ação: "${draft.action}" | Status: ${statusLabel}`, 'bot');
  clearChips();
  setChipRowMode('status');
  addChip('Salvar', () => {
    saveEntry().catch((err) => {
      console.error('saveEntry', err);
      addMsg('Não foi possível salvar. Tente de novo.', 'bot');
    });
  }, 'status-ok');
  addChip('Cancelar', () => { addMsg('Cancelado.', 'bot'); startNewCadastro(); });
  updateNavButtons();
}

async function saveEntry(){
  const otMatch = await ensureOtMatch(draft.otName);
  const status = statusKeyFromLabel(draft.status);
  const prev = draft.editKey ? actions.find(a => a.key === draft.editKey) : null;
  await upsertActionRecord({
    ubs: draft.ubs,
    otMatch,
    actionText: draft.action,
    status,
    editKey: draft.editKey,
    date: draft.date || (prev && prev.date) || undefined
  });
  // Garante mirror + status "Salvo às" mesmo se só houver localStorage
  let flushRes = null;
  let flushErr = null;
  try{ flushRes = await flushBackupNow(); }catch(e){ flushErr = e; }
  const flushOk = !flushErr && !!(flushRes && flushRes.ok);
  scheduleRenderAll();
  hideActionUI();
  clearChips();
  if(!flushOk){
    addMsg('O registro foi atualizado na tela, mas o backup em arquivo falhou. Tente Ctrl+S ou Dashboard → Exportar.', 'bot');
    addChip('Tentar salvar de novo', () => {
      flushBackupNow().then((res) => {
        if(res && res.ok) addMsg('Backup gravado com sucesso.', 'bot');
        else addMsg('Ainda não foi possível gravar o backup.', 'bot');
      }).catch(() => addMsg('Ainda não foi possível gravar o backup.', 'bot'));
    }, 'status-ok');
  } else {
    addMsg(draft.editKey ? 'Registro atualizado e salvo.' : 'Ação salva.', 'bot');
  }
  addChip('Novo cadastro', () => startNewCadastro());
  addChip('Editar outro', () => askEditPick());
  addChip('Dashboard', () => showPage('dashboard'));
  step = 'idle';
  updateNavButtons();
}

function handleGapItemClick(ubs, otName, item){
  showPage('cadastro');
  resetCadastro(true);
  draft = {
    ubs, otName,
    action: item.action,
    editKey: item.key || null,
    currentStatus: item.statusKey || null,
    classifications: {},
    checked: {}
  };
  addMsg(item.key
    ? `Editando: "${item.action}" — ${otName} (${ubs}).`
    : `Registrando: "${item.action}" — ${otName} (${ubs}).`, 'bot');
  askStatusSingle();
  chatBody.scrollTop = 0;
}

function startEditFromHistory(record){
  if(!record || !record.key){
    addMsg('Registro inválido para edição.', 'bot');
    return;
  }
  showPage('cadastro');
  resetCadastro(true);
  draft = {
    ubs: record.ubs,
    otName: record.otName,
    action: record.action,
    editKey: record.key,
    currentStatus: record.status,
    date: record.date,
    classifications: {},
    checked: {}
  };
  addMsg(`Editando registro: "${record.action}" (${record.ubs}).`, 'bot');
  askStatusSingle();
  chatBody.scrollTop = 0;
  try{ chatInput && chatInput.blur(); }catch(e){}
}

function renderEditPickList(){
  const q = (editPickQuery || '').trim().toLowerCase();
  let list = editPickCache;
  if(q){
    list = list.filter(a => {
      const blob = [a.ubs, a.otName, a.action, STATUS_LABEL[a.status] || a.status]
        .filter(Boolean).join(' ').toLowerCase();
      return blob.includes(q);
    });
  }
  const meta = document.getElementById('editPickMeta');
  const listEl = document.getElementById('editPickList');
  if(meta){
    meta.textContent = list.length
      ? `${list.length} registro(s)${q ? ' encontrados' : ' — toque em um para editar'}`
      : (q ? 'Nenhum registro para esta busca.' : 'Nenhum cadastro no histórico.');
  }
  if(!listEl) return;
  listEl.innerHTML = '';
  if(!list.length){
    listEl.innerHTML = `<p class="empty-note" style="padding:12px;">Nada para editar${q ? ' com esse filtro' : ''}.</p>`;
    return;
  }
  const max = 80;
  const frag = document.createDocumentFragment();
  list.slice(0, max).forEach(a => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'edit-pick-item';
    btn.setAttribute('data-key', a.key);
    const st = a.status || 'nao_concluida';
    const stLabel = STATUS_LABEL[st] || st;
    btn.innerHTML = `
      <div class="ep-top">
        <span class="ep-ubs"></span>
        <span class="ep-st ${st}"></span>
      </div>
      <div class="ep-action"></div>
      <div class="ep-ot"></div>
    `;
    btn.querySelector('.ep-ubs').textContent = a.ubs || '—';
    btn.querySelector('.ep-st').textContent = stLabel;
    btn.querySelector('.ep-action').textContent = a.action || '—';
    btn.querySelector('.ep-ot').textContent = a.otName || '';
    btn.onclick = () => startEditFromHistory(a);
    frag.appendChild(btn);
  });
  listEl.appendChild(frag);
  if(list.length > max){
    const more = document.createElement('p');
    more.className = 'empty-note';
    more.style.padding = '10px 12px';
    more.textContent = `Mostrando ${max} de ${list.length}. Use a busca para refinar.`;
    listEl.appendChild(more);
  }
}

function askEditPick(){
  showPage('cadastro');
  step = 'edit_pick';
  hideActionUI();
  clearChips();
  chatBody.innerHTML = '';
  editPickQuery = '';
  editPickCache = [...actions].sort((a,b)=> new Date(b.date)-new Date(a.date));
  updateNavButtons();

  if(actions.length === 0){
    addMsg('Não há cadastros no histórico para editar. Faça um novo cadastro primeiro.', 'bot');
    addChip('Novo cadastro', () => startNewCadastro());
    addChip('Dashboard', () => showPage('dashboard'));
    return;
  }

  addMsg('Escolha o registro que deseja editar. Use a busca se a lista for grande.', 'bot');
  actionPanel.style.display = 'block';
  actionPanel.innerHTML = `
    <div class="edit-pick-panel">
      <input type="search" class="edit-search" id="editPickSearch" placeholder="Buscar por UBS, OT, ação ou status…" autocomplete="off" />
      <div class="edit-pick-meta" id="editPickMeta"></div>
      <div class="edit-pick-list" id="editPickList"></div>
    </div>
  `;
  renderEditPickList();
  const search = document.getElementById('editPickSearch');
  if(search){
    search.value = '';
    search.oninput = () => {
      editPickQuery = search.value || '';
      renderEditPickList();
    };
    setTimeout(() => { try{ search.focus(); }catch(e){} }, 30);
  }
  addChip('Cancelar', () => startNewCadastro());
  addChip('Ir ao histórico', () => showPage('dashboard'));
}

function submitUserText(raw){
  const text = raw.trim();
  if(!text) return;
  addMsg(text, 'user');
  if(step === 'edit_pick'){
    editPickQuery = text;
    const search = document.getElementById('editPickSearch');
    if(search) search.value = text;
    renderEditPickList();
    addMsg('Filtrei a lista pelo que você digitou. Toque em um registro para editar.', 'bot');
    return;
  }
  if(step === 'ubs'){
    draft.ubs = text;
    askOt();
  } else if(step === 'ot'){
    const resolved = resolveOtName(text);
    if(resolved && resolved !== text){
      addMsg(`Reconheci "${text}" como ${resolved}.`, 'bot');
    }
    draft.otName = resolved || text;
    draft.classifications = {};
    draft.checked = {};
    askActionMulti();
  } else if(step === 'action_select'){
    // custom action typed
    if(!draft.classifications) draft.classifications = {};
    if(!draft.checked) draft.checked = {};
    draft.checked[text] = true;
    draft.classifications[text] = draft.classifications[text] || null;
    addMsg(`Ação personalizada adicionada à lista: "${text}". Marque-a e classifique o status.`, 'bot');
    if(!draft.classifications[text]) delete draft.classifications[text];
    draft.checked[text] = true;
    renderActionChecklist(actionsForOt(draft.otName));
  } else if(step === 'status_single'){
    draft.status = statusKeyFromLabel(text);
    confirmEntry();
  } else {
    addMsg('Use "Novo cadastro" para começar, ou "Editar" para alterar um registro.', 'bot');
  }
}

if(sendBtn) sendBtn.onclick = () => { submitUserText(chatInput.value); chatInput.value=''; };
if(chatInput) chatInput.addEventListener('keydown', e => { if(e.key==='Enter'){ submitUserText(chatInput.value); chatInput.value=''; }});
if(btnNew) btnNew.onclick = () => startNewCadastro();
if(btnBack) btnBack.onclick = () => goBack();
if(btnEditMode) btnEditMode.onclick = () => askEditPick();

// ---------- aggregation helpers ----------
function pct(done, total){ return total === 0 ? 0 : Math.round((done/total)*100); }
function barClass(p){ return p >= 70 ? 'sage' : (p >= 40 ? 'amber' : 'alert'); }

function groupBy(list, keyFn){
  const map = new Map();
  list.forEach(item=>{
    const k = keyFn(item);
    if(!map.has(k)) map.set(k, []);
    map.get(k).push(item);
  });
  return map;
}

function renderBarChart(container, groups){
  // groups: array of {label, total, done}
  if(groups.length === 0){
    container.innerHTML = '<p class="empty-note">Nenhuma ação registrada.</p>';
    return;
  }
  container.innerHTML = '';
  groups.sort((a,b)=> pct(b.done,b.total) - pct(a.done,a.total));
  groups.forEach(g=>{
    const p = pct(g.done, g.total);
    const row = document.createElement('div');
    row.innerHTML = `
      <div class="bar-row">
        <div class="label" title="${escHtml(g.label)}">${escHtml(g.label)}</div>
        <div class="bar-track"><div class="bar-fill ${barClass(p)}" style="width:${p}%"></div></div>
        <div class="bar-pct">${p}%</div>
      </div>
      <div class="bar-sub">${g.done} concluídas de ${g.total}${g.missing ? ' · ' + g.missing + ' não inseridas' : ''}</div>
    `;
    container.appendChild(row);
  });
}

// ---------- rendering ----------
function getDashboardFilters(){
  const ubs = (document.getElementById('ubsSelect')?.value || '').trim();
  const otName = (document.getElementById('ubsGapOtFilter')?.value || '').trim();
  return { ubs, otName };
}

function filteredActions(){
  const { ubs, otName } = getDashboardFilters();
  return actions.filter(a => {
    if(ubs && a.ubs !== ubs) return false;
    if(otName && a.otName !== otName) return false;
    return true;
  });
}

function updateFilterHint(){
  const hint = document.getElementById('filterHint');
  if(!hint) return;
  const { ubs, otName } = getDashboardFilters();
  const parts = [];
  parts.push(ubs ? `UBS: ${ubs}` : 'Todas as UBS');
  parts.push(otName ? `OT: ${otName}` : 'Todos os OTs');
  hint.textContent = '';
  hint.appendChild(document.createTextNode('Filtros ativos — '));
  const strong = document.createElement('b');
  strong.textContent = parts.join(' · ');
  hint.appendChild(strong);
  hint.appendChild(document.createTextNode('. Aplicados aos indicadores, gráficos, pendências e histórico.'));
}

function onDashboardFilterChange(){
  updateFilterHint();
  renderStats();
  renderOtChart();
  renderUbsChart();
  renderUbsOtDetail();
  renderTable();
}

function scheduleRenderAll(){
  if(renderAllTimer) clearTimeout(renderAllTimer);
  renderAllTimer = setTimeout(() => {
    renderAllTimer = null;
    renderAll();
  }, 40);
}

function renderAll(forceDashboard){
  refreshPlannerStatuses();
  // Dashboard pesado só quando a aba está aberta (evita travar o cadastro)
  const onDashboard = forceDashboard === true || currentPageName() === 'dashboard';
  if(onDashboard){
    renderUbsSelect();
    renderOtFilterSelect();
    updateFilterHint();
    renderStats();
    renderOtChart();
    renderUbsChart();
    renderUbsOtDetail();
    renderTable();
  }
  updatePersistBanner();
  updateSaveStatus();
}

/** Quantas ações-modelo ainda não foram inseridas, por UBS e por eixo (respeita os filtros do dashboard). */
function naoInseridaCounts(){
  const { ubs: filterUbs, otName: filterOt } = getDashboardFilters();
  const list = filteredActions();
  const registered = new Set(actions.map(a => a.ubs + '\0' + a.otName + '\0' + a.action));
  const activeUbs = filterUbs ? [filterUbs] : [...new Set(list.map(a => a.ubs))];
  const otScope = filterOt ? ots.filter(o => o.name === filterOt) : ots;
  const byUbs = new Map(), byOt = new Map();
  let total = 0;
  activeUbs.forEach(ubs => {
    otScope.forEach(otRec => {
      const entry = findOtBankEntry(otRec.name);
      if(!entry) return;
      entry.actions.forEach(actionText => {
        if(registered.has(ubs + '\0' + otRec.name + '\0' + actionText)) return;
        total++;
        byUbs.set(ubs, (byUbs.get(ubs) || 0) + 1);
        byOt.set(otRec.name, (byOt.get(otRec.name) || 0) + 1);
      });
    });
  });
  return { total, byUbs, byOt, activeUbs, otScope };
}

function renderStats(){
  const list = filteredActions();
  const { ubs: filterUbs, otName: filterOt } = getDashboardFilters();
  const ubsSet = new Set(list.map(a=>a.ubs));
  const otSet = new Set(list.map(a=>a.otName));
  const totalActions = list.length;
  const done = list.filter(a=>a.status==='concluida').length;
  const naoConcluida = list.filter(a=>a.status==='nao_concluida').length;
  const atrasada = list.filter(a=>a.status==='atrasada').length;
  const ni = naoInseridaCounts();
  const naoInserida = ni.total;
  const otScope = ni.otScope;

  const el = (id) => document.getElementById(id);
  if(el('statUbs')) el('statUbs').textContent = filterUbs
    ? ((list.length > 0 || naoInserida > 0) ? 1 : 0)
    : ubsSet.size;
  if(el('statOt')) el('statOt').textContent = filterOt
    ? 1
    : (filterUbs ? Math.max(otSet.size, otScope.filter(o => findOtBankEntry(o.name)).length) : ots.length);
  if(el('statTotal')) el('statTotal').textContent = totalActions;
  if(el('statDone')) el('statDone').textContent = done;
  if(el('statPartial')) el('statPartial').textContent = naoConcluida;
  if(el('statNaoInserida')) el('statNaoInserida').textContent = naoInserida;
  if(el('statPend')) el('statPend').textContent = atrasada;
}

// Os gráficos medem o concluído contra a BASE inteira: ação não inserida pesa no total.
function renderOtChart(){
  const list = filteredActions();
  const ni = naoInseridaCounts();
  const map = groupBy(list, a => a.otName);
  ni.byOt.forEach((_, name) => { if(!map.has(name)) map.set(name, []); });
  const groups = [...map.entries()].map(([label, items]) => {
    const missing = ni.byOt.get(label) || 0;
    return { label, total: items.length + missing, done: items.filter(i=>i.status==='concluida').length, missing };
  });
  renderBarChart(document.getElementById('otChart'), groups);
}

function renderUbsChart(){
  const list = filteredActions();
  const ni = naoInseridaCounts();
  const map = groupBy(list, a => a.ubs);
  ni.activeUbs.forEach(u => { if(!map.has(u)) map.set(u, []); });
  const groups = [...map.entries()].map(([label, items]) => {
    const missing = ni.byUbs.get(label) || 0;
    return { label, total: items.length + missing, done: items.filter(i=>i.status==='concluida').length, missing };
  }).filter(g => g.total > 0);
  renderBarChart(document.getElementById('ubsChart'), groups);
}

function renderUbsSelect(){
  const select = document.getElementById('ubsSelect');
  const current = select.value;
  const ubsSet = [...new Set([...knownUbs, ...actions.map(a=>a.ubs)])].sort();
  select.innerHTML = '<option value="">Todas</option>' +
    ubsSet.map(u => `<option value="${escHtml(u)}">${escHtml(u)}</option>`).join('');
  if(ubsSet.includes(current)) select.value = current;
  else select.value = '';
}
document.getElementById('ubsSelect').addEventListener('change', onDashboardFilterChange);

function renderOtFilterSelect(){
  const select = document.getElementById('ubsGapOtFilter');
  const current = select.value;
  select.innerHTML = '<option value="">Todos</option>' +
    ots.map(o => `<option value="${escHtml(o.name)}">${escHtml(o.name)}</option>`).join('');
  if(ots.some(o=>o.name===current)) select.value = current;
  else select.value = '';
}
document.getElementById('ubsGapOtFilter').addEventListener('change', onDashboardFilterChange);

let gapShowDone = false;
document.getElementById('gapShowDoneToggle').onclick = function(){
  gapShowDone = !gapShowDone;
  this.classList.toggle('active', gapShowDone);
  this.textContent = gapShowDone ? 'Ocultar concluídas' : 'Mostrar concluídas também';
  renderUbsOtDetail();
};

const ICO = {
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M5 13l4 4L19 7"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9"/><path d="M12 8v5M12 16h.01"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 3l9 16H3L12 3z"/><path d="M12 10v4M12 17h.01"/></svg>',
  inbox: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 3v10M8 9l4 4 4-4"/><path d="M5 17h14v4H5z"/></svg>'
};

const GAP_LABELS = {
  concluida: {label:'CONCLUÍDA', cls:'concluida', ico: ICO.check},
  nao_concluida: {label:'NÃO CONCLUÍDA', cls:'nao_concluida', ico: ICO.warn},
  atrasada: {label:'ATRASADA', cls:'atrasada', ico: ICO.alert},
  nao_inserida: {label:'NÃO INSERIDA', cls:'nao_inserida', ico: ICO.inbox}
};

function classifyGapItem(match, actionText){
  if(!match){
    return {action: actionText, statusKey: 'nao_inserida', key: null};
  }
  return {action: actionText, statusKey: match.status, key: match.key};
}

function computeGapForUbs(ubs){
  const registered = actions.filter(a=>a.ubs===ubs);
  // mapa O(1): otName + action -> record
  const byOtAction = new Map();
  registered.forEach(r => {
    byOtAction.set(r.otName + '\0' + r.action, r);
  });
  const groups = [];
  const seenOtNames = new Set();
  const ordered = [...ots].sort((a, b) => (otNumber(a.name) || 999) - (otNumber(b.name) || 999));
  ordered.forEach(o=>{
    seenOtNames.add(o.name);
    const entry = findOtBankEntry(o.name);
    const baseActions = entry ? entry.actions : [];
    const baseSet = new Set(baseActions);
    const items = baseActions.map(actionText => classifyGapItem(byOtAction.get(o.name + '\0' + actionText), actionText));
    registered.filter(r => r.otName === o.name && !baseSet.has(r.action))
      .forEach(r => items.push(classifyGapItem(r, r.action)));
    if(items.length) groups.push({otLabel: o.name, items});
  });
  const customOtNames = [...new Set(registered.map(r=>r.otName))].filter(n=>!seenOtNames.has(n));
  customOtNames.forEach(otName=>{
    const items = registered.filter(r=>r.otName===otName).map(r=>classifyGapItem(r, r.action));
    groups.push({otLabel: otName, items});
  });
  return groups;
}

function renderGapGroups(container, ubs, groups, headingHtml){
  const allItems = groups.flatMap(g=>g.items);
  const totalItems = allItems.length;
  const doneItems = allItems.filter(i=>i.statusKey==='concluida').length;
  const overallP = pct(doneItems, totalItems);
  if(headingHtml){
    container.insertAdjacentHTML('beforeend', headingHtml);
  } else {
    container.insertAdjacentHTML('beforeend',
      `<p class="section-lead"><b>${escHtml(ubs)}</b> — ${overallP}% concluído (${doneItems} de ${totalItems})</p>`
    );
  }

  if(groups.length === 0){
    container.insertAdjacentHTML('beforeend',
      '<p class="empty-note">Nenhum eixo cadastrado ainda — adicione OTs no painel "Gerenciar Eixos".</p>'
    );
    return;
  }

  let renderedAny = false;
  groups.forEach(g=>{
    const visibleItems = gapShowDone ? g.items : g.items.filter(i=>i.statusKey!=='concluida');
    if(visibleItems.length === 0 && !gapShowDone) return;
    renderedAny = true;
    const done = g.items.filter(i=>i.statusKey==='concluida').length;
    const header = document.createElement('div');
    header.className = 'gap-ot-header';
    header.innerHTML = `<span>${escHtml(g.otLabel)}</span><span style="font-family:var(--mono);font-weight:500;font-size:12px;color:var(--stone);">${done}/${g.items.length} concluídas</span>`;
    container.appendChild(header);
    if(visibleItems.length === 0){
      const p = document.createElement('p');
      p.className = 'empty-note';
      p.textContent = 'Todas as ações desse eixo estão concluídas.';
      container.appendChild(p);
      return;
    }
    visibleItems.forEach(item=>{
      const meta = GAP_LABELS[item.statusKey] || GAP_LABELS.nao_concluida;
      const row = document.createElement('div');
      row.className = 'gap-item gap-item-clickable';
      row.title = 'Toque para registrar ou atualizar essa ação no chat';
      row.innerHTML = `
        <span class="gap-action">${escHtml(item.action)}</span>
        <span class="gap-tag ${meta.cls}">${meta.ico}${meta.label}</span>
      `;
      row.onclick = () => handleGapItemClick(ubs, g.otLabel, item);
      container.appendChild(row);
    });
  });

  if(!renderedAny){
    container.insertAdjacentHTML('beforeend',
      '<p class="empty-note">Nenhuma pendência para os filtros atuais.</p>'
    );
  }
}

function renderUbsOtDetail(){
  const { ubs: filterUbs, otName: filterOt } = getDashboardFilters();
  const container = document.getElementById('ubsOtDetail');
  container.innerHTML = '';

  const ubsList = filterUbs
    ? [filterUbs]
    : [...new Set([
        ...actions.map(a => a.ubs),
        // UBS ativas no filtro atual (com registro)
      ])].sort();

  if(ubsList.length === 0){
    container.innerHTML = '<p class="empty-note">Nenhuma UBS com cadastro ainda. Faça um cadastro ou selecione uma UBS no filtro.</p>';
    return;
  }

  ubsList.forEach(ubs=>{
    let groups = computeGapForUbs(ubs);
    if(filterOt) groups = groups.filter(g => g.otLabel === filterOt);
    const hasVisible = groups.some(g =>
      gapShowDone || g.items.some(i => i.statusKey !== 'concluida')
    );
    // Na visão "Todas as UBS", pula UBS sem pendências (salvo se pediu ver concluídas)
    if(!filterUbs && !hasVisible) return;
    const heading = filterUbs
      ? null
      : `<div class="gap-ot-header" style="margin-top:18px;border-bottom-color:var(--accent);"><span>${escHtml(ubs)}</span><span style="font-family:var(--mono);font-weight:500;font-size:12px;color:var(--stone);">pendências</span></div>`;
    renderGapGroups(container, ubs, groups, heading);
  });

  if(!container.childElementCount){
    container.innerHTML = '<p class="empty-note">Nenhuma pendência para os filtros atuais.</p>';
  }
}

function renderTable(){
  const tbody = document.getElementById('tableBody');
  if(!tbody) return;
  let list = [...filteredActions()].sort((a,b)=> new Date(b.date) - new Date(a.date));
  if(showOnlyPending) list = list.filter(a=>a.status!=='concluida');
  const q = (historyQuery || '').trim().toLowerCase();
  if(q){
    list = list.filter(a => {
      const blob = [a.ubs, a.otName, a.action, STATUS_LABEL[a.status] || a.status, a.status]
        .filter(Boolean).join(' ').toLowerCase();
      return blob.includes(q);
    });
  }

  if(list.length === 0){
    tbody.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--stone);padding:22px;">Nenhum registro para mostrar.</td></tr>`;
    return;
  }
  const STAMP_HTML = {
    concluida: `<span class="stamp done">${ICO.check}CONCLUÍDA</span>`,
    nao_concluida: `<span class="stamp partial">${ICO.warn}NÃO CONCLUÍDA</span>`,
    atrasada: `<span class="stamp pending">${ICO.alert}ATRASADA</span>`
  };
  const frag = document.createDocumentFragment();
  // Limite de render: histórico grande sem virtualização ainda precisa ser rápido
  const maxRows = 300;
  const visible = list.slice(0, maxRows);
  visible.forEach(a=>{
    const tr = document.createElement('tr');
    const dt = new Date(a.date);
    const dtStr = Number.isNaN(dt.getTime())
      ? '—'
      : (dt.toLocaleDateString('pt-BR') + ' ' + dt.toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'}));
    const stamp = STAMP_HTML[a.status] || STAMP_HTML.nao_concluida;
    tr.innerHTML = `
      <td></td>
      <td><span class="ot-tag"></span></td>
      <td></td>
      <td>${stamp}</td>
      <td class="date-cell">${dtStr}</td>
      <td>
        <div class="row-actions">
          <button type="button" class="edit-btn" data-key="${escHtml(a.key)}">Editar</button>
          <button type="button" class="del-btn-tbl" data-key="${escHtml(a.key)}">Excluir</button>
        </div>
      </td>
    `;
    tr.children[0].textContent = a.ubs || '';
    tr.children[1].querySelector('.ot-tag').textContent = a.otName || '';
    tr.children[2].textContent = a.action || '';
    if(a.source === 'planner' && (a.prazo || a.progresso)){
      const sm = document.createElement('small');
      sm.style.cssText = 'display:block;color:var(--stone);margin-top:3px;';
      const prazoBr = a.prazo ? a.prazo.split('-').reverse().join('/') : '';
      sm.textContent = 'Planner: ' + [a.progresso, prazoBr && ('prazo ' + prazoBr)].filter(Boolean).join(' · ');
      tr.children[2].appendChild(sm);
    }
    frag.appendChild(tr);
  });
  tbody.innerHTML = '';
  tbody.appendChild(frag);
  if(list.length > maxRows){
    const tr = document.createElement('tr');
    tr.innerHTML = `<td colspan="6" style="text-align:center;color:var(--stone);padding:14px;">Mostrando ${maxRows} de ${list.length}. Use a busca para filtrar.</td>`;
    tbody.appendChild(tr);
  }
  tbody.querySelectorAll('.del-btn-tbl').forEach(btn=>{
    btn.onclick = async () => {
      const key = btn.getAttribute('data-key');
      await deleteActionWithUndo(key);
    };
  });
  tbody.querySelectorAll('.edit-btn').forEach(btn=>{
    btn.onclick = () => {
      const key = btn.getAttribute('data-key');
      const rec = actions.find(a=>a.key===key);
      if(rec) startEditFromHistory(rec);
      else alert('Registro não encontrado. Atualize a tela e tente de novo.');
    };
  });
}

function hideUndoToast(){
  const toast = document.getElementById('undoToast');
  if(toast) toast.classList.remove('show');
  if(undoTimer){ clearTimeout(undoTimer); undoTimer = null; }
  undoHandler = null;
}

function showUndoToast(message, onUndo){
  const toast = document.getElementById('undoToast');
  const text = document.getElementById('undoToastText');
  const btn = document.getElementById('undoToastBtn');
  if(!toast || !text || !btn) return;
  if(undoTimer) clearTimeout(undoTimer);
  undoHandler = onUndo;
  text.textContent = message;
  toast.classList.add('show');
  btn.onclick = async () => {
    const fn = undoHandler;
    hideUndoToast();
    if(fn) await fn();
  };
  undoTimer = setTimeout(() => hideUndoToast(), 8000);
}

async function deleteActionWithUndo(key){
  const rec = actions.find(a => a.key === key);
  if(!rec) return;
  actions = actions.filter(a => a.key !== key);
  try{ await safeDelete(key, false); }catch(e){}
  // Persistência imediata: exclusão não pode ficar só no debounce
  try{ await flushBackupNow(); }catch(_e){}
  scheduleRenderAll();
  showUndoToast('Cadastro excluído', async () => {
    const payload = actionPayload(rec);
    if(!actions.some(a => a.key === rec.key)){
      actions.push({ key: rec.key, ...payload });
    }
    await safeSet(rec.key, JSON.stringify(payload), false);
    try{ await flushBackupNow(); }catch(_e){}
    scheduleRenderAll();
  });
}

document.getElementById('filterToggle').onclick = function(){
  showOnlyPending = !showOnlyPending;
  this.classList.toggle('active', showOnlyPending);
  this.textContent = showOnlyPending ? 'Só pendentes ✓' : 'Só pendentes';
  renderTable();
};

const historySearchEl = document.getElementById('historySearch');
if(historySearchEl){
  historySearchEl.addEventListener('input', () => {
    historyQuery = historySearchEl.value || '';
    renderTable();
  });
}

// ---------- páginas Cadastro / Dashboard ----------
function showPage(name){
  document.querySelectorAll('.page').forEach(p => p.classList.toggle('active', p.id === 'page-' + name));
  document.querySelectorAll('.page-tab').forEach(t => t.classList.toggle('active', t.getAttribute('data-page') === name));
  if(name === 'dashboard') renderAll(true);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
document.querySelectorAll('.page-tab').forEach(tab=>{
  tab.onclick = () => showPage(tab.getAttribute('data-page'));
});
const btnGoDash = document.getElementById('btnGoDash');
const btnGoCadastro = document.getElementById('btnGoCadastro');
if(btnGoDash) btnGoDash.onclick = () => showPage('dashboard');
if(btnGoCadastro) btnGoCadastro.onclick = () => { showPage('cadastro'); startNewCadastro(); };

function csvCell(value){
  // Excel BR: limpa quebras, aspas e caracteres que bagunçam colunas
  let s = String(value == null ? '' : value)
    .replace(/\r\n/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  s = s.replace(/"/g, '""');
  return '"' + s + '"';
}

function downloadCsv(filename, rows){
  // BOM UTF-8 + separador ; (padrão Excel Brasil) = acentos e colunas corretas
  const sep = ';';
  const lines = rows.map(r => r.map(csvCell).join(sep));
  const csv = '\uFEFF' + lines.join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const stamp = new Date().toISOString().slice(0,10);
  a.href = url;
  a.download = filename.replace('.csv', '') + '_' + stamp + '.csv';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function formatStatusLabel(status){
  if(status === 'concluida') return 'Concluída';
  if(status === 'atrasada') return 'Atrasada';
  if(status === 'nao_inserida') return 'Não inserida';
  return 'Não concluída';
}

function formatDateBr(iso){
  if(!iso) return '';
  const d = new Date(iso);
  if(isNaN(d.getTime())) return '';
  const dd = String(d.getDate()).padStart(2,'0');
  const mm = String(d.getMonth()+1).padStart(2,'0');
  const yyyy = d.getFullYear();
  const hh = String(d.getHours()).padStart(2,'0');
  const mi = String(d.getMinutes()).padStart(2,'0');
  return dd + '/' + mm + '/' + yyyy + ' ' + hh + ':' + mi;
}

document.getElementById('exportBtn').onclick = function(){
  const rows = [['UBS','OT','Ação','Status','Data']];
  [...actions].sort((a,b)=> new Date(b.date) - new Date(a.date)).forEach(a=>{
    rows.push([a.ubs, a.otName, a.action, formatStatusLabel(a.status), formatDateBr(a.date)]);
  });
  if(rows.length === 1){
    alert('Não há registros cadastrados para exportar.');
    return;
  }
  downloadCsv('ubs_acoes_registro', rows);
};

document.getElementById('exportFullBtn').onclick = function(){
  const rows = [['UBS','OT','Ação','Status','Data']];
  const allUbs = [...new Set([...knownUbs, ...actions.map(a=>a.ubs)])].sort();
  allUbs.forEach(ubs=>{
    computeGapForUbs(ubs).forEach(g=>{
      g.items.forEach(item=>{
        const match = item.key ? actions.find(a=>a.key===item.key) : null;
        rows.push([
          ubs,
          g.otLabel,
          item.action,
          formatStatusLabel(item.statusKey),
          match ? formatDateBr(match.date) : ''
        ]);
      });
    });
  });
  downloadCsv('ubs_acoes_completo_plano', rows);
};

// ---------- load persisted data ----------
function applySnapshotToMemory(snap){
  if(!snap) return;
  ots = [];
  actions = [];
  if(Array.isArray(snap.ots)){
    for(const o of snap.ots){
      if(o && o.key && o.name) ots.push({ key: o.key, name: o.name });
    }
  }
  if(Array.isArray(snap.actions)){
    for(const a of snap.actions){
      if(!a || !a.key) continue;
      actions.push({
        key: a.key,
        ubs: a.ubs,
        otKey: a.otKey,
        otName: a.otName,
        action: a.action,
        status: ['concluida','nao_concluida','atrasada'].includes(a.status) ? a.status : 'nao_concluida',
        date: a.date,
        source: a.source === 'planner' ? 'planner' : undefined,
        progresso: a.progresso,
        prazo: a.prazo
      });
    }
  }
  // base de ações importada (se o backup tiver); senão fica a base padrão
  if(Array.isArray(snap.bank) && snap.bank.length){
    OT_BANK = sanitizeBank(snap.bank);
  }
}

async function rewriteLocalStorageFromMemory(){
  return mirrorLocalStorageFromMemory();
}

async function loadFromLocalStorageOnly(){
  ots = [];
  actions = [];
  const otKeys = await safeList(OT_PREFIX, false);
  if(otKeys && otKeys.keys && otKeys.keys.length){
    for(const key of otKeys.keys){
      const res = await safeGet(key, false);
      if(res && res.value) ots.push({key, name: res.value});
    }
  }
  const actKeys = await safeList(ACTION_PREFIX, false);
  if(actKeys && actKeys.keys && actKeys.keys.length){
    for(const key of actKeys.keys){
      const res = await safeGet(key, false);
      if(res && res.value){
        try{ actions.push({key, ...JSON.parse(res.value)}); }catch(e){}
      }
    }
  }
  try{
    const b = JSON.parse(localStorage.getItem('meta:bank') || 'null');
    if(Array.isArray(b) && b.length) OT_BANK = sanitizeBank(b);
  }catch(e){}
}

async function fetchSeedRecovered(){
  try{
    const res = await fetch('seed-recovered.json', { cache: 'no-store' });
    if(!res.ok) return null;
    const data = await res.json();
    if(!data || (!Array.isArray(data.actions) && !Array.isArray(data.ots))) return null;
    return data;
  }catch(e){
    console.error('seed-recovered', e);
    return null;
  }
}

function mergeSnapshotsPreferRicher(primary, secondary){
  const otMap = new Map();
  const actMap = new Map();
  const ingest = (snap) => {
    if(!snap) return;
    (snap.ots || []).forEach(o => {
      if(o && o.key) otMap.set(o.key, { key: o.key, name: o.name });
    });
    (snap.actions || []).forEach(a => {
      if(!a || !a.key) return;
      const prev = actMap.get(a.key);
      if(!prev){ actMap.set(a.key, a); return; }
      const prevT = Date.parse(prev.date || 0) || 0;
      const nextT = Date.parse(a.date || 0) || 0;
      if(nextT >= prevT) actMap.set(a.key, a);
    });
  };
  ingest(primary);
  ingest(secondary);
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    ots: Array.from(otMap.values()),
    bank: (primary && primary.bank) || (secondary && secondary.bank) || undefined,
    actions: Array.from(actMap.values())
  };
}

function snapshotActionCount(snap){
  return snap && Array.isArray(snap.actions) ? snap.actions.length : 0;
}

function showRecoverModal(candidate){
  return new Promise((resolve) => {
    const modal = document.getElementById('recoverModal');
    const body = document.getElementById('recoverBody');
    const pathEl = document.getElementById('recoverPath');
    const applyBtn = document.getElementById('recoverApplyBtn');
    const skipBtn = document.getElementById('recoverSkipBtn');
    if(!modal || !applyBtn || !skipBtn){
      resolve(false);
      return;
    }
    pendingRecover = candidate;
    const n = candidate.actionCount || 0;
    const when = candidate.updatedAt ? formatDateTimeBr(candidate.updatedAt) : null;
    body.textContent = n > 0
      ? `Encontramos um backup com ${n} ação(ões)${when ? ' (de ' + when + ')' : ''}. Deseja restaurar?`
      : 'Encontramos um arquivo de backup. Deseja restaurar?';
    pathEl.textContent = candidate.path || '';
    modal.hidden = false;

    const cleanup = (value) => {
      modal.hidden = true;
      applyBtn.onclick = null;
      skipBtn.onclick = null;
      pendingRecover = null;
      resolve(value);
    };
    applyBtn.onclick = () => cleanup(true);
    skipBtn.onclick = () => cleanup(false);
  });
}

async function finishLoadUI(opts){
  const options = opts || {};
  let persist = !!options.persist;
  const seededOts = await seedDefaultOts();
  if(seededOts) persist = true;
  await mirrorLocalStorageFromMemory();
  // Só regrava disco quando houve mudança real (migração / restauração / seed).
  // Regravar em toda abertura podia reintroduzir cópia antiga após exclusões.
  if(persist){
    await flushBackupNow();
  }
  renderOtList();
  renderAll();
  startNewCadastro();
  updatePersistBanner();
  updateSaveStatus();
  bindBackupButtons();
  maybeShowFirstTip();
}

function maybeShowFirstTip(){
  const tip = document.getElementById('firstTip');
  const btn = document.getElementById('firstTipOk');
  if(!tip || !btn) return;
  let seen = false;
  try{ seen = localStorage.getItem('meta:firstTipV1') === '1'; }catch(e){}
  if(seen){
    tip.classList.remove('show');
    return;
  }
  tip.classList.add('show');
  if(!btn._bound){
    btn._bound = true;
    btn.onclick = () => {
      try{ localStorage.setItem('meta:firstTipV1', '1'); }catch(e){}
      tip.classList.remove('show');
    };
  }
}

async function maybeRestoreFromProbe(){
  if(!hasDesktopBackup) return false;
  try{
    const probe = await window.painelApp.backup.probe();
    const best = probe && probe.best;
    if(!(best && best.actionCount > 0)) return false;
    const accept = await showRecoverModal(best);
    if(!accept) return false;
    const loaded = await window.painelApp.backup.loadFromPath(best.path);
    if(!(loaded && loaded.ok && loaded.data)) return false;
    applySnapshotToMemory(loaded.data);
    dataSourceLabel = 'restauração (' + (best.label || 'backup') + ')';
    if(loaded.data.updatedAt) lastSavedAt = new Date(loaded.data.updatedAt);
    if(loaded.data.seedFlags && loaded.data.seedFlags.altaLeiteV1){
      try{ localStorage.setItem('meta:seedAltaLeiteV1', '1'); }catch(e){}
    }
    return true;
  }catch(e){
    console.error(e);
    return false;
  }
}

async function maybeOfferAltaLeiteSeed(){
  const SEED_FLAG = 'meta:seedAltaLeiteV1';
  const DECLINED_FLAG = 'meta:seedAltaLeiteDeclinedV1';
  let seedAlreadyApplied = false;
  let seedDeclined = false;
  try{ seedAlreadyApplied = localStorage.getItem(SEED_FLAG) === '1'; }catch(e){}
  try{ seedDeclined = localStorage.getItem(DECLINED_FLAG) === '1'; }catch(e){}
  if(seedAlreadyApplied || seedDeclined) return false;
  if(actions.length > 0) return false;

  const seed = await fetchSeedRecovered();
  if(!(seed && Array.isArray(seed.actions) && seed.actions.length)) return false;

  const acceptSeed = hasDesktopBackup
    ? await showRecoverModal({
        actionCount: seed.actions.length,
        updatedAt: seed.exportedAt || null,
        path: 'Backup recuperado incluso neste app (UBS ALTA LEITE)',
        label: 'seed'
      })
    : true;

  if(acceptSeed){
    applySnapshotToMemory(seed);
    dataSourceLabel = 'restauração (Alta Leite)';
    try{ localStorage.setItem(SEED_FLAG, '1'); }catch(e){}
    return true;
  }
  try{ localStorage.setItem(DECLINED_FLAG, '1'); }catch(e){}
  return false;
}

async function loadAll(){
  let fileSnap = null;
  let fileMeta = null;
  let primaryPresent = false;

  // Desktop: arquivo principal = fonte da verdade (mesmo se estiver vazio)
  if(hasDesktopBackup){
    try{
      const loaded = await window.painelApp.backup.load();
      if(loaded && loaded.ok && loaded.data){
        fileSnap = loaded.data;
        fileMeta = loaded;
        primaryPresent = true;
      }
    }catch(e){ console.error(e); }
  }

  if(primaryPresent){
    applySnapshotToMemory(fileSnap);
    dataSourceLabel = 'arquivo (' + (fileMeta && fileMeta.source ? fileMeta.source : 'principal') + ')';
    if(fileSnap.updatedAt) lastSavedAt = new Date(fileSnap.updatedAt);
    if(fileSnap.seedFlags && fileSnap.seedFlags.altaLeiteV1){
      try{ localStorage.setItem('meta:seedAltaLeiteV1', '1'); }catch(e){}
    }

    // Principal existe (mesmo sem ações) = verdade. Não oferece probe automático
    // (senão, após apagar tudo, o modal voltaria a cada abertura).
    await finishLoadUI({ persist: false });
    return;
  }

  // Sem arquivo principal: migrar localStorage legado ou recuperar
  await loadFromLocalStorageOnly();
  if(actions.length > 0){
    dataSourceLabel = 'armazenamento local (legado)';
    await finishLoadUI({ persist: true });
    return;
  }

  if(await maybeRestoreFromProbe()){
    await finishLoadUI({ persist: true });
    return;
  }

  if(await maybeOfferAltaLeiteSeed()){
    await finishLoadUI({ persist: true });
    return;
  }

  // Primeira abertura limpa: cria eixos padrão e grava arquivo principal
  await finishLoadUI({ persist: true });
}

function updatePersistBanner(){
  const notice = document.getElementById('storageNotice');
  if(!notice) return;
  const desktop = !!(window.painelApp && window.painelApp.isDesktop);
  const nAct = actions.length;
  notice.classList.add('show');
  notice.innerHTML = `
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 13l4 4L19 7"/><circle cx="12" cy="12" r="9"/></svg>
    <span>${desktop
      ? `<strong>${nAct}</strong> ações · fonte: arquivo JSON · backup na Área de Trabalho`
      : `<strong>${nAct}</strong> ações neste computador`}</span>`;
}

function bindBackupButtons(){
  const exportBtn = document.getElementById('backupExportBtn');
  const importBtn = document.getElementById('backupImportBtn');
  const folderBtn = document.getElementById('backupFolderBtn');
  const desktopBtn = document.getElementById('backupDesktopBtn');
  if(exportBtn && !exportBtn._bound){
    exportBtn._bound = true;
    exportBtn.onclick = async () => {
      if(!hasDesktopBackup){
        // fallback browser: download snapshot
        const blob = new Blob([JSON.stringify(buildSnapshot(), null, 2)], {type:'application/json'});
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'painel-ubs-backup.json';
        a.click();
        return;
      }
      await flushBackupNow();
      const res = await window.painelApp.backup.exportCopy();
      if(res && res.ok) alert('Backup exportado:\n' + res.path);
    };
  }
  if(importBtn && !importBtn._bound){
    importBtn._bound = true;
    importBtn.onclick = async () => {
      if(!hasDesktopBackup){
        alert('Importação de backup JSON está disponível no app desktop.');
        return;
      }
      const res = await window.painelApp.backup.importFile();
      if(!res || res.canceled) return;
      if(!res.ok){
        alert(res.error || 'Falha ao importar backup.');
        return;
      }
      const incoming = res.actionCount != null
        ? res.actionCount
        : (Array.isArray(res.data && res.data.actions) ? res.data.actions.length : 0);
      const ok = confirm(
        `Importar backup com ${incoming} ação(ões)?\n` +
        `Agora você tem ${actions.length} ação(ões).\n` +
        `Os dados serão mesclados (nada é apagado automaticamente).`
      );
      if(!ok) return;
      if(res.data){
        const merged = mergeSnapshotsPreferRicher(res.data, { ots, actions });
        applySnapshotToMemory(merged);
      }
      await rewriteLocalStorageFromMemory();
      await flushBackupNow();
      dataSourceLabel = 'importação manual';
      renderOtList();
      renderAll(true);
      updatePersistBanner();
      updateSaveStatus();
      alert(`Backup importado. Agora há ${actions.length} ação(ões).`);
    };
  }
  if(desktopBtn && !desktopBtn._bound){
    desktopBtn._bound = true;
    desktopBtn.onclick = async () => {
      if(!hasDesktopBackup){
        alert('Pasta de backup na Área de Trabalho disponível apenas no app desktop.');
        return;
      }
      await flushBackupNow();
      await window.painelApp.backup.openDesktop();
    };
  }
  if(folderBtn && !folderBtn._bound){
    folderBtn._bound = true;
    folderBtn.onclick = async () => {
      if(!hasDesktopBackup){
        alert('Pasta de dados disponível apenas no app desktop.');
        return;
      }
      await window.painelApp.backup.openFolder();
    };
  }
}

window.addEventListener('keydown', (e) => {
  if((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 's'){
    e.preventDefault();
    flushBackupNow().then((res) => {
      if(res && res.ok){
        updateSaveStatus();
      }
    });
  }
});

window.addEventListener('beforeunload', () => {
  if(persistTimer){
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try{
    if(hasDesktopBackup && window.painelApp.backup.saveSync){
      const res = window.painelApp.backup.saveSync(buildSnapshot());
      if(res && res.ok){
        lastSavedAt = res.updatedAt ? new Date(res.updatedAt) : new Date();
        saveState = 'ok';
      }
    }
  }catch(e){}
});

// ======================================================================
// Importação de tabelas
//   Lado esquerdo (Cadastro) → planner = a REALIDADE medida
//   Lado direito (Eixos)     → base    = as ações-modelo de cada OT
// Regras e leitura de arquivo ficam em importador.js (testado em Node).
// ======================================================================
/** Base vinda de backup/localStorage: só texto, sem < >, tamanho limitado. */
function sanitizeBank(list){
  const clean = (v, max) => String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  return list
    .filter(e => e && typeof e.fullLabel === 'string' && Array.isArray(e.actions))
    .map(e => ({
      label: clean(e.label, 60),
      name: clean(e.name, 200),
      fullLabel: clean(e.fullLabel, 260),
      actions: e.actions.filter(a => typeof a === 'string').map(a => clean(a, 600)).filter(Boolean)
    }));
}

function escHtml(s){
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

const importModalEl = document.getElementById('importModal');
const importTitleEl = document.getElementById('importTitle');
const importBodyEl = document.getElementById('importBody');
const importOkBtn = document.getElementById('importOkBtn');
const importCancelBtn = document.getElementById('importCancelBtn');

function closeImportModal(){
  importModalEl.hidden = true;
  importOkBtn.onclick = null;
  importCancelBtn.onclick = null;
}

function openImportModal({ title, html, okText, onOk, onMount }){
  importTitleEl.textContent = title;
  importBodyEl.innerHTML = html;
  importOkBtn.style.display = onOk ? '' : 'none';
  importOkBtn.disabled = false;
  importOkBtn.textContent = okText || 'Importar';
  importCancelBtn.textContent = onOk ? 'Cancelar' : 'Fechar';
  importCancelBtn.onclick = closeImportModal;
  importOkBtn.onclick = async () => {
    importOkBtn.disabled = true;
    importOkBtn.textContent = 'Importando…';
    try{
      await onOk();
    }catch(e){
      console.error('importação', e);
      importBodyEl.insertAdjacentHTML('afterbegin', '<p class="import-err">Falhou: ' + escHtml(e && e.message || e) + '</p>');
      importOkBtn.disabled = false;
      importOkBtn.textContent = okText || 'Importar';
      return;
    }
    closeImportModal();
  };
  importModalEl.hidden = false;
  if(onMount) onMount(importBodyEl);
}

function showImportMessage(title, text){
  openImportModal({ title, html: '<p>' + escHtml(text) + '</p>' });
}

function pickTableFile(){
  return new Promise(resolve => {
    const input = document.getElementById('importFile');
    input.value = '';
    input.onchange = () => resolve((input.files && input.files[0]) || null);
    input.click();
  });
}

async function readTableRows(file){
  const buf = await file.arrayBuffer();
  if(/\.xlsx$/i.test(file.name)) return Importador.readXlsx(buf);
  return Importador.parseCsv(Importador.decodeBytes(buf));
}

function allUbsNames(){
  return [...new Set([...knownUbs, ...actions.map(a => a.ubs)])].sort();
}

const IMPORT_HELP_RULES = `
  <p class="import-note"><b>Como o status é definido:</b>
  <b>Concluído</b> no planner → Concluída · <b>Em andamento</b> ou <b>Não iniciado</b> com prazo vencido → Atrasada ·
  <b>Em andamento</b> ou <b>Não iniciado</b> dentro do prazo → Não concluída ·
  ação da base que não está no planner → Não inserida.</p>`;

// ---------- LADO ESQUERDO: planner (realidade) ----------
async function startPlannerImport(){
  const file = await pickTableFile();
  if(!file) return;
  let table;
  try{
    table = Importador.toTable(await readTableRows(file));
  }catch(e){
    showImportMessage('Não consegui ler o arquivo', e.message || String(e));
    return;
  }
  const c = table.cols;
  if(!c || c.acao < 0 || c.progresso < 0){
    showImportMessage('Tabela não reconhecida',
      'Preciso das colunas "acao" e "progresso" (e, de preferência, "grupo", "prazo_conclusao" e "nomeCNES"). ' +
      'Colunas encontradas: ' + (table.headers || []).filter(Boolean).join(', '));
    return;
  }
  showPlannerPreview(file, table, '');
}

function showPlannerPreview(file, table, defaultUbs){
  const plan = Importador.planPlanner(table, {
    bank: OT_BANK,
    ots: ots.map(o => o.name),
    knownUbs: allUbsNames(),
    today: Importador.todayIso(),
    defaultUbs
  });

  if(plan.needsUbs){
    openImportModal({
      title: 'Importar planner',
      html: `<p>O arquivo <b>${escHtml(file.name)}</b> não tem a coluna da UBS. De qual UBS é este planner?</p>
        <div class="modal-input-wrap"><select id="importUbsSel" class="import-select">
          <option value="">Escolha a UBS…</option>
          ${allUbsNames().map(u => `<option value="${escHtml(u)}">${escHtml(u)}</option>`).join('')}
        </select></div>`,
      onMount: body => {
        body.querySelector('#importUbsSel').onchange = (e) => {
          if(e.target.value) showPlannerPreview(file, table, e.target.value);
        };
      }
    });
    return;
  }
  if(!plan.items.length){
    showImportMessage('Nada para importar', 'Não encontrei nenhuma linha válida (ação + UBS) neste arquivo.');
    return;
  }

  const rowsHtml = plan.perUbs.map(u => {
    const replaced = actions.filter(a => a.ubs === u.ubs).length;
    return `<tr>
      <td>${escHtml(u.ubs)}${replaced ? `<br><small>substitui ${replaced} registro(s) atual(is)</small>` : '<br><small>sem registros atuais no painel</small>'}</td>
      <td>${u.total}</td><td>${u.concluida}</td><td>${u.nao_concluida}</td><td>${u.atrasada}</td><td>${u.naoInserida}</td></tr>`;
  }).join('');

  let notes = '';
  if(plan.newOts.length) notes += `<p class="import-note">Eixos novos que serão criados: ${plan.newOts.map(escHtml).join(', ')}.</p>`;
  if(plan.duplicates) notes += `<p class="import-note">${plan.duplicates} linha(s) repetida(s) do planner foram ignoradas (vale a editada por último).</p>`;
  if(plan.unmatched.length){
    notes += `<p class="import-note"><b>${plan.unmatched.length} ação(ões) do planner não estão na base</b> de ações. Entram assim mesmo, como extras do eixo:</p>
      <ul class="import-list">${plan.unmatched.slice(0, 10).map(x => `<li>${escHtml(x.ot.split('—')[0].trim())}: ${escHtml(x.acao.length > 110 ? x.acao.slice(0, 110) + '…' : x.acao)}</li>`).join('')}
      ${plan.unmatched.length > 10 ? `<li>… e mais ${plan.unmatched.length - 10}</li>` : ''}</ul>`;
  }
  if(plan.skipped) notes += `<p class="import-note">${plan.skipped} linha(s) sem ação ou sem UBS foram puladas.</p>`;

  openImportModal({
    title: 'Importar planner (realidade)',
    html: `<p>Arquivo: <b>${escHtml(file.name)}</b></p>
      <table class="import-table"><thead><tr><th>UBS</th><th>Linhas</th><th>Concl.</th><th>Não concl.</th><th>Atrasadas</th><th>Não inseridas</th></tr></thead><tbody>${rowsHtml}</tbody></table>
      ${notes}${IMPORT_HELP_RULES}
      <p class="import-note">Os registros atuais dessas UBS serão substituídos pelo planner. Dá para desfazer logo depois.</p>`,
    okText: `Importar ${plan.items.length} ações`,
    onOk: () => applyPlannerPlan(plan)
  });
}

async function applyPlannerPlan(plan){
  const ubsSet = new Set(plan.perUbs.map(u => u.ubs));
  const prev = actions.filter(a => ubsSet.has(a.ubs)).map(a => ({ ...a }));
  const added = [];
  setBackupSchedulePaused(true);
  try{
    for(const a of prev) await safeDelete(a.key, false);
    actions = actions.filter(a => !ubsSet.has(a.ubs));
    const otCache = new Map();
    const now = new Date().toISOString();
    for(const it of plan.items){
      let m = otCache.get(it.otName);
      if(!m){ m = await ensureOtMatch(it.otName); otCache.set(it.otName, m); }
      const key = ACTION_PREFIX + Date.now() + '_' + Math.random().toString(36).slice(2,7);
      const rec = {
        ubs: it.ubs, otKey: m.key, otName: m.name, action: it.action, status: it.status,
        date: it.date || now, source: 'planner', progresso: it.progresso || '', prazo: it.prazo || null
      };
      await safeSet(key, JSON.stringify(actionPayload(rec)), false);
      const full = { key, ...rec };
      actions.push(full);
      added.push(full);
    }
  } finally {
    setBackupSchedulePaused(false);
  }
  await flushBackupNow();
  renderOtList();
  showPage('dashboard');
  if(plan.perUbs.length === 1){
    const sel = document.getElementById('ubsSelect');
    if(sel){ sel.value = plan.perUbs[0].ubs; onDashboardFilterChange(); }
  }
  showUndoToast(`Planner importado: ${plan.items.length} ações`, async () => {
    const addedKeys = new Set(added.map(a => a.key));
    for(const a of added) await safeDelete(a.key, false);
    actions = actions.filter(a => !addedKeys.has(a.key));
    for(const a of prev){
      await safeSet(a.key, JSON.stringify(actionPayload(a)), false);
      actions.push(a);
    }
    await flushBackupNow();
    renderOtList();
    renderAll(true);
  });
}

// ---------- LADO DIREITO: base de ações (modelo) ----------
async function startBaseImport(){
  const file = await pickTableFile();
  if(!file) return;
  let table;
  try{
    table = Importador.toTable(await readTableRows(file));
  }catch(e){
    showImportMessage('Não consegui ler o arquivo', e.message || String(e));
    return;
  }
  const plan = Importador.planBase(table, { bank: OT_BANK });
  if(plan.error || !plan.entries.length){
    showImportMessage('Tabela não reconhecida', plan.error || 'Nenhuma ação encontrada.');
    return;
  }
  const rowsHtml = plan.diff.map(d => `<tr>
    <td>${escHtml(d.fullLabel)}${d.isNew ? ' <small>(eixo novo)</small>' : ''}</td>
    <td>${d.before}</td><td>${d.after}</td><td>+${d.added}</td><td>−${d.removed}</td></tr>`).join('');
  const total = plan.entries.reduce((n, e) => n + e.actions.length, 0);
  const removed = plan.diff.reduce((n, d) => n + d.removed, 0);
  const before = plan.diff.reduce((n, d) => n + d.before, 0);
  const warn = (removed > 0 && before > 0 && removed / before >= 0.3)
    ? `<p class="import-err">Atenção: ${removed} das ${before} ações-modelo atuais saem da base. Se esta tabela for parcial, cancele (ou use Desfazer depois).</p>`
    : '';
  openImportModal({
    title: 'Importar base de ações (modelo)',
    html: `${warn}<p>Arquivo: <b>${escHtml(file.name)}</b> — ${plan.entries.length} eixo(s), ${total} ações.</p>
      <table class="import-table"><thead><tr><th>Eixo</th><th>Antes</th><th>Depois</th><th>Novas</th><th>Saem</th></tr></thead><tbody>${rowsHtml}</tbody></table>
      <p class="import-note">Só os eixos que estão na tabela são atualizados; os demais ficam como estão.
      Registros já cadastrados cujo texto seja quase igual a uma ação nova são religados a ela automaticamente.</p>
      ${IMPORT_HELP_RULES}`,
    okText: 'Atualizar a base',
    onOk: () => applyBasePlan(plan)
  });
}

async function applyBasePlan(plan){
  let realigned = 0;
  // cópia para o Desfazer: base antiga + texto antigo dos registros religados
  const prevBank = JSON.parse(JSON.stringify(OT_BANK));
  const prevOtCount = ots.length;
  const prevText = new Map(actions.map(a => [a.key, a.action]));
  setBackupSchedulePaused(true);
  try{
    for(const e of plan.entries){
      const num = otNumber(e.label);
      let cur = Importador.bankEntryByNumber(OT_BANK, num) || OT_BANK.find(x => x.fullLabel === e.fullLabel);
      if(cur){
        cur.actions = e.actions.slice();
        if(e.name && !cur.name) cur.name = e.name;
      } else {
        cur = { label: e.label, name: e.name, actions: e.actions.slice(), fullLabel: e.fullLabel };
        OT_BANK.push(cur);
      }
      const otRec = (num && ots.find(o => otNumber(o.name) === num)) || await ensureOtMatch(cur.fullLabel);
      // religa registros cujo texto mudou pouco em relação à nova ação-modelo
      const baseNorm = cur.actions.map(a => ({ text: a, norm: Importador.normText(a) }));
      const used = new Set(actions.filter(a => a.otName === otRec.name && cur.actions.includes(a.action)).map(a => a.ubs + '\0' + a.action));
      for(const a of actions.filter(x => x.otName === otRec.name && !cur.actions.includes(x.action))){
        const n = Importador.normText(a.action);
        let best = null, bestSc = 0;
        for(const b of baseNorm){
          if(used.has(a.ubs + '\0' + b.text)) continue;
          const sc = Importador.actionScore(n, b.norm);
          if(sc > bestSc){ bestSc = sc; best = b; }
        }
        if(best && bestSc >= Importador.MATCH_MIN){
          a.action = best.text;
          used.add(a.ubs + '\0' + best.text);
          await safeSet(a.key, JSON.stringify(actionPayload(a)), false);
          realigned++;
        }
      }
    }
  } finally {
    setBackupSchedulePaused(false);
  }
  await flushBackupNow();
  renderOtList();
  renderAll(true);
  showUndoToast(`Base atualizada (${plan.entries.length} eixo(s))` + (realigned ? ` · ${realigned} registro(s) religado(s)` : ''), async () => {
    OT_BANK = prevBank;
    for(const a of actions){
      if(prevText.has(a.key) && prevText.get(a.key) !== a.action){
        a.action = prevText.get(a.key);
        await safeSet(a.key, JSON.stringify(actionPayload(a)), false);
      }
    }
    // eixos que a importação criou do zero (sem registros) saem de novo
    const extra = ots.slice(prevOtCount).filter(o => !actions.some(a => a.otName === o.name));
    for(const o of extra){ await safeDelete(o.key, false); ots = ots.filter(x => x.key !== o.key); }
    await flushBackupNow();
    renderOtList();
    renderAll(true);
  });
}

// Status do planner acompanha o calendário: "em andamento" vira "atrasada" sozinho quando o prazo passa.
function refreshPlannerStatuses(){
  const today = Importador.todayIso();
  let changed = false;
  for(const a of actions){
    if(a.source !== 'planner') continue;
    const st = Importador.statusFromPlanner(a.progresso, a.prazo, today);
    if(st !== a.status){ a.status = st; changed = true; }
  }
  if(changed) scheduleBackup();
  return changed;
}

document.getElementById('btnImportPlanner').onclick = startPlannerImport;
document.getElementById('btnImportBase').onclick = startBaseImport;

loadAll();
(function showPersistBanner(){
  updatePersistBanner();
})();
