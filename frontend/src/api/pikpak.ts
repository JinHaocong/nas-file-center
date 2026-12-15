import { api } from './client';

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

export const pikpakApi = {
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
