import { EthAddress } from '@dcl/schemas'
import { parseWorldRoom } from '../../adapters/world-room'
import { DecentralandSignatureContext } from '@dcl/crypto-middleware'
import { HandlerContextWithPath } from '../../types'
import { IHttpServerComponent } from '@dcl/core-commons'
import { InvalidRequestError } from '@dcl/http-commons'
import { ParticipantEvent, WebhookEventName } from '../../adapters/livekit-client'

const TOPIC_SUFFIX_BY_EVENT = {
  [WebhookEventName.ParticipantJoined]: 'join',
  [WebhookEventName.ParticipantLeft]: 'leave'
}

function isValidEvent(event: string): event is ParticipantEvent {
  return Object.values(WebhookEventName).includes(event as WebhookEventName)
}

// TODO: refactor this to be like the one in Comms Gatekeeper (might be a good idea for a new component in core-components)
export async function livekitWebhookHandler(
  ctx: HandlerContextWithPath<'nats' | 'logs' | 'livekitClient' | 'peersRegistry' | 'config', '/livekit-webhook'> &
    DecentralandSignatureContext<any>
): Promise<IHttpServerComponent.IResponse> {
  const {
    components: { nats, logs, livekitClient, peersRegistry, config },
    request
  } = ctx

  const peerRegistryHandlerByEvent: Record<ParticipantEvent, (identity: string, roomName: string) => void> = {
    [WebhookEventName.ParticipantJoined]: peersRegistry.onPeerConnected,
    [WebhookEventName.ParticipantLeft]: peersRegistry.onPeerDisconnected
  }

  const logger = logs.getLogger('livekit-webhook')

  const body = await request.text()
  const authorization = request.headers.get('Authorization') || ''

  if (!authorization) {
    throw new InvalidRequestError('Authorization header not found')
  }

  const { event, participant, room } = await livekitClient.receiveWebhookEvent(body, authorization)

  if (!participant?.identity) {
    throw new InvalidRequestError('Participant identity not found')
  }

  if (!room?.name) {
    throw new InvalidRequestError('Room name not found')
  }

  const parsed = parseWorldRoom(
    room.name,
    await config.requireString('COMMS_ROOM_PREFIX'),
    await config.requireString('SCENE_ROOM_PREFIX')
  )
  if (!isValidEvent(event) || !parsed?.worldName.endsWith('.eth')) {
    logger.debug('Skipping event', { event, roomName: room.name })
    return {
      status: 200,
      body: { message: 'Skipping event' }
    }
  }

  const { identity } = participant

  const wasConnected = peersRegistry.getPeerWorld(identity) !== undefined
  peerRegistryHandlerByEvent[event](identity, room.name)
  const isConnected = peersRegistry.getPeerWorld(identity) !== undefined

  // Wallet presence spans all rooms. Keep scene-only service identities off the presence topics.
  const publish = EthAddress.validate(identity) ? wasConnected !== isConnected : !parsed.sceneId
  if (publish) {
    logger.debug(`Publishing event ${event} for participant ${identity} in room ${room.name}`)
    nats.publish(`peer.${identity}.world.${TOPIC_SUFFIX_BY_EVENT[event]}`)
  }

  return {
    status: 200,
    body
  }
}
