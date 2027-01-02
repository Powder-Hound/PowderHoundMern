import { createServer } from 'node:http';
import { Duplex } from 'node:stream';
import { Buffer } from 'node:buffer';

export function memoryHttp(app) {
  const server = createServer(app);
  // Exercise Express and the HTTP parser through a memory stream, without listening.
  return (path, { method = 'GET', body = '', headers: extraHeaders = {} } = {}) => new Promise((resolve, reject) => {
    const headers = { Host: 'localhost', Connection: 'close', ...extraHeaders };
    if (body) headers['Content-Length'] = Buffer.byteLength(body);
    const lines = Object.entries(headers).map(([key, value]) => `${key}: ${value}`);
    let raw = '';
    const socket = new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        raw += chunk.toString();
        callback();
      },
    });
    socket.on('error', reject);
    socket.on('finish', () => {
      const split = raw.indexOf('\r\n\r\n');
      const [status, ...fields] = raw.slice(0, split).split('\r\n');
      const responseHeaders = Object.fromEntries(fields.map((line) => {
        const colon = line.indexOf(':');
        return [line.slice(0, colon).toLowerCase(), line.slice(colon + 1).trim()];
      }));
      resolve(new Response(raw.slice(split + 4), {
        status: Number(status.split(' ')[1]),
        headers: responseHeaders,
      }));
      socket.destroy();
    });
    server.emit('connection', socket);
    socket.push([`${method} ${path} HTTP/1.1`, ...lines, '', body].join('\r\n'));
  });
}

