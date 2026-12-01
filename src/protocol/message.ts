import { createCipheriv, createDecipheriv, createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';

import { ProtocolError } from '../errors';

export enum ProtocolVersion {
  V1 = '1.0',
  L01 = 'L01',
}

export enum MessageProtocol {
  HELLO_REQUEST = 0,
  HELLO_RESPONSE = 1,
  PING_REQUEST = 2,
  PING_RESPONSE = 3,
  GENERAL_REQUEST = 4,
  GENERAL_RESPONSE = 5,
  RPC_REQUEST = 101,
  RPC_RESPONSE = 102,
}

export interface RoborockMessage {
  version: ProtocolVersion;
  seq: number;
  random: number;
  timestamp: number;
  protocol: number;
  payload?: Buffer;
}

export interface EncryptionContext {
  localKey: string;
  connectNonce: number;
  ackNonce?: number;
}

// https://github.com/Python-roborock/python-roborock/blob/v7.38.0/roborock/protocol.py#L35
const PROTOCOL_SALT = 'TXdfu$jyZ#TZHsg4';
const HEADER_LENGTH = 17;
const GCM_TAG_LENGTH = 16;
const TIMESTAMP_ORDER = [5, 6, 3, 7, 1, 2, 0, 4];

export const encodeTimestamp = (timestamp: number): string => {
  const hex = timestamp.toString(16).padStart(8, '0');
  return TIMESTAMP_ORDER.map((index) => hex[index]).join('');
};

const uint32 = (value: number): Buffer => {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value >>> 0);
  return buffer;
};

const deriveKeyMaterial = (localKey: string, timestamp: number) => encodeTimestamp(timestamp) + localKey + PROTOCOL_SALT;

const v1Key = (localKey: string, timestamp: number) => createHash('md5').update(deriveKeyMaterial(localKey, timestamp)).digest();

const l01Key = (localKey: string, timestamp: number) => createHash('sha256').update(deriveKeyMaterial(localKey, timestamp)).digest();

const l01Iv = (message: RoborockMessage) =>
  createHash('sha256')
    .update(Buffer.concat([uint32(message.seq), uint32(message.random), uint32(message.timestamp)]))
    .digest()
    .subarray(0, 12);

const l01Aad = (message: RoborockMessage, context: EncryptionContext) =>
  Buffer.concat([
    uint32(message.seq),
    uint32(context.connectNonce),
    ...(context.ackNonce === undefined ? [] : [uint32(context.ackNonce)]),
    uint32(message.random),
    uint32(message.timestamp),
  ]);

const encrypt = (message: RoborockMessage, payload: Buffer, context: EncryptionContext): Buffer => {
  if (message.version === ProtocolVersion.L01) {
    const cipher = createCipheriv('aes-256-gcm', l01Key(context.localKey, message.timestamp), l01Iv(message));
    cipher.setAAD(l01Aad(message, context));
    return Buffer.concat([cipher.update(payload), cipher.final(), cipher.getAuthTag()]);
  }
  const cipher = createCipheriv('aes-128-ecb', v1Key(context.localKey, message.timestamp), null);
  return Buffer.concat([cipher.update(payload), cipher.final()]);
};

const decrypt = (message: RoborockMessage, payload: Buffer, context: EncryptionContext): Buffer => {
  try {
    if (message.version === ProtocolVersion.L01) {
      if (payload.length < GCM_TAG_LENGTH) {
        throw new Error('payload shorter than the GCM tag');
      }
      const decipher = createDecipheriv('aes-256-gcm', l01Key(context.localKey, message.timestamp), l01Iv(message));
      decipher.setAAD(l01Aad(message, context));
      decipher.setAuthTag(payload.subarray(-GCM_TAG_LENGTH));
      return Buffer.concat([decipher.update(payload.subarray(0, -GCM_TAG_LENGTH)), decipher.final()]);
    }
    const decipher = createDecipheriv('aes-128-ecb', v1Key(context.localKey, message.timestamp), null);
    return Buffer.concat([decipher.update(payload), decipher.final()]);
  } catch (error) {
    throw new ProtocolError(`Failed to decrypt ${message.version} message`, { cause: error });
  }
};

export const encodeMessage = (message: RoborockMessage, context: EncryptionContext): Buffer => {
  const header = Buffer.alloc(HEADER_LENGTH);
  header.write(message.version, 0, 3, 'ascii');
  header.writeUInt32BE(message.seq, 3);
  header.writeUInt32BE(message.random, 7);
  header.writeUInt32BE(message.timestamp, 11);
  header.writeUInt16BE(message.protocol, 15);

  const parts: Buffer[] = [header];
  if (message.payload) {
    const encrypted = encrypt(message, message.payload, context);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(encrypted.length);
    parts.push(length, encrypted);
  }
  const body = Buffer.concat(parts);
  return Buffer.concat([uint32(body.length + 4), body, uint32(crc32(body))]);
};

const isProtocolVersion = (value: string): value is ProtocolVersion => Object.values<string>(ProtocolVersion).includes(value);

const parseFrame = (frame: Buffer, context: EncryptionContext): RoborockMessage => {
  if (frame.length < HEADER_LENGTH) {
    throw new ProtocolError(`Frame of ${frame.length} bytes is shorter than a header`);
  }
  const version = frame.toString('ascii', 0, 3);
  if (!isProtocolVersion(version)) {
    throw new ProtocolError(`Unsupported protocol version "${version}"`);
  }
  const message: RoborockMessage = {
    version,
    seq: frame.readUInt32BE(3),
    random: frame.readUInt32BE(7),
    timestamp: frame.readUInt32BE(11),
    protocol: frame.readUInt16BE(15),
  };
  if (frame.length <= HEADER_LENGTH + 4) {
    return message;
  }

  const payloadLength = frame.readUInt16BE(HEADER_LENGTH);
  if (payloadLength === 0) {
    return message;
  }
  const payloadEnd = HEADER_LENGTH + 2 + payloadLength;
  if (frame.length < payloadEnd + 4) {
    throw new ProtocolError(`Frame of ${frame.length} bytes is too short for a ${payloadLength} byte payload`);
  }
  const checksum = frame.readUInt32BE(payloadEnd);
  if (checksum !== crc32(frame.subarray(0, payloadEnd))) {
    throw new ProtocolError('Frame checksum mismatch');
  }
  return { ...message, payload: decrypt(message, frame.subarray(HEADER_LENGTH + 2, payloadEnd), context) };
};

export interface DecodeResult {
  messages: RoborockMessage[];
  errors: ProtocolError[];
}

export class MessageDecoder {
  private buffer = Buffer.alloc(0);

  constructor(private readonly context: () => EncryptionContext) {}

  push(chunk: Buffer): DecodeResult {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const result: DecodeResult = { messages: [], errors: [] };

    while (this.buffer.length >= 4) {
      const frameLength = this.buffer.readUInt32BE(0);
      if (this.buffer.length < frameLength + 4) {
        break;
      }
      const frame = this.buffer.subarray(4, frameLength + 4);
      this.buffer = this.buffer.subarray(frameLength + 4);
      try {
        result.messages.push(parseFrame(frame, this.context()));
      } catch (error) {
        result.errors.push(error instanceof ProtocolError ? error : new ProtocolError('Failed to parse frame', { cause: error }));
      }
    }
    return result;
  }
}
