import type { EducationalArticle, FeedCategory, FeedItem, Party, Politician } from '../../types';
import { indexPropositions, OFFICIAL_THEMES, PROPOSAL_TYPES, hasClearOutcome, votingPropositionId, votingTitle } from '../../domain/legislative/feed.js';
import { cleanText, deputyRole, formatBrazilianDate, formatPersonName, normalizeSex, stableNegativeId } from '../../domain/legislative/text.js';
import type { SexCode } from '../../domain/legislative/text.js';
import { createCircuitBreaker, hostOf, jitteredDelay } from '../../domain/legislative/upstream.js';
import { parseSenadoresList, SENADO_SENADORES_URL } from '../../domain/legislative/senado.js';
import { readServerCache, writeServerCache } from './serverCache.js';

const BASE_URL_CAMARA = 'https://dadosabertos.camara.leg.br/api/v2';
const APP_ORIGIN = (process.env.APP_PUBLIC_URL || 'https://papo-reto-beige.vercel.app').replace(/\/+$/, '');
const CAMARA_PROXY_BASE_URL = `${APP_ORIGIN}/api/camara`;
const UPSTREAM_TIMEOUT_MS = 15000;
const OPTIONAL_TIMEOUT_MS = 6_000;
const SENADO_TIMEOUT_MS = 12000;
const DEPUTY_DETAIL_TIMEOUT_MS = 2500;
const DEPUTY_SEX_ENRICHMENT_CONCURRENCY = 24;
const DEPUTY_SEX_ENRICHMENT_BUDGET_MS = 9000;
const DEPUTY_SEX_CACHE_KEY = 'deputy-sex-cache-v1';
const DEPUTY_SEX_BULK_FILE_URL = 'https://dadosabertos.camara.leg.br/arquivos/deputados/json/deputados.json';
const DEPUTY_SEX_BULK_FILE_TIMEOUT_MS = 10000;

const PARTY_FALLBACK: Record<string, { nome: string; ideology: 'Esquerda' | 'Centro' | 'Direita' }> = {
  PT: { nome: 'Partido dos Trabalhadores', ideology: 'Esquerda' },
  PL: { nome: 'Partido Liberal', ideology: 'Direita' },
  PP: { nome: 'Progressistas', ideology: 'Centro' },
  MDB: { nome: 'Movimento Democrático Brasileiro', ideology: 'Centro' },
  PSD: { nome: 'Partido Social Democrático', ideology: 'Centro' },
  REPUBLICANOS: { nome: 'Republicanos', ideology: 'Direita' },
  UNIÃO: { nome: 'União Brasil', ideology: 'Direita' },
  PSB: { nome: 'Partido Socialista Brasileiro', ideology: 'Esquerda' },
  PDT: { nome: 'Partido Democrático Trabalhista', ideology: 'Esquerda' },
  PSOL: { nome: 'Partido Socialismo e Liberdade', ideology: 'Esquerda' },
  NOVO: { nome: 'Partido Novo', ideology: 'Direita' },
  PSDB: { nome: 'Partido da Social Democracia Brasileira', ideology: 'Centro' },
};

export type LegislativeBootstrap = {
  politicians: Politician[];
  feedItems: FeedItem[];
  parties: Party[];
  articles: EducationalArticle[];
  generatedAt: string;
  partial: boolean;
  warnings: string[];
  sources: Record<string, { ok: boolean; count: number; fallback?: boolean }>;
};

const normalize = (text: string) => text.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

const sentenceCase = (text: string) => {
  const cleaned = text.trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
};

const cleanOfficialText = (text?: string | null) => {
  if (!text) return '';
  return text
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{2,}/g, '\n')
    .trim();
};

const stripGuestList = (text: string) => {
  return cleanOfficialText(text)
    .replace(/\b(convidados?|participantes?|expositores?|mesa de convidados)\s*:?\s*[\s\S]*$/i, '')
    .replace(/\n\s*\d+\)\s+[\s\S]*$/i, '')
    .replace(/\(\s*req(?:uerimento)?[^)]*\)/gi, '')
    .replace(/\breq\.?\s*\d+\/\d{4}\s*[A-Z]*\b/gi, '')
    .trim();
};

const isGenericAgendaText = (text: string) => {
  const normalized = normalize(text);
  return /discussao e votacao de propostas legislativas/.test(normalized)
    || /reuniao deliberativa/.test(normalized)
    || /^audiencia publica$/.test(normalized);
};

const extractEventSubject = (description?: string | null) => {
  const withoutGuests = stripGuestList(description || '');
  const firstLine = withoutGuests
    .split('\n')
    .map(line => line.trim())
    .find(line => line.length > 0) || '';

  const subject = firstLine
    .replace(/^debater?\s+(sobre\s+)?/i, '')
    .replace(/^debate\s+(sobre\s+)?/i, '')
    .replace(/^tema:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  return sentenceCase(subject);
};

const compactTitle = (text: string, fallback: string) => {
  const cleaned = sentenceCase(text);
  if (!cleaned || isGenericAgendaText(cleaned)) return fallback;
  if (cleaned.length <= 78) return cleaned;
  const beforeColon = cleaned.split(':')[0];
  if (beforeColon.length >= 24 && beforeColon.length <= 78) return beforeColon;
  return cleaned;
};

const buildEventItem = (event: any): FeedItem | null => {
  const subject = extractEventSubject(event.descricao);
  const organ = event.orgaos?.[0]?.sigla || event.orgaos?.[0]?.nomeResumido || event.siglaOrgao;
  const fallbackTitle = organ ? `Pauta legislativa em ${organ}` : event.descricaoTipo || 'Atividade Legislativa';
  const title = compactTitle(subject, fallbackTitle);
  const originalDescription = cleanOfficialText(event.descricao || event.localCamara?.nome || event.descricaoTipo || '');
  const topic = isGenericAgendaText(subject) ? '' : subject;

  if (!topic && isGenericAgendaText(originalDescription)) return null;

  const typeLabel = event.descricaoTipo || 'Evento legislativo';
  const location = event.localCamara?.nome || event.localExterno || '';
  const summary = topic
    ? `${typeLabel} para discutir ${topic.charAt(0).toLowerCase()}${topic.slice(1)}.`
    : `${typeLabel} da Câmara com pauta registrada na fonte oficial.`;
  const whyItMatters = topic
    ? `Ajuda a antecipar quais temas podem virar pressão política, relatório ou votação nas próximas etapas.`
    : `Indica movimentação de comissão, mas a pauta oficial ainda tem pouco detalhe público.`;
  const nextStep = event.situacao === 'Convocada'
    ? 'Acompanhar a reunião e verificar se surgem requerimentos, relatórios ou votação.'
    : 'Consultar o registro oficial para ver encaminhamentos e documentos publicados.';
  const priority = (topic ? 30 : 5)
    + (event.descricaoTipo?.toLowerCase().includes('audiência') ? 12 : 0)
    + (event.situacao === 'Convocada' ? 8 : 0)
    + Math.min(20, Math.floor(originalDescription.length / 180));

  return {
    id: event.id,
    type: 'evento',
    title,
    date: formatBrazilianDate(event.dataHoraInicio),
    description: summary,
    originalDescription,
    summary,
    whyItMatters,
    nextStep,
    status: event.situacao || undefined,
    sourceUrl: `https://www.camara.leg.br/eventos-sessoes-e-reunioes/evento/${event.id}`,
    organ,
    location,
    eventUrl: event.urlRegistro,
    agendaDocumentUrl: event.urlDocumentoPauta,
    eventOrgans: (event.orgaos || []).map((item: any) => item.sigla || item.nomeResumido || item.nome).filter(Boolean),
    priority,
  } as FeedItem;
};

const limitSummary = (summary: string) => summary.length > 180 ? `${summary.slice(0, 177).trim()}...` : summary;

const buildLegislativeInsight = (kind: 'vote' | 'proposition', text?: string | null) => {
  const cleaned = sentenceCase(cleanOfficialText(text || ''));
  const base = cleaned || 'Movimentação legislativa registrada pela Câmara.';
  const summary = kind === 'proposition'
    ? `Nova proposta apresentada: ${base}`
    : `Movimentação de votação: ${base}`;
  const whyItMatters = kind === 'proposition'
    ? 'Pode alterar regras públicas se avançar nas comissões, no plenário e nas etapas seguintes.'
    : 'Mostra o andamento real da pauta e ajuda a identificar temas que estão ganhando prioridade política.';
  const nextStep = kind === 'proposition'
    ? 'Acompanhar distribuição, relatoria e parecer nas comissões.'
    : 'Verificar o resultado, os votos e se a matéria segue para nova etapa.';

  return {
    summary: limitSummary(summary),
    whyItMatters,
    nextStep,
  };
};

const ARTICLE_STYLES = [
  { colorFrom: 'from-picture', colorTo: 'to-midnight', icon: 'Lightbulb' },
  { colorFrom: 'from-nuit', colorTo: 'to-blue-900', icon: 'ScrollText' },
  { colorFrom: 'from-green-700', colorTo: 'to-emerald-950', icon: 'Banknote' },
  { colorFrom: 'from-amber-700', colorTo: 'to-orange-900', icon: 'ScrollText' },
  { colorFrom: 'from-sky-700', colorTo: 'to-blue-950', icon: 'Lightbulb' },
  { colorFrom: 'from-lime-700', colorTo: 'to-green-900', icon: 'Banknote' },
];

const CATEGORY_TOPIC: Record<FeedCategory, { topic: string; legislation: string; impact: string; icon?: string }> = {
  education: {
    topic: 'Educação',
    legislation: 'CF/88, art. 205 a 214; LDB e Plano Nacional de Educação.',
    impact: 'Pode afetar escolas, famílias, orçamento educacional e regras de ensino.',
  },
  health: {
    topic: 'Saúde',
    legislation: 'CF/88, art. 196 a 200; leis orgânicas do SUS.',
    impact: 'Pode afetar atendimento, hospitais, prevenção, orçamento do SUS e acesso a tratamentos.',
  },
  economy: {
    topic: 'Economia',
    legislation: 'CF/88, art. 145 a 169; regras tributárias, fiscais e orçamentárias.',
    impact: 'Pode afetar impostos, gastos públicos, empresas, empregos e preços na vida cotidiana.',
    icon: 'Banknote',
  },
  security: {
    topic: 'Segurança',
    legislation: 'CF/88, art. 5º e art. 144; legislação penal e de segurança pública.',
    impact: 'Pode afetar policiamento, prevenção, direitos individuais e combate ao crime.',
  },
  work: {
    topic: 'Trabalho',
    legislation: 'CF/88, art. 6º e art. 7º; CLT e legislação previdenciária.',
    impact: 'Pode afetar salário, contratos, proteção trabalhista, fiscalização e direitos sociais.',
  },
  environment: {
    topic: 'Meio Ambiente',
    legislation: 'CF/88, art. 225; Código Florestal e normas ambientais.',
    impact: 'Pode afetar fiscalização ambiental, uso do solo, água, clima e atividades econômicas.',
  },
  justice: {
    topic: 'Legislação',
    legislation: 'CF/88, art. 59 a 69; processo legislativo e controle constitucional.',
    impact: 'Ajuda a entender como uma proposta pode virar regra obrigatória para todos.',
    icon: 'ScrollText',
  },
  activity: {
    topic: 'Congresso',
    legislation: 'CF/88, art. 44 a 69; Regimento Interno da Câmara e do Senado.',
    impact: 'Mostra onde a agenda política está se movendo e quais temas merecem acompanhamento.',
  },
};

const articleTitleForItem = (item: FeedItem) => {
  if (item.type === 'evento') return `Entenda a pauta: ${item.title}`;
  if (/^PL|^PEC|^PLP|^MPV|^PDL/i.test(item.title)) return `Como acompanhar ${item.title}`;
  return `O que está em jogo: ${item.title}`;
};

const buildArticleText = (item: FeedItem, topic: string) => {
  const subject = item.summary || item.description || item.title;
  const why = item.whyItMatters || 'O tema pode influenciar decisões públicas, prioridades de governo e serviços usados pela população.';
  const next = item.nextStep || 'Acompanhe a tramitação, os pareceres e as próximas votações na fonte oficial.';
  const organ = item.organ ? ` A discussão aparece vinculada a ${item.organ}.` : '';

  return [
    `**O que aconteceu:** ${subject}${organ}`,
    `**Por que isso importa:** ${why}`,
    `**Como acompanhar:** ${next} Use a fonte oficial para verificar documentos, autores, convidados e mudanças na tramitação.`,
    `**Tema central:** ${topic}. Entender esse assunto ajuda a separar notícia, opinião e decisão formal do Congresso.`
  ].join('\n\n');
};

const buildStaticEducationArticles = (generatedAt: string): EducationalArticle[] => [
  {
    id: 9001,
    title: 'Como um projeto vira lei',
    text: '**Entrada:** uma proposta pode nascer na Câmara, Senado, Executivo ou iniciativa popular.\n\n**Análise:** passa por comissões, recebe relator e pode ser alterada por emendas.\n\n**Decisão:** se aprovada nas Casas, segue para sanção ou veto presidencial. O ponto importante é acompanhar parecer, votação e texto final, não só o título da proposta.',
    topic: 'Legislação',
    legislation: 'CF/88, art. 59 a 69.',
    impact: 'Ajuda a entender em que etapa uma promessa política realmente pode virar obrigação legal.',
    colorFrom: 'from-nuit',
    colorTo: 'to-blue-900',
    icon: 'ScrollText',
    generatedAt,
  },
  {
    id: 9002,
    title: 'O que olhar em uma audiência pública',
    text: '**Função:** audiência pública serve para ouvir especialistas, governo, entidades e cidadãos sobre uma pauta.\n\n**Limite:** ela não aprova lei sozinha, mas pode influenciar relatório, emendas e pressão política.\n\n**Sinal útil:** veja quem foi convidado, qual comissão chamou a reunião e se depois surgiram requerimentos ou pareceres.',
    topic: 'Congresso',
    legislation: 'Regimento Interno da Câmara; participação social no processo legislativo.',
    impact: 'Mostra quais grupos estão tentando influenciar uma decisão antes da votação.',
    colorFrom: 'from-picture',
    colorTo: 'to-midnight',
    icon: 'Lightbulb',
    generatedAt,
  },
  {
    id: 9003,
    title: 'Orçamento público sem mistério',
    text: '**Ideia central:** orçamento é a autorização política para arrecadar e gastar dinheiro público.\n\n**Na prática:** saúde, educação, segurança, obras e emendas dependem dessa disputa.\n\n**Como fiscalizar:** procure programa, valor, autor da emenda, órgão executor e entrega real. O número grande só importa quando vira serviço público acompanhado.',
    topic: 'Orçamento',
    legislation: 'CF/88, art. 165 a 169.',
    impact: 'Ajuda a fiscalizar se dinheiro público está virando entrega ou só promessa.',
    colorFrom: 'from-green-700',
    colorTo: 'to-emerald-950',
    icon: 'Banknote',
    generatedAt,
  },
];

const buildEducationalArticles = (feedItems: FeedItem[], generatedAt: string): EducationalArticle[] => {
  const byTopic = new Map<string, FeedItem>();

  feedItems
    .filter(item => item.sourceUrl && (item.summary || item.whyItMatters || item.description))
    .sort((a, b) => (b.priority || 0) - (a.priority || 0))
    .forEach((item) => {
      const meta = CATEGORY_TOPIC[item.category || 'activity'];
      if (!byTopic.has(meta.topic)) byTopic.set(meta.topic, item);
    });

  const dynamicArticles = Array.from(byTopic.entries()).slice(0, 9).map(([topic, item], index) => {
    const categoryMeta = CATEGORY_TOPIC[item.category || 'activity'];
    const style = ARTICLE_STYLES[index % ARTICLE_STYLES.length];

    return {
      id: 1000 + index,
      title: articleTitleForItem(item),
      text: buildArticleText(item, topic),
      topic,
      legislation: categoryMeta.legislation,
      impact: categoryMeta.impact,
      colorFrom: style.colorFrom,
      colorTo: style.colorTo,
      icon: categoryMeta.icon || style.icon,
      sourceUrl: item.sourceUrl,
      sourceTitle: item.title,
      generatedAt,
    } as EducationalArticle;
  });

  const fallback = buildStaticEducationArticles(generatedAt);
  const seenTitles = new Set(dynamicArticles.map(article => normalize(article.title)));
  const merged = [
    ...dynamicArticles,
    ...fallback.filter(article => !seenTitles.has(normalize(article.title))),
  ];

  return merged.slice(0, 12);
};

export const withGeneratedEducationalArticles = (data: LegislativeBootstrap): LegislativeBootstrap => {
  const generatedAt = data.generatedAt || new Date().toISOString();
  const existingUsefulArticles = (data.articles || []).filter(article => article.generatedAt || article.sourceUrl);
  const articles = existingUsefulArticles.length > 0
    ? data.articles
    : buildEducationalArticles(data.feedItems || [], generatedAt);

  return {
    ...data,
    articles,
    sources: {
      ...(data.sources || {}),
      educationArticles: { ok: articles.length > 0, count: articles.length },
    },
    warnings: [
      ...(data.warnings || []).filter(warning => warning !== 'education_articles_unavailable'),
      ...(articles.length === 0 ? ['education_articles_unavailable'] : []),
    ],
  };
};

const getCamaraProxyUrl = (url: string) => {
  try {
    const target = new URL(url);
    if (target.hostname !== 'dadosabertos.camara.leg.br') return null;
    return `${CAMARA_PROXY_BASE_URL}?url=${encodeURIComponent(target.toString())}`;
  } catch {
    return null;
  }
};

const upstreamBreaker = createCircuitBreaker(3, 60_000);
const RETRY_BASE_DELAY_MS = 500;

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

const fetchJson = async <T>(url: string, timeoutMs = UPSTREAM_TIMEOUT_MS, retries = 1, allowProxyFallback = true, trackFailure = true): Promise<T | null> => {
  const host = hostOf(url);
  const fallback = () => {
    const proxyUrl = allowProxyFallback ? getCamaraProxyUrl(url) : null;
    return proxyUrl ? fetchJson<T>(proxyUrl, timeoutMs, 0, false) : Promise.resolve(null);
  };
  if (!upstreamBreaker.canRequest(host)) return null;
  try {
    const res = await fetch(url, {
      headers: {
        Accept: 'application/json',
        'User-Agent': `PapoReto/1.0 (+${APP_ORIGIN})`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const recoverable = res.status >= 500 || res.status === 429;
      if (!recoverable) return null;
      if (retries > 0) {
        await wait(jitteredDelay(RETRY_BASE_DELAY_MS));
        return fetchJson<T>(url, timeoutMs, retries - 1, allowProxyFallback, trackFailure);
      }
      if (trackFailure) upstreamBreaker.recordFailure(host);
      return fallback();
    }
    upstreamBreaker.recordSuccess(host);
    return await res.json() as T;
  } catch {
    if (retries > 0) {
      await wait(jitteredDelay(RETRY_BASE_DELAY_MS));
      return fetchJson<T>(url, timeoutMs, retries - 1, allowProxyFallback, trackFailure);
    }
    if (trackFailure) upstreamBreaker.recordFailure(host);
    return fallback();
  }
};

export const resetUpstreamBreaker = () => upstreamBreaker.reset();

type DeputySexCache = Record<string, SexCode>;

const fetchDeputySex = async (id: number): Promise<SexCode | undefined> => {
  const data = await fetchJson<{ dados?: { sexo?: string | null } }>(
    `${BASE_URL_CAMARA}/deputados/${id}`,
    DEPUTY_DETAIL_TIMEOUT_MS
  );
  return normalizeSex(data?.dados?.sexo);
};

const fetchDeputySexFromBulkFile = async (): Promise<Map<number, SexCode>> => {
  const data = await fetchJson<{ dados?: { uri?: string; siglaSexo?: string | null }[] }>(
    DEPUTY_SEX_BULK_FILE_URL,
    DEPUTY_SEX_BULK_FILE_TIMEOUT_MS,
    1,
    false
  );
  const sexById = new Map<number, SexCode>();
  (data?.dados || []).forEach((entry) => {
    const id = Number(String(entry.uri || '').split('/').pop());
    const sex = normalizeSex(entry.siglaSexo);
    if (Number.isInteger(id) && id > 0 && sex) sexById.set(id, sex);
  });
  return sexById;
};

const fetchLegislatureMandate = async (legislatureId: unknown) => {
  const id = Number(legislatureId);
  if (!Number.isInteger(id) || id <= 0) return { start: '', end: '' };
  const data = await fetchJson<{ dados?: { dataInicio?: string; dataFim?: string } }>(
    `${BASE_URL_CAMARA}/legislaturas/${id}`,
    DEPUTY_DETAIL_TIMEOUT_MS
  );
  return { start: data?.dados?.dataInicio || '', end: data?.dados?.dataFim || '' };
};

const enrichDeputiesSexMetadata = async (deputies: Politician[]): Promise<Politician[]> => {
  const missingInitial = deputies.filter((deputy) => !normalizeSex(deputy.sex));
  if (missingInitial.length === 0) return deputies;

  const cachedSex = await readServerCache<DeputySexCache>(DEPUTY_SEX_CACHE_KEY, 0) || {};
  const withCachedSex = deputies.map((deputy) => {
    if (normalizeSex(deputy.sex)) return deputy;
    const sex = cachedSex[String(deputy.id)];
    if (sex !== 'F' && sex !== 'M') return deputy;
    return {
      ...deputy,
      sex,
      role: deputyRole(sex),
    };
  });

  const missingAfterCache = withCachedSex.filter((deputy) => !normalizeSex(deputy.sex));
  if (missingAfterCache.length === 0) return withCachedSex;

  const updates = new Map<number, SexCode>();
  const bulkSex = await fetchDeputySexFromBulkFile();
  missingAfterCache.forEach((deputy) => {
    const sex = bulkSex.get(deputy.id);
    if (sex) updates.set(deputy.id, sex);
  });

  const missing = missingAfterCache.filter((deputy) => !updates.has(deputy.id));
  const startedAt = Date.now();
  let cursor = 0;

  const worker = async () => {
    while (cursor < missing.length && Date.now() - startedAt < DEPUTY_SEX_ENRICHMENT_BUDGET_MS) {
      const deputy = missing[cursor];
      cursor += 1;
      const sex = await fetchDeputySex(deputy.id);
      if (sex) updates.set(deputy.id, sex);
    }
  };

  await Promise.all(
    Array.from(
      { length: Math.min(DEPUTY_SEX_ENRICHMENT_CONCURRENCY, missing.length) },
      () => worker()
    )
  );

  if (updates.size === 0) return withCachedSex;

  const nextCache: DeputySexCache = { ...cachedSex };
  updates.forEach((sex, id) => {
    nextCache[String(id)] = sex;
  });
  await writeServerCache(DEPUTY_SEX_CACHE_KEY, nextCache);

  return withCachedSex.map((deputy) => {
    const sex = updates.get(deputy.id);
    if (!sex) return deputy;
    return {
      ...deputy,
      sex,
      role: deputyRole(sex),
    };
  });
};

const fetchDeputados = async (): Promise<Politician[]> => {
  const data = await fetchJson<{ dados?: any[] }>(`${BASE_URL_CAMARA}/deputados?ordem=ASC&ordenarPor=nome`);
  const mandate = data?.dados?.length ? await fetchLegislatureMandate(data.dados[0].idLegislatura) : { start: '', end: '' };
  const deputies = (data?.dados || []).map((d) => {
    const sex = normalizeSex(d.sexo);
    return {
      id: d.id,
      name: formatPersonName(d.nome),
      party: d.siglaPartido,
      state: d.siglaUf,
      photo: d.urlFoto,
      role: deputyRole(sex),
      sex,
      email: d.email,
      stats: {
        attendancePct: 0,
        totalSessions: 0,
        presentSessions: 0,
        absentSessions: 0,
        plenary: { total: 0, present: 0, justified: 0, unjustified: 0, percentage: 0 },
        commissions: { total: 0, present: 0, justified: 0, unjustified: 0, percentage: 0 },
        projects: 0,
        spending: 0,
        partyFidelity: undefined,
      },
      mandate: { ...mandate },
      hasApiIntegration: true,
      votes: {},
    } as Politician;
  });

  return enrichDeputiesSexMetadata(deputies);
};

const fetchSenadores = async (): Promise<Politician[]> =>
  parseSenadoresList(await fetchJson<unknown>(SENADO_SENADORES_URL, SENADO_TIMEOUT_MS));

const fetchParties = async (): Promise<{ parties: Party[]; fallback: boolean }> => {
  const data = await fetchJson<{ dados?: any[] }>(`${BASE_URL_CAMARA}/partidos?ordem=ASC&ordenarPor=sigla&itens=100`);
  const parties = (data?.dados || []).map((p) => ({
    id: p.id,
    sigla: p.sigla,
    nome: p.nome,
    uri: p.uri,
    ideology: PARTY_FALLBACK[p.sigla]?.ideology,
  } as Party));

  if (parties.length > 0) return { parties, fallback: false };
  return {
    parties: Object.entries(PARTY_FALLBACK).map(([sigla, data], index) => ({
      id: index + 1000,
      sigla,
      nome: data.nome,
      uri: '',
      ideology: data.ideology,
    })),
    fallback: true,
  };
};

const brasiliaDateDaysAgo = (days: number) => {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Sao_Paulo' }).format(new Date());
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - days);
  return date.toISOString().slice(0, 10);
};

const fetchVotedPropositions = async (votes: any[]) => {
  const ids = Array.from(new Set(votes.map(votedPropositionId).filter((id): id is number => Boolean(id))));
  if (ids.length === 0) return indexPropositions([]);
  const data = await fetchJson<{ dados?: any[] }>(`${BASE_URL_CAMARA}/proposicoes?id=${ids.join(',')}&itens=100`, OPTIONAL_TIMEOUT_MS, 0, false, false);
  return indexPropositions(data?.dados);
};

const votedPropositionId = (vote: any): number | undefined =>
  Number(vote.uriProposicaoObjeto?.split('/').pop()) || votingPropositionId(vote.id);

const fetchOfficialCategories = async (ids: number[]) => {
  const categories = new Map<number, FeedCategory>();
  if (ids.length === 0) return categories;
  const results = await Promise.all(OFFICIAL_THEMES.map(({ codes }) => fetchJson<{ dados?: any[] }>(
    `${BASE_URL_CAMARA}/proposicoes?id=${ids.join(',')}&codTema=${codes.join(',')}&itens=100`,
    OPTIONAL_TIMEOUT_MS,
    0,
    false,
    false
  )));
  results.forEach((data, index) => {
    (data?.dados || []).forEach((row) => {
      if (!categories.has(row.id)) categories.set(row.id, OFFICIAL_THEMES[index].category);
    });
  });
  return categories;
};

const fetchFeed = async (): Promise<{ items: FeedItem[]; warnings: string[] }> => {
  const dateStrVotes = brasiliaDateDaysAgo(30);
  const dateStr = brasiliaDateDaysAgo(7);

  const [votesData, propsData, eventsData] = await Promise.all([
    fetchJson<{ dados?: any[] }>(`${BASE_URL_CAMARA}/votacoes?ordem=DESC&ordenarPor=dataHoraRegistro&dataInicio=${dateStrVotes}&itens=15`),
    fetchJson<{ dados?: any[] }>(`${BASE_URL_CAMARA}/proposicoes?siglaTipo=${PROPOSAL_TYPES}&ordem=DESC&ordenarPor=id&dataApresentacaoInicio=${dateStr}&itens=15`),
    fetchJson<{ dados?: any[] }>(`${BASE_URL_CAMARA}/eventos?ordem=DESC&ordenarPor=dataHoraInicio&dataInicio=${dateStr}&itens=20`),
  ]);

  const voted = await fetchVotedPropositions(votesData?.dados || []);
  const categories = await fetchOfficialCategories(Array.from(new Set([
    ...(propsData?.dados || []).map((p) => p.id),
    ...(votesData?.dados || []).map(votedPropositionId).filter(Boolean),
  ])));

  const votes = (votesData?.dados || []).map((v) => {
    const propId = votedPropositionId(v);
    const proposal = voted.get(propId || 0);
    const clearOutcome = hasClearOutcome(v.descricao);
    const officialText = cleanText(v.descricao);
    const insight = buildLegislativeInsight('vote', v.descricao);
    return {
      id: stableNegativeId(String(v.id)),
      type: 'voto',
      title: propId
        ? votingTitle(v.descricao, proposal)
        : `${v.siglaOrgao} ${v.uri ? v.uri.split('/').pop() : ''}`,
      date: formatBrazilianDate(v.dataHoraRegistro),
      description: cleanText(proposal?.ementa) || officialText,
      originalDescription: cleanOfficialText(v.descricao),
      summary: proposal ? limitSummary(`${proposal.code}: ${officialText}`) : insight.summary,
      whyItMatters: insight.whyItMatters,
      nextStep: insight.nextStep,
      status: !clearOutcome ? undefined : v.aprovacao === 1 ? 'Aprovado' : v.aprovacao === 0 ? 'Rejeitado' : undefined,
      sourceUrl: propId
        ? `https://www.camara.leg.br/propostas-legislativas/${propId}`
        : `https://www.camara.leg.br/busca-portal?contexto=votacoes&q=${encodeURIComponent(v.descricao)}`,
      category: categories.get(propId || 0),
      propositionId: propId,
      organ: v.siglaOrgao,
      approval: clearOutcome ? v.aprovacao : undefined,
      eventUrl: v.uriEvento,
      priority: 40 + (propId ? 10 : 0),
    } as FeedItem;
  });

  const propositions = (propsData?.dados || []).map((p) => {
    const insight = buildLegislativeInsight('proposition', p.ementa);
    return {
      id: p.id,
      type: 'proposicao',
      title: `${p.siglaTipo} ${p.numero}/${p.ano}`,
      date: formatBrazilianDate(p.dataApresentacao),
      description: cleanText(p.ementa),
      propositionId: p.id,
      originalDescription: cleanOfficialText(p.ementa),
      summary: insight.summary,
      whyItMatters: insight.whyItMatters,
      nextStep: insight.nextStep,
      status: 'Tramitação',
      sourceUrl: `https://www.camara.leg.br/propostas-legislativas/${p.id}`,
      category: categories.get(p.id),
      fullTextUrl: p.urlInteiroTeor,
      priority: 35,
    } as FeedItem;
  });

  const events = (eventsData?.dados || [])
    .map(buildEventItem)
    .filter((item): item is FeedItem => Boolean(item));

  const warnings = [
    votesData ? '' : 'camara_votes_unavailable',
    propsData ? '' : 'camara_propositions_unavailable',
    eventsData ? '' : 'camara_events_unavailable',
  ].filter(Boolean);

  const items = [...votes, ...propositions, ...events]
    .sort((a, b) => {
      const dateA = a.date ? new Date(a.date.split('/').reverse().join('-')).getTime() : 0;
      const dateB = b.date ? new Date(b.date.split('/').reverse().join('-')).getTime() : 0;
      return (b.priority || 0) - (a.priority || 0) || dateB - dateA || (b.id - a.id);
    })
    .slice(0, 30);

  return { items, warnings };
};

export const buildLegislativeBootstrap = async (): Promise<LegislativeBootstrap> => {
  const [deputados, senadores, feedResult, partiesResult] = await Promise.all([
    fetchDeputados(),
    fetchSenadores(),
    fetchFeed(),
    fetchParties(),
  ]);
  const feedItems = feedResult.items;
  const parties = partiesResult.parties;
  const partiesFallback = partiesResult.fallback;
  const generatedAt = new Date().toISOString();
  const articles = buildEducationalArticles(feedItems, generatedAt);
  const warnings = [
    deputados.length === 0 ? 'camara_deputados_unavailable' : '',
    senadores.length === 0 ? 'senado_senadores_unavailable' : '',
    feedItems.length === 0 ? 'camara_feed_unavailable' : '',
    ...(feedItems.length > 0 ? feedResult.warnings : []),
    articles.length === 0 ? 'education_articles_unavailable' : '',
    partiesFallback ? 'camara_parties_using_fallback' : '',
  ].filter(Boolean);

  return {
    politicians: [...deputados, ...senadores],
    feedItems,
    parties,
    articles,
    generatedAt,
    partial: warnings.length > 0,
    warnings,
    sources: {
      camaraDeputados: { ok: deputados.length > 0, count: deputados.length },
      senadoSenadores: { ok: senadores.length > 0, count: senadores.length },
      camaraFeed: { ok: feedItems.length > 0, count: feedItems.length },
      educationArticles: { ok: articles.length > 0, count: articles.length },
      camaraParties: { ok: !partiesFallback, count: parties.length, fallback: partiesFallback },
    },
  };
};
