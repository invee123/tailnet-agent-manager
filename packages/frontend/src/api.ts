import type {
  ApproveRegistrationRequest,
  DeviceSummary,
  DeviceUpsertRequest,
  ExecRequest,
  ExecResult,
  FileListResponse,
  FileReadResponse,
  FileWriteResponse,
  HubSshPublicKeyResponse,
  PeerDiscoverRequest,
  PeerDiscoverResult,
  PendingDeviceRegistration,
  SessionStartResponse,
  SshProbeRequest,
  SshProbeResult,
  TailscaleIdentity,
  TailscalePeerInfo,
  TmuxSessionInfo,
} from '@tailnet-console/shared';

function jsonRequestInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('X-Tailnet-Console-Client', 'web');
  const res = await fetch(url, { cache: 'no-store', ...init, headers });
  const text = await res.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  }

  if (!res.ok) {
    const errMsg =
      typeof parsed === 'object' &&
      parsed !== null &&
      'error' in parsed &&
      typeof (parsed as { error?: { message?: string } }).error?.message === 'string'
        ? (parsed as { error: { message: string } }).error.message
        : `HTTP ${res.status}`;
    throw new Error(errMsg);
  }
  return parsed as T;
}

export async function getWhoAmI(): Promise<TailscaleIdentity> {
  return (await fetchJson<{ identity: TailscaleIdentity }>('/api/whoami')).identity;
}

export async function listDevices(): Promise<DeviceSummary[]> {
  return (await fetchJson<{ devices: DeviceSummary[] }>('/api/devices')).devices;
}

export async function addDevice(body: DeviceUpsertRequest): Promise<DeviceSummary> {
  return (await fetchJson<{ device: DeviceSummary }>('/api/devices', jsonRequestInit('POST', body))).device;
}

export async function updateDevice(
  hostname: string,
  body: Omit<DeviceUpsertRequest, 'hostname'>,
): Promise<DeviceSummary> {
  return (
    await fetchJson<{ device: DeviceSummary }>(
      `/api/devices/${encodeURIComponent(hostname)}`,
      jsonRequestInit('PUT', body),
    )
  ).device;
}

export async function deleteDevice(hostname: string): Promise<void> {
  await fetchJson(`/api/devices/${encodeURIComponent(hostname)}`, { method: 'DELETE' });
}

export async function listTailscalePeers(): Promise<TailscalePeerInfo[]> {
  return (await fetchJson<{ peers: TailscalePeerInfo[] }>('/api/tailscale/peers')).peers;
}

export async function discoverTailscalePeer(
  hostname: string,
  body: PeerDiscoverRequest,
  signal?: AbortSignal,
): Promise<PeerDiscoverResult> {
  return (
    await fetchJson<{ result: PeerDiscoverResult }>(
      `/api/tailscale/peers/${encodeURIComponent(hostname)}/discover`,
      { ...jsonRequestInit('POST', body), ...(signal ? { signal } : {}) },
    )
  ).result;
}

export async function listPendingRegistrations(): Promise<PendingDeviceRegistration[]> {
  return (await fetchJson<{ registrations: PendingDeviceRegistration[] }>('/api/registrations'))
    .registrations;
}

export async function approveRegistration(
  hostname: string,
  body: ApproveRegistrationRequest,
): Promise<DeviceSummary> {
  return (
    await fetchJson<{ device: DeviceSummary }>(
      `/api/registrations/${encodeURIComponent(hostname)}/approve`,
      jsonRequestInit('POST', body),
    )
  ).device;
}

export async function rejectRegistration(hostname: string): Promise<void> {
  await fetchJson(`/api/registrations/${encodeURIComponent(hostname)}`, { method: 'DELETE' });
}

export async function getHubSshPublicKey(): Promise<HubSshPublicKeyResponse> {
  return fetchJson<HubSshPublicKeyResponse>('/api/enrollment/ssh-pubkey');
}

export async function testPendingRegistration(
  hostname: string,
  body: SshProbeRequest,
): Promise<SshProbeResult> {
  return (
    await fetchJson<{ result: SshProbeResult }>(
      `/api/registrations/${encodeURIComponent(hostname)}/test`,
      jsonRequestInit('POST', body),
    )
  ).result;
}

export async function execCommand(device: string, body: ExecRequest): Promise<ExecResult> {
  return fetchJson<ExecResult>(
    `/api/devices/${encodeURIComponent(device)}/exec`,
    jsonRequestInit('POST', body),
  );
}

export async function listSessions(device: string, signal?: AbortSignal): Promise<TmuxSessionInfo[]> {
  return (
    await fetchJson<{ sessions: TmuxSessionInfo[] }>(
      `/api/devices/${encodeURIComponent(device)}/sessions`,
      signal ? { signal } : undefined,
    )
  ).sessions;
}

export async function startSession(device: string, name: string): Promise<SessionStartResponse> {
  return fetchJson<SessionStartResponse>(
    `/api/devices/${encodeURIComponent(device)}/sessions`,
    jsonRequestInit('POST', { name }),
  );
}

export async function killSession(device: string, name: string): Promise<void> {
  await fetchJson(
    `/api/devices/${encodeURIComponent(device)}/sessions/${encodeURIComponent(name)}`,
    { method: 'DELETE' },
  );
}

export async function listFiles(
  device: string,
  remotePath: string,
  signal?: AbortSignal,
): Promise<FileListResponse> {
  const params = new URLSearchParams({ path: remotePath });
  return fetchJson<FileListResponse>(
    `/api/devices/${encodeURIComponent(device)}/files?${params.toString()}`,
    signal ? { signal } : undefined,
  );
}

export async function readFile(device: string, remotePath: string): Promise<FileReadResponse> {
  const params = new URLSearchParams({ path: remotePath });
  return fetchJson<FileReadResponse>(
    `/api/devices/${encodeURIComponent(device)}/files/read?${params.toString()}`,
  );
}

export async function writeFile(
  device: string,
  remotePath: string,
  content: string,
): Promise<FileWriteResponse> {
  return fetchJson<FileWriteResponse>(
    `/api/devices/${encodeURIComponent(device)}/files/write`,
    jsonRequestInit('PUT', { path: remotePath, content, encoding: 'utf8' }),
  );
}

export async function uploadFile(
  device: string,
  remotePath: string,
  bytes: ArrayBuffer,
): Promise<FileWriteResponse> {
  const params = new URLSearchParams({ path: remotePath });
  return fetchJson<FileWriteResponse>(
    `/api/devices/${encodeURIComponent(device)}/files/upload?${params.toString()}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: bytes,
    },
  );
}

export function downloadFileUrl(device: string, remotePath: string): string {
  const params = new URLSearchParams({ path: remotePath });
  return `/api/devices/${encodeURIComponent(device)}/files/download?${params.toString()}`;
}

export function sessionWsUrl(device: string, session: string, cols: number, rows: number): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const params = new URLSearchParams({ cols: String(cols), rows: String(rows) });
  return `${proto}//${window.location.host}/api/devices/${encodeURIComponent(device)}/sessions/${encodeURIComponent(session)}/ws?${params.toString()}`;
}
