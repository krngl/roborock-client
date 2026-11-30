import { z } from 'zod';

const RoomEntrySchema = z.tuple([z.number(), z.union([z.string(), z.number()])], z.unknown()).transform(([segmentId, iotRoomId]) => ({
  segmentId,
  iotRoomId: String(iotRoomId),
}));

export const RoomMappingSchema = z.union([z.array(RoomEntrySchema), RoomEntrySchema.transform((room) => [room])]);

export type RoomMapping = z.output<typeof RoomEntrySchema>;
