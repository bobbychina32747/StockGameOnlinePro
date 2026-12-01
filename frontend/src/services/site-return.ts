const storageKey = 'stockgame.siteLoginStarted';
const returnWindowMs = 30 * 60 * 1000;

export function rememberSiteLogin() {
  try { sessionStorage.setItem(storageKey, String(Date.now())); } catch { /* Manual site entry stays available. */ }
}

export function isSiteLoginReturn(pathname: string) {
  try {
    const started = Number(sessionStorage.getItem(storageKey));
    const age = Date.now() - started;
    return pathname === '/login' && started > 0 && age >= 0 && age < returnWindowMs;
  } catch { return false; }
}

export function clearSiteLoginReturn() {
  try { sessionStorage.removeItem(storageKey); } catch { /* Storage can be disabled. */ }
}
