/** Test stand-in for std/http/server.ts. Captures the handler instead of listening. */

export type UploadHandler = (req: Request) => Response | Promise<Response>

export let handler: UploadHandler | undefined

export const serve = (next: UploadHandler): void => {
  handler = next
}
