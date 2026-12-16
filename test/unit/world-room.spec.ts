import { parseWorldRoom } from '../../src/adapters/world-room'
import { worldRooms } from '../fixtures/world-rooms'

describe('when world and scene prefixes overlap', () => {
  it.each(worldRooms)('should parse $room using the shared world room format', ({ room, worldName, sceneId }) => {
    expect(parseWorldRoom(room, 'world-env-', 'world-env-scene-room-')).toEqual({ worldName, sceneId })
  })
})
