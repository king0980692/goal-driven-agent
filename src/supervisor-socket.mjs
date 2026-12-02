import { chmodSync, lstatSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { dirname, isAbsolute } from 'node:path';
import { object, requireThat } from './contract.mjs';

const maxRequest = 32 * 1024;
const maxResponse = 2 * 1024 * 1024;

function readFrame(socket, max, callback) {
  let data = '';
  let bytes = 0;
  socket.setEncoding('utf8');
  socket.on('data', chunk => {
    bytes += Buffer.byteLength(chunk);
    if (bytes > max) return socket.destroy(new Error('Broker frame exceeds limit'));
    data += chunk;
    const end = data.indexOf('\n');
    if (end < 0) return;
    socket.pause();
    try {
      requireThat(end === data.length - 1, 'INVALID_INPUT', 'Only one broker request or response per connection');
      callback(JSON.parse(data.slice(0, end)));
    } catch (error) {
      socket.destroy(error);
    }
  });
}

export async function startSupervisorSocket(path, supervisor) {
  requireThat(isAbsolute(path), 'INVALID_INPUT', 'Broker socket path must be absolute');
  const parent = lstatSync(dirname(path));
  requireThat(parent.isDirectory() && parent.uid === process.getuid() && (parent.mode & 0o077) === 0,
    'BROKER_SOCKET_DIRECTORY', 'Broker socket requires a dedicated private directory');
  const server = createServer(socket => {
    socket.on('error', () => {});
    socket.setTimeout(30_000, () => socket.destroy());
    readFrame(socket, maxRequest, request => {
      Promise.resolve().then(() => {
        object(request, 'broker request');
        requireThat(Object.keys(request).length === 2 && Object.hasOwn(request, 'method') && Object.hasOwn(request, 'params'),
          'INVALID_INPUT', 'Broker accepts only method and params');
        return supervisor.invoke(request.method, request.params);
      }).then(value => ({ value }), error => ({
        error: { code: error.code ?? 'BROKER_ERROR', message: error.code ? error.message : 'Broker request failed' },
      })).then(result => {
        const frame = JSON.stringify(result) + '\n';
        if (Buffer.byteLength(frame) > maxResponse) socket.destroy();
        else socket.end(frame);
      }).catch(() => socket.destroy());
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  chmodSync(path, 0o600);
  return { close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) };
}

export function supervisorSocketClient(path) {
  return Object.freeze({
    invoke(method, params) {
      return new Promise((resolve, reject) => {
        const frame = JSON.stringify({ method, params }) + '\n';
        requireThat(Buffer.byteLength(frame) <= maxRequest, 'INVALID_INPUT', 'Broker request exceeds size limit');
        const socket = createConnection(path);
        const unavailable = () => Object.assign(new Error('Project Broker unavailable'), { code: 'BROKER_UNAVAILABLE' });
        socket.on('error', () => reject(unavailable()));
        socket.once('close', () => reject(unavailable()));
        socket.setTimeout(30_000, () => socket.destroy(unavailable()));
        socket.once('connect', () => socket.write(frame));
        readFrame(socket, maxResponse, response => {
          if (response?.error) reject(Object.assign(new Error(response.error.message), { code: response.error.code }));
          else resolve(response?.value);
          socket.destroy();
        });
      });
    },
  });
}
