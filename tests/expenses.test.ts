import { describe, expect, it } from 'vitest';
import { quotaAmount } from '../domain/legislative/expenses';

describe('quotaAmount', () => {
  it.each([
    ['nota normal', 100, 100, 100],
    ['líquido com sinal trocado', 100, -100, 100],
    ['devolução com documento e líquido negativos', -30, -30, -30],
    ['devolução com líquido positivo', -30, 30, -30],
    ['líquido com glosa menor que o documento', 100, -80, 80],
    ['líquido ausente usa o documento', 100, null, 100],
    ['líquido vazio usa o documento', -30, '', -30],
    ['líquido não numérico usa o documento', 100, 'x', 100],
    ['documento ausente usa o líquido', undefined, -50, -50],
    ['documento vazio usa o líquido', '', 50, 50],
    ['documento zero usa o líquido', 0, -50, -50],
    ['líquido zero', 100, 0, 0],
  ])('%s', (_name, documentValue, netValue, expected) => {
    expect(quotaAmount(documentValue, netValue)).toBe(expected);
  });

  it('sem os dois valores devolve NaN para o chamador descartar', () => {
    expect(quotaAmount(null, '')).toBeNaN();
    expect(quotaAmount(undefined, undefined)).toBeNaN();
  });
});
