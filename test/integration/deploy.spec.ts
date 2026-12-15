import { test } from '../components'
import { ContentClient, createContentClient, DeploymentBuilder } from 'dcl-catalyst-client'
import { EntityType, Events, WorldSettingsChangedEvent } from '@dcl/schemas'
import { Authenticator } from '@dcl/crypto'
import { stringToUtf8Bytes } from 'eth-connect'
import { hashV1 } from '@dcl/hashing'
import { getIdentity, Identity, makeid, makePngBytes, cleanup } from '../utils'
import { defaultAccess } from '../../src/logic/access'

type LockClient = {
  query(statement: string): Promise<{ rowCount: number | null }>
  release(): void
}

test('DeployEntity POST /entities', function ({ components, stubComponents }) {
  afterEach(async () => {
    jest.resetAllMocks()

    const { storage, database } = components
    await cleanup(storage, database)
  })

  describe('when the user owns the world name', () => {
    let contentClient: ContentClient
    let identity: Identity
    let worldName: string

    beforeEach(async () => {
      const { config, fetch, worldCreator } = components
      const { namePermissionChecker, nameOwnership, snsClient } = stubComponents

      identity = await getIdentity()
      worldName = worldCreator.randomWorldName()

      contentClient = createContentClient({
        url: `http://${await config.requireString('HTTP_SERVER_HOST')}:${await config.requireNumber('HTTP_SERVER_PORT')}`,
        fetcher: fetch
      })

      namePermissionChecker.checkPermission.mockImplementation(
        async (ethAddress, name) => ethAddress === identity.authChain.authChain[0].payload && name === worldName
      )
      nameOwnership.findOwners.mockImplementation(async (worldNames) =>
        worldNames.length === 1 && worldNames[0] === worldName
          ? new Map([[worldName, identity.authChain.authChain[0].payload]])
          : new Map()
      )
      snsClient.publishMessage.mockResolvedValue({
        MessageId: 'mocked-message-id',
        SequenceNumber: 'mocked-sequence-number',
        $metadata: {}
      })
    })

    describe('and the client disconnects while persistence is blocked', () => {
      let caughtError: unknown
      let entityId: string
      let errorHandlerWarnings: number
      let lockClient: LockClient | undefined
      let persistedEntityIds: string[]

      beforeEach(async () => {
        const { database, logs, storage, worldsManager } = components
        const entityFiles = new Map<string, Uint8Array>()
        entityFiles.set('abc.txt', stringToUtf8Bytes(makeid(100)))
        const result = await DeploymentBuilder.buildEntity({
          type: EntityType.SCENE as any,
          pointers: ['20,24'],
          files: entityFiles,
          metadata: {
            main: 'abc.txt',
            scene: { base: '20,24', parcels: ['20,24'] },
            worldConfiguration: { name: worldName }
          }
        })
        entityId = result.entityId
        const authChain = Authenticator.signPayload(identity.authChain, entityId)
        const controller = new AbortController()
        const errorHandlerWarn = jest.spyOn(logs.getLogger('error-handler'), 'warn')
        lockClient = (await database.getPool().connect()) as unknown as LockClient
        await lockClient.query('BEGIN')
        await lockClient.query('LOCK TABLE worlds IN ACCESS EXCLUSIVE MODE')

        const deployment = contentClient.deploy(
          { files: result.files, entityId, authChain },
          { signal: controller.signal }
        )
        for (let attempt = 0; attempt < 200 && !(await storage.exist(`${entityId}.auth`)); attempt++) {
          await new Promise<void>((resolve) => setTimeout(resolve, 10))
        }
        if (!(await storage.exist(`${entityId}.auth`))) {
          throw new Error('Deployment did not reach persistence before the test deadline.')
        }
        let persistenceBlocked = false
        for (let attempt = 0; attempt < 200 && !persistenceBlocked; attempt++) {
          const waitingLocks = await lockClient.query(
            `SELECT 1 FROM pg_locks WHERE relation = 'worlds'::regclass AND NOT granted`
          )
          persistenceBlocked = (waitingLocks.rowCount ?? 0) > 0
          if (!persistenceBlocked) {
            await new Promise<void>((resolve) => setTimeout(resolve, 10))
          }
        }
        if (!persistenceBlocked) {
          throw new Error('Deployment transaction did not block before the test deadline.')
        }

        controller.abort()
        caughtError = await Promise.race([
          deployment.catch((error) => error),
          new Promise<Error>((resolve) =>
            setTimeout(() => resolve(new Error('disconnected deployment did not settle')), 2_000)
          )
        ])
        errorHandlerWarnings = errorHandlerWarn.mock.calls.length

        await lockClient.query('ROLLBACK')
        lockClient.release()
        lockClient = undefined
        const persisted = await worldsManager.getWorldScenes({ worldName })
        persistedEntityIds = persisted.scenes.map((scene) => scene.entityId)
      })

      afterEach(async () => {
        if (lockClient) {
          await lockClient.query('ROLLBACK').catch(() => undefined)
          lockClient.release()
        }
        jest.restoreAllMocks()
      })

      it('should cancel and roll back persistence without logging an application warning', () => {
        expect({ caughtError, errorHandlerWarnings, persistedEntityIds }).toEqual({
          caughtError: expect.objectContaining({ name: 'AbortError' }),
          errorHandlerWarnings: 0,
          persistedEntityIds: []
        })
      })
    })

    describe('and the entity has minimap and skybox configuration', () => {
      let entityFiles: Map<string, Uint8Array>
      let entityId: string
      let fileHash: string
      let files: Map<string, Uint8Array>

      beforeEach(async () => {
        entityFiles = new Map<string, Uint8Array>()
        entityFiles.set('abc.txt', stringToUtf8Bytes(makeid(100)))
        fileHash = await hashV1(entityFiles.get('abc.txt')!)

        const result = await DeploymentBuilder.buildEntity({
          type: EntityType.SCENE as any,
          pointers: ['20,24'],
          files: entityFiles,
          metadata: {
            main: 'abc.txt',
            scene: {
              base: '20,24',
              parcels: ['20,24']
            },
            worldConfiguration: {
              name: worldName,
              miniMapConfig: {
                enabled: true,
                dataImage: 'abc.txt',
                estateImage: 'abc.txt'
              },
              skyboxConfig: {
                textures: ['abc.txt']
              }
            }
          }
        })

        entityId = result.entityId
        files = result.files
      })

      describe('and the deployment request completes', () => {
        let limiterState: { reservedBytes: number; activeUploads: number }

        beforeEach(async () => {
          const { metrics } = components
          const authChain = Authenticator.signPayload(identity.authChain, entityId)

          await contentClient.deploy({ files, entityId, authChain })
          const [reservedBytesMetric, activeUploadsMetric] = await Promise.all([
            metrics.getValue('multipart_upload_reserved_bytes'),
            metrics.getValue('multipart_upload_active')
          ])
          limiterState = {
            reservedBytes: reservedBytesMetric.values[0]?.value,
            activeUploads: activeUploadsMetric.values[0]?.value
          }
        })

        it('should release all reserved bytes and the upload slot', () => {
          expect(limiterState).toEqual({ reservedBytes: 0, activeUploads: 0 })
        })
      })

      it('should deploy successfully and return a success message with world access URL', async () => {
        const authChain = Authenticator.signPayload(identity.authChain, entityId)

        const response = (await contentClient.deploy({ files, entityId, authChain })) as Response
        const responseBody = await response.json()

        expect(responseBody.message).toContain(`Your scene was deployed to World "${worldName}" at parcels: 20,24!`)
        expect(responseBody.message).toContain('Access world: https://play.decentraland.org/?realm=')
        expect(responseBody.message).toContain(encodeURIComponent(`/world/${worldName}`))
        expect(responseBody.message).toContain('position=20%2C24')
      })

      it('should store the entity and file content in storage', async () => {
        const { storage } = components
        const authChain = Authenticator.signPayload(identity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        expect(await storage.exist(fileHash)).toBe(true)
        expect(await storage.exist(entityId)).toBe(true)
      })

      it('should create world metadata with correct runtime information', async () => {
        const { worldsManager } = components
        const authChain = Authenticator.signPayload(identity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        const stored = await worldsManager.getMetadataForWorld(worldName)
        expect(stored).toMatchObject({
          runtimeMetadata: {
            name: worldName,
            entityIds: [entityId],
            minimapDataImage: fileHash,
            minimapEstateImage: fileHash,
            minimapVisible: false,
            skyboxTextures: [fileHash]
          }
        })
      })

      it('should call name permission checker with the correct wallet and world name', async () => {
        const { namePermissionChecker } = stubComponents
        const authChain = Authenticator.signPayload(identity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        expect(namePermissionChecker.checkPermission).toHaveBeenCalledWith(
          identity.authChain.authChain[0].payload,
          worldName,
          { skipCache: true }
        )
      })

      it('should increment the world deployments counter metric', async () => {
        const { metrics } = stubComponents
        const authChain = Authenticator.signPayload(identity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        expect(metrics.increment).toHaveBeenCalledWith('world_deployments_counter', { kind: 'dcl-name' })
      })

      it('should publish an SNS message with isMultiplayer set to false', async () => {
        const { snsClient } = stubComponents
        const authChain = Authenticator.signPayload(identity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        // Find the deployment event call (has message attributes as second arg)
        const deploymentCall = snsClient.publishMessage.mock.calls.find(
          (call) => (call[1] as Record<string, any>)?.isMultiplayer
        )
        expect(deploymentCall).toBeDefined()
        expect((deploymentCall![1] as Record<string, any>)?.isMultiplayer?.StringValue).toBe('false')
      })

      it('should make the world accessible via /world/:world_name/about endpoint', async () => {
        const { localFetch } = components
        const authChain = Authenticator.signPayload(identity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        const aboutResponse = await localFetch.fetch(`/world/${worldName}/about`)

        expect(aboutResponse.status).toBe(200)
        const aboutBody = await aboutResponse.json()
        expect(aboutBody).toMatchObject({
          healthy: true,
          acceptingUsers: true,
          spawnCoordinates: '20,24',
          configurations: {
            scenesUrn: expect.arrayContaining([expect.stringContaining(entityId)])
          }
        })
      })

      it('should return the entity in the active entities endpoint', async () => {
        const { localFetch } = components
        const authChain = Authenticator.signPayload(identity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        const activeEntitiesResponse = await localFetch.fetch('/entities/active', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ pointers: [worldName] })
        })

        expect(activeEntitiesResponse.status).toBe(200)
        const entities = await activeEntitiesResponse.json()
        expect(entities).toHaveLength(1)
        expect(entities[0]).toMatchObject({ id: entityId })
      })
    })

    describe('and the entity has multiplayerId', () => {
      let entityId: string
      let files: Map<string, Uint8Array>

      beforeEach(async () => {
        const entityFiles = new Map<string, Uint8Array>()
        entityFiles.set('abc.txt', stringToUtf8Bytes(makeid(100)))

        const result = await DeploymentBuilder.buildEntity({
          type: EntityType.SCENE as any,
          pointers: ['0,0'],
          files: entityFiles,
          metadata: {
            main: 'abc.txt',
            scene: {
              base: '0,0',
              parcels: ['0,0']
            },
            multiplayerId: 'room-123',
            worldConfiguration: {
              name: worldName
            }
          }
        })

        entityId = result.entityId
        files = result.files
      })

      it('should publish an SNS message with isMultiplayer set to true', async () => {
        const { snsClient } = stubComponents
        const authChain = Authenticator.signPayload(identity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        // Find the deployment event call (has message attributes as second arg)
        const deploymentCall = snsClient.publishMessage.mock.calls.find(
          (call) => (call[1] as Record<string, any>)?.isMultiplayer
        )
        expect(deploymentCall).toBeDefined()
        expect((deploymentCall![1] as Record<string, any>)?.isMultiplayer?.StringValue).toBe('true')
      })
    })

    describe('and the world name has uppercase letters', () => {
      let uppercaseWorldName: string
      let entityId: string
      let files: Map<string, Uint8Array>

      beforeEach(async () => {
        const { worldCreator } = components
        const { namePermissionChecker, nameOwnership } = stubComponents

        uppercaseWorldName = worldCreator.randomWorldName().toUpperCase()

        namePermissionChecker.checkPermission.mockImplementation(
          async (ethAddress, name) =>
            ethAddress === identity.authChain.authChain[0].payload &&
            (name === worldName || name === uppercaseWorldName)
        )
        nameOwnership.findOwners.mockImplementation(async (worldNames) =>
          worldNames.length === 1 && worldNames[0] === uppercaseWorldName
            ? new Map([[uppercaseWorldName, identity.authChain.authChain[0].payload]])
            : new Map()
        )

        const entityFiles = new Map<string, Uint8Array>()
        const result = await DeploymentBuilder.buildEntity({
          type: EntityType.SCENE as any,
          pointers: ['20,24'],
          files: entityFiles,
          metadata: {
            main: 'abc.txt',
            scene: {
              base: '20,24',
              parcels: ['20,24']
            },
            worldConfiguration: {
              name: uppercaseWorldName
            }
          }
        })

        entityId = result.entityId
        files = result.files
      })

      it('should deploy successfully with uppercase world name', async () => {
        const authChain = Authenticator.signPayload(identity.authChain, entityId)

        const response = (await contentClient.deploy({ files, entityId, authChain })) as Response
        const responseBody = await response.json()

        expect(responseBody).toMatchObject({
          message: expect.stringContaining(uppercaseWorldName)
        })
      })

      it('should store the world metadata correctly', async () => {
        const { worldsManager } = components
        const authChain = Authenticator.signPayload(identity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        const stored = await worldsManager.getMetadataForWorld(uppercaseWorldName)
        expect(stored).toMatchObject({
          runtimeMetadata: {
            name: uppercaseWorldName,
            entityIds: [entityId],
            minimapVisible: false
          }
        })
      })
    })
  })

  describe('when the user has deployment permission through allow list', () => {
    let contentClient: ContentClient
    let identity: Identity
    let delegatedIdentity: Identity
    let worldName: string

    beforeEach(async () => {
      const { config, fetch, worldCreator, worldsManager } = components
      const { namePermissionChecker, nameOwnership, snsClient } = stubComponents
      const permissions = components.permissions

      identity = await getIdentity()
      delegatedIdentity = await getIdentity()
      worldName = worldCreator.randomWorldName()

      // Create a world entry without deploying a scene
      await worldsManager.storeAccess(worldName, defaultAccess())
      // Grant deployment permission to the delegated identity
      await permissions.grantWorldWidePermission(worldName, 'deployment', [
        delegatedIdentity.realAccount.address.toLowerCase()
      ])

      contentClient = createContentClient({
        url: `http://${await config.requireString('HTTP_SERVER_HOST')}:${await config.requireNumber('HTTP_SERVER_PORT')}`,
        fetcher: fetch
      })

      // The delegated identity has no name-level permission; deployment is authorized via the allow list.
      namePermissionChecker.checkPermission.mockResolvedValue(false)
      nameOwnership.findOwners.mockImplementation(async (worldNames) =>
        worldNames.length === 1 && worldNames[0] === worldName
          ? new Map([[worldName, identity.authChain.authChain[0].payload]])
          : new Map()
      )
      snsClient.publishMessage.mockResolvedValue({
        MessageId: 'mocked-message-id',
        SequenceNumber: 'mocked-sequence-number',
        $metadata: {}
      })
    })

    describe('and the delegated user deploys a scene', () => {
      let entityFiles: Map<string, Uint8Array>
      let entityId: string
      let fileHash: string
      let files: Map<string, Uint8Array>

      beforeEach(async () => {
        entityFiles = new Map<string, Uint8Array>()
        entityFiles.set('abc.txt', stringToUtf8Bytes(makeid(100)))
        fileHash = await hashV1(entityFiles.get('abc.txt')!)

        const result = await DeploymentBuilder.buildEntity({
          type: EntityType.SCENE as any,
          pointers: ['20,24'],
          files: entityFiles,
          metadata: {
            main: 'abc.txt',
            scene: {
              base: '20,24',
              parcels: ['20,24']
            },
            worldConfiguration: {
              name: worldName
            }
          }
        })

        entityId = result.entityId
        files = result.files
      })

      it('should deploy successfully', async () => {
        const authChain = Authenticator.signPayload(delegatedIdentity.authChain, entityId)

        const response = (await contentClient.deploy({ files, entityId, authChain })) as Response
        const responseBody = await response.json()

        expect(responseBody).toMatchObject({
          message: expect.stringContaining(worldName)
        })
      })

      it('should store the entity and file content in storage', async () => {
        const { storage } = components
        const authChain = Authenticator.signPayload(delegatedIdentity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        expect(await storage.exist(fileHash)).toBe(true)
        expect(await storage.exist(entityId)).toBe(true)
      })

      it('should preserve the existing permissions', async () => {
        const { worldsManager } = components
        const permissions = components.permissions
        const authChain = Authenticator.signPayload(delegatedIdentity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        const stored = await worldsManager.getMetadataForWorld(worldName)
        expect(stored).toMatchObject({
          runtimeMetadata: {
            entityIds: [entityId],
            minimapVisible: false,
            name: worldName
          }
        })
        // Verify permissions are preserved (now stored in separate table)
        const hasPermission = await permissions.hasWorldWidePermission(
          worldName,
          'deployment',
          delegatedIdentity.realAccount.address.toLowerCase()
        )
        expect(hasPermission).toBe(true)
      })

      it('should increment the world deployments counter metric', async () => {
        const { metrics } = stubComponents
        const authChain = Authenticator.signPayload(delegatedIdentity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        expect(metrics.increment).toHaveBeenCalledWith('world_deployments_counter', expect.anything())
      })
    })
  })

  describe('when a scene is deployed over an existing scene at the same coordinates', () => {
    let contentClient: ContentClient
    let identity: Identity
    let worldName: string
    let firstEntityId: string
    let secondEntityId: string
    let secondFiles: Map<string, Uint8Array>

    beforeEach(async () => {
      const { config, fetch, worldCreator } = components
      const { namePermissionChecker, nameOwnership, snsClient } = stubComponents

      identity = await getIdentity()
      worldName = worldCreator.randomWorldName()

      contentClient = createContentClient({
        url: `http://${await config.requireString('HTTP_SERVER_HOST')}:${await config.requireNumber('HTTP_SERVER_PORT')}`,
        fetcher: fetch
      })

      namePermissionChecker.checkPermission.mockImplementation(
        async (ethAddress, name) => ethAddress === identity.authChain.authChain[0].payload && name === worldName
      )
      nameOwnership.findOwners.mockImplementation(async (worldNames) =>
        worldNames.length === 1 && worldNames[0] === worldName
          ? new Map([[worldName, identity.authChain.authChain[0].payload]])
          : new Map()
      )
      snsClient.publishMessage.mockResolvedValue({
        MessageId: 'mocked-message-id',
        SequenceNumber: 'mocked-sequence-number',
        $metadata: {}
      })

      // Deploy first scene at coordinates 0,0
      const firstEntityFiles = new Map<string, Uint8Array>()
      firstEntityFiles.set('first.txt', stringToUtf8Bytes(makeid(100)))

      const firstResult = await DeploymentBuilder.buildEntity({
        type: EntityType.SCENE as any,
        pointers: ['0,0'],
        files: firstEntityFiles,
        metadata: {
          main: 'first.txt',
          scene: {
            base: '0,0',
            parcels: ['0,0']
          },
          worldConfiguration: {
            name: worldName
          }
        }
      })

      firstEntityId = firstResult.entityId
      const firstAuthChain = Authenticator.signPayload(identity.authChain, firstEntityId)
      await contentClient.deploy({ files: firstResult.files, entityId: firstEntityId, authChain: firstAuthChain })

      // Prepare second scene at the same coordinates
      const secondEntityFiles = new Map<string, Uint8Array>()
      secondEntityFiles.set('second.txt', stringToUtf8Bytes(makeid(150)))

      const secondResult = await DeploymentBuilder.buildEntity({
        type: EntityType.SCENE as any,
        pointers: ['0,0'],
        files: secondEntityFiles,
        metadata: {
          main: 'second.txt',
          scene: {
            base: '0,0',
            parcels: ['0,0']
          },
          worldConfiguration: {
            name: worldName
          }
        }
      })

      secondEntityId = secondResult.entityId
      secondFiles = secondResult.files
    })

    it('should replace the first scene with the second scene', async () => {
      const { worldsManager } = components
      const authChain = Authenticator.signPayload(identity.authChain, secondEntityId)

      await contentClient.deploy({ files: secondFiles, entityId: secondEntityId, authChain })

      const metadata = await worldsManager.getMetadataForWorld(worldName)
      expect(metadata?.runtimeMetadata.entityIds).toHaveLength(1)
      expect(metadata?.runtimeMetadata.entityIds).toContain(secondEntityId)
      expect(metadata?.runtimeMetadata.entityIds).not.toContain(firstEntityId)
    })

    it('should only return the new scene in the active entities endpoint', async () => {
      const { localFetch } = components
      const authChain = Authenticator.signPayload(identity.authChain, secondEntityId)

      await contentClient.deploy({ files: secondFiles, entityId: secondEntityId, authChain })

      const activeEntitiesResponse = await localFetch.fetch('/entities/active', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pointers: [worldName] })
      })

      expect(activeEntitiesResponse.status).toBe(200)
      const entities = await activeEntitiesResponse.json()
      expect(entities).toHaveLength(1)
      expect(entities[0]).toMatchObject({ id: secondEntityId })
    })

    it('should list only the new scene in the scenes endpoint', async () => {
      const { localFetch } = components
      const authChain = Authenticator.signPayload(identity.authChain, secondEntityId)

      await contentClient.deploy({ files: secondFiles, entityId: secondEntityId, authChain })

      const scenesResponse = await localFetch.fetch(`/world/${worldName}/scenes`)

      expect(scenesResponse.status).toBe(200)
      const scenesBody = await scenesResponse.json()
      expect(scenesBody.scenes).toHaveLength(1)
      expect(scenesBody.scenes[0]).toMatchObject({
        entityId: secondEntityId,
        parcels: ['0,0']
      })
      expect(scenesBody.total).toBe(1)
    })
  })

  describe('when deploying multiple scenes to the same world at different coordinates', () => {
    let contentClient: ContentClient
    let identity: Identity
    let worldName: string
    let firstEntityId: string
    let secondEntityId: string
    let secondFiles: Map<string, Uint8Array>

    beforeEach(async () => {
      const { config, fetch, worldCreator } = components
      const { namePermissionChecker, nameOwnership, snsClient } = stubComponents

      identity = await getIdentity()
      worldName = worldCreator.randomWorldName()

      contentClient = createContentClient({
        url: `http://${await config.requireString('HTTP_SERVER_HOST')}:${await config.requireNumber('HTTP_SERVER_PORT')}`,
        fetcher: fetch
      })

      namePermissionChecker.checkPermission.mockImplementation(
        async (ethAddress, name) => ethAddress === identity.authChain.authChain[0].payload && name === worldName
      )
      nameOwnership.findOwners.mockImplementation(async (worldNames) =>
        worldNames.length === 1 && worldNames[0] === worldName
          ? new Map([[worldName, identity.authChain.authChain[0].payload]])
          : new Map()
      )
      snsClient.publishMessage.mockResolvedValue({
        MessageId: 'mocked-message-id',
        SequenceNumber: 'mocked-sequence-number',
        $metadata: {}
      })

      // Deploy first scene at coordinates 0,0 with metadata
      const firstEntityFiles = new Map<string, Uint8Array>()
      firstEntityFiles.set('first.txt', stringToUtf8Bytes(makeid(100)))

      const firstResult = await DeploymentBuilder.buildEntity({
        type: EntityType.SCENE as any,
        pointers: ['0,0'],
        files: firstEntityFiles,
        metadata: {
          main: 'first.txt',
          display: {
            title: 'Scene A Title',
            description: 'Scene A Description'
          },
          tags: ['scene-a'],
          scene: {
            base: '0,0',
            parcels: ['0,0']
          },
          worldConfiguration: {
            name: worldName
          }
        }
      })

      firstEntityId = firstResult.entityId
      const firstAuthChain = Authenticator.signPayload(identity.authChain, firstEntityId)
      await contentClient.deploy({ files: firstResult.files, entityId: firstEntityId, authChain: firstAuthChain })

      // Prepare second scene at different coordinates with different metadata
      const secondEntityFiles = new Map<string, Uint8Array>()
      secondEntityFiles.set('second.txt', stringToUtf8Bytes(makeid(150)))

      const secondResult = await DeploymentBuilder.buildEntity({
        type: EntityType.SCENE as any,
        pointers: ['1,1'],
        files: secondEntityFiles,
        metadata: {
          main: 'second.txt',
          display: {
            title: 'Scene B Title',
            description: 'Scene B Description'
          },
          tags: ['scene-b'],
          scene: {
            base: '1,1',
            parcels: ['1,1']
          },
          worldConfiguration: {
            name: worldName
          }
        }
      })

      secondEntityId = secondResult.entityId
      secondFiles = secondResult.files
    })

    it('should have both scenes stored in the world', async () => {
      const { worldsManager } = components
      const authChain = Authenticator.signPayload(identity.authChain, secondEntityId)

      await contentClient.deploy({ files: secondFiles, entityId: secondEntityId, authChain })

      // getWorldScenes returns all scenes in the world
      const { scenes, total } = await worldsManager.getWorldScenes({ worldName })
      expect(scenes).toHaveLength(2)
      expect(total).toBe(2)
      expect(scenes.map((s) => s.entityId)).toEqual(expect.arrayContaining([firstEntityId, secondEntityId]))

      // getMetadataForWorld returns the most recently deployed scene
      const metadata = await worldsManager.getMetadataForWorld(worldName)
      expect(metadata?.runtimeMetadata.entityIds).toHaveLength(1)
      expect(metadata?.runtimeMetadata.entityIds).toContain(secondEntityId) // most recently deployed
    })

    it('should list both scenes in the scenes endpoint', async () => {
      const { localFetch } = components
      const authChain = Authenticator.signPayload(identity.authChain, secondEntityId)

      await contentClient.deploy({ files: secondFiles, entityId: secondEntityId, authChain })

      const scenesResponse = await localFetch.fetch(`/world/${worldName}/scenes`)

      expect(scenesResponse.status).toBe(200)
      const scenesBody = await scenesResponse.json()
      expect(scenesBody.scenes).toHaveLength(2)
      expect(scenesBody.total).toBe(2)
      expect(scenesBody.scenes.map((s: { entityId: string }) => s.entityId)).toEqual(
        expect.arrayContaining([firstEntityId, secondEntityId])
      )
    })

    it('should return the most recently deployed scene in the active entities endpoint', async () => {
      const { localFetch } = components
      const authChain = Authenticator.signPayload(identity.authChain, secondEntityId)

      await contentClient.deploy({ files: secondFiles, entityId: secondEntityId, authChain })

      // Active entities returns one entity per world (the most recently deployed scene)
      const activeEntitiesResponse = await localFetch.fetch('/entities/active', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pointers: [worldName] })
      })

      expect(activeEntitiesResponse.status).toBe(200)
      const entities = await activeEntitiesResponse.json()
      expect(entities).toHaveLength(1)
      expect(entities[0]).toMatchObject({ id: secondEntityId }) // most recently deployed
    })

    it('should set spawn coordinates to the first deployed scene', async () => {
      const { worldsManager } = components
      const authChain = Authenticator.signPayload(identity.authChain, secondEntityId)

      await contentClient.deploy({ files: secondFiles, entityId: secondEntityId, authChain })

      const settings = await worldsManager.getWorldSettings(worldName)
      expect(settings?.spawnCoordinates).toBe('0,0')
    })

    it('should preserve world metadata from the first scene when adding a non-overlapping scene', async () => {
      const { worldsManager } = components
      const authChain = Authenticator.signPayload(identity.authChain, secondEntityId)

      await contentClient.deploy({ files: secondFiles, entityId: secondEntityId, authChain })

      const settings = await worldsManager.getWorldSettings(worldName)
      // Metadata should remain from the first scene — adding a non-overlapping scene to a
      // multi-scene world does not update world-level metadata
      expect(settings).toMatchObject({
        title: 'Scene A Title',
        description: 'Scene A Description',
        categories: ['scene-a']
      })
    })

    it('should not emit WORLD_SETTINGS_CHANGED when adding a non-overlapping scene to a multi-scene world', async () => {
      const { snsClient } = stubComponents
      snsClient.publishMessage.mockClear()
      const authChain = Authenticator.signPayload(identity.authChain, secondEntityId)

      await contentClient.deploy({ files: secondFiles, entityId: secondEntityId, authChain })

      const settingsChangedCalls = snsClient.publishMessage.mock.calls.filter((call: unknown[]) => {
        const event = call[0] as { subType?: string }
        return event.subType === 'world_settings_changed'
      })
      expect(settingsChangedCalls).toHaveLength(0)
    })
  })

  describe('when deploying a scene for the first time', () => {
    let contentClient: ContentClient
    let identity: Identity
    let worldName: string

    beforeEach(async () => {
      const { config, fetch, worldCreator } = components
      const { namePermissionChecker, nameOwnership, snsClient } = stubComponents

      identity = await getIdentity()
      worldName = worldCreator.randomWorldName()

      contentClient = createContentClient({
        url: `http://${await config.requireString('HTTP_SERVER_HOST')}:${await config.requireNumber('HTTP_SERVER_PORT')}`,
        fetcher: fetch
      })

      namePermissionChecker.checkPermission.mockImplementation(
        async (ethAddress, name) => ethAddress === identity.authChain.authChain[0].payload && name === worldName
      )
      nameOwnership.findOwners.mockImplementation(async (worldNames) =>
        worldNames.length === 1 && worldNames[0] === worldName
          ? new Map([[worldName, identity.authChain.authChain[0].payload]])
          : new Map()
      )
      snsClient.publishMessage.mockResolvedValue({
        MessageId: 'mocked-message-id',
        SequenceNumber: 'mocked-sequence-number',
        $metadata: {}
      })
    })

    describe('and the scene has full metadata including thumbnail', () => {
      let entityId: string
      let files: Map<string, Uint8Array>
      let thumbnailHash: string

      beforeEach(async () => {
        const entityFiles = new Map<string, Uint8Array>()
        entityFiles.set('abc.txt', stringToUtf8Bytes(makeid(100)))
        entityFiles.set('thumbnail.png', makePngBytes(500))
        thumbnailHash = await hashV1(entityFiles.get('thumbnail.png')!)

        const result = await DeploymentBuilder.buildEntity({
          type: EntityType.SCENE as any,
          pointers: ['10,20'],
          files: entityFiles,
          metadata: {
            main: 'abc.txt',
            display: {
              title: 'My Amazing World',
              description: 'A wonderful place to explore',
              navmapThumbnail: 'thumbnail.png'
            },
            tags: ['adventure', 'exploration', 'fantasy'],
            rating: 'T',
            scene: {
              base: '10,20',
              parcels: ['10,20']
            },
            worldConfiguration: {
              name: worldName,
              skyboxConfig: {
                fixedTime: 3600
              },
              fixedAdapter: 'offline:offline',
              placesConfig: {
                optOut: true
              }
            }
          }
        })

        entityId = result.entityId
        files = result.files
      })

      it('should extract and store all settings from the scene metadata', async () => {
        const { worldsManager } = components
        const authChain = Authenticator.signPayload(identity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        const settings = await worldsManager.getWorldSettings(worldName)
        expect(settings).toMatchObject({
          title: 'My Amazing World',
          description: 'A wonderful place to explore',
          contentRating: 'T',
          spawnCoordinates: '10,20',
          skyboxTime: 3600,
          categories: ['adventure', 'exploration', 'fantasy'],
          singlePlayer: true,
          showInPlaces: false,
          thumbnailHash: thumbnailHash
        })
      })

      it('should return the settings via the settings endpoint', async () => {
        const { localFetch } = components
        const authChain = Authenticator.signPayload(identity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        const settingsResponse = await localFetch.fetch(`/world/${worldName}/settings`)

        expect(settingsResponse.status).toBe(200)
        const settingsBody = await settingsResponse.json()
        expect(settingsBody).toMatchObject({
          title: 'My Amazing World',
          description: 'A wonderful place to explore',
          content_rating: 'T',
          spawn_coordinates: '10,20',
          skybox_time: 3600,
          categories: ['adventure', 'exploration', 'fantasy'],
          single_player: true,
          show_in_places: false,
          thumbnail_hash: thumbnailHash
        })
      })
    })

    describe('and the scene has minimal metadata', () => {
      let entityId: string
      let files: Map<string, Uint8Array>

      beforeEach(async () => {
        const entityFiles = new Map<string, Uint8Array>()
        entityFiles.set('abc.txt', stringToUtf8Bytes(makeid(100)))

        const result = await DeploymentBuilder.buildEntity({
          type: EntityType.SCENE as any,
          pointers: ['5,10'],
          files: entityFiles,
          metadata: {
            main: 'abc.txt',
            scene: {
              base: '5,10',
              parcels: ['5,10']
            },
            worldConfiguration: {
              name: worldName
            }
          }
        })

        entityId = result.entityId
        files = result.files
      })

      it('should store null/undefined for missing optional settings', async () => {
        const { worldsManager } = components
        const authChain = Authenticator.signPayload(identity.authChain, entityId)

        await contentClient.deploy({ files, entityId, authChain })

        const settings = await worldsManager.getWorldSettings(worldName)
        expect(settings).toMatchObject({
          spawnCoordinates: '5,10'
        })
        expect(settings?.title).toBeUndefined()
        expect(settings?.description).toBeUndefined()
        expect(settings?.contentRating).toBeUndefined()
        expect(settings?.skyboxTime).toBeNull()
        expect(settings?.categories).toBeUndefined()
        // Stored as NULL because the scene declares neither fixedAdapter nor placesConfig, and
        // reported as the effective default so the API surface keeps returning booleans
        expect(settings?.singlePlayer).toBe(false)
        expect(settings?.showInPlaces).toBe(true)
        expect(settings?.thumbnailHash).toBeUndefined()
      })
    })

    describe('and a second deployment is made to the same world', () => {
      let firstEntityId: string
      let secondEntityId: string
      let secondFiles: Map<string, Uint8Array>

      beforeEach(async () => {
        // First deployment with full settings
        const firstEntityFiles = new Map<string, Uint8Array>()
        firstEntityFiles.set('first.txt', stringToUtf8Bytes(makeid(100)))
        firstEntityFiles.set('thumbnail.png', makePngBytes(500))

        const firstResult = await DeploymentBuilder.buildEntity({
          type: EntityType.SCENE as any,
          pointers: ['0,0'],
          files: firstEntityFiles,
          metadata: {
            main: 'first.txt',
            display: {
              title: 'Original Title',
              description: 'Original description',
              navmapThumbnail: 'thumbnail.png'
            },
            tags: ['original'],
            scene: {
              base: '0,0',
              parcels: ['0,0']
            },
            worldConfiguration: {
              name: worldName,
              skyboxConfig: {
                fixedTime: 1200
              },
              placesConfig: {
                optOut: true
              }
            }
          }
        })

        firstEntityId = firstResult.entityId
        const firstAuthChain = Authenticator.signPayload(identity.authChain, firstEntityId)
        await contentClient.deploy({ files: firstResult.files, entityId: firstEntityId, authChain: firstAuthChain })

        // Second deployment with different settings
        const secondEntityFiles = new Map<string, Uint8Array>()
        secondEntityFiles.set('second.txt', stringToUtf8Bytes(makeid(100)))

        const secondResult = await DeploymentBuilder.buildEntity({
          type: EntityType.SCENE as any,
          pointers: ['0,0'],
          files: secondEntityFiles,
          metadata: {
            main: 'second.txt',
            display: {
              title: 'New Title',
              description: 'New description'
            },
            tags: ['updated'],
            scene: {
              base: '0,0',
              parcels: ['0,0']
            },
            worldConfiguration: {
              name: worldName,
              skyboxConfig: {
                fixedTime: 2400
              }
            }
          }
        })

        secondEntityId = secondResult.entityId
        secondFiles = secondResult.files
      })

      describe('and the second deployment replaces the only deployed scene', () => {
        let thumbnailHashFromFirstDeploy: string | undefined
        let settings: Awaited<ReturnType<typeof components.worldsManager.getWorldSettings>>
        let publishedSubTypes: string[]
        let settingsEventMetadata: Record<string, unknown> | undefined

        beforeEach(async () => {
          const { worldsManager } = components
          const { snsClient } = stubComponents

          thumbnailHashFromFirstDeploy = (await worldsManager.getWorldSettings(worldName))?.thumbnailHash
          // The first deploy in the parent beforeEach already published its own events
          snsClient.publishMessage.mockClear()

          const authChain = Authenticator.signPayload(identity.authChain, secondEntityId)
          await contentClient.deploy({ files: secondFiles, entityId: secondEntityId, authChain })

          settings = await worldsManager.getWorldSettings(worldName)
          publishedSubTypes = snsClient.publishMessage.mock.calls.map((call) => call[0].subType)
          settingsEventMetadata = snsClient.publishMessage.mock.calls
            .map((call) => call[0])
            .find(
              (event): event is WorldSettingsChangedEvent =>
                event.subType === Events.SubType.Worlds.WORLD_SETTINGS_CHANGED
            )?.metadata
        })

        it('should refresh the settings the new scene provides', () => {
          expect(settings).toMatchObject({
            title: 'New Title',
            description: 'New description',
            spawnCoordinates: '0,0',
            skyboxTime: 2400,
            categories: ['updated']
          })
        })

        it('should preserve the opt-out and the thumbnail the new scene does not declare', () => {
          expect(settings).toMatchObject({
            showInPlaces: false,
            thumbnailHash: thumbnailHashFromFirstDeploy
          })
        })

        it('should report the default single player value because no scene declared an adapter', () => {
          expect(settings?.singlePlayer).toBe(false)
        })

        it('should publish the deployment event and exactly one settings changed event', () => {
          expect(publishedSubTypes).toEqual([
            Events.SubType.Worlds.DEPLOYMENT,
            Events.SubType.Worlds.WORLD_SETTINGS_CHANGED
          ])
        })

        it('should publish the refreshed settings in the event metadata', () => {
          expect(settingsEventMetadata).toEqual({
            worldName,
            title: 'New Title',
            description: 'New description',
            contentRating: undefined,
            skyboxTime: 2400,
            categories: ['updated'],
            singlePlayer: false,
            showInPlaces: false,
            thumbnailUrl: `http://localhost:3000/contents/${thumbnailHashFromFirstDeploy}`
          })
        })
      })

      describe('and a later deployment carries the same metadata as the deployed scene', () => {
        let publishedSubTypes: string[]

        beforeEach(async () => {
          const { snsClient } = stubComponents

          const secondAuthChain = Authenticator.signPayload(identity.authChain, secondEntityId)
          await contentClient.deploy({ files: secondFiles, entityId: secondEntityId, authChain: secondAuthChain })

          // A different entity (new content, new id) whose metadata resolves to the very same
          // stored settings, so the refresh statement must find nothing to change
          const republishFiles = new Map<string, Uint8Array>()
          republishFiles.set('second.txt', stringToUtf8Bytes(makeid(120)))
          const republishResult = await DeploymentBuilder.buildEntity({
            type: EntityType.SCENE as any,
            pointers: ['0,0'],
            files: republishFiles,
            metadata: {
              main: 'second.txt',
              display: {
                title: 'New Title',
                description: 'New description'
              },
              tags: ['updated'],
              scene: {
                base: '0,0',
                parcels: ['0,0']
              },
              worldConfiguration: {
                name: worldName,
                skyboxConfig: {
                  fixedTime: 2400
                }
              }
            }
          })

          snsClient.publishMessage.mockClear()
          await contentClient.deploy({
            files: republishResult.files,
            entityId: republishResult.entityId,
            authChain: Authenticator.signPayload(identity.authChain, republishResult.entityId)
          })

          publishedSubTypes = snsClient.publishMessage.mock.calls.map((call) => call[0].subType)
        })

        it('should publish only the deployment event', () => {
          expect(publishedSubTypes).toEqual([Events.SubType.Worlds.DEPLOYMENT])
        })
      })
    })
  })

  describe('when the user does not own the requested world name', () => {
    let contentClient: ContentClient
    let identity: Identity
    let worldName: string
    let entityId: string
    let files: Map<string, Uint8Array>
    let fileHash: string

    beforeEach(async () => {
      const { config, fetch, worldCreator } = components
      const { namePermissionChecker } = stubComponents

      identity = await getIdentity()
      worldName = worldCreator.randomWorldName()

      contentClient = createContentClient({
        url: `http://${await config.requireString('HTTP_SERVER_HOST')}:${await config.requireNumber('HTTP_SERVER_PORT')}`,
        fetcher: fetch
      })

      namePermissionChecker.checkPermission.mockResolvedValue(false)

      const entityFiles = new Map<string, Uint8Array>()
      entityFiles.set('abc.txt', stringToUtf8Bytes(makeid(100)))
      fileHash = await hashV1(entityFiles.get('abc.txt')!)

      const result = await DeploymentBuilder.buildEntity({
        type: EntityType.SCENE as any,
        pointers: ['20,24'],
        files: entityFiles,
        metadata: {
          main: 'abc.txt',
          scene: {
            base: '20,24',
            parcels: ['20,24']
          },
          worldConfiguration: {
            name: worldName
          }
        }
      })

      entityId = result.entityId
      files = result.files
    })

    it('should reject the deployment with a permission error', async () => {
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      await expect(() => contentClient.deploy({ files, entityId, authChain })).rejects.toThrow(
        `Your wallet has no permission to publish this scene because it does not have permission to deploy under \\"${worldName}\\". Check scene.json to select a name that either you own or you were given permission to deploy.`
      )
    })

    it('should not store any files in storage', async () => {
      const { storage } = components
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      try {
        await contentClient.deploy({ files, entityId, authChain })
      } catch {
        // Expected to fail
      }

      expect(await storage.exist(fileHash)).toBe(false)
      expect(await storage.exist(entityId)).toBe(false)
    })

    it('should call name permission checker with the correct wallet and world name', async () => {
      const { namePermissionChecker } = stubComponents
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      try {
        await contentClient.deploy({ files, entityId, authChain })
      } catch {
        // Expected to fail
      }

      expect(namePermissionChecker.checkPermission).toHaveBeenCalledWith(
        identity.authChain.authChain[0].payload,
        worldName,
        { skipCache: true }
      )
    })

    it('should not increment the world deployments counter metric', async () => {
      const { metrics } = stubComponents
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      try {
        await contentClient.deploy({ files, entityId, authChain })
      } catch {
        // Expected to fail
      }

      expect(metrics.increment).not.toHaveBeenCalledWith('world_deployments_counter', expect.anything())
    })

    it('should not make the world accessible via /world/:world_name/about endpoint', async () => {
      const { localFetch } = components
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      try {
        await contentClient.deploy({ files, entityId, authChain })
      } catch {
        // Expected to fail
      }

      const aboutResponse = await localFetch.fetch(`/world/${worldName}/about`)
      expect(aboutResponse.status).toBe(404)
    })
  })

  describe('when the entity does not have worldConfiguration', () => {
    let contentClient: ContentClient
    let identity: Identity
    let entityId: string
    let files: Map<string, Uint8Array>
    let fileHash: string

    beforeEach(async () => {
      const { config, fetch } = components

      identity = await getIdentity()

      contentClient = createContentClient({
        url: `http://${await config.requireString('HTTP_SERVER_HOST')}:${await config.requireNumber('HTTP_SERVER_PORT')}`,
        fetcher: fetch
      })

      const entityFiles = new Map<string, Uint8Array>()
      entityFiles.set('abc.txt', stringToUtf8Bytes(makeid(100)))
      fileHash = await hashV1(entityFiles.get('abc.txt')!)

      const result = await DeploymentBuilder.buildEntity({
        type: EntityType.SCENE as any,
        pointers: ['0,0'],
        files: entityFiles,
        metadata: {
          main: 'abc.txt',
          scene: {
            base: '20,24',
            parcels: ['20,24']
          }
        }
      })

      entityId = result.entityId
      files = result.files
    })

    it('should reject the deployment with a validation error', async () => {
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      await expect(() => contentClient.deploy({ files, entityId, authChain })).rejects.toThrow(
        'Deployment failed: scene.json needs to specify a worldConfiguration section with a valid name inside.'
      )
    })

    it('should not store any files in storage', async () => {
      const { storage } = components
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      try {
        await contentClient.deploy({ files, entityId, authChain })
      } catch {
        // Expected to fail
      }

      expect(await storage.exist(fileHash)).toBe(false)
      expect(await storage.exist(entityId)).toBe(false)
    })

    it('should not call name permission checker', async () => {
      const { namePermissionChecker } = stubComponents
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      try {
        await contentClient.deploy({ files, entityId, authChain })
      } catch {
        // Expected to fail
      }

      expect(namePermissionChecker.checkPermission).not.toHaveBeenCalled()
    })

    it('should not increment the world deployments counter metric', async () => {
      const { metrics } = stubComponents
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      try {
        await contentClient.deploy({ files, entityId, authChain })
      } catch {
        // Expected to fail
      }

      expect(metrics.increment).not.toHaveBeenCalledWith('world_deployments_counter', expect.anything())
    })
  })

  describe('when a scene with multiple parcels is deployed over existing scenes', () => {
    let contentClient: ContentClient
    let identity: Identity
    let worldName: string
    let firstEntityId: string
    let secondEntityId: string
    let thirdEntityId: string
    let thirdFiles: Map<string, Uint8Array>

    beforeEach(async () => {
      const { config, fetch, worldCreator } = components
      const { namePermissionChecker, nameOwnership, snsClient } = stubComponents

      identity = await getIdentity()
      worldName = worldCreator.randomWorldName()

      contentClient = createContentClient({
        url: `http://${await config.requireString('HTTP_SERVER_HOST')}:${await config.requireNumber('HTTP_SERVER_PORT')}`,
        fetcher: fetch
      })

      namePermissionChecker.checkPermission.mockImplementation(
        async (ethAddress, name) => ethAddress === identity.authChain.authChain[0].payload && name === worldName
      )
      nameOwnership.findOwners.mockImplementation(async (worldNames) =>
        worldNames.length === 1 && worldNames[0] === worldName
          ? new Map([[worldName, identity.authChain.authChain[0].payload]])
          : new Map()
      )
      snsClient.publishMessage.mockResolvedValue({
        MessageId: 'mocked-message-id',
        SequenceNumber: 'mocked-sequence-number',
        $metadata: {}
      })

      // Deploy first scene at coordinates 0,0
      const firstEntityFiles = new Map<string, Uint8Array>()
      firstEntityFiles.set('first.txt', stringToUtf8Bytes(makeid(100)))

      const firstResult = await DeploymentBuilder.buildEntity({
        type: EntityType.SCENE as any,
        pointers: ['0,0'],
        files: firstEntityFiles,
        metadata: {
          main: 'first.txt',
          scene: {
            base: '0,0',
            parcels: ['0,0']
          },
          worldConfiguration: {
            name: worldName
          }
        }
      })

      firstEntityId = firstResult.entityId
      const firstAuthChain = Authenticator.signPayload(identity.authChain, firstEntityId)
      await contentClient.deploy({ files: firstResult.files, entityId: firstEntityId, authChain: firstAuthChain })

      // Deploy second scene at coordinates 1,1
      const secondEntityFiles = new Map<string, Uint8Array>()
      secondEntityFiles.set('second.txt', stringToUtf8Bytes(makeid(100)))

      const secondResult = await DeploymentBuilder.buildEntity({
        type: EntityType.SCENE as any,
        pointers: ['1,1'],
        files: secondEntityFiles,
        metadata: {
          main: 'second.txt',
          scene: {
            base: '1,1',
            parcels: ['1,1']
          },
          worldConfiguration: {
            name: worldName
          }
        }
      })

      secondEntityId = secondResult.entityId
      const secondAuthChain = Authenticator.signPayload(identity.authChain, secondEntityId)
      await contentClient.deploy({ files: secondResult.files, entityId: secondEntityId, authChain: secondAuthChain })

      // Prepare third scene that covers both 0,0 and 1,1
      const thirdEntityFiles = new Map<string, Uint8Array>()
      thirdEntityFiles.set('third.txt', stringToUtf8Bytes(makeid(200)))

      const thirdResult = await DeploymentBuilder.buildEntity({
        type: EntityType.SCENE as any,
        pointers: ['0,0', '1,1'],
        files: thirdEntityFiles,
        metadata: {
          main: 'third.txt',
          scene: {
            base: '0,0',
            parcels: ['0,0', '1,1']
          },
          worldConfiguration: {
            name: worldName
          }
        }
      })

      thirdEntityId = thirdResult.entityId
      thirdFiles = thirdResult.files
    })

    it('should replace both existing scenes with the new multi-parcel scene', async () => {
      const { worldsManager } = components
      const authChain = Authenticator.signPayload(identity.authChain, thirdEntityId)

      await contentClient.deploy({ files: thirdFiles, entityId: thirdEntityId, authChain })

      const metadata = await worldsManager.getMetadataForWorld(worldName)
      expect(metadata?.runtimeMetadata.entityIds).toHaveLength(1)
      expect(metadata?.runtimeMetadata.entityIds).toContain(thirdEntityId)
      expect(metadata?.runtimeMetadata.entityIds).not.toContain(firstEntityId)
      expect(metadata?.runtimeMetadata.entityIds).not.toContain(secondEntityId)
    })

    it('should list only the new scene in the scenes endpoint', async () => {
      const { localFetch } = components
      const authChain = Authenticator.signPayload(identity.authChain, thirdEntityId)

      await contentClient.deploy({ files: thirdFiles, entityId: thirdEntityId, authChain })

      const scenesResponse = await localFetch.fetch(`/world/${worldName}/scenes`)

      expect(scenesResponse.status).toBe(200)
      const scenesBody = await scenesResponse.json()
      expect(scenesBody.scenes).toHaveLength(1)
      expect(scenesBody.scenes[0]).toMatchObject({
        entityId: thirdEntityId,
        parcels: expect.arrayContaining(['0,0', '1,1'])
      })
      expect(scenesBody.total).toBe(1)
    })
  })

  describe('when the scene has parcel coordinates that are out of bounds', () => {
    let contentClient: ContentClient
    let identity: Identity
    let worldName: string
    let entityId: string
    let fileHash: string
    let files: Map<string, Uint8Array>

    beforeEach(async () => {
      const { config, fetch, worldCreator } = components
      const { namePermissionChecker, nameOwnership } = stubComponents

      identity = await getIdentity()
      worldName = worldCreator.randomWorldName()

      contentClient = createContentClient({
        url: `http://${await config.requireString('HTTP_SERVER_HOST')}:${await config.requireNumber('HTTP_SERVER_PORT')}`,
        fetcher: fetch
      })

      namePermissionChecker.checkPermission.mockImplementation(
        async (ethAddress, name) => ethAddress === identity.authChain.authChain[0].payload && name === worldName
      )
      nameOwnership.findOwners.mockImplementation(async (worldNames) =>
        worldNames.length === 1 && worldNames[0] === worldName
          ? new Map([[worldName, identity.authChain.authChain[0].payload]])
          : new Map()
      )

      const entityFiles = new Map<string, Uint8Array>()
      entityFiles.set('abc.txt', stringToUtf8Bytes(makeid(100)))
      fileHash = await hashV1(entityFiles.get('abc.txt')!)

      const result = await DeploymentBuilder.buildEntity({
        type: EntityType.SCENE as any,
        pointers: ['9999,9999'],
        files: entityFiles,
        metadata: {
          main: 'abc.txt',
          scene: {
            base: '9999,9999',
            parcels: ['9999,9999']
          },
          worldConfiguration: {
            name: worldName
          }
        }
      })

      entityId = result.entityId
      files = result.files
    })

    it('should reject the deployment with an out-of-bounds error', async () => {
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      await expect(() => contentClient.deploy({ files, entityId, authChain })).rejects.toThrow(
        'Coordinate X value 9999 is out of bounds. Must be between -150 and 150.'
      )
    })

    it('should not store any files in storage', async () => {
      const { storage } = components
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      try {
        await contentClient.deploy({ files, entityId, authChain })
      } catch {
        // Expected to fail
      }

      expect(await storage.exist(fileHash)).toBe(false)
      expect(await storage.exist(entityId)).toBe(false)
    })
  })

  describe('when the entity does not include a timestamp', () => {
    let contentClient: ContentClient
    let identity: Identity
    let worldName: string
    let entityId: string
    let files: Map<string, Uint8Array>

    beforeEach(async () => {
      const { config, fetch, worldCreator } = components
      const { namePermissionChecker, nameOwnership } = stubComponents

      identity = await getIdentity()
      worldName = worldCreator.randomWorldName()

      contentClient = createContentClient({
        url: `http://${await config.requireString('HTTP_SERVER_HOST')}:${await config.requireNumber('HTTP_SERVER_PORT')}`,
        fetcher: fetch
      })

      namePermissionChecker.checkPermission.mockImplementation(
        async (ethAddress, name) => ethAddress === identity.authChain.authChain[0].payload && name === worldName
      )
      nameOwnership.findOwners.mockImplementation(async (worldNames) =>
        worldNames.length === 1 && worldNames[0] === worldName
          ? new Map([[worldName, identity.authChain.authChain[0].payload]])
          : new Map()
      )

      // Hand-craft an entity file that omits `timestamp` (DeploymentBuilder always includes it).
      // Without it, the deployment TTL check would have nothing to validate against.
      const entity = {
        version: 'v3',
        type: EntityType.SCENE,
        pointers: ['0,0'],
        content: [],
        metadata: {
          main: 'abc.txt',
          scene: { base: '0,0', parcels: ['0,0'] },
          worldConfiguration: { name: worldName }
        }
      }
      const entityRaw = stringToUtf8Bytes(JSON.stringify(entity))
      entityId = await hashV1(entityRaw)
      files = new Map<string, Uint8Array>([[entityId, entityRaw]])
    })

    it('should reject the deployment because the entity has no timestamp', async () => {
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      await expect(() => contentClient.deploy({ files, entityId, authChain })).rejects.toThrow(/timestamp/)
    })

    it('should not store the entity in storage', async () => {
      const { storage } = components
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      try {
        await contentClient.deploy({ files, entityId, authChain })
      } catch {
        // Expected to fail
      }

      expect(await storage.exist(entityId)).toBe(false)
    })
  })

  describe('when the deployment timestamp is stale', () => {
    let contentClient: ContentClient
    let identity: Identity
    let worldName: string
    let entityId: string
    let files: Map<string, Uint8Array>

    beforeEach(async () => {
      const { config, fetch, worldCreator } = components
      const { namePermissionChecker, nameOwnership } = stubComponents

      identity = await getIdentity()
      worldName = worldCreator.randomWorldName()

      contentClient = createContentClient({
        url: `http://${await config.requireString('HTTP_SERVER_HOST')}:${await config.requireNumber('HTTP_SERVER_PORT')}`,
        fetcher: fetch
      })

      namePermissionChecker.checkPermission.mockImplementation(
        async (ethAddress, name) => ethAddress === identity.authChain.authChain[0].payload && name === worldName
      )
      nameOwnership.findOwners.mockImplementation(async (worldNames) =>
        worldNames.length === 1 && worldNames[0] === worldName
          ? new Map([[worldName, identity.authChain.authChain[0].payload]])
          : new Map()
      )

      const entityFiles = new Map<string, Uint8Array>()
      entityFiles.set('abc.txt', stringToUtf8Bytes(makeid(100)))

      // The entity carries a (signed) timestamp from a day ago, well beyond the deployment TTL.
      const result = await DeploymentBuilder.buildEntity({
        type: EntityType.SCENE as any,
        pointers: ['0,0'],
        files: entityFiles,
        timestamp: Date.now() - 24 * 60 * 60 * 1000,
        metadata: {
          main: 'abc.txt',
          scene: { base: '0,0', parcels: ['0,0'] },
          worldConfiguration: { name: worldName }
        }
      })

      entityId = result.entityId
      files = result.files
    })

    it('should reject the deployment with a TTL error', async () => {
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      await expect(() => contentClient.deploy({ files, entityId, authChain })).rejects.toThrow(
        /Deployment was created .* secs ago/
      )
    })

    it('should not store the entity in storage', async () => {
      const { storage } = components
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      try {
        await contentClient.deploy({ files, entityId, authChain })
      } catch {
        // Expected to fail
      }

      expect(await storage.exist(entityId)).toBe(false)
    })
  })

  describe('when the deployment timestamp is too far in the future', () => {
    let contentClient: ContentClient
    let identity: Identity
    let worldName: string
    let entityId: string
    let files: Map<string, Uint8Array>

    beforeEach(async () => {
      const { config, fetch, worldCreator } = components
      const { namePermissionChecker, nameOwnership } = stubComponents

      identity = await getIdentity()
      worldName = worldCreator.randomWorldName()

      contentClient = createContentClient({
        url: `http://${await config.requireString('HTTP_SERVER_HOST')}:${await config.requireNumber('HTTP_SERVER_PORT')}`,
        fetcher: fetch
      })

      namePermissionChecker.checkPermission.mockImplementation(
        async (ethAddress, name) => ethAddress === identity.authChain.authChain[0].payload && name === worldName
      )
      nameOwnership.findOwners.mockImplementation(async (worldNames) =>
        worldNames.length === 1 && worldNames[0] === worldName
          ? new Map([[worldName, identity.authChain.authChain[0].payload]])
          : new Map()
      )

      const entityFiles = new Map<string, Uint8Array>()
      entityFiles.set('abc.txt', stringToUtf8Bytes(makeid(100)))

      // The entity carries a signed timestamp more than 15 minutes in the future.
      const result = await DeploymentBuilder.buildEntity({
        type: EntityType.SCENE as any,
        pointers: ['0,0'],
        files: entityFiles,
        timestamp: Date.now() + 16 * 60 * 1000,
        metadata: {
          main: 'abc.txt',
          scene: { base: '0,0', parcels: ['0,0'] },
          worldConfiguration: { name: worldName }
        }
      })

      entityId = result.entityId
      files = result.files
    })

    it('should reject the deployment with a future timestamp error', async () => {
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      await expect(() => contentClient.deploy({ files, entityId, authChain })).rejects.toThrow(
        /Deployment was created .* secs in the future/
      )
    })

    it('should not store the entity in storage', async () => {
      const { storage } = components
      const authChain = Authenticator.signPayload(identity.authChain, entityId)

      try {
        await contentClient.deploy({ files, entityId, authChain })
      } catch {
        // Expected to fail
      }

      expect(await storage.exist(entityId)).toBe(false)
    })
  })
})
