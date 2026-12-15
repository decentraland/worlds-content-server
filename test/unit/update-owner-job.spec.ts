import { createUpdateOwnerJob } from '../../src/adapters/update-owner-job'
import { createDatabaseMock } from '../mocks/database-mock'
import { createMockedNameOwnership } from '../mocks/name-ownership-mock'
import { createMockLogs } from '../mocks/logs-mock'
import { createMockBlockingComponent } from '../mocks/blocking-mock'
import { IPgComponent } from '@dcl/pg-component'
import { IBlockingComponent } from '../../src/adapters/blocking'
import { createConfigComponent } from '@well-known-components/env-config-provider'
import { IConfigComponent } from '@well-known-components/interfaces'
import { SQLStatement } from 'sql-template-strings'
import { sqlText } from '../utils'

describe('UpdateOwnerJob', () => {
  const badOwner = '0xbad0000000000000000000000000000000000001'
  const goodOwner = '0x9000000000000000000000000000000000000002'

  let database: IPgComponent
  let blocking: jest.Mocked<IBlockingComponent>
  let logs: ReturnType<typeof createMockLogs>
  let config: IConfigComponent

  beforeEach(() => {
    logs = createMockLogs()
    config = createConfigComponent({})
    // Owners already match name ownership, so Step 1 performs no UPDATE and the only DB query
    // is the initial enumeration of worlds with deployed scenes.
    database = createDatabaseMock([
      {
        rows: [
          { name: 'bad-world.dcl.eth', owner: badOwner, size: '100' },
          { name: 'good-world.dcl.eth', owner: goodOwner, size: '100' }
        ],
        rowCount: 2
      }
    ])
  })

  describe('when a reconciliation batch fails', () => {
    beforeEach(async () => {
      const rows = Array.from({ length: 51 }, (_, index) => ({
        name: 'world' + index + '.dcl.eth',
        owner: index === 50 ? goodOwner : badOwner,
        size: '100'
      }))
      database = createDatabaseMock([{ rows, rowCount: rows.length }])
      blocking = createMockBlockingComponent()
      const nameOwnership = createMockedNameOwnership({
        findOwners: jest
          .fn()
          .mockRejectedValueOnce(new Error('RPC unavailable'))
          .mockResolvedValueOnce(new Map([['world50.dcl.eth', goodOwner]]))
      })
      const job = await createUpdateOwnerJob({ blocking, config, database, logs, nameOwnership })
      await job.run()
    })

    it('should protect the failed batch and evaluate later wallets', () => {
      expect(blocking.blockIfOverQuota).toHaveBeenCalledTimes(1)
      expect(blocking.blockIfOverQuota).toHaveBeenCalledWith(goodOwner)
      expect(blocking.collectStaleBlockingRecords).toHaveBeenCalledWith(expect.any(Date), new Set([badOwner]))
    })
  })

  describe('when one wallet fails while its blocking status is evaluated', () => {
    beforeEach(async () => {
      blocking = createMockBlockingComponent({
        blockIfOverQuota: jest
          .fn()
          .mockImplementation((wallet: string) =>
            wallet === badOwner
              ? Promise.reject(new Error('boom: wallet stats service unavailable'))
              : Promise.resolve(true)
          )
      })

      const nameOwnership = createMockedNameOwnership({
        findOwners: jest.fn().mockResolvedValue(
          new Map([
            ['bad-world.dcl.eth', badOwner],
            ['good-world.dcl.eth', goodOwner]
          ])
        )
      })

      const job = await createUpdateOwnerJob({ blocking, config, database, logs, nameOwnership })
      await job.run()
    })

    it('should still evaluate the wallets after the failing one', () => {
      expect(blocking.blockIfOverQuota).toHaveBeenCalledWith(badOwner)
      expect(blocking.blockIfOverQuota).toHaveBeenCalledWith(goodOwner)
    })

    it('should log the error for the failing wallet', () => {
      const logger = logs.getLogger('update-owner-job')
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining(badOwner),
        expect.objectContaining({ error: expect.any(String) })
      )
    })

    it('should still collect stale blocking records at the end of the run', () => {
      expect(blocking.collectStaleBlockingRecords).toHaveBeenCalledTimes(1)
    })

    it('should exclude the failed wallet, but not the processed one, from the cleanup', () => {
      const [, keepWallets] = blocking.collectStaleBlockingRecords.mock.calls[0]
      expect(keepWallets.has(badOwner)).toBe(true)
      expect(keepWallets.has(goodOwner)).toBe(false)
    })
  })

  describe('when a world name cannot be resolved to an owner', () => {
    let querySpy: jest.SpyInstance

    beforeEach(async () => {
      blocking = createMockBlockingComponent()
      // A spare result so a stray write would succeed and only the query assertion can catch it.
      database = createDatabaseMock([
        {
          rows: [
            { name: 'bad-world.dcl.eth', owner: badOwner, size: '100' },
            { name: 'good-world.dcl.eth', owner: goodOwner, size: '100' }
          ],
          rowCount: 2
        },
        { rows: [], rowCount: 1 }
      ])
      querySpy = jest.spyOn(database, 'query')

      // bad-world's owner cannot be resolved (subgraph lag / partial RPC degradation) — the resolver
      // reports undefined without throwing. good-world resolves normally.
      const nameOwnership = createMockedNameOwnership({
        findOwners: jest.fn().mockResolvedValue(
          new Map([
            ['bad-world.dcl.eth', undefined],
            ['good-world.dcl.eth', goodOwner]
          ])
        )
      })

      const job = await createUpdateOwnerJob({ blocking, config, database, logs, nameOwnership })
      await job.run()
    })

    afterEach(() => {
      querySpy.mockRestore()
    })

    it('should not overwrite the stored owner with the resolution gap', () => {
      // Only the worlds enumeration may run: any write, whatever its casing or verb, fails this.
      expect(querySpy.mock.calls.map(([sql]) => sqlText(sql).trim())).toEqual([
        expect.stringMatching(
          /^SELECT w\.name, w\.owner, COALESCE\(SUM\(ws\.size\), 0\)::text as size\s+FROM worlds w\s/
        )
      ])
    })

    it('should protect the unresolved wallet from the stale-record cleanup', () => {
      const [, keepWallets] = blocking.collectStaleBlockingRecords.mock.calls[0]
      expect({ protectedBad: keepWallets.has(badOwner), protectedGood: keepWallets.has(goodOwner) }).toEqual({
        protectedBad: true,
        protectedGood: false
      })
    })

    it('should still evaluate the resolved owner and not the unresolved one', () => {
      expect(blocking.blockIfOverQuota.mock.calls).toEqual([[goodOwner]])
    })
  })

  describe('when a wallet owns one unresolved world and one resolved world', () => {
    const sharedOwner = '0x5000000000000000000000000000000000000003'

    beforeEach(async () => {
      blocking = createMockBlockingComponent()
      database = createDatabaseMock([
        {
          rows: [
            { name: 'lagging-world.dcl.eth', owner: sharedOwner, size: '100' },
            { name: 'resolved-world.dcl.eth', owner: sharedOwner, size: '100' }
          ],
          rowCount: 2
        }
      ])
      const nameOwnership = createMockedNameOwnership({
        findOwners: jest.fn().mockResolvedValue(
          new Map([
            ['lagging-world.dcl.eth', undefined],
            ['resolved-world.dcl.eth', sharedOwner]
          ])
        )
      })

      const job = await createUpdateOwnerJob({ blocking, config, database, logs, nameOwnership })
      await job.run()
    })

    it('should evaluate the wallet through its resolved world', () => {
      expect(blocking.blockIfOverQuota.mock.calls).toEqual([[sharedOwner]])
    })

    it('should not protect the wallet from the stale-record cleanup', () => {
      const [, keepWallets] = blocking.collectStaleBlockingRecords.mock.calls[0]
      expect(keepWallets.has(sharedOwner)).toBe(false)
    })
  })

  describe('when a world has changed owner', () => {
    const newOwner = '0xAbC0000000000000000000000000000000000004'
    let querySpy: jest.SpyInstance

    beforeEach(async () => {
      blocking = createMockBlockingComponent()
      database = createDatabaseMock([
        { rows: [{ name: 'bad-world.dcl.eth', owner: badOwner, size: '100' }], rowCount: 1 },
        { rows: [], rowCount: 1 }
      ])
      querySpy = jest.spyOn(database, 'query')
      const nameOwnership = createMockedNameOwnership({
        findOwners: jest.fn().mockResolvedValue(new Map([['bad-world.dcl.eth', newOwner]]))
      })

      const job = await createUpdateOwnerJob({ blocking, config, database, logs, nameOwnership })
      await job.run()
    })

    it('should store the new owner lowercased', () => {
      const updates = querySpy.mock.calls.map(([sql]) => sql).filter((sql) => sqlText(sql).includes('UPDATE'))
      expect(updates.map((sql: SQLStatement) => sql.values)).toEqual([[newOwner.toLowerCase(), 'bad-world.dcl.eth']])
    })

    it('should evaluate the blocking status of the new owner only', () => {
      expect(blocking.blockIfOverQuota.mock.calls).toEqual([[newOwner]])
    })
  })

  describe('when no world name can be resolved at all', () => {
    beforeEach(async () => {
      blocking = createMockBlockingComponent()

      const nameOwnership = createMockedNameOwnership({
        findOwners: jest.fn().mockResolvedValue(new Map())
      })

      const job = await createUpdateOwnerJob({ blocking, config, database, logs, nameOwnership })
      await job.run()
    })

    it('should protect every stored wallet from the stale-record cleanup instead of mass-unblocking', () => {
      const [, keepWallets] = blocking.collectStaleBlockingRecords.mock.calls[0]
      expect({ protectedBad: keepWallets.has(badOwner), protectedGood: keepWallets.has(goodOwner) }).toEqual({
        protectedBad: true,
        protectedGood: true
      })
    })
  })

  describe('when every wallet is evaluated successfully', () => {
    beforeEach(async () => {
      blocking = createMockBlockingComponent()

      const nameOwnership = createMockedNameOwnership({
        findOwners: jest.fn().mockResolvedValue(
          new Map([
            ['bad-world.dcl.eth', badOwner],
            ['good-world.dcl.eth', goodOwner]
          ])
        )
      })

      const job = await createUpdateOwnerJob({ blocking, config, database, logs, nameOwnership })
      await job.run()
    })

    it('should evaluate the blocking status of every distinct owner', () => {
      expect(blocking.blockIfOverQuota).toHaveBeenCalledWith(badOwner)
      expect(blocking.blockIfOverQuota).toHaveBeenCalledWith(goodOwner)
    })

    it('should collect stale blocking records excluding no wallet', () => {
      const [, keepWallets] = blocking.collectStaleBlockingRecords.mock.calls[0]
      expect(keepWallets.size).toBe(0)
    })
  })
})
