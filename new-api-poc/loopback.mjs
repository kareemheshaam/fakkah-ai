import { createConnection, createServer } from 'node:net';

// Forward only to the private gateway, without inspecting prompts or credentials.
createServer((client) => {
  const gateway = createConnection({ host: 'gateway', port: 3000 });
  client.setTimeout(120_000, () => client.destroy());
  gateway.setTimeout(120_000, () => gateway.destroy());
  client.on('error', () => gateway.destroy());
  gateway.on('error', () => client.destroy());
  client.on('close', () => gateway.destroy());
  gateway.on('close', () => client.destroy());
  client.pipe(gateway).pipe(client);
}).listen(3000, '0.0.0.0');
