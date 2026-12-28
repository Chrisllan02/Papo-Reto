export const normalizeForMatch = (text: string) =>
  (text || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Termos sem acento. Termo terminado em "*" casa como prefixo de palavra; os demais, como palavra inteira.
export const compileTerms = (terms: string[]): RegExp => {
  const alternatives = terms.map(term => (
    term.endsWith('*') ? `${escapeRegExp(term.slice(0, -1))}[a-z0-9]*` : escapeRegExp(term)
  ));
  return new RegExp(`\\b(?:${alternatives.join('|')})\\b`);
};
