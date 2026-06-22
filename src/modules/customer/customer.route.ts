import express, { Router } from 'express';

import * as customerValidation from '@/modules/customer/customer.validation';
import * as customerController from '@/modules/customer/customer.controller';

import * as paymentController from '@/modules/customer/payment/payment.controller';
import * as paymentValidation from '@/modules/customer/payment/payment.validation';

import { validateMiddleware } from '@/shared/utils/middlewares/index';
import userAuthAndCheckPermissions from '@/modules/auth/auth.user.middleware';
import { setAuditFields } from '@/shared/middleware/setAuditFields';
import { AuditMode } from '@/shared/constants/enum.constant';

const router: Router = express.Router();

router
  .route('/')
  .get(
    userAuthAndCheckPermissions(),
    validateMiddleware(customerValidation.getCustomers),
    customerController.getCustomers,
  )
  .post(
    userAuthAndCheckPermissions(),
    validateMiddleware(customerValidation.createCustomer()),
    setAuditFields({ mode: AuditMode.CREATE, companyField: 'company' }),
    customerController.createCustomer,
  );

router
  .route('/:id/payment')
  .patch(
    userAuthAndCheckPermissions(),
    validateMiddleware(paymentValidation.upsertCustomerPaymentTimeline()),
    setAuditFields({ mode: AuditMode.CREATE, companyField: 'company' }),
    paymentController.createPayment,
  )
  .get(userAuthAndCheckPermissions(), paymentController.getPaymentTimelines);

router
  .route('/:id/payment/reminder')
  .post(
    userAuthAndCheckPermissions(),
    validateMiddleware(paymentValidation.sendPaymentReminder()),
    paymentController.sendPaymentReminder,
  );

router
  .route('/:id/payment/distribute')
  .post(
    userAuthAndCheckPermissions(),
    validateMiddleware(paymentValidation.distributePayment()),
    paymentController.distributePayment,
  );

router
  .route('/:id/payment/stages/:stageId/entries')
  .post(
    userAuthAndCheckPermissions(),
    validateMiddleware(paymentValidation.addPaymentEntry()),
    paymentController.addPaymentEntry,
  );

router
  .route('/:id/payment/stages/:stageId/entries/:entryId')
  .patch(
    userAuthAndCheckPermissions(),
    validateMiddleware(paymentValidation.updatePaymentEntry()),
    paymentController.updatePaymentEntry,
  )
  .delete(
    userAuthAndCheckPermissions(),
    validateMiddleware(paymentValidation.deletePaymentEntry()),
    paymentController.deletePaymentEntry,
  );

// Group operations — operate on every entry sharing the given reference.
// Used by Payment History to edit / delete a bulk record as one unit.
router
  .route('/:id/payment/group/:reference')
  .patch(
    userAuthAndCheckPermissions(),
    validateMiddleware(paymentValidation.updatePaymentEntriesByReference()),
    paymentController.updatePaymentEntriesByReference,
  )
  .delete(
    userAuthAndCheckPermissions(),
    validateMiddleware(paymentValidation.deletePaymentEntriesByReference()),
    paymentController.deletePaymentEntriesByReference,
  );

// Demand letter generation for one specific milestone — two-step flow:
// `/resolve` returns the shortcode-replaced HTML for the frontend to render
// via Puppeteer + upload to R2; `/record` is called after the upload to
// append the URL to the customer's demand-letter audit trail.
router
  .route('/:id/payment/stages/:stageId/demand-letter/resolve')
  .post(
    userAuthAndCheckPermissions(),
    validateMiddleware(paymentValidation.resolveDemandLetter()),
    paymentController.resolveDemandLetter,
  );

router
  .route('/:id/payment/stages/:stageId/demand-letter/record')
  .post(
    userAuthAndCheckPermissions(),
    validateMiddleware(paymentValidation.recordDemandLetter()),
    paymentController.recordDemandLetter,
  );

// Payment receipt — same two-step flow as demand letter. The receipt is
// scoped to a transaction (reference for bulk records, entry id for
// singletons), not a milestone — so the route lives one level up.
router
  .route('/:id/payment/receipt/resolve')
  .post(
    userAuthAndCheckPermissions(),
    validateMiddleware(paymentValidation.resolvePaymentReceipt()),
    paymentController.resolvePaymentReceipt,
  );

router
  .route('/:id/payment/receipt/record')
  .post(
    userAuthAndCheckPermissions(),
    validateMiddleware(paymentValidation.recordPaymentReceipt()),
    paymentController.recordPaymentReceipt,
  );

router
  .route('/:id')
  .get(
    userAuthAndCheckPermissions(),
    validateMiddleware(customerValidation.getCustomerById),
    customerController.getCustomerById,
  )
  .patch(
    userAuthAndCheckPermissions(),
    validateMiddleware(customerValidation.updateCustomer()),
    setAuditFields({ mode: AuditMode.UPDATE, companyField: 'company' }),
    customerController.updateCustomer,
  )
  .delete(
    userAuthAndCheckPermissions(),
    validateMiddleware(customerValidation.deleteCustomerById),
    customerController.deleteCustomerById,
  );

router
  .route('/:id/document-status')
  .patch(
    userAuthAndCheckPermissions(),
    validateMiddleware(customerValidation.updateCustomerDocumentStatus),
    setAuditFields({ mode: AuditMode.UPDATE, companyField: 'company' }),
    customerController.updateCustomerDocumentStatus,
  );

router
  .route('/:id/cancel-booking')
  .post(
    userAuthAndCheckPermissions(),
    validateMiddleware(customerValidation.cancelCustomerBooking),
    customerController.cancelCustomerBooking,
  );

router
  .route('/:id/bank-loan')
  .delete(
    userAuthAndCheckPermissions(),
    customerController.removeCustomerBankLoan,
  );

export default router;
