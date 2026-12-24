import { IHttpServerComponent } from '@dcl/core-commons'
import { DecentralandSignatureContext, rejectCanonicalField } from '@dcl/crypto-middleware'

/** The intent the explorer auto-signs on every realm connect (the comms handshake). */
export const EXPLORER_COMMS_HANDSHAKE_INTENT = 'dcl:explorer:comms-handshake'

/**
 * `true` unless the verified metadata carries the comms-handshake intent. Folding-safe
 * (`rejectCanonicalField`): a delivered `{"Intent":…}` or a non-canonical value is refused outright,
 * and metadata carrying no `intent` passes.
 */
const intentIsNotCommsHandshake = rejectCanonicalField('intent', EXPLORER_COMMS_HANDSHAKE_INTENT)

/**
 * Refuses a request authenticated with the explorer's auto-signed comms-handshake signature.
 *
 * The explorer signs `intent: dcl:explorer:comms-handshake` on every realm connect, without user
 * confirmation. Placed after the signed-fetch middleware — which has verified the signature and
 * bound the metadata into `verification.authMetadata` — this refuses that one ambient intent, so a
 * handshake signature can only ever authorize a comms handshake. Legitimate callers of these routes
 * (the builder, creator-hub and the CLI) send their own intent or none, never the comms handshake,
 * so they are unaffected.
 *
 * Placed on every privileged write route — the world and scene undeploys, the world-settings
 * update, and the permission mutations — regardless of HTTP method. The payload binds method and
 * path, so a replay can reach any method the explorer can be made to sign; guarding only POST would
 * leave the signed PUT and DELETE routes resting on the client never signing those. The GET read
 * routes and the comms routes, which legitimately carry the handshake, keep their own instances.
 *
 * @returns Middleware to place immediately after the signed-fetch middleware on a protected route.
 */
export function rejectExplorerHandshakeIntent(): (
  context: object,
  next: () => Promise<IHttpServerComponent.IResponse>
) => Promise<IHttpServerComponent.IResponse> {
  return async (context, next) => {
    const { verification } = context as Partial<DecentralandSignatureContext<Record<string, unknown>>>
    if (!intentIsNotCommsHandshake(verification?.authMetadata ?? {})) {
      return {
        status: 400,
        body: {
          error: 'Bad Request',
          message: 'A comms-handshake signature cannot authorize this request.'
        }
      }
    }
    return next()
  }
}
