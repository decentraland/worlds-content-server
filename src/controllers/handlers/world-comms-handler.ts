import { HandlerContextWithPath } from '../../types'
import { IHttpServerComponent } from '@dcl/core-commons'
import { DecentralandSignatureContext } from '@dcl/crypto-middleware'
import {
  InvalidAccessError,
  InvalidWorldError,
  SceneNotFoundError,
  WorldAtCapacityError,
  UserDenylistedError,
  UserBannedFromWorldError,
  UserPlatformBannedError
} from '../../logic/comms'
import { NotAuthorizedError, NotFoundError } from '@dcl/http-commons'
import { AccessType } from '../../logic/access'
import { RATE_LIMIT_WINDOW_SECONDS, RateLimitedError } from '../../logic/rate-limiter'
import { extractCommsRateLimitSubject } from './comms-rate-limit-subject'

type CommsMetadata = {
  secret?: string
}

type HandshakeContext = Pick<HandlerContext, 'components' | 'request' | 'verification'>

function extractSubject(context: HandshakeContext): string {
  return extractCommsRateLimitSubject(context.components.clientSource, context.request, context.verification!.auth)
}

type HandlerContext = HandlerContextWithPath<
  'access' | 'clientSource' | 'comms' | 'rateLimiter',
  '/worlds/:worldName/comms' | '/worlds/:worldName/scenes/:sceneId/comms'
> &
  DecentralandSignatureContext<CommsMetadata>

export async function worldCommsHandler(context: HandlerContext): Promise<IHttpServerComponent.IResponse> {
  const { worldName } = context.params
  const sceneId = 'sceneId' in context.params ? context.params.sceneId : undefined
  return handleCommsHandshake(context, { worldName, sceneId })
}

export async function handleCommsHandshake(
  context: HandshakeContext,
  { worldName, sceneId, legacy }: { worldName: string; sceneId?: string; legacy?: boolean }
): Promise<IHttpServerComponent.IResponse> {
  const { access, comms, rateLimiter } = context.components
  const { auth: identity, authMetadata } = context.verification!

  const accessOptions = { secret: authMetadata?.secret }

  const accessSetting = await access.getAccessForWorld(worldName)
  const isSharedSecret = accessSetting.type === AccessType.SharedSecret

  try {
    if (isSharedSecret) {
      const rateLimited = await rateLimiter.isRateLimited(worldName, extractSubject(context))
      if (rateLimited) {
        throw new RateLimitedError(worldName)
      }
    }

    let fixedAdapter: string
    if (sceneId) {
      fixedAdapter = await comms.getWorldSceneRoomConnectionString(identity, worldName, sceneId, accessOptions)
    } else {
      fixedAdapter = await comms.getWorldRoomConnectionString(identity, worldName, accessOptions)
    }

    if (isSharedSecret) {
      await rateLimiter.clearAttempts(worldName, extractSubject(context))
    }

    return {
      status: 200,
      body: {
        fixedAdapter
      }
    }
  } catch (error) {
    // The legacy adapter exposes the HTTP commons error envelope for missing worlds and invalid access.
    if (legacy && error instanceof InvalidWorldError) {
      throw new NotFoundError(`World "${worldName}" was not found.`)
    }
    if (error instanceof InvalidAccessError) {
      if (isSharedSecret) {
        const { rateLimited } = await rateLimiter.recordFailedAttempt(worldName, extractSubject(context))
        if (rateLimited) {
          return {
            status: 429,
            headers: { 'Retry-After': String(RATE_LIMIT_WINDOW_SECONDS) },
            body: { error: 'Too many shared-secret attempts. Try again later.' }
          }
        }
      }
      if (legacy) {
        throw new NotAuthorizedError(error.message)
      }
      return {
        status: isSharedSecret ? 403 : 401,
        body: { error: error.message }
      }
    } else if (
      error instanceof UserDenylistedError ||
      error instanceof UserBannedFromWorldError ||
      error instanceof UserPlatformBannedError
    ) {
      if (legacy) {
        throw new NotAuthorizedError(error.message)
      }
      return {
        status: 401,
        body: { error: error.message }
      }
    } else if (error instanceof InvalidWorldError || error instanceof SceneNotFoundError) {
      return {
        status: 404,
        body: { error: error.message }
      }
    } else if (error instanceof WorldAtCapacityError) {
      return {
        status: 503,
        body: legacy ? { error: 'Service Unavailable', message: error.message } : { error: error.message }
      }
    } else if (error instanceof RateLimitedError) {
      return {
        status: 429,
        headers: { 'Retry-After': String(RATE_LIMIT_WINDOW_SECONDS) },
        body: { error: 'Too many shared-secret attempts. Try again later.' }
      }
    }

    throw error
  }
}
