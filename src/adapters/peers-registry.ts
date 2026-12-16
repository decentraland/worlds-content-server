import { AppComponents, IPeersRegistry } from '../types'

import { parseWorldRoom } from './world-room'

export async function createPeersRegistry({ config }: Pick<AppComponents, 'config'>): Promise<IPeersRegistry> {
  const commsRoomPrefix = await config.requireString('COMMS_ROOM_PREFIX')
  const sceneRoomPrefix = await config.requireString('SCENE_ROOM_PREFIX')

  const peerToWorld = new Map<string, string>()
  const worldToPeers = new Map<string, Set<string>>()
  // Track which specific rooms (comms + scene) each peer is in
  const peerToRooms = new Map<string, Set<string>>()

  function extractWorldName(roomName: string): string {
    return (parseWorldRoom(roomName, commsRoomPrefix, sceneRoomPrefix)?.worldName ?? roomName).toLowerCase()
  }

  function addToIndex(identity: string, world: string): void {
    let set = worldToPeers.get(world)
    if (!set) {
      set = new Set()
      worldToPeers.set(world, set)
    }
    set.add(identity)
  }

  function removeFromIndex(identity: string, world: string): void {
    const set = worldToPeers.get(world)
    if (!set) return
    set.delete(identity)
    if (set.size === 0) worldToPeers.delete(world)
  }

  /**
   * Registers a peer as connected to the world derived from the given room.
   * If the peer was already in a different world, it is moved atomically.
   *
   * @param id - peer identity (case-insensitive)
   * @param roomName - LiveKit room name the peer joined
   */
  function onPeerConnected(id: string, roomName: string): void {
    const identity = id.toLowerCase()
    const world = extractWorldName(roomName)

    const previous = peerToWorld.get(identity)
    if (previous !== undefined && previous !== world) {
      removeFromIndex(identity, previous)
      // Clear all rooms when moving to a different world
      peerToRooms.delete(identity)
    }

    peerToWorld.set(identity, world)
    addToIndex(identity, world)

    // Track the specific room this peer joined
    let rooms = peerToRooms.get(identity)
    if (!rooms) {
      rooms = new Set()
      peerToRooms.set(identity, rooms)
    }
    rooms.add(roomName)
  }

  /**
   * Unregisters a peer from the world derived from the given room.
   * Stale disconnects (peer already moved to another world) are ignored.
   *
   * @param id - peer identity (case-insensitive)
   * @param roomName - LiveKit room name the peer left
   */
  function onPeerDisconnected(id: string, roomName: string): void {
    const identity = id.toLowerCase()
    const world = extractWorldName(roomName)

    if (peerToWorld.get(identity) !== world) return

    // Remove this specific room
    const rooms = peerToRooms.get(identity)
    if (rooms) {
      rooms.delete(roomName)
      // If no more rooms, remove the peer entirely
      if (rooms.size === 0) {
        peerToRooms.delete(identity)
        peerToWorld.delete(identity)
        removeFromIndex(identity, world)
      }
    } else {
      // Fallback: remove peer entirely if rooms not tracked
      peerToWorld.delete(identity)
      removeFromIndex(identity, world)
    }
  }

  /**
   * @param id - peer identity (case-insensitive)
   * @returns the world the peer is in, or undefined if not connected
   */
  function getPeerWorld(id: string): string | undefined {
    return peerToWorld.get(id.toLowerCase())
  }

  /**
   * @param worldName - world name (e.g. "name.dcl.eth"), case-insensitive
   * @returns identities currently connected to that world
   */
  function getPeersInWorld(worldName: string): string[] {
    return Array.from(worldToPeers.get(worldName.toLowerCase()) ?? [])
  }

  /**
   * Gets all room names a peer is currently connected to.
   * This includes both the world comms room and any scene rooms.
   *
   * @param id - peer identity (case-insensitive)
   * @returns array of room names the peer is in
   */
  function getPeerRooms(id: string): string[] {
    return Array.from(peerToRooms.get(id.toLowerCase()) ?? [])
  }

  return {
    onPeerConnected,
    onPeerDisconnected,
    getPeerWorld,
    getPeersInWorld,
    getPeerRooms
  }
}
