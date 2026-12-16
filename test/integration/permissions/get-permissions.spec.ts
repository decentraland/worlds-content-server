import { test } from '../../components'
import { getIdentity, Identity } from '../../utils'
import { IAuthenticatedFetchComponent } from '../../components/local-auth-fetch'
import { IPermissionsManager, IWorldCreator, IWorldsManager } from '../../../src/types'
import bcrypt from 'bcrypt'
import { defaultPermissions, IPermissionsComponent, PermissionType } from '../../../src/logic/permissions'
import { AccessType } from '../../../src/logic/access'

test('GET /world/:world_name/permissions', ({ components, stubComponents }) => {
  let localFetch: IAuthenticatedFetchComponent
  let worldCreator: IWorldCreator
  let worldsManager: IWorldsManager
  let permissions: IPermissionsComponent
  let permissionsManager: IPermissionsManager

  let identity: Identity
  let worldName: string

  beforeEach(async () => {
    localFetch = components.localFetch
    worldCreator = components.worldCreator
    worldsManager = components.worldsManager
    permissions = components.permissions
    permissionsManager = components.permissionsManager

    identity = await getIdentity()

    const created = await worldCreator.createWorldWithScene({ owner: identity.authChain })
    worldName = created.worldName
    stubComponents.nameOwnership.findOwners.mockResolvedValue(
      new Map([[worldName, identity.authChain.authChain[0].payload.toLowerCase()]])
    )

    stubComponents.namePermissionChecker.checkPermission.mockImplementation(
      async (ethAddress, name) =>
        ethAddress === identity.authChain.authChain[0].payload.toLowerCase() && name === worldName
    )
  })

  afterEach(() => {
    jest.resetAllMocks()
  })

  describe('when Gatekeeper requests a fresh owner', () => {
    let path: string
    let headers: Record<string, string>
    beforeEach(async () => {
      path = `/internal/world/${worldName}/owner`
      headers = { Authorization: `Bearer ${await components.config.requireString('COMMS_GATEKEEPER_AUTH_TOKEN')}` }
    })

    it('should reject an unauthenticated request before resolving ownership', async () => {
      const response = await localFetch.fetch(path, { method: 'POST' })
      expect(response.status).toBe(401)
      expect(stubComponents.nameOwnership.findOwners).not.toHaveBeenCalled()
    })

    it('should bypass cached ownership and prevent response caching', async () => {
      const response = await localFetch.fetch(path, { method: 'POST', headers })
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('no-store')
      expect((await response.json()).owner).toBe(identity.authChain.authChain[0].payload.toLowerCase())
      expect(stubComponents.nameOwnership.findOwners).toHaveBeenCalledWith([worldName], { skipCache: true })
    })

    describe('and the name is confirmed unowned', () => {
      beforeEach(() => {
        stubComponents.nameOwnership.findOwners.mockResolvedValue(new Map([[worldName, undefined]]))
      })
      it('should return an explicit null owner', async () => {
        const response = await localFetch.fetch(path, { method: 'POST', headers })
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual({ owner: null })
      })
    })

    describe('and ownership cannot be verified', () => {
      beforeEach(() => {
        stubComponents.nameOwnership.findOwners.mockRejectedValue(new Error('lookup unavailable'))
      })
      it('should return 503', async () => {
        const response = await localFetch.fetch(path, { method: 'POST', headers })
        expect(response.status).toBe(503)
      })
    })
  })

  describe('when the world does not exist', () => {
    let nonExistentWorldName: string

    beforeEach(() => {
      nonExistentWorldName = worldCreator.randomWorldName()
    })

    describe('and the name has an owner via nameOwnership', () => {
      let ownerAddress: string

      beforeEach(() => {
        ownerAddress = '0xD9370c94253f080272BA1c28E216146ecE806d33'.toLowerCase()

        stubComponents.nameOwnership.findOwners.mockImplementation(async (worldNames) =>
          worldNames.length === 1 && worldNames[0] === nonExistentWorldName
            ? new Map([[nonExistentWorldName, ownerAddress]])
            : new Map()
        )
      })

      it('should respond with 200, default permissions, and the owner from nameOwnership', async () => {
        const response = await localFetch.fetch(`/world/${nonExistentWorldName}/permissions`)

        expect(response.status).toBe(200)
        const body = await response.json()
        expect(body.owner).toBe(ownerAddress)
        expect(body.permissions).toMatchObject({
          deployment: defaultPermissions().deployment,
          streaming: defaultPermissions().streaming,
          access: { type: AccessType.Unrestricted }
        })
      })
    })

    describe('and the name does not have an owner', () => {
      beforeEach(() => {
        stubComponents.nameOwnership.findOwners.mockResolvedValue(new Map())
      })

      it('should respond with 200 and default permissions and no owner', async () => {
        const response = await localFetch.fetch(`/world/${nonExistentWorldName}/permissions`)

        expect(response.status).toBe(200)
        const body = await response.json()
        expect(body.owner).toBeUndefined()
        expect(body.permissions).toMatchObject({
          deployment: defaultPermissions().deployment,
          streaming: defaultPermissions().streaming,
          access: { type: AccessType.Unrestricted }
        })
      })
    })

    describe('and the nameOwnership lookup fails', () => {
      beforeEach(() => {
        stubComponents.nameOwnership.findOwners.mockRejectedValue(new Error('Service unavailable'))
      })

      it('should report a retryable failure', async () => {
        const response = await localFetch.fetch(`/world/${nonExistentWorldName}/permissions`)
        expect(response.status).toBe(503)
      })
    })
  })

  describe('when a caller requests stored permissions without ownership', () => {
    beforeEach(async () => {
      await worldsManager.storeAccess(worldName, { type: AccessType.SharedSecret, secret: 'private' })
      stubComponents.nameOwnership.findOwners.mockClear().mockRejectedValue(new Error('offline'))
    })

    it.each(['0', 'invalid', '', 'false&include_owner=true'])('should reject include_owner=%s', async (flag) => {
      const response = await localFetch.fetch(`/world/${worldName}/permissions?include_owner=${flag}`)
      expect(response.status).toBe(400)
      expect(stubComponents.nameOwnership.findOwners).not.toHaveBeenCalled()
    })

    it.each(['false', 'False'])('should omit the owner and secret with include_owner=%s', async (flag) => {
      const response = await localFetch.fetch(`/world/${worldName}/permissions?include_owner=${flag}`)
      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.owner_included).toBe(false)
      expect(body).not.toHaveProperty('owner')
      expect(body.permissions.access).toEqual({ type: AccessType.SharedSecret })
      expect(stubComponents.nameOwnership.findOwners).not.toHaveBeenCalled()
    })
  })

  describe('when the world exists with access settings', () => {
    beforeEach(async () => {
      await worldsManager.storeAccess(worldName, {
        type: AccessType.SharedSecret,
        secret: bcrypt.hashSync('some-super-secret-password', 10)
      })
    })

    it('should respond with 200 and the access settings without the secret', async () => {
      const response = await localFetch.fetch(`/world/${worldName}/permissions`)

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.permissions.access).toMatchObject({
        type: AccessType.SharedSecret
      })
      expect(body.permissions.access.secret).toBeUndefined()
    })
  })

  describe('when the world exists with streaming permissions', () => {
    let streamingWallet1: string
    let streamingWallet2: string

    beforeEach(async () => {
      streamingWallet1 = '0xD9370c94253f080272BA1c28E216146ecE806d33'
      streamingWallet2 = '0xb7DF441676bf3bDb13ad622ADE983d84f86B0df4'

      await permissions.grantWorldWidePermission(worldName, 'streaming', [streamingWallet1, streamingWallet2])
    })

    it('should respond with 200 and include the streaming wallets', async () => {
      const response = await localFetch.fetch(`/world/${worldName}/permissions`)

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.permissions.streaming).toMatchObject({
        type: PermissionType.AllowList,
        wallets: expect.arrayContaining([streamingWallet1.toLowerCase(), streamingWallet2.toLowerCase()])
      })
    })
  })

  describe('when the world exists with a world-wide deployer', () => {
    let worldWideWallet: string

    beforeEach(async () => {
      worldWideWallet = '0xD9370c94253f080272BA1c28E216146ecE806d33'

      await permissions.grantWorldWidePermission(worldName, 'deployment', [worldWideWallet])
    })

    it('should respond with 200 and include the world-wide deployer', async () => {
      const response = await localFetch.fetch(`/world/${worldName}/permissions`)

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.permissions.deployment).toMatchObject({
        type: PermissionType.AllowList,
        wallets: [worldWideWallet.toLowerCase()]
      })
    })
  })

  describe('when the world exists with both world-wide and parcel-based deployers', () => {
    let worldWideWallet: string
    let parcelWallet: string
    let parcels: string[]

    beforeEach(async () => {
      worldWideWallet = '0xD9370c94253f080272BA1c28E216146ecE806d33'
      parcelWallet = '0xb7DF441676bf3bDb13ad622ADE983d84f86B0df4'
      parcels = ['0,0', '1,0', '1,1']

      await permissions.grantWorldWidePermission(worldName, 'deployment', [worldWideWallet])
      await permissionsManager.addParcelsToPermission(worldName, 'deployment', parcelWallet, parcels)
    })

    it('should respond with 200 and include both world-wide and parcel-based deployers', async () => {
      const response = await localFetch.fetch(`/world/${worldName}/permissions`)

      expect(response.status).toBe(200)
      const body = await response.json()
      expect(body.permissions.deployment).toMatchObject({
        type: PermissionType.AllowList
      })
      expect(body.permissions.deployment.wallets).toEqual(
        expect.arrayContaining([worldWideWallet.toLowerCase(), parcelWallet.toLowerCase()])
      )
    })
  })

  describe.each(['.eth', '.dcl.eth'])('when a deployed %s name changes ownership', (suffix) => {
    let currentOwner: string

    beforeEach(async () => {
      worldName = worldCreator.randomWorldName().split('.')[0] + suffix
      await worldCreator.createWorldWithScene({ worldName, owner: identity.authChain })
      currentOwner = (await getIdentity()).authChain.authChain[0].payload.toLowerCase()
      stubComponents.nameOwnership.findOwners.mockResolvedValue(new Map([[worldName, currentOwner]]))
    })

    it('should return the current name owner for the full world name', async () => {
      const response = await localFetch.fetch(`/world/${worldName}/permissions`)
      expect(response.status).toBe(200)
      expect((await response.json()).owner).toBe(currentOwner)
      expect(stubComponents.nameOwnership.findOwners).toHaveBeenCalledWith([worldName])
    })

    describe('and the resolver returns no owner', () => {
      beforeEach(() => {
        stubComponents.nameOwnership.findOwners.mockResolvedValue(new Map())
      })

      it('should omit the stored deployment owner', async () => {
        const response = await localFetch.fetch(`/world/${worldName}/permissions`)
        expect(response.status).toBe(200)
        expect((await response.json()).owner).toBeUndefined()
      })
    })
  })
})
