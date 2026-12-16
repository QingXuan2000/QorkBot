#!/usr/bin/env node
import { GatewayClient, GatewayCursorResetError } from '../packages/sdk/src/index.ts';

const usage = `Usage: pnpm client <command> [arguments]

Commands:
  bots
  bot <bot-id>
  messages <bot-id>
  send <bot-id> <history-revision> <idempotency-key|-> <message>
  run <run-id>
  stop <run-id>
  watch <bot-id> [data_epoch:event_id]

Environment:
  QORKBOT_URL        Gateway URL (default: http://127.0.0.1:4317)
  QORKBOT_CLIENT_KEY Scoped Client API key`;

const [, , command, ...args] = process.argv;
if (!command || command === '--help' || command === '-h') {
  process.stdout.write(`${usage}\n`);
  process.exit(command ? 0 : 2);
}

const apiKey = process.env.QORKBOT_CLIENT_KEY?.trim();
if (!apiKey) throw new Error('QORKBOT_CLIENT_KEY is required.');
const client = new GatewayClient({ baseUrl: process.env.QORKBOT_URL ?? 'http://127.0.0.1:4317', apiKey });
const output = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

switch (command) {
  case 'bots':
    if (args.length !== 0) throw new Error(usage);
    output(await client.listBots());
    break;
  case 'bot':
    if (args.length !== 1) throw new Error(usage);
    output(await client.getBot(args[0]));
    break;
  case 'messages':
    if (args.length !== 1) throw new Error(usage);
    output(await client.getMessages(args[0]));
    break;
  case 'send': {
    if (args.length !== 4 || !Number.isSafeInteger(Number(args[1])) || Number(args[1]) < 1) throw new Error(usage);
    const run = await client.sendMessage({
      botId: args[0], expectedHistoryRevision: Number(args[1]),
      ...(args[2] === '-' ? {} : { idempotencyKey: args[2] }), content: args[3],
    });
    output(run);
    break;
  }
  case 'run':
    if (args.length !== 1) throw new Error(usage);
    output(await client.getRun(args[0]));
    break;
  case 'stop':
    if (args.length !== 1) throw new Error(usage);
    output(await client.stopRun(args[0]));
    break;
  case 'watch': {
    if (args.length < 1 || args.length > 2) throw new Error(usage);
    const controller = new AbortController();
    process.once('SIGINT', () => controller.abort(new Error('Interrupted by user.')));
    let cursor = args[1];
    while (!controller.signal.aborted) {
      try {
        for await (const event of client.events(args[0], { ...(cursor ? { cursor } : {}), signal: controller.signal })) output(event);
        break;
      } catch (error) {
        if (controller.signal.aborted) break;
        if (!(error instanceof GatewayCursorResetError)) throw error;
        output({ type: 'history.reset', messages: await client.getMessages(args[0]) });
        cursor = undefined;
      }
    }
    break;
  }
  default:
    throw new Error(usage);
}
