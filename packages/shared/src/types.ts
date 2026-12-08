export const ALL_DEVICE_OPS = ['exec', 'files-read', 'files-write', 'sessions'] as const;

export type DeviceOp = (typeof ALL_DEVICE_OPS)[number];

export const DEVICE_TRANSPORTS = ['ssh', 'local'] as const;

export type DeviceTransport = (typeof DEVICE_TRANSPORTS)[number];

export const DEVICE_SESSION_MODES = ['tmux', 'powershell'] as const;

export type DeviceSessionMode = (typeof DEVICE_SESSION_MODES)[number];

export function resolveDeviceSessionMode(
  device: Pick<DeviceSummary, 'sessionMode'>,
): DeviceSessionMode {
  return device.sessionMode ?? 'tmux';
}

export interface DeviceSummary {
  hostname: string;
  displayName: string;
  transport: DeviceTransport;
  sessionMode?: DeviceSessionMode;
  sshUser?: string;
  sshPort?: number;
  tags: string[];
  allowedOps: DeviceOp[];
  allowedRoots: string[];
  allowedCommands?: string[];
}

export interface TailscaleIdentity {
  loginName: string;
  displayName: string;
  nodeName: string;
  nodeId: string;
  tags: string[];
  remoteIp: string;
  authMode: 'tailscale-whois' | 'local-dev';
}

export interface ExecRequest {
  argv: string[];
  cwd?: string;
  timeoutMs?: number;
}

export interface ExecResult {
  device: string;
  argv: string[];
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  truncated: boolean;
}

export type FileEntryKind = 'file' | 'dir' | 'symlink' | 'other';

export interface FileEntry {
  name: string;
  path: string;
  kind: FileEntryKind;
  size: number;
  mtimeMs: number;
  mode: string;
}

export interface FileListResponse {
  device: string;
  path: string;
  entries: FileEntry[];
}

export interface FileReadResponse {
  device: string;
  path: string;
  content: string;
  encoding: 'utf8' | 'base64';
  size: number;
  mtimeMs: number;
}

export interface FileWriteRequest {
  path: string;
  content: string;
  encoding?: 'utf8' | 'base64';
}

export interface FileWriteResponse {
  device: string;
  path: string;
  bytesWritten: number;
}

export interface TmuxSessionInfo {
  name: string;
  windows: number;
  attached: boolean;
  createdAt: string;
}

export interface SessionStartRequest {
  name: string;
  cwd?: string;
}

export interface SessionStartResponse {
  device: string;
  session: string;
  wsPath: string;
}

export interface AuditEvent {
  ts: string;
  requestId: string;
  actor: string;
  actorNode: string;
  remoteIp: string;
  device: string;
  op: DeviceOp | 'auth' | 'inventory' | 'enrollment';
  action: string;
  target: string;
  outcome: 'allow' | 'deny' | 'error';
  statusCode?: number;
  exitCode?: number | null;
  durationMs?: number;
  error?: string;
}

export interface DeviceUpsertRequest {
  hostname: string;
  displayName?: string;
  transport?: DeviceTransport;
  sessionMode?: DeviceSessionMode;
  sshUser?: string;
  sshPort?: number;
  tags?: string[];
  allowedOps: DeviceOp[];
  allowedRoots: string[];
  allowedCommands?: string[];
}

export interface TailscalePeerInfo {
  hostname: string;
  hostNameLabel: string;
  os: string;
  tailscaleIps: string[];
  online: boolean;
  tags: string[];
  isSelf: boolean;
  configured: boolean;
  pending: boolean;
  tailscaleSsh?: boolean;
  suggestedSessionMode?: DeviceSessionMode;
  suggestedSshUser?: string;
  suggestedSshPort?: number;
  suggestedRoots?: string[];
  suggestedOps?: DeviceOp[];
}

export interface DeviceRegistrationRequest {
  hostname?: string;
  displayName?: string;
  os?: string;
  sessionMode?: DeviceSessionMode;
  sshUser: string;
  sshPort?: number;
  tags?: string[];
  suggestedRoots?: string[];
  suggestedOps?: DeviceOp[];
  notes?: string;
}

export interface PendingDeviceRegistration {
  id: string;
  hostname: string;
  displayName: string;
  os?: string;
  sessionMode?: DeviceSessionMode;
  sshUser: string;
  sshPort: number;
  tags: string[];
  suggestedRoots: string[];
  suggestedOps: DeviceOp[];
  notes?: string;
  submittedBy: string;
  submittedFromNode: string;
  submittedFromIp: string;
  submittedAt: string;
  updatedAt: string;
}

export interface ApproveRegistrationRequest {
  displayName?: string;
  sessionMode?: DeviceSessionMode;
  sshUser?: string;
  sshPort?: number;
  tags?: string[];
  allowedOps?: DeviceOp[];
  allowedRoots?: string[];
  allowedCommands?: string[];
}

export interface HubSshPublicKeyResponse {
  configured: boolean;
  publicKey?: string;
  fingerprint?: string;
  keyType?: string;
}

export interface SshProbeRequest {
  sessionMode?: DeviceSessionMode;
  sshUser?: string;
  sshPort?: number;
  allowedRoots?: string[];
  checkTmux?: boolean;
}

export interface SshProbeResult {
  ok: boolean;
  hostname: string;
  sshUser: string;
  sshPort: number;
  latencyMs: number;
  sshOk: boolean;
  sftpOk: boolean;
  tmuxOk?: boolean;
  powershellOk?: boolean;
  checkedRoot?: string;
  resolvedRoot?: string;
  error?: string;
}

export interface PeerDiscoverRequest {
  sshUser?: string;
  sshPort?: number;
  os?: string;
}

export interface PeerDiscoverResult {
  ok: boolean;
  hostname: string;
  os?: string;
  reachable: boolean;
  sshOk: boolean;
  sftpOk: boolean;
  execOk: boolean;
  tmuxOk: boolean;
  powershellOk?: boolean;
  recommendedSessionMode?: DeviceSessionMode;
  sshUser?: string;
  sshPort: number;
  resolvedRoot?: string;
  recommendedRoots: string[];
  recommendedOps: DeviceOp[];
  triedUsers: string[];
  latencyMs: number;
  errorCode?: string;
  error?: string;
  hint?: string;
}
