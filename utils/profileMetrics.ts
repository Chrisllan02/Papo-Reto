import { SourceState } from '../types';

interface CountMetricInput {
  count: number;
  state?: SourceState;
  isLoading: boolean;
  hasMore?: boolean;
}

interface SpendingMetricInput {
  spending: number;
  hasSpendingData: boolean;
  state?: SourceState;
  isLoading: boolean;
  fractionDigits: number;
}

export const countMetric = ({ count, state, isLoading, hasMore }: CountMetricInput): string => {
  if (count > 0) return `${count.toLocaleString('pt-BR')}${hasMore ? ' ou mais' : ''}`;
  if (state === 'ok') return '0';
  if (isLoading) return 'Carregando...';
  return 'Não conseguimos consultar';
};

export const spendingMetric = ({ spending, hasSpendingData, state, isLoading, fractionDigits }: SpendingMetricInput): string => {
  if (hasSpendingData) {
    return spending.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL', minimumFractionDigits: fractionDigits, maximumFractionDigits: fractionDigits });
  }
  if (state === 'ok') return 'Nenhum gasto registrado';
  if (isLoading) return 'Carregando...';
  return 'Não conseguimos consultar';
};
