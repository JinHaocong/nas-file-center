import { createContext, useContext, useId, useLayoutEffect, useRef, useState } from 'react';
import { useLocation } from 'react-router-dom';

import type { IndexFileType } from '../../api/filesystem';

export type SearchScope = 'all' | 'tools' | 'directories' | 'files' | 'favorites' | 'recent';
export type SearchSheet = 'half' | 'full';

export interface SearchStart {
  term: string;
  scope: SearchScope;
  fileType: IndexFileType;
  sheet: SearchSheet;
  selected?: string;
  order?: string[];
  scrollTop?: number;
}
interface Visit {
  owner: string;
  origin: string;
  token: string;
  path: string;
  search: SearchStart;
}
interface SearchReturn {
  term: string;
  restore: () => void;
  dismiss: () => void;
}
interface SearchBridge {
  current: SearchReturn | null;
  expand: (term: string) => void;
  remember: (path: string, search: SearchStart) => string | undefined;
}

const SearchContext = createContext<SearchBridge>({ current: null, expand: () => {}, remember: () => undefined });
export const SearchReturnProvider = SearchContext.Provider;
export function useFileSearchReturn() {
  return useContext(SearchContext).current;
}
export function useExpandSearch() {
  return useContext(SearchContext).expand;
}
export function useRememberSearch() {
  return useContext(SearchContext).remember;
}

/** Only a per-mount token enters browser history. The previous results are never used as live file records. */
export function useSearchBridge(owner: string | null, open: (search: SearchStart) => void): SearchBridge {
  const location = useLocation();
  const session = useId();
  const serial = useRef(0);
  const landed = useRef<string>();
  const [visit, setVisit] = useState<Visit>();
  const params = new URLSearchParams(location.search);
  const matches =
    visit &&
    owner &&
    visit.owner === owner &&
    location.pathname === '/dashboard' &&
    location.state?.fileSearchVisit === visit.token &&
    params.get('view') !== 'overview' &&
    params.get('selected') === visit.path &&
    params.get('directory') === (visit.path.slice(0, visit.path.lastIndexOf('/')) || '/');

  // The file workspace can replace its route while finding the correct page. That preserves the token.
  useLayoutEffect(() => {
    if (!visit) return;
    if (matches) landed.current = visit.token;
    else if (!owner || visit.owner !== owner || landed.current === visit.token || visit.origin !== location.key) {
      setVisit(undefined);
    }
  }, [location.key, matches, visit, owner]);

  return {
    current:
      matches && visit
        ? {
            term: visit.search.term,
            restore: () => open(visit.search),
            dismiss: () => setVisit(undefined),
          }
        : null,
    expand: (term) => open({ term: term.slice(0, 180), scope: 'files', fileType: 'any', sheet: 'half' }),
    remember(path, search) {
      if (!owner) return;
      const token = `${session}/${++serial.current}`;
      setVisit({ owner, token, origin: location.key, path, search });
      return token;
    },
  };
}
