import type {
  ApproveRegistrationRequest,
  DeviceSummary,
  DeviceUpsertRequest,
  FileListResponse,
  FileReadResponse,
  FileWriteResponse,
  HubSshPublicKeyResponse,
  PendingDeviceRegistration,
  SessionStartResponse,
  SshProbeRequest,
  SshProbeResult,
  TailscaleIdentity,
  TailscalePeerInfo,
  TmuxSessionInfo,
} from '@tailnet-console/shared';

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers);
  headers.set('X-Tailnet-Console-Client', 'web');
  const res = await fetch(url, { ...init, headers });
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
  const data = await fetchJson<{ identity: TailscaleIdentity }>('/api/whoami');
  return data.identity;
}

export async function listDevices(): Promise<DeviceSummary[]> {
  const data = await fetchJson<{ devices: DeviceSummary[] }>('/api/devices');
  return data.devices;
}

export async function addDevice(body: DeviceUpsertRequest): Promise<DeviceSummary> {
  const data = await fetchJson<{ device: DeviceSummary }>('/api/devices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return data.device;
}

export async function updateDevice(
  hostname: string,
  body: Omit<DeviceUpsertRequest, 'hostname'>,
): Promise<DeviceSummary> {
  const data = await fetchJson<{ device: DeviceSummary }>(
    `/api/devices/${encodeURIComponent(hostname)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  return data.device;
}

export async function deleteDevice(hostname: string): Promise<void> {
  await fetchJson(`/api/devices/${encodeURIComponent(hostname)}`, {
    method: 'DELETE',
  });
}

export async function listTailscalePeers(): Promise<TailscalePeerInfo[]> {
  const data = await fetchJson<{ peers: TailscalePeerInfo[] }>('/api/tailscale/peers');
  return data.peers;
}

export async function listPendingRegistrations(): Promise<PendingDeviceRegistration[]> {
  const data = await fetchJson<{ registrations: PendingDeviceRegistration[] }>('/api/registrations');
  return data.registrations;
}

export async function approveRegistration(
  hostname: string,
  body: ApproveRegistrationRequest,
): Promise<DeviceSummary> {
  const data = await fetchJson<{ device: DeviceSummary }>(
    `/api/registrations/${encodeURIComponent(hostname)}/approve`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  return data.device;
}

export async function rejectRegistration(hostname: string): Promise<void> {
  await fetchJson(`/api/registrations/${encodeURIComponent(hostname)}`, {
    method: 'DELETE',
  });
}

export async function getHubSshPublicKey(): Promise<HubSshPublicKeyResponse> {
  return fetchJson<HubSshPublicKeyResponse>('/api/enrollment/ssh-pubkey');
}

export async function testPendingRegistration(
  hostname: string,
  body: SshProbeRequest,
): Promise<SshProbeResult> {
  const data = await fetchJson<{ result: SshProbeResult }>(
    `/api/registrations/${encodeURIComponent(hostname)}/test`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
  return data.result;
}

export async function listSessions(device: string): Promise<TmuxSessionInfo[]> {
  const data = await fetchJson<{ sessions: TmuxSessionInfo[] }>(
    `/api/devices/${encodeURIComponent(device)}/sessions`,
  );
  return data.sessions;
}

export async function startSession(device: string, name: string): Promise<SessionStartResponse> {
  return fetchJson<SessionStartResponse>(
    `/api/devices/${encodeURIComponent(device)}/sessions`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    },
  );
}

export async function killSession(device: string, name: string): Promise<void> {
  await fetchJson(
    `/api/devices/${encodeURIComponent(device)}/sessions/${encodeURIComponent(name)}`,
    { method: 'DELETE' },
  );
}

export async function listFiles(device: string, remotePath: string): Promise<FileListResponse> {
  const params = new URLSearchParams({ path: remotePath });
  return fetchJson<FileListResponse>(
    `/api/devices/${encodeURIComponent(device)}/files?${params.toString()}`,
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
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: remotePath, content, encoding: 'utf8' }),
    },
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
