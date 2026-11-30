import { randomInt } from 'node:crypto';
import { connect, type Socket } from 'node:net';

import { ApiError, ConnectionError, ProtocolError, RequestTimeoutError } from './errors';
import { type EncryptionContext, encodeMessage, MessageDecoder, MessageProtocol, ProtocolVersion, type RoborockMessage } from './protocol';
import type { RoomMapping, Status } from './types';
import { RoomMappingSchema, StatusSchema } from './types';

export enum Command {
  GET_STATUS = 'get_status',
  GET_ROOM_MAPPING = 'get_room_mapping',
  APP_SEGMENT_CLEAN = 'app_segment_clean',
  APP_PAUSE = 'app_pause',
  APP_STOP = 'app_stop',
  APP_CHARGE = 'app_charge',
}

export const DEFAULT_PORT = 58867;
export const DEFAULT_TIMEOUT_MS = 5000;

export interface RoborockClientParams {
  host: string;
  localKey: string;
  port?: number;
  timeoutMs?: number;
  /** skips the negotiation when the robot's local protocol is known */
  protocolVersion?: ProtocolVersion;
}

export interface SegmentCleanOptions {
  /** passes per room; leave unset to use the rooms' customized cleaning settings */
  repeat?: number;
}

type Params = unknown[] | Record<string, unknown>;

interface RpcResponse {
  id?: number;
  result?: unknown;
  error?: { code?: number; message?: string } | string;
}

interface Waiter {
  matches: (message: RoborockMessage) => boolean;
  resolve: (message: RoborockMessage) => void;
  reject: (error: Error) => void;
}

const timestamp = () => Math.floor(Date.now() / 1000);

const parseRpcResponse = (message: RoborockMessage): RpcResponse | undefined => {
  if (!message.payload) {
    return undefined;
  }
  try {
    const dps = JSON.parse(message.payload.toString('utf8'))?.dps;
    const response = dps?.[String(MessageProtocol.RPC_RESPONSE)];
    return typeof response === 'string' ? JSON.parse(response) : undefined;
  } catch {
    return undefined;
  }
};

class RoborockClient {
  private readonly host: string;
  private readonly port: number;
  private readonly timeoutMs: number;
  private readonly preferredVersion?: ProtocolVersion;
  private context: EncryptionContext;
  private version?: ProtocolVersion;
  private socket?: Socket;
  private waiters = new Set<Waiter>();
  private requestId = randomInt(10000, 32767);
  private seq = 0;

  constructor(params: RoborockClientParams) {
    if (params.localKey.length !== 16) {
      throw new Error('localKey must be 16 characters long');
    }
    this.host = params.host;
    this.port = params.port ?? DEFAULT_PORT;
    this.timeoutMs = params.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.preferredVersion = params.protocolVersion;
    this.context = { localKey: params.localKey, connectNonce: randomInt(10000, 32767) };
  }

  get protocolVersion(): ProtocolVersion | undefined {
    return this.version;
  }

  get isConnected(): boolean {
    return this.socket !== undefined && this.version !== undefined;
  }

  async connect(): Promise<void> {
    if (this.socket) {
      return;
    }
    this.socket = await this.openSocket();
    this.seq = randomInt(100000, 500000);

    const versions = this.preferredVersion ? [this.preferredVersion] : [ProtocolVersion.V1, ProtocolVersion.L01];
    for (const version of versions) {
      if (await this.hello(version)) {
        return;
      }
    }
    this.close();
    throw new ConnectionError(`${this.host} did not answer a hello in any of: ${versions.join(', ')}`);
  }

  close(): void {
    this.socket?.destroy();
    this.socket = undefined;
    this.version = undefined;
    this.failWaiters(new ConnectionError('Connection closed'));
  }

  async getStatus(): Promise<Status> {
    const result = await this.send(Command.GET_STATUS);
    return StatusSchema.parse(Array.isArray(result) ? result[0] : result);
  }

  async getRoomMapping(): Promise<RoomMapping[]> {
    return RoomMappingSchema.parse(await this.send(Command.GET_ROOM_MAPPING));
  }

  async segmentClean(segmentIds: number[], options: SegmentCleanOptions = {}): Promise<void> {
    if (segmentIds.length === 0) {
      throw new Error('segmentClean needs at least one segment id');
    }
    await this.send(Command.APP_SEGMENT_CLEAN, [
      { segments: segmentIds, ...(options.repeat === undefined ? {} : { repeat: options.repeat }) },
    ]);
  }

  async pause(): Promise<void> {
    await this.send(Command.APP_PAUSE);
  }

  async stop(): Promise<void> {
    await this.send(Command.APP_STOP);
  }

  async returnToDock(): Promise<void> {
    await this.send(Command.APP_CHARGE);
  }

  async send(method: string, params: Params = []): Promise<unknown> {
    if (!this.socket || !this.version) {
      throw new ConnectionError('Not connected, call connect() first');
    }
    this.requestId = this.requestId >= 32767 ? 10000 : this.requestId + 1;
    const id = this.requestId;
    const t = timestamp();
    const payload = JSON.stringify({ dps: { [MessageProtocol.RPC_REQUEST]: JSON.stringify({ id, method, params }) }, t });

    const response = await this.request(
      {
        version: this.version,
        seq: ++this.seq,
        random: randomInt(10000, 99999),
        timestamp: t,
        protocol: MessageProtocol.GENERAL_REQUEST,
        payload: Buffer.from(payload),
      },
      (message) => parseRpcResponse(message)?.id === id,
      method,
    );

    const rpc = parseRpcResponse(response) as RpcResponse;
    if (rpc.error !== undefined) {
      const error = typeof rpc.error === 'string' ? { message: rpc.error } : rpc.error;
      throw new ApiError(method, error.code, error.message);
    }
    if (typeof rpc.result === 'string' && rpc.result !== 'ok') {
      throw new ApiError(method, undefined, rpc.result);
    }
    return rpc.result;
  }

  private openSocket(): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = connect({ host: this.host, port: this.port, timeout: this.timeoutMs });
      const fail = (error: Error) => {
        socket.destroy();
        reject(new ConnectionError(`Failed to connect to ${this.host}:${this.port}`, { cause: error }));
      };
      socket.once('timeout', () => fail(new Error(`timed out after ${this.timeoutMs} ms`)));
      socket.once('error', fail);
      socket.once('connect', () => {
        socket.removeAllListeners('timeout');
        socket.removeAllListeners('error');
        socket.setTimeout(0);
        this.listen(socket);
        resolve(socket);
      });
    });
  }

  private listen(socket: Socket): void {
    const decoder = new MessageDecoder(() => this.context);
    socket.on('data', (chunk: Buffer) => {
      const { messages } = decoder.push(chunk);
      for (const message of messages) {
        for (const waiter of this.waiters) {
          if (waiter.matches(message)) {
            waiter.resolve(message);
          }
        }
      }
    });
    socket.on('error', (error) => this.failWaiters(new ConnectionError('Connection error', { cause: error })));
    socket.on('close', () => {
      if (this.socket === socket) {
        this.socket = undefined;
        this.version = undefined;
      }
      this.failWaiters(new ConnectionError('Connection closed by the robot'));
    });
  }

  private async hello(version: ProtocolVersion): Promise<boolean> {
    try {
      const response = await this.request(
        { version, seq: 1, random: this.context.connectNonce, timestamp: timestamp(), protocol: MessageProtocol.HELLO_REQUEST },
        (message) => message.protocol === MessageProtocol.HELLO_RESPONSE && message.seq === 1,
        `hello ${version}`,
      );
      this.version = version;
      this.context = { ...this.context, ackNonce: response.random };
      return true;
    } catch (error) {
      if (error instanceof RequestTimeoutError || error instanceof ProtocolError) {
        return false;
      }
      throw error;
    }
  }

  private request(message: RoborockMessage, matches: Waiter['matches'], method: string): Promise<RoborockMessage> {
    const socket = this.socket;
    if (!socket) {
      return Promise.reject(new ConnectionError('Not connected'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new RequestTimeoutError(method, this.timeoutMs));
      }, this.timeoutMs);
      const settle = () => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
      };
      const waiter: Waiter = {
        matches,
        resolve: (response) => {
          settle();
          resolve(response);
        },
        reject: (error) => {
          settle();
          reject(error);
        },
      };
      this.waiters.add(waiter);
      socket.write(encodeMessage(message, this.context));
    });
  }

  private failWaiters(error: Error): void {
    for (const waiter of this.waiters) {
      waiter.reject(error);
    }
  }
}

export { RoborockClient };
