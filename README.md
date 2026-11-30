# roborock-client

[![npm](https://img.shields.io/npm/v/@krngl/roborock-client)](https://www.npmjs.com/package/@krngl/roborock-client)
[![build & test](https://github.com/krngl/roborock-client/actions/workflows/build.yml/badge.svg)](https://github.com/krngl/roborock-client/actions/workflows/build.yml)
[![license](https://img.shields.io/npm/l/@krngl/roborock-client)](LICENSE)

A typed Node.js client that controls Roborock vacuums **over your local network**, with no cloud involved at runtime. It speaks the robot's
local V1 protocol (TCP port 58867), the same one the Roborock app uses when it is on the same Wi-Fi.

- **Local only**: commands go straight to the robot. No account, no MQTT, no cloud round trip.
- **Both local protocols**: `1.0` (AES-ECB) and the newer `L01` (AES-GCM) are negotiated automatically on connect.
- **Typed**: responses are validated with [zod](https://zod.dev) and turned into readable values (`RobotState.SEGMENT_CLEANING` instead of
  `18`).
- **No dependencies** besides zod: framing, CRC32 and encryption use `node:net`, `node:zlib` and `node:crypto`.

It works with V1 robots: the S, Q Revo and Saros series and most older models. Cloud-only models (Q7/Q10, Dyad, Zeo) don't have the local
API.

> [!NOTE]
> This is an unofficial project and is not affiliated with Roborock. The protocol is reverse engineered, mostly by
> [python-roborock](https://github.com/Python-roborock/python-roborock), and may change with new firmware.

## Installation

```sh
npm install @krngl/roborock-client
# or
yarn add @krngl/roborock-client
```

Requires Node.js 26 or newer.

## Getting the local key

Local messages are encrypted with a per-robot `localKey` that the Roborock cloud generates when the robot is paired. Without root access, the
only way to read it is from your account's device list. [scripts/get-local-key.py](scripts/get-local-key.py) reads it with
[python-roborock](https://github.com/Python-roborock/python-roborock). You need [uv](https://docs.astral.sh/uv/), which installs the rest:

```sh
uv run https://raw.githubusercontent.com/krngl/roborock-client/main/scripts/get-local-key.py --email you@example.com
```

It asks for the code Roborock emails you and prints your devices and room names:

```json
{
  "devices": [
    {
      "name": "Roborock",
      "model": "roborock.vacuum.<model>",
      "duid": "1a2b3c4d5e6f7g8h9i0j",
      "localKey": "abcdefghijklmnop",
      "protocolVersion": "1.0",
      "firmware": "02.18.52"
    }
  ],
  "rooms": { "11100845": "Bedroom", "11100849": "Living room" }
}
```

`rooms` is keyed by the `iotRoomId` that `getRoomMapping()` returns next to each segment id. Nothing is saved to disk.

You only need to do this once. The key changes when the robot is reset or paired again.

## Quick start

```ts
import { RoborockClient } from '@krngl/roborock-client';

const client = new RoborockClient({ host: '192.168.178.50', localKey: 'abcdefghijklmnop' });
await client.connect();

const status = await client.getStatus();
console.log(`${status.state}, battery ${status.battery} %`);

const rooms = await client.getRoomMapping(); // [{ segmentId: 16, iotRoomId: '11100845' }, …]
await client.segmentClean([16, 17]);

client.close();
```

## Usage

### Connecting

`connect()` opens a TCP connection to the robot and negotiates the local protocol: it tries `1.0` first and falls back to `L01`. If you
already know the robot's protocol, pass `protocolVersion` to skip the negotiation.

```ts
const client = new RoborockClient({
  host: '192.168.178.50',
  localKey: 'abcdefghijklmnop',
  protocolVersion: ProtocolVersion.V1, // optional
  timeoutMs: 5000, // per request, default 5000
  port: 58867, // default 58867
});
```

The client doesn't reconnect on its own or keep the connection alive. Commands are rare, so the simplest approach is to connect, send what
you need and `close()` again. `isConnected` tells you whether the connection is still up.

### Status

```ts
const status = await client.getStatus();
```

```ts
{
  state: RobotState.SEGMENT_CLEANING, // readable state; RobotState.UNKNOWN for codes this library doesn't know
  stateCode: 18,                      // the raw code
  battery: 87,                        // %
  error: RobotError.NONE,
  errorCode: 0,
  dockError: DockError.NONE,          // undefined on robots without a dock
  unfinishedTask: CleaningTask.SEGMENT,
  returning: false,
  charging: false,
  cleanTimeSeconds: 1260,             // current or last run
  cleanAreaSquareMeters: 18.6,        // current or last run
  cleanPercent: 42,                   // only on robots that estimate progress
}
```

### Rooms

The robot only knows rooms as segment ids. `getRoomMapping()` returns each segment with the id of its room in your Roborock home. Room names
live only in the cloud; [scripts/get-local-key.py](scripts/get-local-key.py) prints them.

### Cleaning

```ts
await client.segmentClean([16, 17]); // clean these rooms with their customized cleaning settings
await client.segmentClean([16], { repeat: 2 }); // two passes
await client.pause();
await client.stop();
await client.returnToDock();
```

Set suction, mopping and passes per room in the Roborock app ("customized cleaning"). A segment clean then uses those settings.

Any other V1 command can be sent with `send()`. It returns the raw result:

```ts
const consumables = await client.send('get_consumable');
```

### Errors

| Error                 | When                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------ |
| `ConnectionError`     | The robot is unreachable, answered no hello, or closed the connection.               |
| `RequestTimeoutError` | The robot didn't answer a command within `timeoutMs`.                                |
| `ApiError`            | The robot rejected a command. It carries the `method`, the robot's `code` and `msg`. |
| `ZodError`            | A response didn't match the expected shape.                                          |

A robot that is busy rejects some commands with code `-10007` ("invalid status").

## API reference

| Method                                   | Returns                  |
| ---------------------------------------- | ------------------------ |
| `new RoborockClient({ host, localKey })` | `RoborockClient`         |
| `connect()`                              | `Promise<void>`          |
| `close()`                                | `void`                   |
| `getStatus()`                            | `Promise<Status>`        |
| `getRoomMapping()`                       | `Promise<RoomMapping[]>` |
| `segmentClean(segmentIds, { repeat })`   | `Promise<void>`          |
| `pause()`, `stop()`, `returnToDock()`    | `Promise<void>`          |
| `send(method, params)`                   | `Promise<unknown>`       |

The package also exports the enums `RobotState`, `RobotError`, `DockError`, `CleaningTask`, `ProtocolVersion` and `Command`, and the types
`Status` and `RoomMapping`.

## Development

```sh
corepack enable
yarn install
yarn test       # run the tests
yarn coverage   # run the tests with coverage
yarn lint       # check formatting and lint rules with Biome
yarn build      # compile to ./build
```

The protocol tests check the encoder against messages built by python-roborock 7.38.0
([tests/fixtures/python-roborock-vectors.json](tests/fixtures/python-roborock-vectors.json)).

New versions are published to npm by CI when a tag is pushed.

## License

[AGPL-3.0-or-later](LICENSE)
