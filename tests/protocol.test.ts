import { ProtocolError } from '../src';
import { encodeMessage, encodeTimestamp, MessageDecoder, ProtocolVersion, type RoborockMessage } from '../src/protocol';
import vectors from './fixtures/python-roborock-vectors.json';

const { localKey } = vectors;

describe('protocol', () => {
  it.each(Object.entries(vectors.encodeTimestamp))('should encode timestamp %s like python-roborock', (timestamp, expected) => {
    expect(encodeTimestamp(Number(timestamp))).toBe(expected);
  });

  it('should encode a 1.0 hello like python-roborock', () => {
    // given
    const { seq, random, timestamp, protocol, hex } = vectors.v10Hello;

    // when
    const encoded = encodeMessage({ version: ProtocolVersion.V1, seq, random, timestamp, protocol }, { localKey, connectNonce: random });

    // then
    expect(encoded.toString('hex')).toBe(hex);
  });

  it('should encode a 1.0 request like python-roborock', () => {
    // given
    const { seq, random, timestamp, protocol, payload, hex } = vectors.v10Request;

    // when
    const encoded = encodeMessage(
      { version: ProtocolVersion.V1, seq, random, timestamp, protocol, payload: Buffer.from(payload) },
      { localKey, connectNonce: 0 },
    );

    // then
    expect(encoded.toString('hex')).toBe(hex);
  });

  it('should encode an L01 hello like python-roborock', () => {
    // given
    const { connectNonce, seq, random, timestamp, protocol, hex } = vectors.l01Hello;

    // when
    const encoded = encodeMessage({ version: ProtocolVersion.L01, seq, random, timestamp, protocol }, { localKey, connectNonce });

    // then
    expect(encoded.toString('hex')).toBe(hex);
  });

  it('should encode an L01 request like python-roborock', () => {
    // given
    const { connectNonce, ackNonce, seq, random, timestamp, protocol, payload, hex } = vectors.l01Request;

    // when
    const encoded = encodeMessage(
      { version: ProtocolVersion.L01, seq, random, timestamp, protocol, payload: Buffer.from(payload) },
      { localKey, connectNonce, ackNonce },
    );

    // then
    expect(encoded.toString('hex')).toBe(hex);
  });

  it('should decode a 1.0 request built by python-roborock', () => {
    // given
    const decoder = new MessageDecoder(() => ({ localKey, connectNonce: 0 }));

    // when
    const { messages, errors } = decoder.push(Buffer.from(vectors.v10Request.hex, 'hex'));

    // then
    expect(errors).toEqual([]);
    expect(messages).toEqual([
      {
        version: ProtocolVersion.V1,
        seq: vectors.v10Request.seq,
        random: vectors.v10Request.random,
        timestamp: vectors.v10Request.timestamp,
        protocol: vectors.v10Request.protocol,
        payload: Buffer.from(vectors.v10Request.payload),
      },
    ]);
  });

  it('should decode an L01 request built by python-roborock', () => {
    // given
    const { connectNonce, ackNonce } = vectors.l01Request;
    const decoder = new MessageDecoder(() => ({ localKey, connectNonce, ackNonce }));

    // when
    const { messages } = decoder.push(Buffer.from(vectors.l01Request.hex, 'hex'));

    // then
    expect(messages[0].payload?.toString()).toBe(vectors.l01Request.payload);
  });

  it('should decode a hello without payload', () => {
    // given
    const decoder = new MessageDecoder(() => ({ localKey, connectNonce: 0 }));

    // when
    const { messages } = decoder.push(Buffer.from(vectors.v10Hello.hex, 'hex'));

    // then
    expect(messages).toEqual([
      { version: ProtocolVersion.V1, seq: 1, random: vectors.v10Hello.random, timestamp: vectors.v10Hello.timestamp, protocol: 0 },
    ]);
  });

  it('should accept a hello response with a zeroed checksum, as sent by a Qrevo Pro', () => {
    // given
    const decoder = new MessageDecoder(() => ({ localKey, connectNonce: 12345 }));

    // when
    const { messages, errors } = decoder.push(Buffer.from('000000154c303100000001fdf1ee0c6b0de2d5000100000000', 'hex'));

    // then
    expect(errors).toEqual([]);
    expect(messages).toEqual([{ version: ProtocolVersion.L01, seq: 1, random: 0xfdf1ee0c, timestamp: 0x6b0de2d5, protocol: 1 }]);
  });

  it('should reassemble frames split across chunks and split concatenated frames', () => {
    // given
    const decoder = new MessageDecoder(() => ({ localKey, connectNonce: 0 }));
    const stream = Buffer.concat([Buffer.from(vectors.v10Hello.hex, 'hex'), Buffer.from(vectors.v10Request.hex, 'hex')]);

    // when
    const first = decoder.push(stream.subarray(0, 10));
    const second = decoder.push(stream.subarray(10, 40));
    const third = decoder.push(stream.subarray(40));

    // then
    expect(first.messages).toHaveLength(0);
    expect(second.messages.map((message) => message.protocol)).toEqual([0]);
    expect(third.messages.map((message) => message.protocol)).toEqual([4]);
  });

  it('should report a checksum mismatch and keep decoding', () => {
    // given
    const decoder = new MessageDecoder(() => ({ localKey, connectNonce: 0 }));
    const corrupt = Buffer.from(vectors.v10Request.hex, 'hex');
    corrupt[30] ^= 0xff;

    // when
    const { messages, errors } = decoder.push(Buffer.concat([corrupt, Buffer.from(vectors.v10Hello.hex, 'hex')]));

    // then
    expect(errors).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(ProtocolError);
    expect(errors[0].message).toBe('Frame checksum mismatch');
    expect(messages).toHaveLength(1);
  });

  it('should fail to decrypt with the wrong local key', () => {
    // given
    const decoder = new MessageDecoder(() => ({ localKey: 'ponmlkjihgfedcba', connectNonce: 0 }));

    // when
    const { messages, errors } = decoder.push(Buffer.from(vectors.v10Request.hex, 'hex'));

    // then
    expect(messages).toEqual([]);
    expect(errors[0]).toBeInstanceOf(ProtocolError);
  });

  it('should round trip L01 messages in both directions', () => {
    // given
    const context = { localKey, connectNonce: 11111, ackNonce: 22222 };
    const message: RoborockMessage = {
      version: ProtocolVersion.L01,
      seq: 99,
      random: 54321,
      timestamp: 1764528123,
      protocol: 5,
      payload: Buffer.from('{"dps":{"102":"{}"}}'),
    };

    // when
    const { messages } = new MessageDecoder(() => context).push(encodeMessage(message, context));

    // then
    expect(messages).toEqual([message]);
  });
});
