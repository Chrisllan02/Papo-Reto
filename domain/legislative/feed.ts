import type { FeedCategory } from '../../types';

export const PROPOSAL_TYPES = 'PL,PEC,PLP,MPV,PDL';

export type PropositionRef = { id: number; code: string; ementa: string };

export const OFFICIAL_THEMES: Array<{ category: FeedCategory; codes: number[] }> = [
  { category: 'education', codes: [46] },
  { category: 'health', codes: [56] },
  { category: 'security', codes: [57, 43] },
  { category: 'work', codes: [58] },
  { category: 'environment', codes: [48] },
  { category: 'economy', codes: [40, 70] },
  { category: 'justice', codes: [76, 42, 68] },
];

export const votingPropositionId = (votingId: unknown): number | undefined => {
  if (typeof votingId !== 'string') return undefined;
  const match = /^(\d+)-\d+$/.exec(votingId);
  return match ? Number(match[1]) || undefined : undefined;
};

export const indexPropositions = (rows: unknown): Map<number, PropositionRef> => {
  const index = new Map<number, PropositionRef>();
  if (!Array.isArray(rows)) return index;
  rows.forEach((row) => {
    const id = Number(row?.id);
    if (!Number.isInteger(id) || id <= 0 || !row.siglaTipo || !row.numero) return;
    const year = Number(row.ano) > 0 ? `/${row.ano}` : '';
    index.set(id, { id, code: `${row.siglaTipo} ${row.numero}${year}`, ementa: String(row.ementa || '') });
  });
  return index;
};

const DECISION_RULES: Array<[RegExp, string]> = [
  [/^Aprovada a Redação Final/i, 'Texto final aprovado'],
  [/^Aprovado o Requerimento de Urgência/i, 'Urgência aprovada'],
  [/^Aprovado o Requerimento/i, 'Pedido aprovado'],
  [/^Rejeitado o Requerimento/i, 'Pedido rejeitado'],
  [/^Aprovado o Projeto/i, 'Projeto aprovado'],
  [/^Rejeitado o Projeto/i, 'Projeto rejeitado'],
  [/^(Aprovado o Substitutivo|Aprovada a Subemenda Substitutiva)/i, 'Nova versão do texto aprovada'],
  [/^Aprovada a Emenda/i, 'Emenda aprovada'],
  [/^Aprovadas as Emendas/i, 'Emendas aprovadas'],
  [/^Rejeitada a Emenda/i, 'Emenda rejeitada'],
  [/^Rejeitadas as Emendas/i, 'Emendas rejeitadas'],
  [/^Mantido o texto/i, 'Texto mantido'],
  [/^Aprovado o Parecer/i, 'Parecer aprovado'],
];

const NOT_SENTENCE_END = /(\b(Dep|Sr|Sra|Dr|Dra|art|arts|n|nº)|n[º°.]\s*[\d.]+,\s*de\s+\d{4})$/i;
const DECISION_LIMIT = 70;

const firstSentence = (text: string) => {
  for (const match of text.matchAll(/\.(?=\s|$)/g)) {
    const head = text.slice(0, match.index);
    if (!NOT_SENTENCE_END.test(head)) return head;
  }
  return text.replace(/\.$/, '');
};

export const votingDecision = (description: string): string => {
  const text = (description || '').replace(/\s+/g, ' ').trim();
  const rule = DECISION_RULES.find(([pattern]) => pattern.test(text));
  if (rule) return rule[1];
  const sentence = firstSentence(text);
  if (sentence.length <= DECISION_LIMIT) return sentence;
  const cut = sentence.slice(0, DECISION_LIMIT + 1);
  return `${cut.slice(0, cut.lastIndexOf(' ')).replace(/[,;:]$/, '')}...`;
};

const CITED_PROJECT = /\b(?:PL|PLP|PEC|PDL|PRC|MPV)\s+\d[\d.]*\/\d{4}\b/;

export const votingTitle = (description: string, proposal?: PropositionRef): string => {
  const decision = votingDecision(description);
  if (!proposal) return decision;
  const cited = proposal.code.startsWith('REQ ') ? CITED_PROJECT.exec(proposal.ementa)?.[0] : undefined;
  return `${decision} (${cited || proposal.code})`;
};

export const hasClearOutcome = (description: string): boolean =>
  !/^\s*(Aprovado|Rejeitado) o Parecer/i.test(description || '');
