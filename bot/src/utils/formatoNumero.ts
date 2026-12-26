/** Valor em reais no padrão brasileiro, sem o "R$": 1234.5 → "1.234,50". */
export function fmtValor(n: number | null | undefined): string {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
