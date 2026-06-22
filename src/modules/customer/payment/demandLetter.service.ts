/**
 * Demand-letter generation service.
 *
 * Two operations the customer-payment flow needs:
 *
 *  1. `resolveDemandLetter({ customerId, stageId, templateId? })`
 *     Returns the resolved HTML + paper-size + flags for one specific
 *     milestone, ready to be handed to the frontend's Puppeteer route
 *     (`/api/generate-pdf`). Picks the company's default
 *     `purpose: demand_letter` template for the customer's project unless
 *     `templateId` is explicitly passed.
 *     Validates that the stage is `overdue` or `partial` — `pending`
 *     milestones aren't yet due, so a "demand" letter doesn't apply
 *     (gentle pre-due-date reminders are a separate purpose).
 *
 *  2. `recordDemandLetterGenerated({ customerId, stageId, templateId, url })`
 *     Appends an entry to `customer.demandLetters[]` for the audit trail.
 *
 * Why two steps and not one? The actual PDF rendering uses Puppeteer which
 * lives on the frontend (`/api/generate-pdf`), and the file is uploaded to
 * R2 via a presigned URL also from the client. Doing the resolve on the
 * server keeps the shortcode logic + permission checks server-side; doing
 * the upload on the client keeps the bytes off our API node.
 */

import { Types } from 'mongoose';

import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import { getObjectId } from '@/shared/utils/commonHelper';
import { CustomerPayment } from '@/modules/customer/payment/payment.model';
import { Customer } from '@/modules/customer/customer.model';
import { Documents } from '@/modules/documents/documents.model';
import { DOCUMENT_PURPOSE } from '@/modules/documents/documents.constant';
import { findDefaultTemplateForPurpose } from '@/modules/documents/documents.service';
import { calculateStageStatus } from '@/modules/customer/payment/payment.helper';

const { CustomerResponseCodes } = responseCodes;

// ── Helpers ────────────────────────────────────────────────────────────────

const formatIndianRupee = (n: number | null | undefined): string => {
  const v = Number(n ?? 0);
  if (!Number.isFinite(v)) return '0';
  // en-IN locale handles the lakh / crore comma grouping natively.
  return v.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
};

const numToWordsIndian = (num: number): string => {
  // Light-weight implementation — covers up to crores cleanly which is all
  // we need for property amounts. Falls back to the digits if anything
  // unexpected is passed in.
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

const formatLetterDate = (d: Date): string => {
  // 02 May 2026 — matches the on-screen date format used elsewhere.
  return d.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
};

/**
 * Replace `{{ shortcode }}` placeholders in the template HTML with values
 * from `data`. Any code that ends up rendering as an empty string — either
 * because it isn't in the registry or because its source field is blank —
 * is collected into `unresolvedOut` so the caller can warn the operator.
 *
 * The "rendered as empty" definition is deliberate: operators care that a
 * placeholder came out blank, not whether it was unmapped vs unpopulated.
 * Both produce the same broken-looking PDF.
 */
const replaceShortcodes = (
  html: string,
  data: Record<string, unknown>,
  unresolvedOut?: Set<string>,
): string => {
  if (!html) return html;
  return html.replace(/{{\s*([^}]+)\s*}}/g, (_, key) => {
    const trimmed = String(key).trim();
    const value = data[trimmed];
    const stringified =
      value !== undefined && value !== null ? String(value) : '';
    if (stringified === '' && unresolvedOut) unresolvedOut.add(trimmed);
    return stringified;
  });
};

// ── Per-stage content builder ──────────────────────────────────────────────

interface ResolvedDemandLetter {
  templateId: string;
  templateName: string;
  paperSize: string;
  showLogoInHeader: boolean;
  startFromHalfPage: boolean;
  companyLogo: string | null;
  resolvedHtml: string;
  /** Shortcodes that rendered as an empty string in the resolved HTML —
   *  either unmapped in the registry or mapped to a field that was empty.
   *  Surfaced in the response so the frontend can warn the operator
   *  ("3 placeholders came out blank: project_address, …"). */
  unresolvedShortcodes: string[];
  /** Snapshot fields the audit-trail entry should record. */
  snapshot: {
    stageLabel: string;
    amountDue: number;
    daysOverdue: number;
  };
}

export const resolveDemandLetterForStage = async ({
  customerId,
  companyId,
  stageId,
  templateId,
}: {
  customerId: string;
  companyId: string;
  stageId: string;
  templateId?: string;
}): Promise<ResolvedDemandLetter> => {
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

  const stage: any = paymentDoc.timeline.id(stageId);
  if (!stage)
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'Payment milestone not found',
      true,
      '',
      CustomerResponseCodes.CUSTOMER_NOT_FOUND,
    );

  // 2. Validate stage status — demand letter only makes sense for outstanding
  //    instalments. Recompute defensively in case the stored status drifted
  //    from the underlying numbers.
  const stageDue = Number(stage?.dueAmount ?? 0);
  const stagePaid = Number(stage?.paid ?? 0);
  const stageDueDate = stage?.dueDate ? new Date(stage.dueDate) : new Date();
  const liveStatus = calculateStageStatus(stagePaid, stageDue, stageDueDate);

  if (liveStatus === 'paid') {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'This milestone is already fully paid — no demand letter needed.',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }
  // We treat "pending but not yet due" as out-of-scope for demand letters —
  // there's a separate `payment_reminder` purpose for the gentle pre-due
  // nudge (next sprint).
  if (liveStatus === 'pending') {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'This milestone is not yet due. Demand letters are for overdue or partially-paid instalments only.',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }

  // 3. Pick the template — explicit override wins; otherwise the company's
  //    published default for this project + demand_letter purpose.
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
        purpose: DOCUMENT_PURPOSE.DEMAND_LETTER,
      });

  if (!template) {
    throw new ApiError(
      defaultStatus.NOT_FOUND,
      'No demand letter template configured. Set one up in Settings → Documents (Document Purpose: Demand Letter).',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }

  // 4. Build the per-stage shortcode payload. We pull from the populated
  //    customer chain — the same fields the existing booking documents
  //    builder uses, plus the new instalment-scoped ones.
  const company: any = paymentDoc.company;
  const booking: any = customer?.unitBookingOrHold;
  const project: any = booking?.project;
  const unit: any = booking?.unit;
  const contact: any = customer?.contactId;
  const stageBank: any = stage?.bankAccountId
    ? await getStageBankAccount(stage.bankAccountId)
    : null;

  const now = new Date();
  const msPerDay = 1000 * 60 * 60 * 24;
  const daysOverdue = Math.floor(
    (now.getTime() - stageDueDate.getTime()) / msPerDay,
  );

  // Outstanding across the whole schedule (every non-paid milestone).
  const totalOutstanding = (paymentDoc.timeline as any[]).reduce(
    (sum, s) => sum + Math.max(Number(s?.dueAmount ?? 0), 0),
    0,
  );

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

  // Bank account: stitched from the populated lookup. When no bankAccountId
  // is configured on the stage (or the lookup returned null), surface a
  // visible fallback rather than silently leaving an empty placeholder —
  // operators were unable to tell whether a blank field meant "unmapped"
  // or "no bank set up".
  const bankAccountDetails = stageBank
    ? [
        stageBank.bankName ? `Bank: ${stageBank.bankName}` : '',
        stageBank.accountNumber ? `A/c No: ${stageBank.accountNumber}` : '',
        stageBank.ifscCode ? `IFSC: ${stageBank.ifscCode}` : '',
        stageBank.branch ? `Branch: ${stageBank.branch}` : '',
      ]
        .filter(Boolean)
        .join('  •  ')
    : 'Bank account not configured for this milestone';

  /* eslint-disable camelcase */
  const data: Record<string, unknown> = {
    // Customer block
    customer_name: customer?.name || '',
    primary_customer_name: customer?.name || '',
    customer_email: contact?.email || customer?.email || '',
    customer_address: customerAddress,

    // Project / unit block. `basic_price` and `booking_amount` used to be
    // raw numbers (e.g. 5000000) which rendered un-grouped in PDFs. We now
    // emit the formatted Indian-rupee string by default and keep the raw
    // numeric versions as `*_raw` aliases for any template that still does
    // arithmetic on them.
    project_name: project?.projectName || '',
    unit_number: unit?.unitNumber || '',
    floor: unit?.floor ?? '',
    block: unit?.block || '',
    tower: unit?.block || '',
    basic_price: unit?.price !== undefined ? formatIndianRupee(unit?.price) : '',
    basic_price_raw: unit?.price ?? '',
    agreement_value: formatIndianRupee(unit?.price),
    booking_amount:
      booking?.bookingAmount !== undefined
        ? formatIndianRupee(booking?.bookingAmount)
        : '',
    booking_amount_raw: booking?.bookingAmount ?? '',
    advance_amount: formatIndianRupee(booking?.bookingAmount),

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
    letter_date: formatLetterDate(now),

    // ── Demand-letter specific ──
    instalment_label: stage?.label || '',
    instalment_due_date: stageDueDate ? formatLetterDate(stageDueDate) : '',
    instalment_amount_due: formatIndianRupee(stageDue),
    instalment_amount_due_words: numToWordsIndian(stageDue),
    instalment_amount_paid_so_far: formatIndianRupee(stagePaid),
    instalment_amount_outstanding: formatIndianRupee(stageDue),
    days_overdue: String(daysOverdue),
    total_outstanding: formatIndianRupee(totalOutstanding),
    bank_account_details: bankAccountDetails,
  };
  /* eslint-enable camelcase */

  const unresolved = new Set<string>();
  const resolvedHtml = replaceShortcodes(
    template.content || '',
    data,
    unresolved,
  );

  return {
    templateId: String((template as any)._id || (template as any).id),
    templateName: template.name || '',
    paperSize: template.paperSize as string,
    showLogoInHeader: Boolean(template.showLogoInHeader),
    startFromHalfPage: Boolean(template.startFromHalfPage),
    companyLogo: company?.logo || null,
    resolvedHtml,
    unresolvedShortcodes: Array.from(unresolved).sort(),
    snapshot: {
      stageLabel: stage?.label || '',
      amountDue: stageDue,
      daysOverdue,
    },
  };
};

// Lazy import to avoid a circular dependency between the customer payment
// module and the bank-account module.
const getStageBankAccount = async (id: any): Promise<any> => {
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

// ── Audit-trail recorder ───────────────────────────────────────────────────

export const recordDemandLetterGenerated = async ({
  customerId,
  companyId,
  stageId,
  templateId,
  templateName,
  url,
  userId,
  snapshot,
}: {
  customerId: string;
  companyId: string;
  stageId: string;
  templateId: string;
  templateName?: string;
  url: string;
  userId?: any;
  snapshot?: {
    stageLabel?: string;
    amountDue?: number;
    daysOverdue?: number;
  };
}) => {
  const entry: Record<string, unknown> = {
    stageId: getObjectId(stageId as any),
    templateId: getObjectId(templateId as any),
    templateName: templateName || '',
    url,
    generatedAt: new Date(),
    ...(userId
      ? { generatedBy: userId as Types.ObjectId | string }
      : {}),
    ...(snapshot?.stageLabel ? { stageLabel: snapshot.stageLabel } : {}),
    ...(typeof snapshot?.amountDue === 'number'
      ? { amountDue: snapshot.amountDue }
      : {}),
    ...(typeof snapshot?.daysOverdue === 'number'
      ? { daysOverdue: snapshot.daysOverdue }
      : {}),
  };

  await Customer.updateOne(
    {
      _id: getObjectId(customerId as any),
      company: getObjectId(companyId as any),
    },
    { $push: { demandLetters: entry } },
  );

  return { success: true, entry };
};
