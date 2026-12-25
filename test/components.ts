// This file is the "test-environment" analogous for src/components.ts
// Here we define the test components to be used in the testing environment

import { createRunner } from '@dcl/test-helpers'

import { main } from '../src/service'
import { TestComponents } from './types'
import { initComponents as originalInitComponents } from '../src/components'
import { createMockNameSubGraph } from './mocks/name-subgraph-mock'
import { createMockNamePermissionChecker } from './mocks/dcl-name-checker-mock'
import { createMockLimitsManagerComponent } from './mocks/limits-manager-mock'
import { createMockStatusComponent } from './mocks/status-mock'
import { createInMemoryStorage } from '@dcl/catalyst-storage'
import { createMockCommsAdapterComponent } from './mocks/comms-adapter-mock'
import { createWorldsIndexerComponent } from '../src/adapters/worlds-indexer'
import { IFetchComponent } from '@dcl/core-commons'

import { createValidator } from '../src/logic/validations'
import { createInFlightUploadBudget } from '../src/adapters/in-flight-upload-budget'
import { createPendingScenesRepository } from '../src/adapters/pending-scenes-repository'
import { createPartialUploadAdmission } from '../src/logic/partial-upload-admission'
import { createContentGcComponent } from '../src/logic/content-gc'
import { createSceneDeploymentsComponent } from '../src/logic/scene-deployments'
import { createTestMetricsComponent } from '@dcl/metrics'
import { metricDeclarations } from '../src/metrics'
import { createEntityDeployer } from '../src/adapters/entity-deployer'
import { createMockNameDenyListChecker } from './mocks/name-deny-list-checker-mock'
import { createWorldCreator } from './mocks/world-creator'
import { createWorldsManagerComponent } from '../src/adapters/worlds-manager'
import { createWorldSettingsPolicyComponent } from '../src/logic/world-settings-policy'
import { createCoordinatesComponent } from '../src/logic/coordinates'
import { createThumbnailsComponent } from '../src/logic/thumbnails'
import { createPermissionsManagerComponent } from '../src/adapters/permissions-manager'
import { createPermissionsComponent } from '../src/logic/permissions'
import { createAccessComponent } from '../src/logic/access'
import { createSearchComponent } from '../src/adapters/search'
import { createSettingsComponent } from '../src/logic/settings'
import { createWorldsComponent } from '../src/logic/worlds'
import { createCommsComponent } from '../src/logic/comms'
import { createMockedNameOwnership } from './mocks/name-ownership-mock'
import { createMockUpdateOwnerJob } from './mocks/update-owner-job-mock'
import { createSnsClientMock } from './mocks/sns-client-mock'
import { createDotEnvConfigComponent } from '@well-known-components/env-config-provider'
import { createMockNatsComponent } from './mocks/nats-mock'
import { createMockPeersRegistry } from './mocks/peers-registry-mock'
import { IPublisherComponent } from '@dcl/sns-component'
import { createAuthenticatedLocalFetchComponent } from './components/local-auth-fetch'
import { createMockSocialService } from './mocks/social-service-mock'
import { createAccessChangeHandler } from '../src/logic/access-change-handler'
import { createAccessCheckerComponent } from '../src/logic/access-checker'
import { createParticipantKicker } from '../src/logic/participant-kicker'
import { createMockQueueConsumer } from './mocks/queue-consumer-mock'
import { createRedisMock } from './mocks/redis-mock'
import { createRateLimiterComponent } from '../src/logic/rate-limiter'
import { createMockDenyList } from './mocks/denylist-mock'
import { createMockBans } from './mocks/bans-mock'
import { createMockWalletStatsComponent } from './mocks/wallet-stats-mock'
import { createMockBlockingComponent } from './mocks/blocking-mock'
import { createMockWhitelistComponent } from './mocks/whitelist-mock'

/**
 * The npm `form-data` package (used by dcl-catalyst-client to build deploy bodies) exposes its
 * serialized bytes via `getBuffer()` and its multipart `Content-Type` (including the boundary) via
 * `getHeaders()`. It is not a native `BodyInit`, so it needs converting before being handed to the
 * native `fetch`.
 */
type NodeFormDataBody = { getBuffer(): Buffer; getHeaders(): Record<string, string> }

function isNodeFormDataBody(body: unknown): body is NodeFormDataBody {
  return (
    typeof body === 'object' &&
    body !== null &&
    typeof (body as NodeFormDataBody).getBuffer === 'function' &&
    typeof (body as NodeFormDataBody).getHeaders === 'function'
  )
}

/**
 * Behaves like Jest "describe" function, used to describe a test for a
 * use case; it creates a whole new program and components to run an
 * isolated test.
 *
 * State is persistent within the steps of the test.
 */
export const test = createRunner<TestComponents>({
  // Cast main since TestComponents extends AppComponents but TypeScript's
  // contravariance rules for function parameters require an explicit cast
  main: main as unknown as (program: {
    components: TestComponents
    startComponents: () => Promise<void>
  }) => Promise<void>,
  initComponents
})

async function initComponents(): Promise<TestComponents> {
  process.env.COMMS_GATEKEEPER_AUTH_TOKEN ??= 'test-gatekeeper-token'
  const components = await originalInitComponents()

  const { logs, database, uploadLimits } = components
  const config = await createDotEnvConfigComponent(
    { path: ['.env.default', '.env'] },
    {
      AWS_SNS_ARN: 'some-arn',
      BUILDER_URL: 'https://builder.example.com'
    }
  )

  const metrics = createTestMetricsComponent(metricDeclarations)
  // Reports its state to the test metrics the integration tests read.
  const inFlightUploadBudget = await createInFlightUploadBudget({ metrics, uploadLimits })

  const storage = createInMemoryStorage()

  const nameDenyListChecker = createMockNameDenyListChecker()

  const namePermissionChecker = createMockNamePermissionChecker()

  const fetch: IFetchComponent = {
    async fetch(url, init) {
      // dcl-catalyst-client (used by the integration deploy tests) builds request bodies with the
      // npm `form-data` package, which isn't a native `BodyInit`. Passed as-is, undici serializes it
      // to `text/plain` and the server's multipart parser rejects it. Materialize it to a Buffer and
      // set its multipart `Content-Type` (with boundary) so it goes out as a proper upload.
      const body = init?.body
      let requestInit = init
      if (isNodeFormDataBody(body)) {
        requestInit = {
          ...init,
          // `Buffer` (ArrayBufferLike-backed) isn't a native `BodyInit`; copy into a plain
          // `Uint8Array<ArrayBuffer>`, which undici accepts.
          body: new Uint8Array(body.getBuffer()),
          headers: { ...body.getHeaders(), ...(init?.headers as Record<string, string> | undefined) }
        }
      }

      const response = await globalThis.fetch(url, requestInit)
      if (response.ok) {
        // response.status >= 200 && response.status < 300
        return response
      }

      throw new Error(await response.text())
    }
  }

  const limitsManager = createMockLimitsManagerComponent()

  const commsAdapter = createMockCommsAdapterComponent()

  const nameOwnership = createMockedNameOwnership()

  const coordinates = createCoordinatesComponent()

  const search = await createSearchComponent({ database, logs })

  const settingsPolicy = createWorldSettingsPolicyComponent()

  const thumbnails = await createThumbnailsComponent({ logs, storage })

  const pendingScenesRepository = await createPendingScenesRepository({ database })

  const worldsManager = await createWorldsManagerComponent({
    config,
    settingsPolicy,
    coordinates,
    logs,
    database,
    nameDenyListChecker,
    pendingScenesRepository,
    search,
    storage,
    thumbnails
  })

  const worldsIndexer = await createWorldsIndexerComponent({ worldsManager })

  const permissionsManager = await createPermissionsManagerComponent({
    coordinates,
    database,
    nameOwnership
  })

  const snsClient: IPublisherComponent = createSnsClientMock()

  const permissions = await createPermissionsComponent({
    config,
    coordinates,
    permissionsManager,
    snsClient,
    worldsManager
  })
  const socialService = createMockSocialService()
  const peersRegistry = createMockPeersRegistry()
  const participantKicker = await createParticipantKicker({ peersRegistry, commsAdapter, logs, config })
  const accessChecker = await createAccessCheckerComponent({ worldsManager, socialService })
  const accessChangeHandler = createAccessChangeHandler({
    peersRegistry,
    participantKicker,
    logs,
    accessChecker,
    permissionsManager
  })
  const access = await createAccessComponent({
    config,
    socialService,
    worldsManager,
    accessChangeHandler,
    accessChecker,
    snsClient
  })

  const walletStats = createMockWalletStatsComponent()

  const whitelist = createMockWhitelistComponent()

  const blocking = createMockBlockingComponent()

  const entityDeployer = createEntityDeployer({
    blocking,
    config,
    deploymentProcessing: components.deploymentProcessing,
    logs,
    nameOwnership,
    metrics,
    storage,
    snsClient,
    worldsManager
  })

  const validator = createValidator({
    config,
    coordinates,
    deploymentProcessing: components.deploymentProcessing,
    limitsManager,
    nameDenyListChecker,
    namePermissionChecker,
    permissions,
    storage,
    worldsManager
  })

  const partialUploadAdmission = await createPartialUploadAdmission({
    database,
    metrics,
    pendingScenesRepository,
    uploadLimits
  })
  const contentGc = await createContentGcComponent({
    logs,
    metrics,
    storage,
    contentLocks: components.contentLocks,
    partialUploadAdmission,
    pendingScenesRepository,
    uploadLimits
  })

  const sceneDeployments = await createSceneDeploymentsComponent({
    coordinates,
    entityDeployer,
    limitsManager,
    logs,
    partialUploadAdmission,
    pendingScenesRepository,
    deploymentProcessing: components.deploymentProcessing,
    metrics,
    storage,
    uploadLimits,
    validator,
    worldsManager
  })

  const status = createMockStatusComponent()

  const updateOwnerJob = await createMockUpdateOwnerJob({})

  const worldCreator = createWorldCreator({ storage, worldsManager })

  const settings = await createSettingsComponent({
    config,
    coordinates,
    namePermissionChecker,
    permissions,
    storage,
    snsClient,
    worldsManager
  })

  const worlds = createWorldsComponent({ blocking, coordinates, logs, nameDenyListChecker, worldsManager, snsClient })

  const evictionJob = { start: jest.fn(), stop: jest.fn() }
  const partialUploadCleanupJob = { start: jest.fn(), stop: jest.fn() }

  const redis = createRedisMock()
  const rateLimiter = await createRateLimiterComponent({ config, logs, redis })

  const denyList = createMockDenyList()
  const bans = createMockBans()

  const comms = await createCommsComponent({
    namePermissionChecker,
    access,
    worlds,
    commsAdapter,
    config,
    denyList,
    bans
  })

  const queueConsumer = createMockQueueConsumer()

  return {
    ...components,
    access,
    bans,
    blocking,
    comms,
    config,
    commsAdapter,
    contentGc,
    settingsPolicy,
    coordinates,
    deploymentProcessing: components.deploymentProcessing,
    denyList,
    entityDeployer,
    evictionJob,
    partialUploadCleanupJob,
    fetch,
    inFlightUploadBudget,
    limitsManager,
    localFetch: await createAuthenticatedLocalFetchComponent(config),
    marketplaceSubGraph: createMockNameSubGraph(),
    metrics,
    permissions,
    nameOwnership,
    namePermissionChecker,
    nats: createMockNatsComponent(),
    permissionsManager,
    peersRegistry,
    sceneDeployments,
    partialUploadAdmission,
    pendingScenesRepository,
    queueConsumer,
    rateLimiter,
    redis,
    search,
    settings,
    snsClient,
    socialService,
    status,
    storage,
    thumbnails,
    updateOwnerJob,
    validator,
    walletStats,
    whitelist,
    worldCreator,
    worlds,
    worldsIndexer,
    worldsManager
  }
}
