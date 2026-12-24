import { test } from '../../components'
import { getIdentity, Identity } from '../../utils'
import { IAuthenticatedFetchComponent } from '../../components/local-auth-fetch'
import { IPermissionsManager, IWorldCreator } from '../../../src/types'

/**
 * Regression: a comms-handshake signature must NOT authorize a permissions mutation.
 *
 * The explorer auto-signs `intent: dcl:explorer:comms-handshake` on every realm connect, without
 * user confirmation, over a payload that binds neither host nor body. A malicious realm could have
 * the victim's client sign the deployment-permission path and replay those headers to grant an
 * attacker-chosen address (URL path) deployment rights over parcels taken from the unsigned body.
 *
 * The strict signed-fetch middleware now refuses the handshake intent, so those routes reject it
 * (400) while legitimate callers — which never send that intent — keep working.
 */

const HANDSHAKE_METADATA = {
  intent: 'dcl:explorer:comms-handshake',
  signer: 'dcl:explorer',
  isGuest: false,
  origin: 'https://play.decentraland.org'
}

// What creator-hub / the builder legitimately send to the permission routes.
const BUILDER_METADATA = {
  origin: 'https://builder.decentraland.org',
  intent: 'dcl:builder:change-permissions',
  signer: 'dcl:builder',
  isGuest: 'false'
}

test('permissions routes refuse a comms-handshake signature', ({ components, stubComponents }) => {
  let localFetch: IAuthenticatedFetchComponent
  let worldCreator: IWorldCreator
  let permissionsManager: IPermissionsManager

  let owner: Identity
  let worldName: string

  beforeEach(async () => {
    localFetch = components.localFetch
    worldCreator = components.worldCreator
    permissionsManager = components.permissionsManager

    owner = await getIdentity()
    const created = await worldCreator.createWorldWithScene({ owner: owner.authChain })
    worldName = created.worldName

    stubComponents.namePermissionChecker.checkPermission.mockImplementation(
      async (ethAddress, name) =>
        ethAddress === owner.authChain.authChain[0].payload.toLowerCase() && name === worldName
    )
  })

  afterEach(() => {
    jest.resetAllMocks()
  })

  it('rejects a handshake-signed POST to the address parcels route with 400 and grants nothing', async () => {
    const attacker = await getIdentity()
    const attackerAddress = attacker.realAccount.address
    const path = `/world/${worldName}/permissions/deployment/address/${attackerAddress}/parcels`

    const response = await localFetch.fetch(path, {
      method: 'POST',
      identity: owner,
      metadata: HANDSHAKE_METADATA,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parcels: ['10,10'] })
    })

    expect(response.status).toBe(400)

    const after = await permissionsManager.getAddressPermissions(worldName, 'deployment', attackerAddress)
    expect(after).toBeUndefined()
  })

  it('rejects a handshake-signed POST to the permission route with 400', async () => {
    const response = await localFetch.fetch(`/world/${worldName}/permissions/deployment`, {
      method: 'POST',
      identity: owner,
      metadata: HANDSHAKE_METADATA,
      headers: { 'Content-Type': 'application/json' }
    })

    expect(response.status).toBe(400)
  })

  it('still accepts a legitimate builder-signed permission change (backward compatible)', async () => {
    const target = await getIdentity()
    const targetAddress = target.realAccount.address
    const path = `/world/${worldName}/permissions/deployment/address/${targetAddress}/parcels`

    const response = await localFetch.fetch(path, {
      method: 'POST',
      identity: owner,
      metadata: BUILDER_METADATA,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parcels: ['1,1'] })
    })

    expect(response.status).toBe(204)
    const after = await permissionsManager.getAddressPermissions(worldName, 'deployment', targetAddress)
    expect(after).toBeDefined()
  })

  it('still accepts a legitimate permission change that sends no intent at all (backward compatible)', async () => {
    const target = await getIdentity()
    const targetAddress = target.realAccount.address
    const path = `/world/${worldName}/permissions/deployment/address/${targetAddress}/parcels`

    const response = await localFetch.fetch(path, {
      method: 'POST',
      identity: owner,
      metadata: { signer: 'dcl:builder' }, // no `intent` field
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parcels: ['2,2'] })
    })

    expect(response.status).toBe(204)
  })

  // The payload binds method and path, not host or body, so a replay can reach any method the
  // explorer can be made to sign. The write routes below are reached through the strict
  // `signedFetchMiddleware`, which gates the scene signer but not this ambient intent; the gate now
  // sits on each of them regardless of method, so none can be driven by a handshake signature.

  it('rejects a handshake-signed world undeploy (DELETE /entities) with 400', async () => {
    const response = await localFetch.fetch(`/entities/${worldName}`, {
      method: 'DELETE',
      identity: owner,
      metadata: HANDSHAKE_METADATA
    })

    expect(response.status).toBe(400)
  })

  it('rejects a handshake-signed scene undeploy (DELETE) with 400', async () => {
    const response = await localFetch.fetch(`/world/${worldName}/scenes/0,0`, {
      method: 'DELETE',
      identity: owner,
      metadata: HANDSHAKE_METADATA
    })

    expect(response.status).toBe(400)
  })

  it('rejects a handshake-signed parcel-permission removal (DELETE) with 400', async () => {
    const attacker = await getIdentity()
    const path = `/world/${worldName}/permissions/deployment/address/${attacker.realAccount.address}/parcels`

    const response = await localFetch.fetch(path, {
      method: 'DELETE',
      identity: owner,
      metadata: HANDSHAKE_METADATA,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parcels: ['10,10'] })
    })

    expect(response.status).toBe(400)
  })

  it('rejects a handshake-signed world-wide permission grant (PUT) with 400 and grants nothing', async () => {
    const attacker = await getIdentity()
    const attackerAddress = attacker.realAccount.address

    const response = await localFetch.fetch(`/world/${worldName}/permissions/deployment/${attackerAddress}`, {
      method: 'PUT',
      identity: owner,
      metadata: HANDSHAKE_METADATA
    })

    expect(response.status).toBe(400)

    const after = await permissionsManager.getAddressPermissions(worldName, 'deployment', attackerAddress)
    expect(after).toBeUndefined()
  })

  it('rejects a handshake-signed permission revoke (DELETE) with 400', async () => {
    const attacker = await getIdentity()

    const response = await localFetch.fetch(
      `/world/${worldName}/permissions/deployment/${attacker.realAccount.address}`,
      {
        method: 'DELETE',
        identity: owner,
        metadata: HANDSHAKE_METADATA
      }
    )

    expect(response.status).toBe(400)
  })
})
