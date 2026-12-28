import { describe, expect, it } from 'vitest';
import { hasClearOutcome, indexPropositions, votingDecision, votingPropositionId, votingTitle } from '../domain/legislative/feed';

describe('legislative feed', () => {
  it('lê o id da proposta só no formato numero-numero', () => {
    expect(votingPropositionId('2655687-35')).toBe(2655687);
    expect(votingPropositionId('123')).toBeUndefined();
    expect(votingPropositionId('2655687-35-1')).toBeUndefined();
    expect(votingPropositionId(undefined)).toBeUndefined();
  });

  it('monta o código sem inventar ano e ignora linha incompleta', () => {
    const index = indexPropositions([
      { id: 1, siglaTipo: 'PL', numero: 805, ano: 2024, ementa: 'Texto' },
      { id: 2, siglaTipo: 'PEC', numero: 3, ano: 0 },
      { id: 3, siglaTipo: 'PL', ano: 2024 },
    ]);
    expect(index.get(1)).toEqual({ id: 1, code: 'PL 805/2024', ementa: 'Texto' });
    expect(index.get(2)?.code).toBe('PEC 3');
    expect(index.has(3)).toBe(false);
  });

  it.each([
    ['Aprovada a Redação Final assinada pelo relator.', 'Texto final aprovado'],
    ['Aprovado o Requerimento de Urgência nº 805, de 2024.', 'Urgência aprovada'],
    ['Aprovado o Requerimento.', 'Pedido aprovado'],
    ['Rejeitado o Requerimento.', 'Pedido rejeitado'],
    ['Aprovada a Subemenda Substitutiva.', 'Nova versão do texto aprovada'],
    ['Rejeitadas as Emendas.', 'Emendas rejeitadas'],
    ['Mantido o texto.', 'Texto mantido'],
  ])('resume a decisão %s', (official, label) => {
    expect(votingDecision(official)).toBe(label);
  });

  it('usa a primeira frase sem cortar em abreviação e limita o tamanho', () => {
    expect(votingDecision('Retirado de pauta pelo Dep. Fulano. Sessão encerrada.')).toBe('Retirado de pauta pelo Dep. Fulano');
    const long = votingDecision('Retirado de pauta a pedido do relator para uma nova análise detalhada do texto apresentado na comissão.');
    expect(long.endsWith('...')).toBe(true);
    expect(long.length).toBeLessThanOrEqual(73);
  });
});

describe('título e resultado de votação', () => {
  const urgency = 'Aprovado o Requerimento de Urgência (Art. 155 do RICD).';

  it('monta o título com o código votado ou com o projeto citado no requerimento', () => {
    expect(votingTitle(urgency)).toBe('Urgência aprovada');
    expect(votingTitle(urgency, { id: 1, code: 'PL 805/2024', ementa: 'Altera o PL 1/2020.' })).toBe('Urgência aprovada (PL 805/2024)');
    expect(votingTitle(urgency, { id: 2, code: 'REQ 4708/2026', ementa: 'Requer regime de urgência na apreciação do PRC 63/2026.' })).toBe('Urgência aprovada (PRC 63/2026)');
    expect(votingTitle(urgency, { id: 3, code: 'REQ 10/2026', ementa: 'Requer urgência.' })).toBe('Urgência aprovada (REQ 10/2026)');
  });

  it('não dá resultado claro para votação de parecer', () => {
    expect(hasClearOutcome('Aprovado o Parecer.')).toBe(false);
    expect(hasClearOutcome('Rejeitado o Parecer.')).toBe(false);
    expect(hasClearOutcome(urgency)).toBe(true);
  });
});
