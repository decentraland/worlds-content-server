import { Callback, HTTPProvider, RPCMessage } from 'eth-connect'

export function createHttpProviderMock(messages: any[] = []): HTTPProvider {
  let i = 0
  return {
    host: '',
    options: {},
    debug: false,
    send: () => {},
    sendAsync: async (_payload: RPCMessage | RPCMessage[], _callback: Callback): Promise<void> => {
      if (i >= messages.length) {
        throw new Error('No more messages mocked to send')
      }
      const requests = _payload as RPCMessage[]
      const responses = messages[i++]
      _callback(
        null,
        responses.map((entry: RPCMessage, index: number) => ({ ...entry, id: requests[index]?.id }))
      )
    }
  }
}
