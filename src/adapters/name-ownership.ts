import { AppComponents, INameOwnership } from '../types'
import { EthAddress } from '@dcl/schemas'
import {
  bytesToHex,
  coder,
  ContractFactory,
  HTTPProvider,
  RequestManager,
  RPCSendableMessage,
  toBatchPayload,
  toData
} from 'eth-connect'
import { l1Contracts, L1Network, registrarAbi } from '@dcl/catalyst-contracts'
import namehash from '@ensdomains/eth-ens-namehash'
import { keccak_256 as keccak256 } from '@noble/hashes/sha3'
import { LRUCache } from 'lru-cache'
import { ISubgraphComponent } from '@dcl/thegraph-component'

type NamesResponse = {
  nfts: { name: string; owner: { id: string } }[]
}

async function createDclNameOwnership(
  components: Pick<AppComponents, 'config' | 'ethereumProvider' | 'logs' | 'marketplaceSubGraph'>
) {
  const nameValidatorStrategy = await components.config.requireString('NAME_VALIDATOR')
  switch (nameValidatorStrategy) {
    case 'DCL_NAME_CHECKER':
      return createMarketplaceSubgraphDclNameOwnership(components)
    case 'ON_CHAIN_DCL_NAME_CHECKER':
      return await createOnChainDclNameOwnership(components)

    // Add more name validator strategies as needed here
  }
  throw Error(`Invalid nameValidatorStrategy selected: ${nameValidatorStrategy}`)
}

class UnconfirmedEnsExpiryError extends Error {}

// An unresolved name must never become an explicit "no owner" or discard other confirmed names.
async function preserveConfirmedNames(
  lookup: Promise<ReadonlyMap<string, EthAddress | undefined>>,
  confirmed: ReadonlyMap<string, EthAddress | undefined> | Promise<ReadonlyMap<string, EthAddress | undefined>>
): Promise<ReadonlyMap<string, EthAddress | undefined>> {
  try {
    return await lookup
  } catch (error) {
    if (!(error instanceof UnconfirmedEnsExpiryError) || !(await confirmed).size) throw error
    return new Map()
  }
}

export async function createNameOwnership(
  components: Pick<AppComponents, 'config' | 'ethereumProvider' | 'logs' | 'marketplaceSubGraph'>
): Promise<INameOwnership> {
  const logger = components.logs.getLogger('name-ownership')
  logger.info('Using NameOwnership')

  const ensNameOwnership = await createEnsNameOwnership(components)
  const dclNameOwnership = await createDclNameOwnership(components)

  async function findOwners(worldNames: string[]): Promise<ReadonlyMap<string, EthAddress | undefined>> {
    const dcl = dclNameOwnership.findOwners(worldNames.filter((worldName) => worldName.endsWith('.dcl.eth')))
    const ens = ensNameOwnership.findOwners(
      worldNames.filter((worldName) => worldName.endsWith('.eth') && !worldName.endsWith('.dcl.eth'))
    )
    const [dclNameOwners, ensNameOwners] = await Promise.all([dcl, preserveConfirmedNames(ens, dcl)])

    const result = new LowerCaseKeysMap()
    for (const [worldName, owner] of dclNameOwners.entries()) {
      result.set(worldName, owner)
    }
    for (const [worldName, owner] of ensNameOwners.entries()) {
      result.set(worldName, owner)
    }

    logger.info(`Fetched owner of worlds: ${[...result.entries()].join(', ')}`)
    return result
  }

  return createCachingNameOwnership({ findOwners })
}

export async function createDummyNameOwnership(): Promise<INameOwnership> {
  async function findOwners(worldNames: string[]): Promise<Map<string, EthAddress | undefined>> {
    return new Map(worldNames.map((worldName) => [worldName, undefined]))
  }
  return {
    findOwners
  }
}

/**
 * No-op subgraph used only when name ownership validation is explicitly
 * disabled for a development/test instance. Keeping this component local
 * prevents startup and background jobs from accidentally reaching a
 * production Marketplace subgraph.
 */
export function createDummyNameSubgraph(): ISubgraphComponent {
  return {
    query<T>(): Promise<T> {
      return Promise.resolve({} as T)
    }
  }
}

// Solidity Error(string) from DCLRegistrar. Providers use different messages for the same revert.
const unregisteredSubdomain = 'The subdomain is not registered'
const unregisteredData = '0x08c379a0' + coder.encodeParams(['string'], [unregisteredSubdomain])

type OwnerRpcError = { message?: string; code?: number; data?: unknown }
type Registrar = 'ens' | 'wrapper' | 'dcl'

function revertKind(error: OwnerRpcError): 'unregistered-dcl' | 'reasonless' | undefined {
  const data = typeof error.data === 'string' ? error.data.toLowerCase() : error.data
  if (data !== undefined && data !== null && data !== '0x' && data !== '') {
    return data === unregisteredData ? 'unregistered-dcl' : undefined
  }

  const message = error.message?.trim() ?? ''
  const revert =
    /^(?:execution reverted|vm execution error: revert|vm exception while processing transaction: revert)(?:[: ]+(.+))?$/i.exec(
      message
    )
  if (revert?.[1] === unregisteredSubdomain) return 'unregistered-dcl'
  if (revert) return revert[1] ? undefined : 'reasonless'
  if ((error.code === 3 && data === '0x') || /^reverted without a reason string$/i.test(message)) return 'reasonless'
  return undefined
}

function ownerResult(response: { result?: string; error?: OwnerRpcError }, registrar: Registrar): string | undefined {
  if (response.error) {
    const kind = revertKind(response.error)
    // NameWrapper signals absence with a zero address, never with an error.
    if (registrar === 'dcl' && kind === 'unregistered-dcl') return undefined
    throw new Error(`Owner lookup RPC error ${response.error.code}: ${response.error.message}`)
  }
  if (!response.result || !/^0x0{24}[0-9a-f]{40}$/i.test(response.result)) {
    throw new Error('Malformed owner lookup RPC result')
  }
  return /^0x0{64}$/.test(response.result) ? undefined : response.result
}

const ZERO_WORD = '0x' + '0'.repeat(64)
const TRUE_WORD = '0x' + '1'.padStart(64, '0')

async function confirmDclAvailability(
  provider: HTTPProvider,
  registrar: { available: { toRPCMessage(label: string): Promise<RPCSendableMessage> } },
  labels: string[]
): Promise<void> {
  if (!labels.length) return
  const checks = await Promise.all(labels.map((label) => registrar.available.toRPCMessage(label)))
  const replies = await sendBatchWithRetry(provider, checks)
  for (const reply of replies) {
    if (reply.error || reply.result !== TRUE_WORD) {
      throw new Error(`Owner lookup RPC error: DCL registrar could not confirm name availability`)
    }
  }
}

export async function createEnsNameOwnership(
  components: Pick<AppComponents, 'config' | 'logs' | 'ethereumProvider'>
): Promise<INameOwnership> {
  const logger = components.logs.getLogger('ens-name-ownership')
  logger.info('Using ENS NameOwnership')

  const allowEnsDomains = (await components.config.getString('ALLOW_ENS_DOMAINS')) === 'true'
  if (!allowEnsDomains) {
    return await createDummyNameOwnership()
  }

  const ethNetwork = (await components.config.requireString('ETH_NETWORK')) as L1Network
  const contracts = l1Contracts[ethNetwork]
  if (!contracts) {
    throw new Error(`Invalid ETH_NETWORK: ${ethNetwork}`)
  }

  const requestManager = new RequestManager(components.ethereumProvider)
  const baseRegistrarImplementationFactory = new ContractFactory(requestManager, baseRegistrarImplementationAbi)
  const baseRegistrarImplementation = (await baseRegistrarImplementationFactory.at(
    ensContracts[ethNetwork].baseRegistrarImplementation
  )) as any

  const nameWrapperImplementationFactory = new ContractFactory(requestManager, nameWrapperAbi)
  const nameWrapper = (await nameWrapperImplementationFactory.at(ensContracts[ethNetwork].nameWrapper)) as any

  function getLabelHash(input: string) {
    return '0x' + bytesToHex(keccak256(input))
  }

  // ownerOf stops working at expiry, whereas available stays false throughout the grace period.
  // Pin expiry reads to the block whose timestamp we compare them with.
  async function expiredLabels(labels: string[]): Promise<Set<string>> {
    const [block] = await sendBatchWithRetry(components.ethereumProvider, [
      { method: 'eth_getBlockByNumber', params: ['latest', false] }
    ])
    const { number, timestamp } = block.result ?? {}
    const quantity = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i
    if (
      block.error ||
      typeof number !== 'string' ||
      !quantity.test(number) ||
      typeof timestamp !== 'string' ||
      !quantity.test(timestamp)
    ) {
      throw new Error('Invalid ENS reference block')
    }
    const checks = await Promise.all(
      labels.map(async (label) => {
        const call = await baseRegistrarImplementation.nameExpires.toRPCMessage(label)
        return { method: call.method, params: [call.params[0], number] }
      })
    )
    const replies = await sendBatchWithRetry(components.ethereumProvider, checks)
    const expired = new Set<string>()
    for (const [index, reply] of replies.entries()) {
      if (
        !reply.error &&
        typeof reply.result === 'string' &&
        /^0x[0-9a-f]{64}$/i.test(reply.result) &&
        BigInt(reply.result) <= BigInt(timestamp)
      ) {
        expired.add(labels[index])
      }
    }
    return expired
  }

  async function getOwnerOf(contract: { ownerOf: any }, names: string[]): Promise<Map<string, EthAddress | undefined>> {
    const batch: RPCSendableMessage[] = await Promise.all(names.map((name) => contract.ownerOf.toRPCMessage(name)))
    const result = await sendBatchWithRetry(components.ethereumProvider, batch)
    const ambiguous: string[] = []
    const owners = new Map<string, EthAddress | undefined>()
    for (const [index, response] of result.entries()) {
      const wrapped = contract === nameWrapper
      const reasonless = response.error && revertKind(response.error) === 'reasonless'
      if (!wrapped && (reasonless || (!response.error && response.result === ZERO_WORD))) {
        ambiguous.push(names[index])
        continue
      }
      const word = ownerResult(response, wrapped ? 'wrapper' : 'ens')
      owners.set(names[index], word ? contract.ownerOf.unpackOutput(toData(word))?.toLowerCase() : undefined)
    }
    if (ambiguous.length) {
      try {
        for (const label of await expiredLabels(ambiguous)) owners.set(label, undefined)
      } catch (error) {
        if (!owners.size) throw error
        logger.warn('ENS expiry lookup failed for part of a batch', { count: ambiguous.length })
      }
    }
    return owners
  }

  async function findOwners(worldNames: string[]): Promise<ReadonlyMap<string, EthAddress | undefined>> {
    const result = new LowerCaseKeysMap()
    const normalizedNames = worldNames.map((ensName) => namehash.normalize(ensName))

    const { twoLevelNames, otherNames } = normalizedNames.reduce(
      (acc, world) => {
        if (world.split('.').length === 2) {
          acc.twoLevelNames.push(world)
        } else {
          acc.otherNames.push(world)
        }
        return acc
      },
      { twoLevelNames: [] as string[], otherNames: [] as string[] }
    )

    // 2-level domains are direct registrations
    const labelNames = twoLevelNames.map((world) => world.split('.')[0]).map((labels) => getLabelHash(labels))
    if (labelNames.length > 0) {
      const fetched = await getOwnerOf(baseRegistrarImplementation, labelNames)
      for (const [i, label] of labelNames.entries()) {
        if (!fetched.has(label)) continue
        const owner = fetched.get(label)
        if (!owner || owner !== ensContracts[ethNetwork].nameWrapper.toLowerCase()) {
          // The owner is not the NameWrapper contract, so return the owner
          result.set(twoLevelNames[i], owner)
        } else {
          // Get the owner from the NameWrapper contract
          otherNames.push(twoLevelNames[i])
        }
      }
    }

    const namehashes = otherNames.map((world) => namehash.hash(world))
    if (namehashes.length > 0) {
      const fetched = await getOwnerOf(nameWrapper, namehashes)
      for (const [i, hash] of namehashes.entries()) {
        result.set(otherNames[i], fetched.get(hash))
      }
    }

    // Hash normalized names, but return the keys used by callers and the ownership cache.
    const requested = new LowerCaseKeysMap()
    // An absent key is unresolved. An explicit undefined is a confirmed absence of ownership.
    worldNames.forEach((name, index) => {
      const normalized = normalizedNames[index]
      if (result.has(normalized)) requested.set(name, result.get(normalized))
    })
    if (worldNames.length && !requested.size)
      throw new UnconfirmedEnsExpiryError('ENS registrar could not confirm expiry')
    if (normalizedNames.some((name) => !result.has(name))) {
      logger.warn('Skipping unconfirmed ENS names in ownership batch')
    }
    return requested
  }

  return {
    findOwners
  }
}

export async function createMarketplaceSubgraphDclNameOwnership(
  components: Pick<AppComponents, 'logs' | 'marketplaceSubGraph'>
): Promise<INameOwnership> {
  const logger = components.logs.getLogger('marketplace-subgraph-dcl-name-ownership')
  logger.info('Using Marketplace Subgraph NameOwnership')

  // Valid DCL name labels are alphanumeric. Restricting to this charset both matches the
  // registrar and prevents the label (interpolated into the GraphQL query below as an alias
  // and string literals) from injecting GraphQL syntax.
  const DCL_NAME_LABEL_REGEX = /^[a-zA-Z0-9]+$/

  function getQueryFragment(worldName: string) {
    // We need to add a 'P' prefix because the graph needs the fragment name to start with a letter and
    // names can start with digits
    return `
      P${worldName}: nfts(
        where: {name_starts_with_nocase: "${worldName.toLowerCase()}", name_ends_with_nocase: "${worldName.toLowerCase()}", category: ens}
        orderBy: name
        first: 1000
      ) {
        name
        owner {
          id
        }
      }
    `
  }

  async function findOwners(worldNames: string[]): Promise<ReadonlyMap<string, EthAddress | undefined>> {
    const result = new LowerCaseKeysMap()
    /*
    DCL owners are case-sensitive, so when searching by dcl name in TheGraph we
    need to do a case-insensitive search because the worldName provided as fetch key
    may not be in the exact same case of the registered name. There are several methods
    suffixed _nocase, but not one for equality, so this is a bit hackish, but it works.
     */
    // Only query well-formed labels; anything else cannot own a name and is excluded so it
    // can never be interpolated into the query (it resolves to "no owner").
    const validNames = worldNames.filter((name) => DCL_NAME_LABEL_REGEX.test(name.replace('.dcl.eth', '')))

    if (validNames.length > 0) {
      const query = `{${validNames.map((name) => getQueryFragment(name.replace('.dcl.eth', ''))).join('\n')}}`
      const response = await components.marketplaceSubGraph.query<NamesResponse>(query)

      const page = Object.entries(response).map(([dclNameWithPrefix, nfts]) => {
        return {
          dclName: dclNameWithPrefix.substring(1),
          owner:
            nfts
              .filter((nft) => `${nft.name.toLowerCase()}` === dclNameWithPrefix.substring(1).toLowerCase())
              .map((nameObj: { owner: { id: string } }) => nameObj.owner.id)[0] || undefined
        }
      })

      for (const record of page) {
        result.set(`${record.dclName}.dcl.eth`, record.owner)
      }
    }

    return result
  }

  return {
    findOwners
  }
}

export async function createOnChainDclNameOwnership(
  components: Pick<AppComponents, 'config' | 'logs' | 'ethereumProvider'>
): Promise<INameOwnership> {
  const logger = components.logs.getLogger('on-chain-dcl-name-ownership')
  logger.info('Using OnChain DCL NameOwnership')

  const ethNetwork = (await components.config.requireString('ETH_NETWORK')) as L1Network
  const contracts = l1Contracts[ethNetwork]
  if (!contracts) {
    throw new Error(`Invalid ETH_NETWORK: ${ethNetwork}`)
  }
  const requestManager = new RequestManager(components.ethereumProvider)
  const registrarAddress = l1Contracts[ethNetwork].registrar
  const factory = new ContractFactory(requestManager, registrarAbi)
  const registrarContract = (await factory.at(registrarAddress)) as any

  async function getOwnerOf(names: string[]): Promise<(EthAddress | undefined)[]> {
    const batch: RPCSendableMessage[] = await Promise.all(
      names.map((name) => registrarContract.getOwnerOf.toRPCMessage(name))
    )

    const result = await sendBatchWithRetry(components.ethereumProvider, batch)
    const ambiguous: string[] = []
    const owners = result.map((response: { error?: OwnerRpcError; result?: string }, index: number) => {
      if (response.error && revertKind(response.error) === 'reasonless') {
        ambiguous.push(names[index])
        return undefined
      }
      const word = ownerResult(response, 'dcl')
      return word ? registrarContract.getOwnerOf.unpackOutput(toData(word))?.toLowerCase() : undefined
    })

    await confirmDclAvailability(components.ethereumProvider, registrarContract, ambiguous)
    return owners
  }

  async function findOwners(worldNames: string[]): Promise<ReadonlyMap<string, EthAddress | undefined>> {
    const result = new LowerCaseKeysMap()
    const fetched = await getOwnerOf(worldNames.map((worldName) => worldName.replace('.dcl.eth', '')))
    worldNames.forEach((worldName, i) => {
      const ownerOf = fetched[i]
      result.set(worldName, ownerOf)
    })

    return result
  }

  return {
    findOwners
  }
}

export async function createCachingNameOwnership(nameOwnership: INameOwnership): Promise<INameOwnership> {
  // Only active loads need a generation. A superseded load can return to its caller
  // but must never replace (or undo invalidation of) a newer lookup.
  const latestLoad = new Map<string, symbol>()
  const cache = new LRUCache<string, EthAddress>({
    max: 100,
    ttl: 60 * 1000 // cache for 1 minute
  })

  async function findOwners(
    worldNames: string[],
    options?: { skipCache?: boolean }
  ): Promise<ReadonlyMap<string, EthAddress | undefined>> {
    const result = new LowerCaseKeysMap()
    const needToFetch: string[] = []
    for (const worldName of worldNames) {
      const normalized = worldName.toLowerCase()
      if (options?.skipCache) cache.delete(normalized)
      if (cache.has(normalized)) {
        result.set(normalized, cache.get(normalized))
      } else {
        needToFetch.push(normalized)
      }
    }
    if (needToFetch.length > 0) {
      const generation = Symbol()
      for (const name of needToFetch) latestLoad.set(name, generation)
      try {
        const fetched = await preserveConfirmedNames(nameOwnership.findOwners(needToFetch), result)
        for (const [worldName, owner] of fetched.entries()) {
          const key = worldName.toLowerCase()
          result.set(key, owner)
          if (latestLoad.get(key) === generation) cache.set(key, owner)
        }
      } finally {
        for (const name of needToFetch) {
          if (latestLoad.get(name) === generation) latestLoad.delete(name)
        }
      }
    }
    return result
  }

  return {
    findOwners
  }
}

function sendBatch(provider: HTTPProvider, batch: RPCSendableMessage[]) {
  const payload = toBatchPayload(batch)
  return new Promise<any>((resolve, reject) => {
    provider.sendAsync(payload as any, (err: any, result: any) => {
      if (err) {
        reject(err)
        return
      }

      // Never attribute a partial or reordered batch to names by position.
      const requests = payload as any[]
      if (!Array.isArray(result) || result.length !== requests.length) {
        reject(new Error('Incomplete owner lookup RPC batch'))
        return
      }
      if (result.some((entry: any) => entry?.id === undefined || entry.id === null)) {
        reject(new Error('Owner lookup RPC provider omitted a response id. Check RPC_URL batch support.'))
        return
      }
      const responsesById = new Map(result.map((entry: any) => [entry.id, entry]))
      const aligned = requests.map((request) => responsesById.get(request.id))
      if (aligned.some((entry) => !entry)) {
        reject(new Error('Missing owner lookup RPC response'))
        return
      }
      resolve(aligned)
    })
  })
}

// Helper function to split arrays into chunks
function chunkArray<T>(array: T[], chunkSize: number): T[][] {
  const chunks: T[][] = []
  for (let i = 0; i < array.length; i += chunkSize) {
    chunks.push(array.slice(i, i + chunkSize))
  }
  return chunks
}

// Transient RPC failures worth retrying: HTTP 400s (Alchemy occasionally returns
// these for otherwise-valid batches) and network-level errors where the upstream
// dropped or never completed the connection — most notably a socket closed
// mid-body, plus resets/timeouts/DNS blips. Native `fetch` (undici) wraps the
// underlying socket failure as `TypeError: terminated` and stashes the real
// error in `error.cause` (e.g. code `UND_ERR_SOCKET`, message "other side
// closed"), so we walk the cause chain and match codes and messages from both
// the legacy node-fetch shape and undici.
function isRetriableRpcError(error: any): boolean {
  const retriableCodes = [
    'ERR_STREAM_PREMATURE_CLOSE',
    'ECONNRESET',
    'ECONNREFUSED',
    'EPIPE',
    'ETIMEDOUT',
    'EAI_AGAIN',
    'ENOTFOUND',
    'UND_ERR_SOCKET',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT'
  ]
  const retriableMessages = [
    '400',
    'Premature close',
    'socket hang up',
    'network timeout',
    'ECONNRESET',
    'terminated',
    'fetch failed',
    'other side closed'
  ]

  // Walk the `cause` chain so a wrapping `TypeError: terminated` (undici) does
  // not hide a retriable underlying socket error.
  const seen = new Set<any>()
  let current: any = error
  while (current && !seen.has(current)) {
    seen.add(current)
    if (current.code && retriableCodes.includes(current.code)) {
      return true
    }
    const message: string = current.message || ''
    if (retriableMessages.some((m) => message.includes(m))) {
      return true
    }
    current = current.cause
  }
  return false
}

async function sendBatchWithRetry(provider: HTTPProvider, batch: RPCSendableMessage[], maxRetries = 3): Promise<any> {
  // Split large batches into smaller chunks (Alchemy limit is typically 100)
  const BATCH_SIZE_LIMIT = 50 // Conservative limit
  const chunks = chunkArray(batch, BATCH_SIZE_LIMIT)

  if (chunks.length > 1) {
    console.log(`Splitting batch of ${batch.length} requests into ${chunks.length} chunks`)
  }

  const results: any[] = []

  for (const chunk of chunks) {
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        const result = await sendBatch(provider, chunk)
        results.push(...(Array.isArray(result) ? result : [result]))
        break // Success, move to next chunk
      } catch (error: any) {
        const isLastAttempt = attempt === maxRetries - 1

        // Retry transient failures (HTTP 400s, premature close, resets/timeouts) with backoff
        if (isRetriableRpcError(error) && !isLastAttempt) {
          const delay = Math.pow(2, attempt) * 1000 // Exponential backoff: 1s, 2s, 4s
          console.warn(
            `RPC request failed (${error.code || error.message}), retrying in ${delay}ms (attempt ${attempt + 1}/${maxRetries})`
          )
          await new Promise((resolve) => setTimeout(resolve, delay))
          continue
        }

        // For non-retriable errors or last attempt, throw the error
        throw error
      }
    }
  }

  return results
}

// baseRegistrarImplementation has the same address in all networks:
// https://github.com/ensdomains/ens-subgraph/blob/master/networks.json#L60
const ensContracts: Record<L1Network, { baseRegistrarImplementation: string; nameWrapper: string }> = {
  mainnet: {
    baseRegistrarImplementation: '0x57f1887a8BF19b14fC0dF6Fd9B2acc9Af147eA85',
    nameWrapper: '0xD4416b13d2b3a9aBae7AcD5D6C2BbDBE25686401'
  },
  sepolia: {
    baseRegistrarImplementation: '0x57f1887a8BF19b14fC0dF6Fd9B2acc9Af147eA85',
    nameWrapper: '0x0635513f179D50A207757E05759CbD106d7dFcE8'
  },
  goerli: {
    baseRegistrarImplementation: '',
    nameWrapper: ''
  }
}

const baseRegistrarImplementationAbi = [
  {
    constant: true,
    inputs: [{ internalType: 'uint256', name: 'id', type: 'uint256' }],
    name: 'nameExpires',
    outputs: [{ internalType: 'uint256', name: '', type: 'uint256' }],
    payable: false,
    stateMutability: 'view',
    type: 'function'
  },
  {
    constant: true,
    inputs: [{ internalType: 'uint256', name: 'tokenId', type: 'uint256' }],
    name: 'ownerOf',
    outputs: [{ internalType: 'address', name: '', type: 'address' }],
    payable: false,
    stateMutability: 'view',
    type: 'function'
  }
]

const nameWrapperAbi = [
  {
    inputs: [{ internalType: 'uint256', name: 'id', type: 'uint256' }],
    name: 'ownerOf',
    outputs: [{ internalType: 'address', name: 'owner', type: 'address' }],
    stateMutability: 'view',
    type: 'function'
  }
]

class LowerCaseKeysMap implements ReadonlyMap<string, EthAddress | undefined> {
  private readonly map: Map<string, EthAddress | undefined>

  constructor() {
    this.map = new Map()
  }

  forEach(
    callbackfn: (value: EthAddress | undefined, key: string, map: ReadonlyMap<string, EthAddress | undefined>) => void,
    thisArg?: any
  ): void {
    this.map.forEach(callbackfn, thisArg)
  }

  [Symbol.iterator]() {
    return this.map[Symbol.iterator]()
  }

  set(key: string, value: EthAddress | undefined): void {
    this.map.set(key.toLowerCase(), value?.toLowerCase())
  }

  get(key: string): EthAddress | undefined {
    return this.map.get(key.toLowerCase())
  }

  has(key: string): boolean {
    return this.map.has(key.toLowerCase())
  }

  get size(): number {
    return this.map.size
  }

  entries() {
    return this.map.entries()
  }

  keys() {
    return this.map.keys()
  }

  values() {
    return this.map.values()
  }
}
