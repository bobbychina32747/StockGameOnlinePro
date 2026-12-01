import { useEffect, useRef, useState } from 'react';
import { siteAuthApi, type GameAccountSetup } from '../services/site-auth';
import { clearSiteLoginReturn, isSiteLoginReturn } from '../services/site-return';
import { useAuthStore } from '../store';
import { tokenAlgorithm } from '../services/token-kind';

export type SiteStatus =
  | { kind: 'checking' | 'anonymous' | 'unavailable' }
  | { kind: 'setup'; setup: GameAccountSetup };

export function useSiteSession(pathname = window.location.pathname) {
  const [ready, setReady] = useState(false);
  const [site, setSite] = useState<SiteStatus>({ kind: 'checking' });
  const [siteSelected, setSiteSelected] = useState(() => isSiteLoginReturn(pathname));
  // Track intent synchronously, including a return to the password form mid-request.
  const selected = useRef(siteSelected);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    clearSiteLoginReturn();
    let active = true;
    let pending = false;
    const sync = async () => {
      if (pending) return;
      const auth = useAuthStore.getState();
      if (tokenAlgorithm(auth.token) === 'HS256' || (!auth.token && !selected.current)) {
        setReady(true);
        return;
      }
      const current = () => active && useAuthStore.getState() === auth && (!!auth.token || selected.current);
      pending = true;
      try {
        const result = await siteAuthApi.session();
        if (!current()) return;
        if ('token' in result) {
          auth.setAuth(result.token, result.user);
        } else {
          if (auth.token) auth.logout();
          setSite({ kind: 'setup', setup: result });
        }
      } catch (error: any) {
        if (!current()) return;
        if (error.response?.status === 401) {
          if (auth.token) auth.logout();
          setSite({ kind: 'anonymous' });
        } else {
          setSite({ kind: 'unavailable' });
        }
      } finally {
        pending = false;
        if (active) setReady(true);
      }
    };
    refresh.current = () => {
      if (pending) return;
      setSite({ kind: 'checking' });
      void sync();
    };
    const unsubscribe = useAuthStore.subscribe((next, previous) => {
      if (previous.token && !next.token) {
        selected.current = false;
        setSiteSelected(false);
      }
    });
    void sync();
    const timer = window.setInterval(sync, 4 * 60 * 1000);
    window.addEventListener('focus', sync);
    return () => {
      active = false;
      unsubscribe();
      window.clearInterval(timer);
      window.removeEventListener('focus', sync);
    };
  }, []);

  function chooseSite() {
    selected.current = true;
    setSiteSelected(true);
    refresh.current();
  }
  function chooseGame() {
    selected.current = false;
    setSiteSelected(false);
  }
  return { ready, site, siteSelected, chooseSite, chooseGame };
}
