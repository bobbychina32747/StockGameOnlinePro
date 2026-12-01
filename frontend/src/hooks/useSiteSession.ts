import { useEffect, useRef, useState } from 'react';
import { siteAuthApi, type GameAccountSetup } from '../services/site-auth';
import { useAuthStore } from '../store';
import { tokenAlgorithm } from '../services/token-kind';

export type SiteStatus =
  | { kind: 'checking' | 'anonymous' | 'unavailable' }
  | { kind: 'linked'; name: string }
  | { kind: 'setup'; setup: GameAccountSetup };

export function useSiteSession() {
  const [ready, setReady] = useState(false);
  const [site, setSite] = useState<SiteStatus>({ kind: 'checking' });
  const [siteSelected, setSiteSelected] = useState(true);
  // Track intent synchronously, including a return to the password form mid-request.
  const selected = useRef(siteSelected);
  const revision = useRef(0);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    let active = true;
    let pending = false;
    let refreshAfter = false;
    const sync = async () => {
      if (pending) return;
      const auth = useAuthStore.getState();
      if (tokenAlgorithm(auth.token) === 'HS256' || (!auth.token && !selected.current)) {
        setReady(true);
        return;
      }
      const version = revision.current;
      const current = () => active && revision.current === version && useAuthStore.getState() === auth && (!!auth.token || selected.current);
      pending = true;
      try {
        const result = await siteAuthApi.session();
        if (!current()) return;
        if ('token' in result && result.token && result.user?.id) {
          if (auth.token && auth.user?.id === result.user.id) {
            auth.setAuth(result.token, result.user);
          } else {
            if (auth.token) auth.logout();
            setSite({ kind: 'linked', name: result.user.username });
          }
        } else if ('needsAccountSetup' in result) {
          if (auth.token) auth.logout();
          setSite({ kind: 'setup', setup: result });
        } else {
          setSite({ kind: 'unavailable' });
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
        if (active && refreshAfter) { refreshAfter = false; void sync(); }
      }
    };
    refresh.current = () => {
      revision.current++;
      setSite({ kind: 'checking' });
      if (pending) { refreshAfter = true; return; }
      void sync();
    };
    const unsubscribe = useAuthStore.subscribe((next, previous) => {
      if (previous.token && !next.token) {
        selected.current = true;
        setSiteSelected(true);
        setSite({ kind: 'anonymous' });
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
    revision.current++;
    selected.current = false;
    setSiteSelected(false);
  }
  function didLink(name: string) {
    revision.current++;
    setSite({ kind: 'linked', name });
  }
  return { ready, site, siteSelected, chooseSite, chooseGame, didLink };
}
