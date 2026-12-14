import { stringToUtf8Bytes } from 'eth-connect'
import { Entity, EntityType } from '@dcl/schemas'
import { PoolClient } from 'pg'
import { bufferToStream } from '@dcl/catalyst-storage'
import SQL, { SQLStatement } from 'sql-template-strings'
import { test } from '../components'
import { cleanup, makeid } from '../utils'
import { getPublishedContentKeys } from '../../src/adapters/content-references'
import { AppComponents } from '../../src/types'

test('when looking up which stored content is published', ({ components }) => {
  let published: Entity
  let undeployed: Entity
  let pendingOnly: Entity
  let thumbnailHash: string
  let unreferencedHash: string

  beforeEach(async () => {
    const { worldCreator, worldsManager, partialUploadAdmission, database, storage } = components

    const created = await worldCreator.createWorldWithScene({
      files: new Map([['published.txt', stringToUtf8Bytes(makeid(50))]])
    })
    published = created.entity
    thumbnailHash = `thumbnail-${makeid(10)}`
    await storage.storeStream(thumbnailHash, bufferToStream(Buffer.from('thumbnail')))
    await worldsManager.updateWorldSettings(created.worldName, created.owner.authChain[0].payload, { thumbnailHash })

    undeployed = (
      await worldCreator.createWorldWithScene({
        files: new Map([['undeployed.txt', stringToUtf8Bytes(makeid(50))]])
      })
    ).entity
    await database.query(SQL`UPDATE world_scenes SET status = 'UNDEPLOYED' WHERE entity_id = ${undeployed.id}`)

    pendingOnly = {
      version: 'v3',
      id: `pending-${makeid(10)}`,
      type: EntityType.SCENE,
      timestamp: Date.now(),
      pointers: ['0,0'],
      content: [{ hash: `pending-content-${makeid(10)}`, file: 'pending.txt' }],
      metadata: { worldConfiguration: { name: 'pending.dcl.eth' } }
    }
    await partialUploadAdmission.upsert({
      entityId: pendingOnly.id,
      entity: pendingOnly,
      deployer: '0xaccount',
      worldName: 'pending.dcl.eth',
      parcels: ['0,0'],
      admittedAt: new Date(),
      resumes: false
    })
    unreferencedHash = `unreferenced-${makeid(10)}`
  })

  afterEach(async () => {
    await cleanup(components.storage, components.database)
  })

  describe('and the candidates mix published, evicting, pending-only and unreferenced content', () => {
    let keys: Set<string>

    beforeEach(async () => {
      keys = await getPublishedContentKeys(components.database, [
        published.content![0].hash,
        published.id,
        `${published.id}.auth`,
        thumbnailHash,
        undeployed.content![0].hash,
        pendingOnly.content![0].hash,
        pendingOnly.id,
        unreferencedHash
      ])
    })

    it('should return the content of published and evicting scenes, their entity files and world thumbnails', () => {
      expect(keys).toEqual(
        new Set([
          published.content![0].hash,
          published.id,
          `${published.id}.auth`,
          thumbnailHash,
          undeployed.content![0].hash
        ])
      )
    })
  })

  describe('and a large batch includes a hash shared by two scenes', () => {
    let requested: string[]
    let keys: Set<string>

    beforeEach(async () => {
      requested = Array.from({ length: 1600 }, (_, index) => `asset-${index}`)
      requested.push(undeployed.content![0].hash)
      const content = [...requested, 'unrequested'].map((hash) => ({ file: hash, hash }))
      await components.database.query(SQL`
        UPDATE world_scenes SET entity = jsonb_set(entity, '{content}', ${JSON.stringify(content)}::jsonb)
        WHERE entity_id = ${published.id}`)
      keys = await getPublishedContentKeys(components.database, [
        ...requested,
        requested[0],
        unreferencedHash,
        pendingOnly.id,
        `${published.id}.auth`,
        `${published.id}.auth.auth`,
        `${pendingOnly.id}.auth`
      ])
    })

    it('should return only the requested published keys, including the auth file', () => {
      expect(keys).toEqual(new Set([...requested, `${published.id}.auth`]))
    })
  })

  describe('and the planner uses indexed nested loops', () => {
    let client: PoolClient
    let plan: string

    beforeEach(async () => {
      client = await components.database.getPool().connect()
      await client.query('BEGIN')
      await client.query('SET LOCAL enable_seqscan = off')
      // On a two-scene fixture a hash join can be cheaper than probing the entity ID index.
      await client.query('SET LOCAL enable_hashjoin = off')
      await client.query('SET LOCAL enable_mergejoin = off')
      const sharedHash = makeid(50)
      const otherHash = makeid(50)
      await client.query(
        "UPDATE world_scenes SET entity = jsonb_set(entity, '{content}', $1::jsonb) WHERE entity_id IN ($2, $3)",
        [
          JSON.stringify([
            { file: 'shared', hash: sharedHash },
            { file: 'other', hash: otherHash }
          ]),
          published.id,
          undeployed.id
        ]
      )
      const explaining: Pick<AppComponents['database'], 'query'> = {
        query: (async (statement: SQLStatement) => {
          const result = await client.query({
            text: `EXPLAIN (ANALYZE, TIMING OFF) ${statement.text}`,
            values: statement.values
          })
          plan = result.rows.map((row) => row['QUERY PLAN']).join('\n')
          return { ...result, rows: [] }
        }) as AppComponents['database']['query']
      }
      await getPublishedContentKeys(explaining as AppComponents['database'], [
        sharedHash,
        otherHash,
        unreferencedHash,
        published.id,
        `${undeployed.id}.auth`
      ])
    })

    afterEach(async () => {
      await client.query('ROLLBACK')
      client.release()
    })

    it('should scan the content hashes index once for the entire batch', () => {
      expect(plan).toMatch(/world_scenes_content_hashes_idx .*rows=2(?:[.]0+)? loops=1\)/)
    })

    it('should use the entity ID index for entity and auth keys', () => {
      expect(plan).toMatch(/world_scenes_entity_id_idx .*\n\s+Index Cond: .*entity_id/)
    })
  })
})
