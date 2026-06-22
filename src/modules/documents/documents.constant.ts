export enum PAPER_SIZE {
  A4 = 'A4 (210mm × 297mm)',
  A3 = 'A3 (297mm × 420mm)',
  LETTER = 'Letter (8.5in × 11in)',
  LEGAL = 'Legal (8.5in × 14in)',
}

export enum SCOPE {
  ALL_PROJECTS = 'ALL_PROJECTS',
  SPECIFIC_PROJECTS = 'SPECIFIC_PROJECTS',
}

export enum STATUS {
  PUBLISHED = 'published',
  DRAFT = 'draft',
  UNPUBLISHED = 'unpublished',
}

/**
 * Document purpose — categorises a template so the system can pick the right
 * one automatically (e.g. "use the demand-letter template for this milestone").
 *
 * Existing templates are backfilled to GENERAL — they keep working unchanged.
 * Only the new automated flows (demand letter, possession letter, etc.) need
 * a specific purpose set.
 */
export enum DOCUMENT_PURPOSE {
  GENERAL = 'general',
  BOOKING_CONFIRMATION = 'booking_confirmation',
  ALLOTMENT_LETTER = 'allotment_letter',
  PAYMENT_RECEIPT = 'payment_receipt',
  DEMAND_LETTER = 'demand_letter',
  POSSESSION_LETTER = 'possession_letter',
  CANCELLATION_LETTER = 'cancellation_letter',
}
