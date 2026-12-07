// @req FR-WG-001 AC-1 AC-3
// @req FR-WG-002 AC-1 AC-4
// @req FR-WG-003 AC-3
// The /api/remote-access REST shapes (server contract, phase 1).

export type RemoteAccessState = 'off' | 'starting' | 'running' | 'error';

export interface RemoteAccessDevice {
  id: string;
  name: string;
  /** Tunnel address, e.g. 10.77.0.2. */
  address: string;
  createdAt: string;
  lastHandshakeAt: string | null;
}

export interface RemoteAccessStatus {
  enabled: boolean;
  listenPort: number;
  endpointHost: string;
  tunnelOnly: boolean;
  state: RemoteAccessState;
  error: string | null;
  serverPublicKey: string | null;
  tunnelAddress: string;
  sidecarAvailable: boolean;
  devices: RemoteAccessDevice[];
}

export interface RemoteAccessSettingsPatch {
  enabled?: boolean;
  listenPort?: number;
  endpointHost?: string;
  tunnelOnly?: boolean;
}

export interface RemoteAccessNewDevice {
  device: RemoteAccessDevice;
  /** wg-quick text holding the device private key; shown once, never stored. */
  config: string;
  qrSvg: string;
}
