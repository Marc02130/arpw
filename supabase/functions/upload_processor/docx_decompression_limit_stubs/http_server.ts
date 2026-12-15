export type ServeHandler = (request: Request) => Response | Promise<Response>

export const serve = (handler: ServeHandler): void => {
  Reflect.set(globalThis, '__uploadProcessorHandler', handler)
}
