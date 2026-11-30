import {
  ApiError,
  CleaningTask,
  ConnectionError,
  DockError,
  ProtocolVersion,
  RequestTimeoutError,
  RoborockClient,
  RobotError,
  RobotState,
} from '../src';
import { FakeRobot, LOCAL_KEY } from './FakeRobot';
import getStatus from './fixtures/getStatus.json';

describe('RoborockClient', () => {
  let robot: FakeRobot;
  let client: RoborockClient;

  const connectTo = async (versions = [ProtocolVersion.V1], options: { timeoutMs?: number; protocolVersion?: ProtocolVersion } = {}) => {
    robot = new FakeRobot(versions);
    await robot.listen();
    client = new RoborockClient({ host: '127.0.0.1', port: robot.port, localKey: LOCAL_KEY, timeoutMs: 300, ...options });
    await client.connect();
  };

  afterEach(async () => {
    client?.close();
    await robot?.close();
  });

  it('should negotiate the 1.0 protocol', async () => {
    // when
    await connectTo([ProtocolVersion.V1]);

    // then
    expect(client.protocolVersion).toBe(ProtocolVersion.V1);
    expect(client.isConnected).toBe(true);
    expect(robot.hellos).toEqual([ProtocolVersion.V1]);
  });

  it('should fall back to L01 when the robot ignores the 1.0 hello', async () => {
    // when
    await connectTo([ProtocolVersion.L01]);

    // then
    expect(client.protocolVersion).toBe(ProtocolVersion.L01);
    expect(robot.hellos).toEqual([ProtocolVersion.V1, ProtocolVersion.L01]);
  });

  it('should skip the negotiation when the protocol version is given', async () => {
    // when
    await connectTo([ProtocolVersion.L01], { protocolVersion: ProtocolVersion.L01 });

    // then
    expect(robot.hellos).toEqual([ProtocolVersion.L01]);
  });

  it('should fail to connect when the robot answers no hello', async () => {
    // given
    robot = new FakeRobot([]);
    await robot.listen();
    client = new RoborockClient({ host: '127.0.0.1', port: robot.port, localKey: LOCAL_KEY, timeoutMs: 100 });

    // when
    const connecting = client.connect();

    // then
    await expect(connecting).rejects.toThrow(ConnectionError);
    expect(client.isConnected).toBe(false);
  });

  it('should fail to connect when nothing listens', async () => {
    // given
    robot = new FakeRobot();
    await robot.listen();
    const port = robot.port;
    await robot.close();
    client = new RoborockClient({ host: '127.0.0.1', port, localKey: LOCAL_KEY });

    // when
    const connecting = client.connect();

    // then
    await expect(connecting).rejects.toThrow(ConnectionError);
  });

  it('should reject a local key of the wrong length', () => {
    expect(() => new RoborockClient({ host: '127.0.0.1', localKey: 'short' })).toThrow('localKey must be 16 characters long');
  });

  it('should reject commands before connecting', async () => {
    // given
    client = new RoborockClient({ host: '127.0.0.1', localKey: LOCAL_KEY });

    // when
    const status = client.getStatus();

    // then
    await expect(status).rejects.toThrow(ConnectionError);
  });

  it.each([ProtocolVersion.V1, ProtocolVersion.L01])('should map the status over %s', async (version) => {
    // given
    await connectTo([version]);
    robot.handler = () => ({ result: getStatus });

    // when
    const status = await client.getStatus();

    // then
    expect(robot.requests).toEqual([{ id: expect.any(Number), method: 'get_status', params: [] }]);
    expect(status).toEqual({
      state: RobotState.SEGMENT_MOPPING,
      stateCode: 6304,
      battery: 87,
      error: RobotError.NONE,
      errorCode: 0,
      dockError: DockError.NONE,
      unfinishedTask: CleaningTask.SEGMENT,
      returning: false,
      charging: false,
      cleanTimeSeconds: 1260,
      cleanAreaSquareMeters: 18.6,
      cleanPercent: 42,
    });
  });

  it('should map unknown state and error codes to unknown', async () => {
    // given
    await connectTo();
    robot.handler = () => ({ result: [{ state: 4711, battery: 100, error_code: 999 }] });

    // when
    const status = await client.getStatus();

    // then
    expect(status).toMatchObject({ state: RobotState.UNKNOWN, stateCode: 4711, error: RobotError.UNKNOWN, errorCode: 999 });
    expect(status.dockError).toBeUndefined();
  });

  it('should parse the room mapping', async () => {
    // given
    await connectTo();
    robot.handler = () => ({
      result: [
        [16, '11100845', 14],
        [17, 11100849, 9],
      ],
    });

    // when
    const rooms = await client.getRoomMapping();

    // then
    expect(rooms).toEqual([
      { segmentId: 16, iotRoomId: '11100845' },
      { segmentId: 17, iotRoomId: '11100849' },
    ]);
  });

  it('should parse a room mapping with a single flat entry', async () => {
    // given
    await connectTo();
    robot.handler = () => ({ result: [16, '11100845'] });

    // when
    const rooms = await client.getRoomMapping();

    // then
    expect(rooms).toEqual([{ segmentId: 16, iotRoomId: '11100845' }]);
  });

  it('should start a segment clean', async () => {
    // given
    await connectTo();

    // when
    await client.segmentClean([16, 17]);
    await client.segmentClean([18], { repeat: 2 });

    // then
    expect(robot.requests.map(({ method, params }) => ({ method, params }))).toEqual([
      { method: 'app_segment_clean', params: [{ segments: [16, 17] }] },
      { method: 'app_segment_clean', params: [{ segments: [18], repeat: 2 }] },
    ]);
  });

  it('should reject a segment clean without segments', async () => {
    // given
    await connectTo();

    // when
    const cleaning = client.segmentClean([]);

    // then
    await expect(cleaning).rejects.toThrow('segmentClean needs at least one segment id');
    expect(robot.requests).toEqual([]);
  });

  it('should keep answering many requests on one connection, like a robot that drops replayed sequence numbers', async () => {
    // given
    await connectTo();

    // when
    for (let i = 0; i < 20; i++) {
      await client.send('get_status');
    }

    // then
    expect(robot.requests).toHaveLength(20);
  });

  it('should send pause, stop and return to dock', async () => {
    // given
    await connectTo();

    // when
    await client.pause();
    await client.stop();
    await client.returnToDock();

    // then
    expect(robot.requests.map(({ method }) => method)).toEqual(['app_pause', 'app_stop', 'app_charge']);
  });

  it('should ignore pushed status updates while waiting for the response', async () => {
    // given
    await connectTo();
    robot.pushBeforeReply = true;
    robot.handler = () => ({ result: getStatus });

    // when
    const status = await client.getStatus();

    // then
    expect(status.battery).toBe(87);
  });

  it('should throw an ApiError when the robot returns an error', async () => {
    // given
    await connectTo();
    robot.handler = () => ({ error: { code: -10007, message: 'invalid status' } });

    // when
    const cleaning = client.segmentClean([16]);

    // then
    await expect(cleaning).rejects.toThrow(ApiError);
    await expect(cleaning).rejects.toMatchObject({ method: 'app_segment_clean', code: -10007, msg: 'invalid status' });
  });

  it('should throw an ApiError for an unknown method', async () => {
    // given
    await connectTo();
    robot.handler = () => ({ result: 'unknown_method' });

    // when
    const result = client.send('get_something');

    // then
    await expect(result).rejects.toMatchObject({ name: 'ApiError', msg: 'unknown_method' });
  });

  it('should time out when the robot does not answer', async () => {
    // given
    await connectTo();
    robot.handler = () => undefined;

    // when
    const status = client.getStatus();

    // then
    await expect(status).rejects.toThrow(RequestTimeoutError);
  });

  it('should reject pending requests when the robot closes the connection', async () => {
    // given
    await connectTo([ProtocolVersion.V1], { timeoutMs: 5000 });
    robot.handler = () => {
      robot.disconnectClients();
      return undefined;
    };

    // when
    const status = client.getStatus();

    // then
    await expect(status).rejects.toThrow(ConnectionError);
    expect(client.isConnected).toBe(false);
  });
});
