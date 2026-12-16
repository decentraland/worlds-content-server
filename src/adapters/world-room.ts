/**
 * World-wide rooms end in the complete name, even when the name begins with
 * the scene prefix suffix. Scene rooms append an entity ID after the ENS name.
 */
export function parseWorldRoom(
  room: string,
  commsPrefix: string,
  scenePrefix: string
): { worldName: string; sceneId?: string } | undefined {
  if (room.startsWith(commsPrefix) && room.endsWith('.eth')) {
    return { worldName: room.slice(commsPrefix.length) }
  }
  if (room.startsWith(scenePrefix)) {
    const suffix = room.slice(scenePrefix.length)
    const boundary = suffix.lastIndexOf('.eth-')
    if (boundary > 0 && boundary + 5 < suffix.length) {
      return { worldName: suffix.slice(0, boundary + 4), sceneId: suffix.slice(boundary + 5) }
    }
    if (scenePrefix) return undefined
  }
  // Retain legacy comms identifiers that predate ENS-style names.
  if (room.startsWith(commsPrefix)) return { worldName: room.slice(commsPrefix.length) }
  return undefined
}
