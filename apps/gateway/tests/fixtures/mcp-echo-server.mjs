let buffer = '';

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf('\n');
    if (newline < 0) return;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === 'initialize') {
      send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'echo', version: '0' } } });
    } else if (message.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }] } });
    } else if (message.method === 'tools/call') {
      const text = String(message.params?.arguments?.text ?? '');
      if (text === 'image') {
        send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'image', mimeType: 'image/png', data: 'aaaa' }] } });
      } else {
        send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text }] } });
      }
    }
  }
});
