import i18n from "./index";

export const fmtNum = (n: number, digits = 2) =>
  new Intl.NumberFormat(i18n.language, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(n);

export const fmtInt = (n: number) =>
  new Intl.NumberFormat(i18n.language, { maximumFractionDigits: 0 }).format(n);
