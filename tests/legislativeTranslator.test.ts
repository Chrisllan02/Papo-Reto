import { describe, expect, it } from 'vitest';
import { formatCardTitle, getDidacticContext } from '../utils/legislativeTranslator';

describe('legislativeTranslator', () => {
  it('adds didactic context and constitution references', () => {
    const context = getDidacticContext(
      'PL 123 sobre saúde',
      'Institui novas regras para o SUS',
      'proposicao'
    );

    expect(context.text).toContain('Cria um novo programa');
    expect(context.text).toContain('Projeto de Lei Ordinária');
    expect(context.constitution?.art).toBe('Art. 196');
  });
});

describe('legislativeTranslator: falsos positivos por substring', () => {
  it('não confunde "PLEN" com PL nem "ESPECIAL" com PEC no contexto didático', () => {
    const plen = getDidacticContext('PLEN 12', 'Sessão no PLEN', 'voto');
    expect(plen.text).not.toContain('Projeto de Lei Ordinária');
    const especial = getDidacticContext('SESSÃO ESPECIAL', 'SESSÃO ESPECIAL DE HOMENAGEM', 'voto');
    expect(especial.text).not.toContain('Proposta de Emenda');
  });

  it('só liga "SUS" à Constituição como palavra inteira', () => {
    expect(getDidacticContext('Suspensão de sessão', 'Suspensão de sessão', 'voto').constitution).toBeNull();
    expect(getDidacticContext('Verba para o SUS', 'Verba para o SUS', 'voto').constitution?.art).toBe('Art. 198');
  });

  it('casa chaves acentuadas com texto sem acento', () => {
    expect(getDidacticContext('x', 'Projeto sobre educacao basica', 'voto').constitution?.art).toBe('Art. 205');
  });

  it('não confunde indeferimento com deferimento nem desarquivamento com arquivamento', () => {
    expect(getDidacticContext('REQ 1', 'Indeferido o Requerimento n. 10/2024', 'voto').text).toContain('Pedido negado');
    expect(getDidacticContext('REQ 1', 'Deferido o Requerimento n. 10/2024', 'voto').text).toContain('Pedido aceito');
    expect(getDidacticContext('PL 1', 'Desarquivado nos termos do Artigo 105 do RICD', 'voto').text).toContain('desarquivado');
    expect(getDidacticContext('PL 1', 'Arquivado nos termos do Artigo 105 do RICD', 'voto').text).toContain('encerrado/arquivado');
  });
});


describe('formatCardTitle', () => {
  it('traduz andamento para linguagem simples', () => {
    expect(formatCardTitle('Aprovado o Requerimento de Urgência nº 123/2024', 'voto')).toBe('Urgência Aprovada');
    expect(formatCardTitle('Institui o Programa Nacional de Educação Digital', 'proposicao')).toBe('Programa Nacional de Educação Digital');
  });
});
