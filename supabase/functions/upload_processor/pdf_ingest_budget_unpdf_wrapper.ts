/**
 * Same unpdf@1.4.0 the processor imports, with a log of how much text
 * extractText / getTextContent materialised. The wrapper does not cap output.
 */
import {
  extractText as realExtractText,
  getDocumentProxy as realGetDocumentProxy,
} from 'https://esm.sh/unpdf@1.4.0'

export {
  configureUnPDF,
  createIsomorphicCanvasFactory,
  definePDFJSModule,
  extractImages,
  extractLinks,
  getMeta,
  getResolvedPDFJS,
  renderPageAsImage,
  resolvePDFJSImport,
} from 'https://esm.sh/unpdf@1.4.0'

export type PdfExtraction = { chars: number; pages: number }

export const pdfExtractionLog: PdfExtraction[] = []

export const resetPdfExtractionLog = (): void => {
  pdfExtractionLog.length = 0
}

const textChars = (text: string | string[]): number =>
  Array.isArray(text) ? text.reduce((total, page) => total + page.length, 0) : text.length

export const extractText = async (
  data: unknown,
  options?: { mergePages?: boolean }
): Promise<{ totalPages: number; text: string | string[] }> => {
  const result = (await realExtractText(
    data as Parameters<typeof realExtractText>[0],
    options as Parameters<typeof realExtractText>[1]
  )) as { totalPages: number; text: string | string[] }
  pdfExtractionLog.push({ chars: textChars(result.text), pages: result.totalPages })
  return result
}

type TextItem = { str?: string }
type TextContent = { items: TextItem[] }

export const getDocumentProxy = async (data: unknown, options?: unknown) => {
  const pdf = await realGetDocumentProxy(
    data as Parameters<typeof realGetDocumentProxy>[0],
    options as Parameters<typeof realGetDocumentProxy>[1]
  )
  const getPage = pdf.getPage.bind(pdf)
  pdf.getPage = async (pageNumber: number) => {
    const page = await getPage(pageNumber)
    const getTextContent = page.getTextContent.bind(page)
    page.getTextContent = async (args?: unknown) => {
      const content = (await getTextContent(args as never)) as TextContent
      const chars = content.items.reduce((total, item) => total + (item.str?.length ?? 0), 0)
      pdfExtractionLog.push({ chars, pages: 1 })
      return content
    }
    return page
  }
  return pdf
}
