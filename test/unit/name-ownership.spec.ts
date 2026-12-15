import { createConfigComponent } from '@well-known-components/env-config-provider'
import { createLogComponent } from '@well-known-components/logger'
import { IConfigComponent, ILoggerComponent } from '@well-known-components/interfaces'
import { Callback, HTTPProvider, RPCMessage } from 'eth-connect'
import { createHttpProviderMock } from '../mocks/http-provider-mock'
import { createMockNameSubGraph } from '../mocks/name-subgraph-mock'
import {
  createEnsNameOwnership,
  createCachingNameOwnership,
  createMarketplaceSubgraphDclNameOwnership,
  createNameOwnership,
  createOnChainDclNameOwnership
} from '../../src/adapters/name-ownership'

describe('Name Ownership', () => {
  let logs: ILoggerComponent
  beforeEach(async () => {
    logs = await createLogComponent({
      config: createConfigComponent({
        LOG_LEVEL: 'DEBUG'
      })
    })
  })

  describe('createNameOwnership', function () {
    it('creates a validator using Marketplace SubGraph', async () => {
      const nameOwnership = await createNameOwnership({
        config: createConfigComponent({
          ETH_NETWORK: 'mainnet',
          NAME_VALIDATOR: 'DCL_NAME_CHECKER'
        }),
        logs,
        ethereumProvider: createHttpProviderMock(),
        marketplaceSubGraph: createMockNameSubGraph()
      })
      const map = await nameOwnership.findOwners(['my-super-name.eth', 'my-super-name.dcl.eth'])
      expect(map.get('my-super-name.eth')).toBeUndefined()
      expect(map.get('my-super-name.dcl.eth')).toBeUndefined()
    })

    it('creates a validator using On Chain', async () => {
      const nameOwnership = await createNameOwnership({
        config: createConfigComponent({
          ETH_NETWORK: 'mainnet',
          NAME_VALIDATOR: 'ON_CHAIN_DCL_NAME_CHECKER'
        }),
        logs,
        ethereumProvider: createHttpProviderMock([
          [{ jsonrpc: '2.0', id: 1, result: '0x0000000000000000000000005de9e77627c79ff6ec787295e4191aeeeea4acab' }]
        ]),
        marketplaceSubGraph: createMockNameSubGraph()
      })
      const map = await nameOwnership.findOwners(['my-super-name.eth', 'my-super-name.dcl.eth'])
      expect(map.get('my-super-name.eth')).toBeUndefined()
      expect(map.get('my-super-name.dcl.eth')).toBe('0x5de9e77627c79ff6ec787295e4191aeeeea4acab')
    })

    describe('when ENS normalization changes a mixed-case Unicode label', () => {
      let resolver: Awaited<ReturnType<typeof createNameOwnership>>
      let name: string

      beforeEach(async () => {
        name = 'Cafe\u0301.ETH'
        resolver = await createNameOwnership({
          config: createConfigComponent({
            ETH_NETWORK: 'mainnet',
            ALLOW_ENS_DOMAINS: 'true',
            NAME_VALIDATOR: 'ON_CHAIN_DCL_NAME_CHECKER'
          }),
          logs,
          ethereumProvider: createHttpProviderMock([
            [{ result: '0x0000000000000000000000004cb6118ec2949ad2a06293268072659f4267a012' }]
          ]),
          marketplaceSubGraph: createMockNameSubGraph()
        })
      })

      it('should preserve the lookup key on fresh and cached reads', async () => {
        expect((await resolver.findOwners([name])).get(name)).toBe('0x4cb6118ec2949ad2a06293268072659f4267a012')
        expect((await resolver.findOwners([name])).get(name)).toBe('0x4cb6118ec2949ad2a06293268072659f4267a012')
      })
    })

    describe.each(['name.eth', 'name.dcl.eth'])('when the provider fails to resolve %s', (name) => {
      let resolver: Awaited<ReturnType<typeof createNameOwnership>>

      beforeEach(async () => {
        resolver = await createNameOwnership({
          config: createConfigComponent({
            ETH_NETWORK: 'mainnet',
            ALLOW_ENS_DOMAINS: 'true',
            NAME_VALIDATOR: 'ON_CHAIN_DCL_NAME_CHECKER'
          }),
          logs,
          ethereumProvider: createHttpProviderMock([
            [{ error: { code: -32005, message: 'Request limit exceeded' } }],
            [],
            [{ result: '0x' }],
            [{ error: { code: 3, message: 'execution reverted', data: '0xdeadbeef' } }]
          ]),
          marketplaceSubGraph: createMockNameSubGraph()
        })
      })

      it('should reject RPC errors, incomplete batches and malformed results without caching them', async () => {
        await expect(resolver.findOwners([name])).rejects.toThrow('Owner lookup RPC error')
        await expect(resolver.findOwners([name])).rejects.toThrow('Incomplete owner lookup RPC batch')
        await expect(resolver.findOwners([name])).rejects.toThrow('Malformed owner lookup RPC result')
        await expect(resolver.findOwners([name])).rejects.toThrow('Owner lookup RPC error')
      })
    })

    describe.each([
      { code: 3, data: '0x', message: 'EVM reverted' },
      { code: -32015, message: 'VM execution error: Revert' }
    ])('when the ENS registrar returns a reasonless revert with code $code', (error) => {
      let resolver: Awaited<ReturnType<typeof createEnsNameOwnership>>

      beforeEach(async () => {
        resolver = await createEnsNameOwnership({
          config: createConfigComponent({ ETH_NETWORK: 'mainnet', ALLOW_ENS_DOMAINS: 'true' }),
          logs,
          ethereumProvider: createHttpProviderMock([[{ error }], [{ result: '0x' + '1'.padStart(64, '0') }]])
        })
      })

      it('should treat the expired name as unowned', async () => {
        const owners = await resolver.findOwners(['expired.eth'])
        expect(owners.get('expired.eth')).toBeUndefined()
      })
    })

    describe.each([
      { result: '0x' + '0'.repeat(64) },
      { result: '0x01' },
      { error: { code: -32005, message: 'Rate limited' } }
    ])('when ENS availability cannot be established with %j', (reply) => {
      let resolver: Awaited<ReturnType<typeof createEnsNameOwnership>>
      beforeEach(async () => {
        resolver = await createEnsNameOwnership({
          config: createConfigComponent({ ETH_NETWORK: 'mainnet', ALLOW_ENS_DOMAINS: 'true' }),
          logs,
          ethereumProvider: createHttpProviderMock([[{ error: { message: 'execution reverted' } }], [reply]])
        })
      })

      it('should keep the owner check retryable', async () => {
        await expect(resolver.findOwners(['name.eth'])).rejects.toThrow('ENS registrar could not confirm')
      })
    })

    describe('when ownership changes during the cache lifetime', () => {
      let resolver: Awaited<ReturnType<typeof createCachingNameOwnership>>
      beforeEach(async () => {
        resolver = await createCachingNameOwnership({
          findOwners: jest
            .fn()
            .mockResolvedValueOnce(new Map([['name.eth', 'old']]))
            .mockResolvedValueOnce(new Map([['name.eth', 'new']]))
        })
      })

      it('should bypass the old entry and refresh subsequent reads', async () => {
        expect((await resolver.findOwners(['name.eth'])).get('name.eth')).toBe('old')
        expect((await resolver.findOwners(['name.eth'], { skipCache: true })).get('name.eth')).toBe('new')
        expect((await resolver.findOwners(['name.eth'])).get('name.eth')).toBe('new')
      })
    })

    describe('when a provider omits response IDs', () => {
      let resolver: Awaited<ReturnType<typeof createOnChainDclNameOwnership>>

      beforeEach(async () => {
        const provider = createHttpProviderMock()
        provider.sendAsync = async (_payload, callback) => {
          callback(null, [{ result: '0x' + '0'.repeat(64) }, { result: '0x' + '0'.repeat(64) }])
        }
        resolver = await createOnChainDclNameOwnership({
          config: createConfigComponent({ ETH_NETWORK: 'mainnet' }),
          ethereumProvider: provider,
          logs
        })
      })

      it('should report an incompatible provider before assigning any owners', async () => {
        await expect(resolver.findOwners(['first.dcl.eth', 'second.dcl.eth'])).rejects.toThrow('omitted a response id')
      })
    })

    it('fails to create a validator because of wrong config', async () => {
      await expect(
        createNameOwnership({
          config: createConfigComponent({
            ETH_NETWORK: 'mainnet',
            NAME_VALIDATOR: 'INVALID'
          }),
          logs,
          ethereumProvider: createHttpProviderMock(),
          marketplaceSubGraph: createMockNameSubGraph()
        })
      ).rejects.toThrowError('Invalid nameValidatorStrategy selected: INVALID')
    })
  })

  describe('ens name ownership', function () {
    it('when ens domains are not allowed it always returns undefined', async () => {
      const config = createConfigComponent({
        ETH_NETWORK: 'mainnet',
        ALLOW_ENS_DOMAINS: 'false'
      })
      const nameOwnership = await createEnsNameOwnership({ config, ethereumProvider: createHttpProviderMock(), logs })
      const map = await nameOwnership.findOwners(['my-super-name.eth'])
      expect(map.get('my-super-name.eth')).toBeUndefined()
    })

    it('when ens domains are allowed but wrong network it fails to create object', async () => {
      const config = createConfigComponent({
        ETH_NETWORK: 'invalid',
        ALLOW_ENS_DOMAINS: 'true'
      })
      await expect(
        createEnsNameOwnership({ config, ethereumProvider: createHttpProviderMock(), logs })
      ).rejects.toThrowError('Invalid ETH_NETWORK: invalid')
    })

    describe('Unwrapped name', function () {
      it('when ens name does not exist or has already expired it returns undefined', async () => {
        const config = createConfigComponent({
          ETH_NETWORK: 'mainnet',
          ALLOW_ENS_DOMAINS: 'true'
        })

        const nameOwnership = await createEnsNameOwnership({
          config,
          ethereumProvider: createHttpProviderMock([
            [{ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } }],
            [{ result: '0x' + '1'.padStart(64, '0') }]
          ]),
          logs
        })
        const map = await nameOwnership.findOwners(['my-super-name.eth'])
        expect(map.get('my-super-name.eth')).toBeUndefined()
      })

      it('when an owner is returned from the RPC call it returns it', async () => {
        const config = createConfigComponent({
          ETH_NETWORK: 'mainnet',
          ALLOW_ENS_DOMAINS: 'true'
        })
        const nameOwnership = await createEnsNameOwnership({
          config,
          ethereumProvider: createHttpProviderMock([
            [{ jsonrpc: '2.0', id: 2, result: '0x0000000000000000000000004cb6118ec2949ad2a06293268072659f4267a012' }]
          ]),
          logs
        })
        const map = await nameOwnership.findOwners(['something.eth'])
        expect(map.get('something.eth')).toBe('0x4cb6118ec2949ad2a06293268072659f4267a012')
      })
    })

    describe('Wrapped name', function () {
      it('when ens name does not exist or has already expired it returns undefined', async () => {
        const config = createConfigComponent({
          ETH_NETWORK: 'mainnet',
          ALLOW_ENS_DOMAINS: 'true'
        })

        const nameOwnership = await createEnsNameOwnership({
          config,
          ethereumProvider: createHttpProviderMock([
            [{ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution reverted' } }],
            [{ result: '0x' + '1'.padStart(64, '0') }]
          ]),
          logs
        })
        const map = await nameOwnership.findOwners(['my-super-name.eth'])
        expect(map.get('my-super-name.eth')).toBeUndefined()
      })

      it('when the owner is NameWrapper we ask that contract and return the response', async () => {
        const config = createConfigComponent({
          ETH_NETWORK: 'mainnet',
          ALLOW_ENS_DOMAINS: 'true'
        })
        const nameOwnership = await createEnsNameOwnership({
          config,
          ethereumProvider: createHttpProviderMock([
            [{ jsonrpc: '2.0', id: 1, result: '0x000000000000000000000000D4416b13d2b3a9aBae7AcD5D6C2BbDBE25686401' }],
            [{ jsonrpc: '2.0', id: 2, result: '0x000000000000000000000000d76a10326397f3d07fa0d1fa5296933ec2747f18' }]
          ]),
          logs
        })
        const map = await nameOwnership.findOwners(['something.eth'])
        expect(map.get('something.eth')).toBe('0xd76a10326397f3d07fa0d1fa5296933ec2747f18')
      })

      it('attempts to resolve non registered 3-level domain and returns the response', async () => {
        const config = createConfigComponent({
          ETH_NETWORK: 'mainnet',
          ALLOW_ENS_DOMAINS: 'true'
        })
        const nameOwnership = await createEnsNameOwnership({
          config,
          ethereumProvider: createHttpProviderMock([
            [{ jsonrpc: '2.0', id: 2, result: '0x0000000000000000000000000000000000000000000000000000000000000000' }]
          ]),
          logs
        })
        const map = await nameOwnership.findOwners(['level3.something.eth'])
        expect(map.get('level3.something.eth')).toBeUndefined()
      })

      it('attempts to resolve a registered 3-level domain and returns the response', async () => {
        const config = createConfigComponent({
          ETH_NETWORK: 'mainnet',
          ALLOW_ENS_DOMAINS: 'true'
        })
        const nameOwnership = await createEnsNameOwnership({
          config,
          ethereumProvider: createHttpProviderMock([
            [{ jsonrpc: '2.0', id: 1, result: '0x0000000000000000000000002ecfd3d4d9d53fa91904641b09cba7e09e66a121' }]
          ]),
          logs
        })
        const map = await nameOwnership.findOwners(['level3.something.eth'])
        expect(map.get('level3.something.eth')).toBe('0x2ecfd3d4d9d53fa91904641b09cba7e09e66a121')
      })
    })
  })

  describe('DCL name ownership (Marketplace Subgraph)', function () {
    it('when no owner returned from TheGraph returns undefined', async () => {
      const nameOwnership = await createMarketplaceSubgraphDclNameOwnership({
        logs,
        marketplaceSubGraph: createMockNameSubGraph()
      })
      const map = await nameOwnership.findOwners(['my-super-name.dcl.eth'])
      expect(map.get('my-super-name.dcl.eth')).toBeUndefined()
    })

    it('when an owner is returned from the subgraph it returns it', async () => {
      const nameOwnership = await createMarketplaceSubgraphDclNameOwnership({
        logs,
        marketplaceSubGraph: createMockNameSubGraph({
          Psomething: [{ name: 'something', owner: { id: '0x1' } }]
        })
      })
      const map = await nameOwnership.findOwners(['something.dcl.eth'])
      expect(map.get('something.dcl.eth')).toBe('0x1')
    })

    it('does not interpolate names with invalid characters into the query and resolves them as unowned', async () => {
      let capturedQuery = ''
      const nameOwnership = await createMarketplaceSubgraphDclNameOwnership({
        logs,
        marketplaceSubGraph: {
          query: async (query: string) => {
            capturedQuery = query
            return { Pgood: [{ name: 'good', owner: { id: '0x1' } }] }
          }
        } as any
      })

      const map = await nameOwnership.findOwners(['evil"{.dcl.eth', 'good.dcl.eth'])

      // The malicious label is filtered out before building the query (no injection) and has no owner;
      // the well-formed name is still resolved.
      expect(capturedQuery).not.toContain('evil')
      expect(map.get('evil"{.dcl.eth')).toBeUndefined()
      expect(map.get('good.dcl.eth')).toBe('0x1')
    })
  })

  describe('DCL name ownership (On Chain)', function () {
    let config: IConfigComponent
    beforeEach(async () => {
      config = createConfigComponent({
        ETH_NETWORK: 'mainnet'
      })
    })

    it('can not create the component with wrong configuration', async () => {
      await expect(
        createOnChainDclNameOwnership({
          config: createConfigComponent({
            ETH_NETWORK: 'invalid'
          }),
          logs,
          ethereumProvider: createHttpProviderMock()
        })
      ).rejects.toThrowError()
    })

    describe('when the provider omits a DCL revert reason', () => {
      let resolver: Awaited<ReturnType<typeof createOnChainDclNameOwnership>>
      let responses: unknown[][]

      beforeEach(async () => {
        responses = [[{ error: { code: -32000, message: 'execution reverted' } }]]
        resolver = await createOnChainDclNameOwnership({
          config,
          logs,
          ethereumProvider: createHttpProviderMock(responses)
        })
      })

      describe('and only one name in a batch is unregistered', () => {
        beforeEach(() => {
          responses[0].unshift({ result: '0x0000000000000000000000005de9e77627c79ff6ec787295e4191aeeeea4acab' })
          responses.push([{ result: '0x' + '1'.padStart(64, '0') }])
        })

        it('should confirm only the ambiguous name and preserve the other owner', async () => {
          const owners = await resolver.findOwners(['registered.dcl.eth', 'free.dcl.eth'])
          expect(owners.get('registered.dcl.eth')).toBe('0x5de9e77627c79ff6ec787295e4191aeeeea4acab')
          expect(owners.has('free.dcl.eth')).toBe(true)
          expect(owners.get('free.dcl.eth')).toBeUndefined()
        })
      })

      describe.each([
        { result: '0x' + '0'.repeat(64) },
        { result: '0x01' },
        { error: { code: -32005, message: 'Request limit exceeded' } }
      ])('and availability is unconfirmed by %j', (reply) => {
        beforeEach(() => {
          responses.push([reply])
        })

        it('should keep the lookup retryable', async () => {
          await expect(resolver.findOwners(['name.dcl.eth'])).rejects.toThrow('could not confirm name availability')
        })
      })
    })

    it('when no owner returned from call returns undefined', async () => {
      const nameOwnership = await createOnChainDclNameOwnership({
        config,
        logs,
        ethereumProvider: createHttpProviderMock([
          [
            {
              jsonrpc: '2.0',
              id: 1,
              error: {
                code: 3,
                data: '0x08c379a00000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000001f54686520737562646f6d61696e206973206e6f74207265676973746572656400',
                message: 'VM execution error'
              }
            }
          ]
        ])
      })
      const map = await nameOwnership.findOwners(['my-super-name.dcl.eth'])
      expect(map.get('my-super-name.dcl.eth')).toBeUndefined()
    })

    it('when an owner is returned from call it returns it', async () => {
      const nameOwnership = await createOnChainDclNameOwnership({
        config,
        logs,
        ethereumProvider: createHttpProviderMock([
          [{ jsonrpc: '2.0', id: 1, result: '0x0000000000000000000000005de9e77627c79ff6ec787295e4191aeeeea4acab' }]
        ])
      })
      const map = await nameOwnership.findOwners(['my-super-name.dcl.eth'])
      expect(map.get('my-super-name.dcl.eth')).toBe('0x5de9e77627c79ff6ec787295e4191aeeeea4acab')
    })

    it('aligns batch responses to the requested names by id even when the provider reorders them', async () => {
      const names = ['first.dcl.eth', 'second.dcl.eth', 'third.dcl.eth']
      // The RPC result is a 32-byte word; the decoded owner is its last 20 bytes (the address).
      const resultWordFor = (index: number) => `0x000000000000000000000000${(index + 1).toString().padStart(40, '0')}`
      const ownerAddressFor = (index: number) => `0x${(index + 1).toString().padStart(40, '0')}`

      // A provider that echoes each request's real id (assigned by eth-connect's messageId counter, so
      // NOT 1..N) but returns the responses in REVERSED wire order. Without id-alignment the results
      // would be attributed to the wrong names; with it, each name gets its own request's result.
      const reorderingProvider: HTTPProvider = {
        host: '',
        options: {},
        debug: false,
        send: () => {},
        sendAsync: async (payload: RPCMessage | RPCMessage[], callback: Callback): Promise<void> => {
          const requests = payload as unknown as { id: number }[]
          const responses = requests.map((request, index) => ({
            jsonrpc: '2.0',
            id: request.id,
            result: resultWordFor(index)
          }))
          callback(null, [...responses].reverse() as any)
        }
      }

      const nameOwnership = await createOnChainDclNameOwnership({
        config,
        logs,
        ethereumProvider: reorderingProvider
      })

      const map = await nameOwnership.findOwners(names)

      expect({
        first: map.get('first.dcl.eth'),
        second: map.get('second.dcl.eth'),
        third: map.get('third.dcl.eth')
      }).toEqual({
        first: ownerAddressFor(0),
        second: ownerAddressFor(1),
        third: ownerAddressFor(2)
      })
    })

    it('splits large batches into smaller chunks to avoid RPC provider limits', async () => {
      // Create a large batch of 100 names (exceeds the 50 limit)
      const largeBatch = Array.from({ length: 100 }, (_, i) => `name${i}.dcl.eth`)

      // Mock responses for all 100 names - need to provide responses for each chunk
      const mockResponses = [
        // First chunk (50 responses)
        largeBatch.slice(0, 50).map((_, i) => ({
          jsonrpc: '2.0',
          id: i + 1,
          result: `0x000000000000000000000000${(i + 1).toString().padStart(40, '0')}`
        })),
        // Second chunk (50 responses)
        largeBatch.slice(50, 100).map((_, i) => ({
          jsonrpc: '2.0',
          id: i + 1,
          result: `0x000000000000000000000000${(i + 51).toString().padStart(40, '0')}`
        }))
      ]

      const nameOwnership = await createOnChainDclNameOwnership({
        config,
        logs,
        ethereumProvider: createHttpProviderMock(mockResponses)
      })

      const map = await nameOwnership.findOwners(largeBatch)

      // Verify all names were processed
      expect(map.size).toBe(100)

      // Verify a few specific results
      expect(map.get('name0.dcl.eth')).toBe('0x0000000000000000000000000000000000000001')
      expect(map.get('name49.dcl.eth')).toBe('0x0000000000000000000000000000000000000050')
      expect(map.get('name99.dcl.eth')).toBe('0x0000000000000000000000000000000000000100')
    }, 10000) // Increase timeout to 10 seconds
  })
})
