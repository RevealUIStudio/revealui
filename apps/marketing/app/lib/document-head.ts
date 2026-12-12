/** Fired after a route writes the document head so analytics reads the new title. */
export const DOCUMENT_HEAD_EVENT = 'revealui:document-head';

export function publishDocumentHead(): void {
  document.dispatchEvent(new CustomEvent(DOCUMENT_HEAD_EVENT));
}
