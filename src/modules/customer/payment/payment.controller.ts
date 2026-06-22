import { Request, Response } from 'express';

import * as paymentService from '@/modules/customer/payment/payment.service';
import * as demandLetterService from '@/modules/customer/payment/demandLetter.service';
import * as paymentReceiptService from '@/modules/customer/payment/paymentReceipt.service';
import * as rulesService from '@/modules/rules/rules.service';
import catchAsync from '@/shared/utils/catchAsync';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import { UserType } from '@/shared/constants/enum.constant';
import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';

const { CustomerResponseCodes } = responseCodes;

const enforceEditCustomerFinancialRule = async (req: Request) => {
  const { userType, company } = req.user;
  const companyId = company?.id ? company.id.toString() : '';

  if (userType === UserType.ADMIN || userType === UserType.SUPERADMIN) return;
  if (!companyId) return;

  const rules = (await rulesService.getRules(
    companyId,
    'edit_customer_details',
  )) as Record<string, boolean>;

  if (!rules.edit_customer_details)
    throw new ApiError(
      defaultStatus.FORBIDDEN,
      'Editing customer financial details is disabled by company rules',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
};

export const createPayment = catchAsync(async (req: Request, res: Response) => {
  await enforceEditCustomerFinancialRule(req);
  req.body = {
    ...req.body,
    userId: req.user.id,
    customerId: req.params.id,
  };
  const payment = await paymentService.upsertPaymentTimeline(req.body);
  res.success(
    payment,
    CustomerResponseCodes.SUCCESS,
    'Payment Created Successfully',
  );
});

export const getPaymentTimelines = catchAsync(
  async (req: Request, res: Response) => {
    const payload = {
      company: req.user.company?.id,
      customerId: req.params.id as string,
    };
    const payment = await paymentService.getPaymentTimelines(payload);
    res.success(
      payment,
      CustomerResponseCodes.SUCCESS,
      'Payment Fetched Successfully',
    );
  },
);

export const sendPaymentReminder = catchAsync(async (req: Request, res: Response) => {
  await enforceEditCustomerFinancialRule(req);
  const payload = {
    companyId: req.user.company?.id ? req.user.company.id.toString() : '',
    customerId: req.params.id as string,
    stageId: req.body.stageId as string,
  };
  const result = await paymentService.sendPaymentDueReminder(payload);
  res.success(
    result,
    CustomerResponseCodes.SUCCESS,
    'Payment reminder sent successfully',
  );
});

export const addPaymentEntry = catchAsync(async (req: Request, res: Response) => {
  await enforceEditCustomerFinancialRule(req);
  const payload = {
    companyId: req.user.company?.id ? req.user.company.id.toString() : '',
    customerId: req.params.id as string,
    stageId: req.params.stageId as string,
    amount: Number(req.body.amount),
    receivedAt: req.body.receivedAt ? new Date(req.body.receivedAt) : undefined,
    bankAccountId: req.body.bankAccountId as string | undefined,
    method: req.body.method,
    note: req.body.note,
    reference: req.body.reference as string | undefined,
    userId: req.user.id,
  };
  const result = await paymentService.addPaymentEntryToStage(payload);
  res.success(
    result,
    CustomerResponseCodes.SUCCESS,
    'Payment entry added successfully',
  );
});

export const distributePayment = catchAsync(async (req: Request, res: Response) => {
  await enforceEditCustomerFinancialRule(req);
  const payload = {
    companyId: req.user.company?.id ? req.user.company.id.toString() : '',
    customerId: req.params.id as string,
    amount: Number(req.body.amount),
    receivedAt: req.body.receivedAt ? new Date(req.body.receivedAt) : undefined,
    bankAccountId: req.body.bankAccountId as string | undefined,
    method: req.body.method,
    note: req.body.note,
    reference: req.body.reference as string | undefined,
    userId: req.user.id,
  };
  const result = await paymentService.distributePaymentAcrossStages(payload);
  res.success(
    result,
    CustomerResponseCodes.SUCCESS,
    'Payment recorded successfully',
  );
});

export const updatePaymentEntry = catchAsync(async (req: Request, res: Response) => {
  await enforceEditCustomerFinancialRule(req);
  const body = req.body || {};
  if (Object.keys(body).length === 0) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'No fields to update',
      true,
      '',
      CustomerResponseCodes.COMPANY_ERROR,
    );
  }

  const updates: {
    amount?: number;
    receivedAt?: Date;
    bankAccountId?: string | null;
    method?: string;
    note?: string;
    reference?: string;
  } = {};

  if (body.amount !== undefined) updates.amount = Number(body.amount);
  if (body.receivedAt !== undefined) updates.receivedAt = new Date(body.receivedAt);
  if (body.bankAccountId !== undefined) {
    updates.bankAccountId =
      body.bankAccountId === '' || body.bankAccountId === null
        ? null
        : (body.bankAccountId as string);
  }
  if (body.method !== undefined) updates.method = body.method as string;
  if (body.note !== undefined) updates.note = body.note as string;
  if (body.reference !== undefined) updates.reference = body.reference as string;

  const result = await paymentService.updatePaymentEntry({
    companyId: req.user.company?.id ? req.user.company.id.toString() : '',
    customerId: req.params.id as string,
    stageId: req.params.stageId as string,
    entryId: req.params.entryId as string,
    updates,
    userId: req.user.id,
  });
  res.success(
    result,
    CustomerResponseCodes.SUCCESS,
    'Payment entry updated successfully',
  );
});

export const deletePaymentEntry = catchAsync(async (req: Request, res: Response) => {
  await enforceEditCustomerFinancialRule(req);
  const result = await paymentService.deletePaymentEntry({
    companyId: req.user.company?.id ? req.user.company.id.toString() : '',
    customerId: req.params.id as string,
    stageId: req.params.stageId as string,
    entryId: req.params.entryId as string,
    userId: req.user.id,
  });
  res.success(
    result,
    CustomerResponseCodes.SUCCESS,
    'Payment entry deleted successfully',
  );
});

/** PATCH every entry sharing the given reference. Supports amount-edit which
 *  triggers a re-distribute under the same reference (see service notes). */
export const updatePaymentEntriesByReference = catchAsync(
  async (req: Request, res: Response) => {
    await enforceEditCustomerFinancialRule(req);
    const body = req.body || {};

    const updates: {
      amount?: number;
      receivedAt?: Date;
      bankAccountId?: string | null;
      method?: string;
      note?: string;
    } = {};

    if (body.amount !== undefined) updates.amount = Number(body.amount);
    if (body.receivedAt !== undefined)
      updates.receivedAt = new Date(body.receivedAt);
    if (body.bankAccountId !== undefined) {
      updates.bankAccountId =
        body.bankAccountId === '' || body.bankAccountId === null
          ? null
          : (body.bankAccountId as string);
    }
    if (body.method !== undefined) updates.method = body.method as string;
    if (body.note !== undefined) updates.note = body.note as string;

    if (Object.keys(updates).length === 0)
      throw new ApiError(
        defaultStatus.BAD_REQUEST,
        'No fields to update',
        true,
        '',
        CustomerResponseCodes.COMPANY_ERROR,
      );

    const result = await paymentService.updatePaymentEntriesByReference({
      companyId: req.user.company?.id ? req.user.company.id.toString() : '',
      customerId: req.params.id as string,
      reference: req.params.reference as string,
      updates,
      userId: req.user.id,
    });
    res.success(
      result,
      CustomerResponseCodes.SUCCESS,
      'Payment entries updated successfully',
    );
  },
);

/** DELETE every entry sharing the given reference. */
export const deletePaymentEntriesByReference = catchAsync(
  async (req: Request, res: Response) => {
    await enforceEditCustomerFinancialRule(req);
    const result = await paymentService.deletePaymentEntriesByReference({
      companyId: req.user.company?.id ? req.user.company.id.toString() : '',
      customerId: req.params.id as string,
      reference: req.params.reference as string,
      userId: req.user.id,
    });
    res.success(
      result,
      CustomerResponseCodes.SUCCESS,
      'Payment entries deleted successfully',
    );
  },
);

/**
 * Resolve the HTML for a demand letter for ONE specific milestone.
 *
 * Auto-picks the company's published default Demand Letter template for the
 * customer's project unless `templateId` is passed explicitly. Returns the
 * fully shortcode-replaced HTML so the frontend can hand it to Puppeteer
 * (`/api/generate-pdf`) and then upload the resulting blob to R2.
 *
 * No mutations here — the audit-trail entry is recorded by a separate POST
 * after the upload completes (see `recordDemandLetter` below).
 */
export const resolveDemandLetter = catchAsync(
  async (req: Request, res: Response) => {
    await enforceEditCustomerFinancialRule(req);
    const result = await demandLetterService.resolveDemandLetterForStage({
      companyId: req.user.company?.id ? req.user.company.id.toString() : '',
      customerId: req.params.id as string,
      stageId: req.params.stageId as string,
      templateId: req.body?.templateId as string | undefined,
    });
    res.success(
      result,
      CustomerResponseCodes.SUCCESS,
      'Demand letter resolved successfully',
    );
  },
);

/**
 * Record a generated demand letter on the customer's audit trail. Called
 * by the frontend immediately after the upload-to-R2 succeeds.
 */
export const recordDemandLetter = catchAsync(
  async (req: Request, res: Response) => {
    await enforceEditCustomerFinancialRule(req);
    const body = req.body || {};
    const result = await demandLetterService.recordDemandLetterGenerated({
      companyId: req.user.company?.id ? req.user.company.id.toString() : '',
      customerId: req.params.id as string,
      stageId: req.params.stageId as string,
      templateId: body.templateId as string,
      templateName: body.templateName as string | undefined,
      url: body.url as string,
      userId: req.user.id,
      snapshot: body.snapshot,
    });
    res.success(
      result,
      CustomerResponseCodes.SUCCESS,
      'Demand letter recorded successfully',
    );
  },
);

/**
 * Resolve a Payment Receipt for one transaction. Caller passes either
 *   - `reference` (bulk records — every split shares one), or
 *   - `stageId + entryId` (singleton entries with no reference).
 *
 * Returns the resolved HTML + paper-size + flags for the frontend to hand
 * to /api/generate-pdf, plus a snapshot the audit-record endpoint expects.
 */
export const resolvePaymentReceipt = catchAsync(
  async (req: Request, res: Response) => {
    await enforceEditCustomerFinancialRule(req);
    const result = await paymentReceiptService.resolveReceiptForTransaction({
      companyId: req.user.company?.id ? req.user.company.id.toString() : '',
      customerId: req.params.id as string,
      reference: req.body?.reference as string | undefined,
      stageId: req.body?.stageId as string | undefined,
      entryId: req.body?.entryId as string | undefined,
      templateId: req.body?.templateId as string | undefined,
    });
    res.success(
      result,
      CustomerResponseCodes.SUCCESS,
      'Payment receipt resolved successfully',
    );
  },
);

/** Append a generated receipt to the customer's audit trail. */
export const recordPaymentReceipt = catchAsync(
  async (req: Request, res: Response) => {
    await enforceEditCustomerFinancialRule(req);
    const body = req.body || {};
    const result = await paymentReceiptService.recordReceiptGenerated({
      companyId: req.user.company?.id ? req.user.company.id.toString() : '',
      customerId: req.params.id as string,
      reference: body.reference as string,
      templateId: body.templateId as string,
      templateName: body.templateName as string | undefined,
      url: body.url as string,
      userId: req.user.id,
      snapshot: body.snapshot,
    });
    res.success(
      result,
      CustomerResponseCodes.SUCCESS,
      'Payment receipt recorded successfully',
    );
  },
);
