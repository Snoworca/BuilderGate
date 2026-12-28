/**
 * SEC-BGSTAB-009: the port the built-in WireGuard tunnel hands its connections to.
 *
 * The sidecar runs on this computer, so what comes out of the tunnel has a loopback address like a
 * local browser. It therefore gets a loopback port of its own, and a request is known by the port it
 * arrived on, which no sender can set. A local program that finds this port only gives up rights.
 */
import net from 'node:net';
import type { IncomingMessage } from 'node:http';

export interface TunnelEntrance {
  /** Opens the entrance on the first call and keeps it for the life of the server. */
  port(): Promise<number>;
  received(req: Pick<IncomingMessage, 'socket'>): boolean;
  address(): net.AddressInfo | null;
  close(): void;
}

// @req SEC-BGSTAB-009 AC-1
export function createTunnelEntrance(server: net.Server): TunnelEntrance {
  const listener = net.createServer((socket) => { server.emit('connection', socket); });
  listener.unref();
  const address = () => listener.address() as net.AddressInfo | null;
  let opening: Promise<number> | null = null;

  return {
    port() {
      opening ??= new Promise<number>((resolve, reject) => {
        listener.once('error', reject);
        listener.listen({ port: 0, host: '127.0.0.1' }, () => {
          listener.off('error', reject);
          resolve(address()!.port);
        });
      }).catch((error) => {
        opening = null;
        throw error;
      });
      return opening;
    },
    received: (req) => address() !== null && req.socket.localPort === address()!.port,
    address,
    close: () => { listener.close(); },
  };
}
