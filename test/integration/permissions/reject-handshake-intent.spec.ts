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
})
