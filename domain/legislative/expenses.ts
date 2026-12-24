const toNumber = (value: unknown) => {
  if (value === null || value === undefined || value === '') return NaN;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : NaN;
};

export const quotaAmount = (documentValue: unknown, netValue: unknown): number => {
  const gross = toNumber(documentValue);
  const net = toNumber(netValue);
  if (Number.isNaN(net)) return gross;
  if (Number.isNaN(gross) || gross === 0) return net;
  return Math.sign(gross) * Math.abs(net);
};
