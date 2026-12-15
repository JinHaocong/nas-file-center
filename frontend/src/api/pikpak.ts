import { api } from './client';

export interface PikLimits {
  tasks: number;
  files: number;
  streams: number;
  auto: boolean;
  revision: number;
}

export interface PikParallel extends PikLimits {
  stage: 'normal' | 'draining' | 'limited' | 'recovering' | 'restored';
  reason: 'limit' | 'timeout' | null;
  effective_files: number;
  active_tasks: number;
  active_files: number;
  proxy: string;
}

interface DeviceFlow {
  status: 'guide';
  flow_id: string;
  user_code: string;
  verification_uri: string;
  expires_at: string;
  interval: number;
}

export type PikSession = { proxy: string } & (
  | DeviceFlow
  | { status: 'linked'; connection_id: string }
  | { status: 'start' | 'network' | 'revoked' | 'expired' | 'denied' }
);

const endpoint = '/api/cloud-files/pikpak/authorization';
const limitsEndpoint = '/api/cloud-files/pikpak/limits';

export const pikpakApi = {
  limits: () => api.get<PikLimits>(limitsEndpoint),
  saveLimits: (limits: PikLimits) => api.put<PikLimits>(limitsEndpoint, limits),
  status: () => api.get<PikSession>(endpoint),
  begin: () => api.post<PikSession>(endpoint + '/start'),
  poll: (flow_id: string) => api.post<PikSession>(endpoint + '/poll', { flow_id }),
  cancel: (flow_id: string) => api.post<PikSession>(endpoint + '/cancel', { flow_id }),
  disconnect: (connection_id: string) => api.post<PikSession>(endpoint + '/disconnect', { connection_id }),
};

/** A short code is for the official device grant only. Never navigate to a URL supplied by a file. */
export function activationUrl(value: string): string {
  try {
    const url = new URL(value);
    const keys = Array.from(url.searchParams.keys()).sort().join(',');
    if (
      url.origin === 'https://mypikpak.com' &&
      url.pathname === '/drive/activate' &&
      !url.username &&
      !url.password &&
      !url.hash &&
      keys === 'client_id,scope' &&
      url.searchParams.get('scope') === 'files:read' &&
      url.searchParams.get('client_id')
    )
      return url.href;
  } catch {
    /* Render a recoverable error instead of an untrusted QR code. */
  }
  return '';
}
