import { createServer, type Server, type Socket } from 'node:net';

import {
  type EncryptionContext,
  encodeMessage,
  MessageDecoder,
  MessageProtocol,
  ProtocolVersion,
  type RoborockMessage,
} from '../src/protocol';

export const LOCAL_KEY = 'abcdefghijklmnop';

export interface RpcRequest {
  id: number;
  method: string;
  params: unknown;
}

export type RpcReply = { result: unknown } | { error: unknown } | undefined;

export class FakeRobot {
  readonly requests: RpcRequest[] = [];
  readonly hellos: ProtocolVersion[] = [];
  handler: (request: RpcRequest) => RpcReply = () => ({ result: 'ok' });
  pushBeforeReply = false;
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();

  constructor(private readonly versions: ProtocolVersion[] = [ProtocolVersion.V1]) {
    this.server = createServer((socket) => this.accept(socket));
  }

  get port(): number {
    const address = this.server.address();
    if (!address || typeof address === 'string') {
      throw new Error('not listening');
    }
    return address.port;
  }

  listen(): Promise<void> {
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  disconnectClients(): void {
    for (const socket of this.sockets) {
      socket.destroy();
    }
  }

  close(): Promise<void> {
    this.disconnectClients();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  private accept(socket: Socket): void {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    let context: EncryptionContext = { localKey: LOCAL_KEY, connectNonce: 0 };
    let version: ProtocolVersion | undefined;
    let lastSeq = 0;
    const decoder = new MessageDecoder(() => context);

    const reply = (message: Omit<RoborockMessage, 'version' | 'timestamp'>) =>
      socket.write(encodeMessage({ version: version as ProtocolVersion, timestamp: Math.floor(Date.now() / 1000), ...message }, context));

    socket.on('data', (chunk: Buffer) => {
      for (const message of decoder.push(chunk).messages) {
        if (message.protocol === MessageProtocol.HELLO_REQUEST) {
          this.hellos.push(message.version);
          if (!this.versions.includes(message.version)) {
            continue;
          }
          version = message.version;
          const ackNonce = 30000 + this.hellos.length;
          context = { localKey: LOCAL_KEY, connectNonce: message.random };
          reply({ seq: 1, random: ackNonce, protocol: MessageProtocol.HELLO_RESPONSE });
          context = { ...context, ackNonce };
          continue;
        }
        if (!message.payload || message.version !== version || message.seq <= lastSeq) {
          continue;
        }
        lastSeq = message.seq;
        const request: RpcRequest = JSON.parse(JSON.parse(message.payload.toString()).dps['101']);
        this.requests.push(request);
        const response = this.handler(request);
        if (!response) {
          continue;
        }
        if (this.pushBeforeReply) {
          reply({ seq: 7, random: 1, protocol: MessageProtocol.GENERAL_RESPONSE, payload: Buffer.from('{"dps":{"121":5,"122":80}}') });
        }
        const dps = { '102': JSON.stringify({ id: request.id, ...response }) };
        reply({
          seq: message.seq,
          random: 12345,
          protocol: MessageProtocol.GENERAL_RESPONSE,
          payload: Buffer.from(JSON.stringify({ dps })),
        });
      }
    });
  }
}
