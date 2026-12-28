import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { parseRequestUrl } from '../utils/requestUrl.js';

type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

/** How long a refused client may take to read its answer and close. */
const REFUSED_SOCKET_LINGER_MS = 1_000;

/**
 * Every 'upgrade' listener calls this before anything else. Node.js takes its own error listener off the socket before
 * that event, so a client that resets the connection while it is answered would end the process.
 * @req SEC-BGSTAB-002 AC-1
 */
export function guardUpgradeSocket(socket: Duplex): void {
  // The socket destroys itself after an error; there is nothing else to clean up.
  socket.on('error', () => {});
}

/**
 * Answers an upgrade request with `status` ('403 Forbidden') and closes its socket, also when the client does not.
 * @req SEC-BGSTAB-002 AC-1
 */
export function refuseUpgrade(socket: Duplex, status: string): void {
  guardUpgradeSocket(socket);
  // Destroying it at once could lose the answer: unread input turns the close into a reset.
  const timer = setTimeout(() => socket.destroy(), REFUSED_SOCKET_LINGER_MS);
  socket.once('close', () => clearTimeout(timer));
  socket.resume();
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/**
 * The HTTPS server's 'upgrade' listener: /ws goes to the terminal WebSocket, the rest to the Vite
 * dev server when there is one. A target that is not an address gets 400 and its socket is closed.
 * @req SEC-BGSTAB-002 AC-1 AC-4
 */
export function createUpgradeDispatcher(options: { toWebSocket: UpgradeHandler; toDevServer?: UpgradeHandler }): UpgradeHandler {
  return (req, socket, head) => {
    guardUpgradeSocket(socket);
    const url = parseRequestUrl(req.url);
    if (!url) {
      refuseUpgrade(socket, '400 Bad Request');
    } else if (url.pathname === '/ws') {
      options.toWebSocket(req, socket, head);
    } else if (options.toDevServer) {
      options.toDevServer(req, socket, head);
    } else {
      socket.destroy();
    }
  };
}
