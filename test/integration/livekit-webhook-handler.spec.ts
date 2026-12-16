import { createPeersRegistry } from '../../src/adapters/peers-registry'
import { test } from '../components'
import { WebhookReceiver } from 'livekit-server-sdk'

jest.mock('livekit-server-sdk')

test('LivekitWebhookHandler', function ({ components, stubComponents }) {
  const identity = '0x1234567890123456789012345678901234567890'
  beforeEach(async () => {
    const { config } = stubComponents

    const requireStringValues: Record<string, string> = {
      COMMS_ROOM_PREFIX: 'test-',
      SCENE_ROOM_PREFIX: 'test-scene-room-',
      LIVEKIT_API_KEY: 'test_api_key',
      LIVEKIT_API_SECRET: 'test_api_secret'
    }
    config.requireString.mockImplementation(async (name) => requireStringValues[name] ?? '')

    jest.spyOn(WebhookReceiver.prototype, 'receive').mockImplementation((body, auth) => {
      if (auth === 'invalid-auth-token') {
        throw new Error('Invalid auth token')
      }

      return typeof body === 'string' ? JSON.parse(body) : body
    })

    const registry = await createPeersRegistry({ config: config })
    stubComponents.peersRegistry.getPeerWorld.mockImplementation(registry.getPeerWorld)
    stubComponents.peersRegistry.onPeerConnected.mockImplementation(registry.onPeerConnected)
    stubComponents.peersRegistry.onPeerDisconnected.mockImplementation(registry.onPeerDisconnected)
    stubComponents.nats.publish.mockClear()
  })

  afterEach(() => {
    stubComponents.peersRegistry.getPeerWorld.mockReset()
    stubComponents.peersRegistry.onPeerConnected.mockReset()
    stubComponents.peersRegistry.onPeerDisconnected.mockReset()
    stubComponents.nats.publish.mockClear()
  })

  async function makeWebhookRequest(body: any, authorization = 'valid-auth-token') {
    const { localFetch } = components
    return localFetch.fetch('/livekit-webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/webhook+json',
        Authorization: authorization
      },
      body: JSON.stringify(body)
    })
  }

  it('should return 400 when authorization header is missing', async () => {
    const r = await makeWebhookRequest({}, '')

    expect(r.status).toBe(400)
    expect(await r.json()).toMatchObject({
      message: 'Authorization header not found'
    })
  })

  it('should return 400 when participant identity is missing', async () => {
    const event = {
      event: 'participant_joined',
      room: { name: 'test-room.dcl.eth' },
      participant: {}
    }

    const r = await makeWebhookRequest(event)

    expect(r.status).toBe(400)
    expect(await r.json()).toMatchObject({
      message: 'Participant identity not found'
    })
  })

  it('should return 400 when room name is missing', async () => {
    const event = {
      event: 'participant_joined',
      room: {},
      participant: { identity }
    }

    const r = await makeWebhookRequest(event)

    expect(r.status).toBe(400)
    expect(await r.json()).toMatchObject({
      message: 'Room name not found'
    })
  })

  it('should skip an unrelated room', async () => {
    const event = {
      event: 'participant_joined',
      room: { name: 'invalid-room' },
      participant: { identity }
    }

    const r = await makeWebhookRequest(event)

    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({
      message: 'Skipping event'
    })
  })

  it('should skip event when event is not valid', async () => {
    const event = {
      event: 'invalid-event',
      room: { name: 'test-room.dcl.eth' },
      participant: { identity }
    }

    const r = await makeWebhookRequest(event)

    expect(r.status).toBe(200)
    expect(await r.json()).toEqual({
      message: 'Skipping event'
    })
  })

  describe('when a wallet is connected to multiple rooms', () => {
    const comms = 'test-my-world.eth'
    const scene = 'test-scene-room-my-world.eth-bafkscene'

    async function notify(event: string, name: string) {
      const response = await makeWebhookRequest({ event, room: { name }, participant: { identity } })
      expect(response.status).toBe(200)
    }

    it('should forward a comms exit after a restart without a local join', async () => {
      await notify('participant_left', comms)
      expect(stubComponents.nats.publish.mock.calls).toEqual([[`peer.${identity}.world.leave`]])
    })

    it('should ignore a scene exit with no known join', async () => {
      await notify('participant_left', scene)
      expect(stubComponents.nats.publish).not.toHaveBeenCalled()
    })

    it.each([
      [comms, scene],
      [scene, comms]
    ])('should publish only first join and last leave when joining %s first', async (first, second) => {
      await notify('participant_joined', first)
      await notify('participant_joined', second)
      await notify('participant_joined', second)
      await notify('participant_left', first)
      expect(components.peersRegistry.getPeerWorld(identity)).toBe('my-world.eth')
      expect(stubComponents.nats.publish.mock.calls).toEqual([[`peer.${identity}.world.join`]])

      await notify('participant_left', second)
      expect(components.peersRegistry.getPeerWorld(identity)).toBeUndefined()
      expect(stubComponents.nats.publish.mock.calls).toEqual([
        [`peer.${identity}.world.join`],
        [`peer.${identity}.world.leave`]
      ])
    })
  })

  it.each(['authoritative-server', 'ingress:video'])('should exclude %s from player tracking', async (identity) => {
    for (const event of ['participant_joined', 'participant_left']) {
      await makeWebhookRequest({
        event,
        room: { name: 'test-scene-room-my-world.eth-bafkscene' },
        participant: { identity }
      })
    }
    expect(components.peersRegistry.onPeerConnected).not.toHaveBeenCalled()
    expect(components.peersRegistry.onPeerDisconnected).not.toHaveBeenCalled()
    expect(components.nats.publish).not.toHaveBeenCalled()
  })

  describe('when the ENS world name overlaps the scene prefix', () => {
    beforeEach(async () => {
      await makeWebhookRequest({
        event: 'participant_joined',
        room: { name: 'test-scene-room-my-world.eth' },
        participant: { identity }
      })
    })

    it('should publish a world join', () => {
      expect(components.nats.publish).toHaveBeenCalledWith(`peer.${identity}.world.join`)
    })
  })

  describe('when event is valid', function () {
    describe('and participant joins', function () {
      const event = {
        event: 'participant_joined',
        room: { name: 'test-room.dcl.eth' },
        participant: { identity }
      }
      let response: Awaited<ReturnType<typeof makeWebhookRequest>>

      beforeEach(async () => {
        response = await makeWebhookRequest(event)
      })

      it('should publish join event to nats', async () => {
        const { nats } = components
        expect(nats.publish).toHaveBeenCalledWith(`peer.${identity}.world.join`)
      })

      it('should register peer in the registry', async () => {
        const { peersRegistry } = components
        expect(peersRegistry.onPeerConnected).toHaveBeenCalledWith(identity, 'test-room.dcl.eth')
      })

      it('should return 200', async () => {
        expect(response.status).toBe(200)
      })
    })

    describe('when participant leaves', function () {
      const event = {
        event: 'participant_left',
        room: { name: 'test-room.dcl.eth' },
        participant: { identity }
      }

      let response: Awaited<ReturnType<typeof makeWebhookRequest>>

      beforeEach(async () => {
        response = await makeWebhookRequest(event)
      })

      it('should publish leave event to nats when participant leaves', async () => {
        const { nats } = components
        expect(nats.publish).toHaveBeenCalledWith(`peer.${identity}.world.leave`)
      })

      it('should unregister peer in the registry', async () => {
        const { peersRegistry } = components
        expect(peersRegistry.onPeerDisconnected).toHaveBeenCalledWith(identity, 'test-room.dcl.eth')
      })

      it('should return 200', async () => {
        expect(response.status).toBe(200)
      })
    })
  })
})
