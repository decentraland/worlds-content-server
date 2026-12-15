import { AppComponents, IRunnable } from '../types'
import SQL from 'sql-template-strings'
import { CronJob } from 'cron'
import { errorMessage } from '../logic/utils'
import { isNameOwnershipValidationIgnored } from '../logic/name-ownership-validation'

type WorldData = {
  name: string
  owner: string
  size: bigint
}

export async function createUpdateOwnerJob(
  components: Pick<AppComponents, 'blocking' | 'config' | 'database' | 'logs' | 'nameOwnership'>
): Promise<IRunnable<void>> {
  const { blocking, config, database, logs, nameOwnership } = components
  const logger = logs.getLogger('update-owner-job')

  async function run() {
    if (await isNameOwnershipValidationIgnored(config)) {
      logger.warn(
        'Skipping update-owner job because IGNORE_NAME_OWNERSHIP_VALIDATION=true. External ownership reconciliation is disabled for this instance.'
      )
      return
    }

    const startDate = new Date()

    // Get worlds with at least one scene deployed, aggregating total size from world_scenes
    const records = await database.query<WorldData>(`
      SELECT w.name, w.owner, COALESCE(SUM(ws.size), 0)::text as size
      FROM worlds w
      INNER JOIN world_scenes ws ON w.name = ws.world_name AND ws.status = 'DEPLOYED'
      GROUP BY w.name, w.owner
    `)
    const onlyDclNameRecords = records.rows
      .filter((row) => !!row.name && row.name.endsWith('.dcl.eth'))
      .map((row) => {
        return {
          name: row.name,
          owner: row.owner,
          size: BigInt(row.size)
        }
      })
    const recordsByName = onlyDclNameRecords.reduce((acc, curr) => {
      acc.set(curr.name, curr)
      return acc
    }, new Map<string, WorldData>())

    const names = [...recordsByName.keys()]
    const worldWithOwners = new Map<string, string | undefined>()
    const batchSize = 50
    for (let offset = 0; offset < names.length; offset += batchSize) {
      const batch = names.slice(offset, offset + batchSize)
      try {
        const resolved = await nameOwnership.findOwners(batch, { skipCache: true })
        for (const name of batch) worldWithOwners.set(name, resolved.get(name))
      } catch (error) {
        // Missing entries follow the unresolved-owner path below, preserving quota blocks.
        logger.error('Ownership reconciliation batch failed', {
          offset,
          count: batch.length,
          error: errorMessage(error)
        })
      }
    }

    // Step 1
    // Compare the owners of stored vs retrieved from name ownership
    // Update owners in DB (and in memory)
    //
    // Owners the resolver could not answer for (subgraph lag, partial RPC degradation — DCL names
    // always have an owner on-chain, but the resolver is not always able to report it) are tracked so
    // their stored wallets are protected from the stale-record collection below: their quota status
    // was never re-evaluated this run, so their blocking records must survive until a run that can.
    const unresolvedOwners = new Set<string>()
    for (const worldData of onlyDclNameRecords) {
      const newOwner = worldWithOwners.get(worldData.name)
      if (!newOwner) {
        // Never write the resolution gap into the DB: NULLing the owner would orphan the world from
        // quota accounting (walletStats and the blocked JOIN key on it). Keep the stored owner and
        // let a later run reconcile.
        if (worldData.owner) {
          unresolvedOwners.add(worldData.owner.toLowerCase())
        }
        logger.warn(`Owner of ${worldData.name} could not be resolved; keeping stored owner ${worldData.owner}`)
        continue
      }
      if (worldData.owner?.toLowerCase() !== newOwner.toLowerCase()) {
        logger.info(`Updating owner of ${worldData.name} from ${worldData.owner} to ${newOwner}`)
        const sql = SQL`
            UPDATE worlds
            SET owner = ${newOwner.toLowerCase()}
            WHERE name = ${worldData.name.toLowerCase()}`
        await database.query(sql)
        worldData.owner = newOwner
      }
    }

    // Step 2
    // For each owner, (re)create a blocking record when over quota. Errors are isolated per
    // owner so one failure cannot prevent the others from being processed. Finally, clear up
    // all blocking records that were not refreshed in this run — except those of owners whose
    // status could not be evaluated, which must remain blocked until the next run.
    const owners = new Set<string>()
    for (const owner of worldWithOwners.values()) {
      if (owner) {
        owners.add(owner)
      }
    }

    const failedOwners = new Set<string>()
    for (const owner of owners) {
      try {
        await blocking.blockIfOverQuota(owner)
      } catch (error) {
        failedOwners.add(owner)
        logger.error(`Failed to process blocking status for wallet ${owner}`, { error: errorMessage(error) })
      }
    }

    // Wallets whose quota was not re-evaluated this run must keep their blocking records, else a silent
    // resolver degradation would mass-unblock them. That means: owners whose evaluation threw, plus
    // owners of unresolved worlds — but NOT an owner that was still evaluated via some OTHER world it
    // owns that DID resolve (walletStats already sums all of a wallet's worlds), which is a complete
    // evaluation and should remain eligible for cleanup.
    const unevaluatedOwners = new Set([...unresolvedOwners].filter((owner) => !owners.has(owner)))
    await blocking.collectStaleBlockingRecords(startDate, new Set([...failedOwners, ...unevaluatedOwners]))
  }

  async function start(): Promise<void> {
    logger.info('Scheduling update owner job')
    const job = new CronJob(
      '0 0 */12 * * *',
      async function () {
        logger.info('Running job: ' + new Date().toISOString())
        await run()
        logger.info('Done running job: ' + new Date().toISOString())
      },
      null,
      false,
      'UCT'
    )
    job.start()
  }

  return {
    run,
    start
  }
}
