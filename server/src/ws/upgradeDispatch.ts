import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { parseRequestUrl } from '../utils/requestUrl.js';

type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

/**
 * The HTTPS server's 'upgrade' listener: /ws goes to the terminal WebSocket, the rest to the Vite
 * dev server when there is one. A target that is not an address gets 400 and its socket is closed.
 * @req SEC-BGSTAB-002 AC-1 AC-4
 */
export function createUpgradeDispatcher(options: { toWebSocket: UpgradeHandler; toDevServer?: UpgradeHandler }): UpgradeHandler {
  return (req, socket, head) => {
    const url = parseRequestUrl(req.url);
    if (!url) {
      socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    } else if (url.pathname === '/ws') {
      options.toWebSocket(req, socket, head);
    } else if (options.toDevServer) {
      options.toDevServer(req, socket, head);
    } else {
      socket.destroy();
    }
  };
}
