import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ProfileView from '../views/ProfileView';
import { countMetric, spendingMetric } from '../utils/profileMetrics';
import { Politician } from '../types';

const hook = vi.hoisted(() => ({ isLoadingDetails: false }));

vi.mock('../hooks/useCamaraData', () => ({
  usePoliticianProfile: (candidate: unknown) => ({ candidate, isLoadingDetails: hook.isLoadingDetails, loadingStatus: 'Buscando' }),
}));

const politician = (extra: Partial<Politician> = {}): Politician => ({
  id: 999,
  name: 'Pessoa Fictícia',
  role: 'Deputado Federal',
  state: 'GO',
  party: 'PF',
  partyShort: 'PF',
  photo: 'foto.jpg',
  matchScore: 0,
  bio: '',
  mandate: { start: '2023-02-01', end: '2027-01-31' },
  stats: { attendancePct: 0, totalSessions: 0, presentSessions: 0, absentSessions: 0, spending: 0, projects: 0 } as Politician['stats'],
  votes: {},
  hasApiIntegration: true,
  ...extra,
} as Politician);

const renderProfile = (candidate: Politician) => render(<ProfileView candidate={candidate} onBack={() => {}} onShare={() => {}} feedItems={[]} />);

const frontsCard = () => within(within(screen.getByRole('region', { name: 'Resumo do parlamentar' })).getByText('Frentes').parentElement!);

const spending = (extra: Partial<Parameters<typeof spendingMetric>[0]>) => spendingMetric({ spending: 0, hasSpendingData: false, isLoading: false, fractionDigits: 0, ...extra }).replace(/\s/g, ' ');

describe('números do perfil', () => {
  it('carregando ou falha nunca viram zero', () => {
    expect(countMetric({ count: 0, isLoading: true })).toBe('Carregando...');
    expect(countMetric({ count: 0, state: 'failed', isLoading: false })).toBe('Não conseguimos consultar');
    expect(spending({ isLoading: true })).toBe('Carregando...');
    expect(spending({ state: 'failed' })).toBe('Não conseguimos consultar');
  });

  it('zero confirmado, lista incompleta e gasto negativo', () => {
    expect(countMetric({ count: 0, state: 'ok', isLoading: false })).toBe('0');
    expect(countMetric({ count: 1200, state: 'ok', isLoading: false, hasMore: true })).toBe('1.200 ou mais');
    expect(spending({ state: 'ok' })).toBe('Nenhum gasto registrado');
    expect(spending({ spending: -150, hasSpendingData: true })).toBe('-R$ 150');
  });
});

describe('perfil', () => {
  beforeEach(() => {
    hook.isLoadingDetails = false;
  });

  it('carregando sem frentes não mostra zero', () => {
    hook.isLoadingDetails = true;
    renderProfile(politician());
    expect(frontsCard().getByText('Carregando...')).toBeInTheDocument();
    expect(frontsCard().queryByText('0')).not.toBeInTheDocument();
  });

  it('falha na consulta não vira resposta vazia', () => {
    renderProfile(politician({ sourceState: { fronts: 'failed', speeches: 'failed' } }));
    expect(frontsCard().getByText('Não conseguimos consultar')).toBeInTheDocument();
    expect(screen.getByText('Não conseguimos consultar as frentes agora. Tente de novo mais tarde.')).toBeInTheDocument();
    expect(screen.queryByText('Nenhuma frente parlamentar registrada.')).not.toBeInTheDocument();
  });

  it('mostra o ano da cota, esconde mandato completo e liga a presença à página oficial', () => {
    renderProfile(politician({ spendingYear: 2026 }));
    expect(screen.getByText('Cota parlamentar em 2026')).toBeInTheDocument();
    expect(screen.queryByText('Mandato completo')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Ver na Câmara' })).toHaveAttribute('href', `https://www.camara.leg.br/deputados/999?ano=${new Date().getFullYear()}`);
  });
});
