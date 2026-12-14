import { IPgComponent } from '@dcl/pg-component'
import { createConfigComponent } from '@well-known-components/env-config-provider'
import { createLogComponent } from '@well-known-components/logger'
import { IWalletStats } from '../../src/types'
import { createWalletStatsComponent } from '../../src/adapters/wallet-stats'

const WALLET = '0x00000000000000000000000000000000000000aa'

function holdingsResponse(spaceAllowance: number) {
  return {
    ok: true,
    json: () => Promise.resolve({ data: { owner: WALLET, spaceAllowance } })
  }
}

describe('wallet stats holdings cache', () => {
  let fetchMock: jest.Mock
  let nowSpy: jest.SpyInstance
  let now: number

  async function build(ttl?: string): Promise<IWalletStats> {
    const config = createConfigComponent({
      DCL_NAME_STATS_URL: 'https://some-api.dcl.net',
      LOG_LEVEL: 'ERROR',
      ...(ttl === undefined ? {} : { DCL_NAME_STATS_CACHE_TTL_MS: ttl })
    })
    const logs = await createLogComponent({ config })
    const database = {
      query: jest.fn().mockResolvedValue({ rowCount: 0, rows: [] })
    } as unknown as IPgComponent
    return createWalletStatsComponent({ config, database, fetch: { fetch: fetchMock }, logs })
  }

  beforeEach(() => {
    now = 1_000_000
    nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => now)
    fetchMock = jest.fn().mockResolvedValue(holdingsResponse(100))
  })

  afterEach(() => {
    nowSpy.mockRestore()
  })

  describe('when the same wallet is requested again within the TTL', () => {
    it('should call the stats service once', async () => {
      const stats = await build()
      await stats.get(WALLET)
      now += 10_000
      await stats.get(WALLET)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('when the TTL has elapsed', () => {
    it('should call the stats service again', async () => {
      const stats = await build()
      await stats.get(WALLET)
      now += 30_001
      await stats.get(WALLET)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })

  describe('when requests for the same wallet overlap', () => {
    it('should share a single stats service request', async () => {
      const stats = await build()
      await Promise.all([stats.get(WALLET), stats.get(WALLET), stats.get(WALLET)])
      expect(fetchMock).toHaveBeenCalledTimes(1)
    })
  })

  describe('when different wallets are requested', () => {
    it('should call the stats service for each', async () => {
      const stats = await build()
      await stats.get(WALLET)
      await stats.get('0x00000000000000000000000000000000000000bb')
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })

  describe('when the TTL is 0', () => {
    it('should not cache', async () => {
      const stats = await build('0')
      await stats.get(WALLET)
      await stats.get(WALLET)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })
  })

  describe('when the first request fails', () => {
    it('should not cache the failure', async () => {
      fetchMock.mockReset()
      fetchMock.mockRejectedValue(new Error('down'))
      const stats = await build()
      await expect(stats.get(WALLET)).rejects.toThrow('down')
      fetchMock.mockReset()
      fetchMock.mockResolvedValue(holdingsResponse(100))
      await expect(stats.get(WALLET)).resolves.toMatchObject({ wallet: WALLET })
    })
  })
})
