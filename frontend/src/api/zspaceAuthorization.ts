import { api } from './client';

export type ZSpaceAuthorizationStatus = 'unconfigured' | 'needs_login' | 'authorized' | 'unavailable';
export type ZSpaceConnectionStatus = ZSpaceAuthorizationStatus | 'connected' | 'authorization_failed' | 'unreachable';

export interface ZSpaceAuthorizationAttempt {
  id: string;
  url: string;
  expires_in: number;
}

const endpoint = '/api/settings/zspace-authorization';

export const zspaceAuthorizationApi = {
  status: () => api.get<{ status: ZSpaceAuthorizationStatus }>(endpoint),
  /** Perform the explicit connection check, which may renew the CLI session. */
  check: () => api.post<{ status: ZSpaceConnectionStatus }>(endpoint + '/check', {}),
  start: () => api.post<ZSpaceAuthorizationAttempt>(endpoint + '/start', {}),
  complete: (id: string, code: string) =>
    api.post<{ status: 'authorized' }>(endpoint + '/complete', { id, code }),
  cancel: (id: string) => api.delete<void>(endpoint + '/pending/' + encodeURIComponent(id)),
};
