/**
 * Payment Receipt generation service.
 *
 * Mirrors `demandLetter.service` but scoped to a transaction (a single
 * Record-Payment that may have distributed one amount across multiple
 * milestones). One transaction = one combined receipt PDF.
 *
 * Two ways to identify the transaction:
 *   - `reference` — preferred. Every split entry of a bulk Record-Payment
 *     shares this string (auto-generated `RCP-XXXXXX` or operator-supplied
 *     UTR), so we collect all matching splits into one receipt.
 *   - `stageId + entryId` — fallback for singleton entries that have no
 *     reference (legacy data, single-stage Record-Payment). One entry =
 *     one receipt.
 *
 * Output: HTML resolved against the company's published Payment Receipt
 * template + paper-size + flags + the same audit-record companion endpoint
 * the demand letter flow uses. The frontend renders via Puppeteer
 * (/api/generate-pdf), uploads to R2, then calls the record endpoint.
 */

import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import { getObjectId } from '@/shared/utils/commonHelper';
import { CustomerPayment } from '@/modules/customer/payment/payment.model';
import { Customer } from '@/modules/customer/customer.model';
import { Documents } from '@/modules/documents/documents.model';
import { DOCUMENT_PURPOSE } from '@/modules/documents/documents.constant';
import { findDefaultTemplateForPurpose } from '@/modules/documents/documents.service';

const { CustomerResponseCodes } = responseCodes;

// ── Helpers (copied from demandLetter.service to keep these two
// resolvers independent — easy to maintain, no shared-state coupling).

const formatIndianRupee = (n: number | null | undefined): string => {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v)) return '0';
  return v.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
};

const formatLetterDate = (d: Date): string =>
  d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });

const numToWordsIndian = (num: number): string => {
  if (!Number.isFinite(num)) return '';
  const n = Math.round(Number(num));
  if (n === 0) return 'Zero';

  const ones = [
    '',
    'One',
    'Two',
    'Three',
    'Four',
    'Five',
    'Six',
    'Seven',
    'Eight',
    'Nine',
    'Ten',
    'Eleven',
    'Twelve',
    'Thirteen',
    'Fourteen',
    'Fifteen',
    'Sixteen',
    'Seventeen',
    'Eighteen',
    'Nineteen',
  ];
  const tens = [
    '',
    '',
    'Twenty',
    'Thirty',
    'Forty',
    'Fifty',
    'Sixty',
    'Seventy',
    'Eighty',
    'Ninety',
  ];

  const twoDigits = (x: number): string => {
    if (x < 20) return ones[x];
    return `${tens[Math.floor(x / 10)]}${x % 10 ? ' ' + ones[x % 10] : ''}`;
  };

  const threeDigits = (x: number): string => {
    const h = Math.floor(x / 100);
    const r = x % 100;
    return [h ? `${ones[h]} Hundred` : '', r ? twoDigits(r) : '']
      .filter(Boolean)
      .join(' ');
  };

  const parts: string[] = [];
  let rest = n;
  const crore = Math.floor(rest / 10000000);
  rest %= 10000000;
  if (crore) parts.push(`${twoDigits(crore)} Crore`);
  const lakh = Math.floor(rest / 100000);
  rest %= 100000;
  if (lakh) parts.push(`${twoDigits(lakh)} Lakh`);
  const thousand = Math.floor(rest / 1000);
  rest %= 1000;
  if (thousand) parts.push(`${twoDigits(thousand)} Thousand`);
  if (rest) parts.push(threeDigits(rest));
  return `Rupees ${parts.join(' ').trim()} Only`;
};

const replaceShortcodes = (
  html: string,
  data: Record<string, unknown>,
): string => {
  if (!html) return html;
  return html.replace(/{{\s*([^}]+)\s*}}/g, (_, key) => {
    const trimmed = String(key).trim();
    const value = data[trimmed];
    return value !== undefined && value !== null ? String(value) : '';
  });
};

const lazyBankAccount = async (id: any) => {
  if (!id) return null;
  try {
    const { BankAccount } = await import(
      '@/modules/bankAccount/bankAccount.model'
    );
    return BankAccount.findById(getObjectId(id))
      .select('bankName accountNumber ifscCode branch')
      .lean();
  } catch {
    return null;
  }
};

// ── Resolver ────────────────────────────────────────────────────────────

interface ResolvedReceipt {
  templateId: string;
  templateName: string;
  paperSize: string;
  showLogoInHeader: boolean;
  startFromHalfPage: boolean;
  companyLogo: string | null;
  resolvedHtml: string;
  /** Snapshot fields the audit-trail entry should record. */
  snapshot: {
    reference: string;
    amount: number;
    receivedAt: string;
    stageLabels: string[];
  };
}

/**
 * Resolve a Payment Receipt for one transaction. Pass `reference` to receipt
 * a bulk record (one combined receipt across every split). Pass
 * `stageId + entryId` to receipt a singleton entry.
 */
export const resolveReceiptForTransaction = async ({
  customerId,
  companyId,
  reference,
  stageId,
  entryId,
  templateId,
}: {
  customerId: string;
  companyId: string;
  reference?: string;
  stageId?: string;
  entryId?: string;
  templateId?: string;
}): Promise<ResolvedReceipt> => {
  if (!reference && (!stageId || !entryId)) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Either reference, or stageId + entryId, must be provided',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }

  // 1. Fetch the customer payment doc + populate the chain.
  const paymentDoc = await CustomerPayment.findOne({
    customerId: getObjectId(customerId as any),
    company: getObjectId(companyId as any),
  }).populate([
    {
      path: 'company',
      select: 'name logo address pincode',
      populate: [
        { path: 'area', select: 'name' },
        { path: 'city', select: 'name' },
        { path: 'state', select: 'name' },
        { path: 'country', select: 'name' },
      ],
    },
    {
      path: 'customerId',
      select: 'name email phone unitBookingOrHold contactId',
      populate: [
        {
          path: 'unitBookingOrHold',
          select: 'project unit createdAt bookingAmount',
          populate: [
            { path: 'project', select: 'projectName' },
            { path: 'unit', select: 'unitNumber block floor price' },
          ],
        },
        {
          path: 'contactId',
          select: 'addressLine1 addressLine2 pinCode',
          populate: [
            { path: 'state', select: 'name' },
            { path: 'city', select: 'name' },
            { path: 'country', select: 'name' },
          ],
        },
      ],
    },
  ]);

  if (!paymentDoc)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Payment timeline not found for this customer',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  // 2. Collect the splits making up this transaction.
  type Split = {
    stageId: string;
    stageLabel: string;
    amount: number;
    entryId: string;
    receivedAt: Date;
    method?: string;
    bankAccountId?: any;
  };

  const splits: Split[] = [];
  for (const stage of paymentDoc.timeline as any[]) {
    for (const entry of stage?.payments || []) {
      const matchByRef = reference && entry?.reference === reference;
      const matchByEntry =
        !reference &&
        stageId &&
        entryId &&
        String(stage?._id) === stageId &&
        String(entry?._id) === entryId;
      if (matchByRef || matchByEntry) {
        splits.push({
          stageId: String(stage?._id),
          stageLabel: stage?.label || '',
          amount: Number(entry?.amount || 0),
          entryId: String(entry?._id),
          receivedAt: entry?.receivedAt ? new Date(entry.receivedAt) : new Date(),
          method: entry?.method,
          bankAccountId: entry?.bankAccountId,
        });
      }
    }
  }

  if (splits.length === 0) {
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'No payment entries found for this transaction',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );
  }

  // 3. Pick the template — explicit override wins; otherwise the company's
  // published default for this project + payment_receipt purpose.
  const customer: any = paymentDoc.customerId;
  const projectIdRaw = customer?.unitBookingOrHold?.project?._id?.toString();

  const template = templateId
    ? await Documents.findOne({
        _id: getObjectId(templateId as any),
        companyId: getObjectId(companyId as any),
      })
    : await findDefaultTemplateForPurpose({
        companyId,
        projectId: projectIdRaw,
        purpose: DOCUMENT_PURPOSE.PAYMENT_RECEIPT,
      });

  if (!template) {
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'No payment receipt template configured. Set one up in Settings → Documents (Document Purpose: Payment Receipt).',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }

  // 4. Build the per-transaction shortcode payload. Use the lead/sample
  // entry for shared metadata (date, bank, method) — they're guaranteed
  // identical across splits of a bulk record.
  const sample = splits[0];
  const totalAmount = splits.reduce((s, x) => s + x.amount, 0);
  const stageLabels = splits.map((s) => s.stageLabel);
  const stageLabelsJoined = stageLabels.filter(Boolean).join(', ');

  // Per-stage breakdown ready to be displayed in the receipt body. We render
  // it as an HTML table fragment so a basic `{{against_milestones_table}}`
  // shortcode drops in cleanly.
  const againstTableHtml = `
    <table style="width:100%; border-collapse:collapse; font-size:10pt;">
      <thead>
        <tr>
          <th style="text-align:left; border-bottom:1px solid #ccc; padding:4px 6px;">Milestone</th>
          <th style="text-align:right; border-bottom:1px solid #ccc; padding:4px 6px;">Amount</th>
        </tr>
      </thead>
      <tbody>
        ${splits
          .map(
            (s) => `<tr>
            <td style="padding:4px 6px;">${s.stageLabel || '—'}</td>
            <td style="text-align:right; padding:4px 6px;">₹${formatIndianRupee(s.amount)}</td>
          </tr>`,
          )
          .join('')}
        <tr>
          <td style="padding:6px; border-top:1px solid #999; font-weight:600;">Total</td>
          <td style="text-align:right; padding:6px; border-top:1px solid #999; font-weight:600;">₹${formatIndianRupee(totalAmount)}</td>
        </tr>
      </tbody>
    </table>
  `.trim();

  const bank = await lazyBankAccount(sample.bankAccountId);
  const bankAccountDetails = bank
    ? [
        bank.bankName ? `Bank: ${bank.bankName}` : '',
        bank.accountNumber ? `A/c No: ${bank.accountNumber}` : '',
        bank.ifscCode ? `IFSC: ${bank.ifscCode}` : '',
        bank.branch ? `Branch: ${bank.branch}` : '',
      ]
        .filter(Boolean)
        .join('  •  ')
    : '';

  // Build cumulative-paid figure for the customer (sum of all paid stages),
  // then outstanding-after-receipt = totalAmount of schedule - cumulative.
  const cumulativePaid = (paymentDoc.timeline as any[]).reduce(
    (sum, s) => sum + Number(s?.paid ?? 0),
    0,
  );
  const totalSchedule = (paymentDoc.timeline as any[]).reduce(
    (sum, s) =>
      sum + Math.max(Number(s?.dueAmount ?? 0), 0) + Number(s?.paid ?? 0),
    0,
  );
  const outstandingAfter = Math.max(totalSchedule - cumulativePaid, 0);

  const company: any = paymentDoc.company;
  const booking: any = customer?.unitBookingOrHold;
  const project: any = booking?.project;
  const unit: any = booking?.unit;
  const contact: any = customer?.contactId;

  const customerAddress = (() => {
    if (!contact) return '';
    const pin =
      contact?.pinCode !== undefined && contact?.pinCode !== null
        ? String(contact.pinCode)
        : '';
    return [
      contact?.addressLine1,
      contact?.addressLine2,
      contact?.city?.name,
      contact?.state?.name,
      contact?.country?.name,
      pin,
    ]
      .filter((x) => x && String(x).trim() !== '')
      .join(', ');
  })();

  const now = new Date();

  /* eslint-disable camelcase */
  const data: Record<string, unknown> = {
    // Customer block
    customer_name: customer?.name || '',
    primary_customer_name: customer?.name || '',
    customer_email: contact?.email || customer?.email || '',
    customer_address: customerAddress,

    // Project / unit block
    project_name: project?.projectName || '',
    unit_number: unit?.unitNumber || '',
    floor: unit?.floor ?? '',
    block: unit?.block || '',
    tower: unit?.block || '',

    // Company / signatory block
    company_name: company?.name || '',
    promoter_address: (() => {
      const pin =
        company?.pincode !== undefined && company?.pincode !== null
          ? String(company.pincode)
          : '';
      return [
        company?.address,
        company?.area?.name,
        company?.city?.name,
        company?.state?.name,
        company?.country?.name,
        pin,
      ]
        .filter((x) => x && String(x).trim() !== '')
        .join(', ');
    })(),

    // Common date helpers
    current_date: formatLetterDate(now),
    receipt_date: formatLetterDate(sample.receivedAt),
    letter_date: formatLetterDate(now),

    // ── Receipt-specific shortcodes ──
    receipt_number: reference || sample.entryId,
    receipt_reference: reference || sample.entryId,
    payment_amount: formatIndianRupee(totalAmount),
    payment_amount_words: numToWordsIndian(totalAmount),
    payment_method: sample.method || '',
    bank_account_details: bankAccountDetails,
    against_milestone: stageLabelsJoined, // for singletons / single-line use
    against_milestones: stageLabelsJoined, // alias
    against_milestones_table: againstTableHtml, // multi-line breakdown
    /** True when this is a bulk record (>1 split). Templates can use a
     *  conditional render via simple string check (e.g. "yes"/""). */
    is_bulk: splits.length > 1 ? 'yes' : '',
    cumulative_paid: formatIndianRupee(cumulativePaid),
    outstanding_after_payment: formatIndianRupee(outstandingAfter),
  };
  /* eslint-enable camelcase */

  const resolvedHtml = replaceShortcodes(template.content || '', data);

  return {
    templateId: String((template as any)._id || (template as any).id),
    templateName: template.name || '',
    paperSize: template.paperSize as string,
    showLogoInHeader: Boolean(template.showLogoInHeader),
    startFromHalfPage: Boolean(template.startFromHalfPage),
    companyLogo: company?.logo || null,
    resolvedHtml,
    snapshot: {
      reference: reference || sample.entryId,
      amount: totalAmount,
      receivedAt: sample.receivedAt.toISOString(),
      stageLabels,
    },
  };
};

// ── Audit-trail recorder ────────────────────────────────────────────────

export const recordReceiptGenerated = async ({
  customerId,
  companyId,
  reference,
  templateId,
  templateName,
  url,
  userId,
  snapshot,
}: {
  customerId: string;
  companyId: string;
  /** Either the bulk reference OR the entry id for singletons — whichever
   *  identifies the transaction. Stored as-is so audit lookups work. */
  reference: string;
  templateId: string;
  templateName?: string;
  url: string;
  userId?: any;
  snapshot?: {
    amount?: number;
    receivedAt?: string;
    stageLabels?: string[];
  };
}) => {
  const entry: Record<string, unknown> = {
    reference,
    templateId: getObjectId(templateId as any),
    templateName: templateName || '',
    url,
    generatedAt: new Date(),
    ...(userId ? { generatedBy: userId } : {}),
    ...(typeof snapshot?.amount === 'number'
      ? { amount: snapshot.amount }
      : {}),
    ...(snapshot?.receivedAt
      ? { receivedAt: new Date(snapshot.receivedAt) }
      : {}),
    ...(snapshot?.stageLabels && snapshot.stageLabels.length > 0
      ? { stageLabels: snapshot.stageLabels }
      : {}),
  };

  await Customer.updateOne(
    {
      _id: getObjectId(customerId as any),
      company: getObjectId(companyId as any),
    },
    { $push: { paymentReceipts: entry } },
  );

  return { success: true, entry };
};
