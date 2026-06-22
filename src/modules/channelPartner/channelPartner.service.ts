import { ApiError } from '@/shared/utils/errors';
import { defaultStatus } from '@/shared/utils/responseCode/httpStatusAlias';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import { getObjectId } from '@/shared/utils/commonHelper';
import { CPCompany, CPContact, CPPayment } from './channelPartner.model';
import {
  NewCPCompany,
  UpdateCPCompanyBody,
  NewCPContact,
  UpdateCPContactBody,
  NewCPPayment,
  QueryFilter,
  ICPCompanyDoc,
  ICPContactDoc,
  ICPPaymentDoc,
} from './channelPartner.interface';
import { PaginateOptions } from '@/shared/utils/plugins/paginate/paginate';
import { Types, FilterQuery } from 'mongoose';
import { UnitBookingOrHold } from '@/modules/activity/unitBookingOrHold/unitBookingOrHold.model';
import { Customer } from '@/modules/customer/customer.model';
import { Lead } from '@/modules/lead/lead.model';
import { CustomerPayment } from '@/modules/customer/payment/payment.model';

const { ChannelPartnerResponseCodes } = responseCodes;

// ===================== CP Company =====================

export const createCPCompany = async (
  data: NewCPCompany & { primaryContacts?: any[] },
): Promise<ICPCompanyDoc> => {
  const existing = await CPCompany.findOne({
    company: data.company,
    companyName: data.companyName,
  });

  if (existing)
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'Channel partner company with this name already exists',
      true,
      '',
      ChannelPartnerResponseCodes.CHANNELPARTNER_ALREADY_EXISTS,
    );

  const { primaryContacts, ...companyData } = data;
  const cpCompany = await CPCompany.create(companyData);

  if (primaryContacts && primaryContacts.length > 0) {
    const contactDocs = primaryContacts.map((contact, index) => ({
      firstName: contact.firstName,
      lastName: contact.lastName || '',
      phone: contact.phone || [
        {
          countryCode: parseInt(
            contact.countryCode?.replace('+', '') || '91',
            10,
          ),
          number: parseInt(contact.phone, 10),
          isPrimary: true,
        },
      ],
      email: contact.email || '',
      isPrimary: index === 0 || contact.isPrimary === true,
      status: 'Active' as const,
      cpCompany: cpCompany._id,
      company: data.company,
      createdBy: data.createdBy,
      updatedBy: data.updatedBy,
    }));

    await CPContact.insertMany(contactDocs);
  }

  return cpCompany;
};

export const getCPCompanyById = async (id: string): Promise<ICPCompanyDoc> => {
  const cpCompany = await CPCompany.findById(id).populate([
    { path: 'createdBy', select: 'firstName lastName' },
    { path: 'updatedBy', select: 'firstName lastName' },
  ]);

  if (!cpCompany)
    throw new ApiError(
      defaultStatus.OK,
      'Channel partner company not found',
      true,
      '',
      ChannelPartnerResponseCodes.CHANNELPARTNER_NOT_FOUND,
    );

  const contactCount = await CPContact.countDocuments({
    cpCompany: cpCompany._id,
    status: 'Active',
  });

  const primaryContact = await CPContact.findOne({
    cpCompany: cpCompany._id,
    isPrimary: true,
  });

  const payments = await CPPayment.aggregate([
    { $match: { cpCompany: cpCompany._id } },
    {
      $group: {
        _id: null,
        totalPaid: { $sum: '$amountPaid' },
        lastPaymentDate: { $max: '$paymentDate' },
      },
    },
  ]);

  const totalPaid = payments[0]?.totalPaid || 0;
  const lastPaymentDate = payments[0]?.lastPaymentDate || null;

  const cpContactIds = await CPContact.find({
    cpCompany: cpCompany._id,
  }).distinct('_id');

  const baseRate = cpCompany.baseCommissionRate || 0;
  const minPaymentPct =
    (cpCompany as any).minPaymentPercentForCommission || 0;

  let totalUnitsSold = 0;
  let totalSalesValue = 0;
  let totalCommissionGenerated = 0;
  let totalCommissionEligible = 0;

  if (cpContactIds.length > 0) {
    // Pull all CP bookings with the unit populated so we can compute each
    // unit's base price (size x price) without extra round trips.
    const bookings = await UnitBookingOrHold.find({
      cpContact: { $in: cpContactIds },
      action: 'book',
    })
      .populate({ path: 'unit', select: 'size price' })
      .lean();

    totalUnitsSold = bookings.length;

    // Map booking id -> customer id via the Customer doc.
    const bookingOids = bookings.map((b: any) => b._id);
    const customerDocs = await Customer.find({
      unitBookingOrHold: { $in: bookingOids },
    })
      .select('_id unitBookingOrHold')
      .lean();

    const bookingToCustomer = new Map<string, string>();
    for (const c of customerDocs as any[]) {
      if (c.unitBookingOrHold)
        bookingToCustomer.set(
          c.unitBookingOrHold.toString(),
          c._id.toString(),
        );
    }

    // Pull paid-so-far per customer.
    const customerOids = customerDocs
      .map((c: any) => c._id)
      .filter(Boolean);
    const customerPayments = customerOids.length
      ? await CustomerPayment.find({ customerId: { $in: customerOids } })
          .select('customerId totalAmount paidAmount')
          .lean()
      : [];

    // Map each customer to their CustomerPayment totalAmount + paidAmount —
    // same source the /customers/:id page uses.
    const customerToTotals = new Map<
      string,
      { totalAmount: number; paidAmount: number }
    >();
    for (const p of customerPayments as any[]) {
      if (!p.customerId) continue;
      const key = p.customerId.toString();
      const prev = customerToTotals.get(key) || {
        totalAmount: 0,
        paidAmount: 0,
      };
      customerToTotals.set(key, {
        totalAmount: prev.totalAmount + (p.totalAmount || 0),
        paidAmount: prev.paidAmount + (p.paidAmount || 0),
      });
    }

    // Per-booking: compute commission on sales value, decide eligibility.
    for (const b of bookings as any[]) {
      const customerId = bookingToCustomer.get(b._id.toString());
      const totals = customerId ? customerToTotals.get(customerId) : undefined;

      const saleValue = totals?.totalAmount || b.bookingAmount || 0;
      totalSalesValue += saleValue;

      // Commission = saleValue × rate (matches the Sales tab column).
      const commission = (saleValue * baseRate) / 100;
      totalCommissionGenerated += commission;

      // Eligibility uses the paid % against sales value — same % shown on
      // the customer page.
      let eligible = false;
      if (minPaymentPct <= 0) {
        eligible = true;
      } else if (saleValue > 0 && totals) {
        const paidPct = (totals.paidAmount / saleValue) * 100;
        eligible = paidPct >= minPaymentPct;
      }
      // If sales value is unknown AND a threshold is set, treat as NOT
      // eligible (defer commission until CustomerPayment is created).

      if (eligible) totalCommissionEligible += commission;
    }
  }

  const totalCommissionAwaitingCustomerPayment = Math.max(
    0,
    totalCommissionGenerated - totalCommissionEligible,
  );
  const totalCommissionPending = Math.max(
    0,
    totalCommissionEligible - totalPaid,
  );

  const result = cpCompany.toObject();
  return {
    ...result,
    contactCount,
    primaryContactName: primaryContact
      ? `${primaryContact.firstName} ${primaryContact.lastName || ''}`.trim()
      : null,
    primaryContactPhone: primaryContact?.phone?.[0]
      ? `+${primaryContact.phone[0].countryCode} ${primaryContact.phone[0].number}`
      : null,
    primaryContactEmail: primaryContact?.email || null,
    totalCommissionGenerated,
    totalCommissionEligible,
    totalCommissionPaid: totalPaid,
    totalCommissionPending,
    totalCommissionAwaitingCustomerPayment,
    totalUnitsSold,
    totalSalesValue,
    lastPaymentDate,
  } as any;
};

export const queryCPCompanies = async (
  rawFilter: QueryFilter,
  options: PaginateOptions,
) => {
  const filter: FilterQuery<ICPCompanyDoc> = {};

  if (rawFilter.companyId) filter.company = getObjectId(rawFilter.companyId);

  if (rawFilter.status) filter.status = rawFilter.status;

  if (rawFilter.search) {
    const searchRegex = new RegExp(rawFilter.search, 'i');
    filter.$or = [
      { companyName: searchRegex },
      { city: searchRegex },
      { address: searchRegex },
    ];
  }

  const results = await CPCompany.paginate(filter, options);
  const docs = results.results || results.docs || [];

  const enriched = await Promise.all(
    docs.map(async (doc: any) => {
      const cpId = doc._id || doc.id;

      const contactCount = await CPContact.countDocuments({
        cpCompany: cpId,
        status: 'Active',
      });

      const primaryContact = await CPContact.findOne({
        cpCompany: cpId,
        isPrimary: true,
      });

      const payments = await CPPayment.aggregate([
        { $match: { cpCompany: new Types.ObjectId(cpId) } },
        {
          $group: {
            _id: null,
            totalPaid: { $sum: '$amountPaid' },
          },
        },
      ]);

      // Sales till date + last sale date for this CP firm.
      // We count UnitBookingOrHold docs with action='book' where the linked
      // cpContact belongs to this CP firm. Same pattern as getCPCompanyById.
      const cpContactIds = await CPContact.find({ cpCompany: cpId }).distinct(
        '_id',
      );

      let bookingsTillNow = 0;
      let lastBookingDate: Date | null = null;

      if (cpContactIds.length > 0) {
        const salesAgg = await UnitBookingOrHold.aggregate([
          {
            $match: {
              cpContact: { $in: cpContactIds },
              action: 'book',
            },
          },
          {
            $group: {
              _id: null,
              count: { $sum: 1 },
              lastBookingDate: { $max: '$createdAt' },
            },
          },
        ]);

        bookingsTillNow = salesAgg[0]?.count || 0;
        lastBookingDate = salesAgg[0]?.lastBookingDate || null;
      }

      const obj = typeof doc.toObject === 'function' ? doc.toObject() : doc;
      return {
        ...obj,
        contactCount,
        primaryContactName: primaryContact
          ? `${primaryContact.firstName} ${primaryContact.lastName || ''}`.trim()
          : null,
        primaryContactPhone: primaryContact?.phone?.[0]
          ? `+${primaryContact.phone[0].countryCode} ${primaryContact.phone[0].number}`
          : null,
        totalCommissionPaid: payments[0]?.totalPaid || 0,
        bookingsTillNow,
        lastBookingDate,
      };
    }),
  );

  return { ...results, results: enriched, docs: enriched };
};

export const updateCPCompany = async (
  id: string,
  updateData: UpdateCPCompanyBody,
): Promise<ICPCompanyDoc | null> => {
  const cpCompany = await CPCompany.findById(id);

  if (!cpCompany)
    throw new ApiError(
      defaultStatus.OK,
      'Channel partner company not found',
      true,
      '',
      ChannelPartnerResponseCodes.CHANNELPARTNER_NOT_FOUND,
    );

  Object.assign(cpCompany, updateData);
  await cpCompany.save();
  return cpCompany;
};

export const deleteCPCompany = async (id: string): Promise<boolean> => {
  const cpCompany = await CPCompany.findById(id);

  if (!cpCompany)
    throw new ApiError(
      defaultStatus.OK,
      'Channel partner company not found',
      true,
      '',
      ChannelPartnerResponseCodes.CHANNELPARTNER_NOT_FOUND,
    );

  // Collect every CPContact under this firm so we can null out their refs
  // on leads and bookings before the contacts are deleted. Bookings/sales
  // and customer records stay intact — only CP attribution is cleared.
  const contactIds = await CPContact.find({
    cpCompany: cpCompany._id,
  }).distinct('_id');

  if (contactIds.length > 0) {
    await Lead.updateMany(
      { cpContact: { $in: contactIds } },
      { $unset: { cpContact: '' } },
    );
    await UnitBookingOrHold.updateMany(
      { cpContact: { $in: contactIds } },
      { $unset: { cpContact: '' } },
    );
  }

  await CPContact.deleteMany({ cpCompany: cpCompany._id });
  await CPPayment.deleteMany({ cpCompany: cpCompany._id });
  await cpCompany.deleteOne();
  return true;
};

export const bulkUpdateCPCompanyStatus = async (
  ids: string[],
  status: 'Active' | 'Inactive',
): Promise<number> => {
  const result = await CPCompany.updateMany(
    { _id: { $in: ids.map((id) => getObjectId(id)) } },
    { $set: { status } },
  );
  return result.modifiedCount;
};

export const bulkDeleteCPCompanies = async (ids: string[]): Promise<number> => {
  const objectIds = ids.map((id) => getObjectId(id));

  const contactIds = await CPContact.find({
    cpCompany: { $in: objectIds },
  }).distinct('_id');

  if (contactIds.length > 0) {
    await Lead.updateMany(
      { cpContact: { $in: contactIds } },
      { $unset: { cpContact: '' } },
    );
    await UnitBookingOrHold.updateMany(
      { cpContact: { $in: contactIds } },
      { $unset: { cpContact: '' } },
    );
  }

  await CPContact.deleteMany({ cpCompany: { $in: objectIds } });
  await CPPayment.deleteMany({ cpCompany: { $in: objectIds } });
  const result = await CPCompany.deleteMany({ _id: { $in: objectIds } });
  return result.deletedCount;
};

// ===================== CP Contact =====================

export const createCPContacts = async (
  cpCompanyId: string | Types.ObjectId,
  contacts: Array<
    Omit<NewCPContact, 'cpCompany' | 'company'> & { company?: Types.ObjectId }
  >,
  companyId: Types.ObjectId,
  createdBy?: Types.ObjectId,
): Promise<ICPContactDoc[]> => {
  const cpCompany = await CPCompany.findById(cpCompanyId);
  if (!cpCompany)
    throw new ApiError(
      defaultStatus.OK,
      'Channel partner company not found',
      true,
      '',
      ChannelPartnerResponseCodes.CHANNELPARTNER_NOT_FOUND,
    );

  const hasPrimary = contacts.some((c) => c.isPrimary === true);
  if (hasPrimary)
    await CPContact.updateMany(
      { cpCompany: cpCompany._id, isPrimary: true },
      { $set: { isPrimary: false } },
    );

  const contactDocs = contacts.map((contact) => ({
    ...contact,
    cpCompany: cpCompany._id,
    company: companyId,
    createdBy,
    updatedBy: createdBy,
  }));

  const created = await CPContact.insertMany(contactDocs);
  return created as ICPContactDoc[];
};

export const queryCPContacts = async (
  rawFilter: QueryFilter,
  options: PaginateOptions,
) => {
  const filter: FilterQuery<ICPContactDoc> = {};

  if (rawFilter.cpCompany) filter.cpCompany = getObjectId(rawFilter.cpCompany);

  if (rawFilter.companyId) filter.company = getObjectId(rawFilter.companyId);

  if (rawFilter.status) filter.status = rawFilter.status;

  if (rawFilter.search) {
    const searchRegex = new RegExp(rawFilter.search, 'i');
    filter.$or = [
      { firstName: searchRegex },
      { lastName: searchRegex },
      { email: searchRegex },
    ];
  }

  const results = await CPContact.paginate(filter, options);
  const docs = results.results || results.docs || [];

  // Enrich each contact with sales count + last sale date.
  // Bookings are linked to contacts via UnitBookingOrHold.cpContact.
  // NOTE: paginate's toJSON strips `_id` and returns `id` as a string. Cast
  // back to ObjectId before the aggregate $match or the comparison fails.
  if (docs.length > 0) {
    const contactIdStrings = docs
      .map((d: any) => String(d._id || d.id || ''))
      .filter(Boolean);
    const contactIdOids = contactIdStrings.map(
      (s: string) => new Types.ObjectId(s),
    );

    const salesAgg = await UnitBookingOrHold.aggregate([
      {
        $match: {
          cpContact: { $in: contactIdOids },
          action: 'book',
        },
      },
      {
        $group: {
          _id: '$cpContact',
          count: { $sum: 1 },
          lastBookingDate: { $max: '$createdAt' },
        },
      },
    ]);

    const salesByContact = new Map<string, any>();
    for (const row of salesAgg) {
      if (row._id) salesByContact.set(row._id.toString(), row);
    }

    const enriched = docs.map((doc: any) => {
      const obj = typeof doc.toObject === 'function' ? doc.toObject() : doc;
      const sales = salesByContact.get(String(obj._id || obj.id));
      return {
        ...obj,
        bookingsTillNow: sales?.count || 0,
        lastBookingDate: sales?.lastBookingDate || null,
      };
    });

    return { ...results, results: enriched, docs: enriched };
  }

  return results;
};

export const updateCPContact = async (
  id: string,
  updateData: UpdateCPContactBody,
): Promise<ICPContactDoc | null> => {
  const contact = await CPContact.findById(id);

  if (!contact)
    throw new ApiError(
      defaultStatus.OK,
      'Channel partner contact not found',
      true,
      '',
      ChannelPartnerResponseCodes.CHANNELPARTNER_NOT_FOUND,
    );

  if (updateData.isPrimary === true)
    await CPContact.updateMany(
      { cpCompany: contact.cpCompany, _id: { $ne: contact._id } },
      { $set: { isPrimary: false } },
    );

  Object.assign(contact, updateData);
  await contact.save();
  return contact;
};

export const deleteCPContact = async (id: string): Promise<boolean> => {
  const contact = await CPContact.findById(id);

  if (!contact)
    throw new ApiError(
      defaultStatus.OK,
      'Channel partner contact not found',
      true,
      '',
      ChannelPartnerResponseCodes.CHANNELPARTNER_NOT_FOUND,
    );

  // Null out refs on leads/bookings so those records keep all their data but
  // lose the CP attribution (the field is optional on both schemas).
  await Lead.updateMany(
    { cpContact: contact._id },
    { $unset: { cpContact: '' } },
  );
  await UnitBookingOrHold.updateMany(
    { cpContact: contact._id },
    { $unset: { cpContact: '' } },
  );

  await contact.deleteOne();
  return true;
};

// ===================== CP Payment =====================

export const recordPayment = async (data: NewCPPayment): Promise<any> => {
  const cpCompany = await CPCompany.findById(data.cpCompany);

  if (!cpCompany)
    throw new ApiError(
      defaultStatus.OK,
      'Channel partner company not found',
      true,
      '',
      ChannelPartnerResponseCodes.CHANNELPARTNER_NOT_FOUND,
    );

  // Strict invariant: Σ(allocations.amount) must equal amountPaid when any
  // allocation lines are provided. Zero-length allocations = lump sum (treated
  // as unallocated; won't show in per-sale paid-so-far until applied).
  assertAllocationsBalance(data.allocations, data.amountPaid);

  const payment = await CPPayment.create(data);
  return payment;
};

// Compare payment amount vs Σ(allocations) in paise so floating-point drift on
// rupee values can't mask a mismatch. Tolerate ≤1 paisa drift after rounding.
const assertAllocationsBalance = (
  allocations: ReadonlyArray<{ amount?: number | null }> | undefined,
  amountPaid: number,
) => {
  const lines = allocations || [];
  if (lines.length === 0) return;
  const sumPaise = lines.reduce(
    (acc, a) => acc + Math.round((Number(a.amount) || 0) * 100),
    0,
  );
  const amountPaise = Math.round((Number(amountPaid) || 0) * 100);
  if (Math.abs(sumPaise - amountPaise) > 1) {
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      `Allocations total (${sumPaise / 100}) does not match payment amount (${amountPaid}).`,
      true,
      '',
      ChannelPartnerResponseCodes.CHANNELPARTNER_ERROR ??
        ChannelPartnerResponseCodes.KEY,
    );
  }
};

export const updatePayment = async (
  paymentId: string,
  data: Partial<NewCPPayment>,
): Promise<any> => {
  const existing = await CPPayment.findById(paymentId);
  if (!existing)
    throw new ApiError(
      defaultStatus.OK,
      'Payment not found',
      true,
      '',
      ChannelPartnerResponseCodes.CHANNELPARTNER_NOT_FOUND,
    );

  // If caller is updating either amount or allocations, re-verify the
  // Σ(allocations) === amountPaid invariant against the merged state.
  const nextAmount =
    data.amountPaid != null ? data.amountPaid : existing.amountPaid;
  const nextAllocations =
    data.allocations != null ? data.allocations : existing.allocations || [];
  assertAllocationsBalance(nextAllocations, nextAmount);

  Object.assign(existing, data);
  await existing.save();
  return existing;
};

export const deletePayment = async (paymentId: string): Promise<void> => {
  const existing = await CPPayment.findById(paymentId);
  if (!existing)
    throw new ApiError(
      defaultStatus.OK,
      'Payment not found',
      true,
      '',
      ChannelPartnerResponseCodes.CHANNELPARTNER_NOT_FOUND,
    );
  await existing.deleteOne();
};

// ---------- Commission Ledger ----------
// Per-sale view: commission earned, paid so far (from allocations), pending,
// and status. One row per booking/sale linked to this CP firm.
export const queryCPCommissionLedger = async (cpCompanyId: string) => {
  const cpCompanyOid = getObjectId(cpCompanyId);

  const cpCompanyDoc = await CPCompany.findById(cpCompanyOid).select(
    'baseCommissionRate minPaymentPercentForCommission companyName',
  );
  if (!cpCompanyDoc)
    throw new ApiError(
      defaultStatus.OK,
      'Channel partner company not found',
      true,
      '',
      ChannelPartnerResponseCodes.CHANNELPARTNER_NOT_FOUND,
    );

  const baseRate = cpCompanyDoc.baseCommissionRate || 0;
  const minPaymentPct =
    (cpCompanyDoc as any).minPaymentPercentForCommission || 0;

  const cpContactIds = await CPContact.find({
    cpCompany: cpCompanyOid,
  }).distinct('_id');

  if (cpContactIds.length === 0)
    return { results: [], totalResults: 0 };

  // All sales (confirmed bookings) tied to this CP firm.
  const bookings = await UnitBookingOrHold.find({
    cpContact: { $in: cpContactIds },
    action: 'book',
  })
    .populate({ path: 'unit', select: 'unitNumber block size price' })
    .populate({ path: 'project', select: 'projectName' })
    .populate({ path: 'lead', select: 'contactDetails contact' })
    .populate({ path: 'cpContact', select: 'firstName lastName' })
    .sort({ createdAt: 1 })
    .lean();

  if (bookings.length === 0) return { results: [], totalResults: 0 };

  // Lookup customer + CustomerPayment (for salesValue + eligibility).
  const bookingOids = bookings.map((b: any) => b._id);
  const customerDocs = await Customer.find({
    unitBookingOrHold: { $in: bookingOids },
  })
    .select('_id unitBookingOrHold')
    .lean();

  const bookingToCustomer = new Map<string, string>();
  for (const c of customerDocs as any[]) {
    if (c.unitBookingOrHold)
      bookingToCustomer.set(
        c.unitBookingOrHold.toString(),
        c._id.toString(),
      );
  }

  const customerOids = customerDocs.map((c: any) => c._id).filter(Boolean);
  const customerPayments = customerOids.length
    ? await CustomerPayment.find({ customerId: { $in: customerOids } })
        .select('customerId totalAmount paidAmount')
        .lean()
    : [];

  const customerToTotals = new Map<
    string,
    { totalAmount: number; paidAmount: number }
  >();
  for (const p of customerPayments as any[]) {
    if (!p.customerId) continue;
    const key = p.customerId.toString();
    const prev = customerToTotals.get(key) || { totalAmount: 0, paidAmount: 0 };
    customerToTotals.set(key, {
      totalAmount: prev.totalAmount + (p.totalAmount || 0),
      paidAmount: prev.paidAmount + (p.paidAmount || 0),
    });
  }

  // Sum CPPayment.allocations.amount per booking — this is "paid so far" to
  // the CP for each sale.
  const allocationsAgg = await CPPayment.aggregate([
    { $match: { cpCompany: cpCompanyOid } },
    { $unwind: '$allocations' },
    {
      $group: {
        _id: '$allocations.booking',
        paidSoFar: { $sum: '$allocations.amount' },
      },
    },
  ]);

  const bookingToPaid = new Map<string, number>();
  for (const row of allocationsAgg) {
    if (row._id) bookingToPaid.set(row._id.toString(), row.paidSoFar || 0);
  }

  const results = bookings.map((b: any) => {
    const bookingId = String(b._id);
    const customerId = bookingToCustomer.get(bookingId);
    const totals = customerId ? customerToTotals.get(customerId) : undefined;

    const salesValue = totals?.totalAmount || b.bookingAmount || 0;
    const paidAmount = totals?.paidAmount || 0;
    const paidPct =
      salesValue > 0 ? Math.round((paidAmount / salesValue) * 100) : 0;

    const eligible = minPaymentPct <= 0 || paidPct >= minPaymentPct;
    const rawCommission = baseRate > 0 ? (salesValue * baseRate) / 100 : 0;
    const commissionAmount = eligible ? rawCommission : 0;

    const paidSoFar = bookingToPaid.get(bookingId) || 0;
    const pendingAmount = Math.max(0, commissionAmount - paidSoFar);

    let status: 'Pending' | 'Partially Paid' | 'Paid';
    if (commissionAmount === 0 && paidSoFar === 0) status = 'Pending';
    else if (paidSoFar >= commissionAmount && commissionAmount > 0)
      status = 'Paid';
    else if (paidSoFar > 0) status = 'Partially Paid';
    else status = 'Pending';

    return {
      id: bookingId,
      bookingId,
      unit: b.unit
        ? {
            id: b.unit._id,
            unitNumber: b.unit.unitNumber,
            block: b.unit.block,
          }
        : null,
      project: b.project
        ? {
            id: b.project._id,
            projectName: b.project.projectName,
          }
        : null,
      lead: b.lead
        ? {
            id: b.lead._id,
            contactDetails: b.lead.contactDetails,
            contact: b.lead.contact,
          }
        : null,
      cpContact: b.cpContact
        ? {
            id: b.cpContact._id,
            firstName: b.cpContact.firstName,
            lastName: b.cpContact.lastName,
          }
        : null,
      salesValue,
      commissionAmount,
      commissionEligible: eligible,
      commissionRate: baseRate,
      paidSoFar,
      pendingAmount,
      status,
      createdAt: b.createdAt,
    };
  });

  return { results, totalResults: results.length };
};

export const queryPayments = async (
  rawFilter: QueryFilter,
  options: PaginateOptions,
) => {
  const filter: FilterQuery<ICPPaymentDoc> = {};

  if (rawFilter.cpCompany) filter.cpCompany = getObjectId(rawFilter.cpCompany);

  if (rawFilter.companyId) filter.company = getObjectId(rawFilter.companyId);

  const paged = (await CPPayment.paginate(filter, {
    ...options,
    sortBy: options.sortBy || 'paymentDate:desc',
    populate: options.populate || 'createdBy:firstName,lastName',
  } as PaginateOptions)) as any;

  const results = paged?.results || [];

  // Collect every booking id referenced in any allocation, then hydrate them
  // with unit (unitNumber, block) + project (projectName) so the frontend can
  // render "Adjusted Against" lines without extra round trips.
  const bookingIdSet = new Set<string>();
  for (const payment of results) {
    for (const alloc of payment.allocations || []) {
      const raw =
        typeof alloc.booking === 'string'
          ? alloc.booking
          : alloc.booking?._id?.toString?.() ||
            alloc.booking?.id?.toString?.() ||
            (alloc.booking != null ? String(alloc.booking) : '');
      if (raw && Types.ObjectId.isValid(raw)) bookingIdSet.add(raw);
    }
  }

  let bookingMap = new Map<string, any>();
  if (bookingIdSet.size > 0) {
    const bookingDocs = await UnitBookingOrHold.find({
      _id: { $in: Array.from(bookingIdSet).map((id) => new Types.ObjectId(id)) },
    })
      .populate({ path: 'unit', select: 'unitNumber block' })
      .populate({ path: 'project', select: 'projectName' })
      .select('unit project')
      .lean();

    bookingMap = new Map(
      (bookingDocs as any[]).map((b) => [b._id.toString(), b]),
    );
  }

  const enrichedResults = results.map((payment: any) => {
    const allocations = (payment.allocations || []).map((alloc: any) => {
      const bookingId =
        typeof alloc.booking === 'string'
          ? alloc.booking
          : alloc.booking?._id?.toString?.() ||
            alloc.booking?.id?.toString?.() ||
            (alloc.booking != null ? String(alloc.booking) : '');
      const booking = bookingId ? bookingMap.get(bookingId) : null;
      return {
        ...alloc,
        booking: booking
          ? {
              id: booking._id?.toString?.() || bookingId,
              unit: booking.unit
                ? {
                    id: booking.unit._id?.toString?.(),
                    unitNumber: booking.unit.unitNumber,
                    block: booking.unit.block,
                  }
                : null,
              project: booking.project
                ? {
                    id: booking.project._id?.toString?.(),
                    projectName: booking.project.projectName,
                  }
                : null,
            }
          : { id: bookingId || null, unit: null, project: null },
      };
    });
    return { ...payment, allocations };
  });

  return { ...paged, results: enrichedResults };
};

// ===================== CP Sales =====================

export const queryCPSales = async (
  rawFilter: QueryFilter & { search?: string },
  options: PaginateOptions,
) => {
  if (!rawFilter.cpCompany)
    throw new ApiError(
      defaultStatus.BAD_REQUEST,
      'cpCompany is required',
      true,
      '',
      ChannelPartnerResponseCodes.CHANNELPARTNER_NOT_FOUND,
    );

  const cpContactIds = await CPContact.find({
    cpCompany: getObjectId(rawFilter.cpCompany),
  }).distinct('_id');

  if (cpContactIds.length === 0)
    return {
      results: [],
      page: Number(options.page) || 1,
      limit: Number(options.limit) || 10,
      totalPages: 0,
      totalResults: 0,
    };

  const filter: FilterQuery<any> = {
    cpContact: { $in: cpContactIds },
    action: 'book',
  };

  const paginateOptions: PaginateOptions = {
    ...options,
    sortBy: options.sortBy || 'createdAt:desc',
    // Populate: unit needs size + price for basePrice calc; lead-contact phone
    // array has countryCode + number for customer display. Keep projectName +
    // unitNumber + soldBy + cpContact as before.
    populate:
      'lead-contactDetails,contact:name,phone;project:projectName;unit:unitNumber,block,size,price;soldBy:firstName,lastName;cpContact:firstName,lastName,cpCompany',
  };

  const result = await UnitBookingOrHold.paginate(filter, paginateOptions);

  const docs = result.results || result.docs || [];

  const cpCompanyDoc = await CPCompany.findById(
    getObjectId(rawFilter.cpCompany),
  ).select('baseCommissionRate companyName minPaymentPercentForCommission');

  const baseRate = cpCompanyDoc?.baseCommissionRate || 0;
  const minPaymentPct =
    (cpCompanyDoc as any)?.minPaymentPercentForCommission || 0;

  // Map booking _id -> customer _id (for looking up CustomerPayment later).
  const bookingOids = docs
    .map((d: any) => (d._id || d.id ? new Types.ObjectId(String(d._id || d.id)) : null))
    .filter(Boolean) as Types.ObjectId[];

  const customerDocs = bookingOids.length
    ? await Customer.find({ unitBookingOrHold: { $in: bookingOids } })
        .select('_id unitBookingOrHold')
        .lean()
    : [];

  const bookingToCustomer = new Map<string, string>();
  for (const c of customerDocs as any[]) {
    if (c.unitBookingOrHold)
      bookingToCustomer.set(
        c.unitBookingOrHold.toString(),
        c._id.toString(),
      );
  }

  // Pull each customer's totalAmount + paidAmount from CustomerPayment — same
  // fields the /customers/[id] page reads via GET /customers/:id/payment.
  const customerOids = customerDocs.map((c: any) => c._id).filter(Boolean);
  const customerPayments = customerOids.length
    ? await CustomerPayment.find({ customerId: { $in: customerOids } })
        .select('customerId totalAmount paidAmount')
        .lean()
    : [];

  const customerToTotals = new Map<
    string,
    { totalAmount: number; paidAmount: number }
  >();
  for (const p of customerPayments as any[]) {
    if (!p.customerId) continue;
    const key = p.customerId.toString();
    const prev = customerToTotals.get(key) || { totalAmount: 0, paidAmount: 0 };
    customerToTotals.set(key, {
      totalAmount: prev.totalAmount + (p.totalAmount || 0),
      paidAmount: prev.paidAmount + (p.paidAmount || 0),
    });
  }

  const enriched = docs.map((doc: any) => {
    const obj = typeof doc.toObject === 'function' ? doc.toObject() : doc;
    const bookingAmount = obj.bookingAmount || 0;

    // Sales Value + Payment Received come from the CustomerPayment document
    // for this booking's customer — same numbers the customer detail page
    // shows.  Falls back to bookingAmount when no CustomerPayment exists yet.
    const bookingId = String(obj._id || obj.id);
    const customerId = bookingToCustomer.get(bookingId);
    const totals = customerId ? customerToTotals.get(customerId) : undefined;

    const salesValue = totals?.totalAmount || bookingAmount;
    const paymentReceivedAmount = totals?.paidAmount || 0;
    const paymentReceivedPercent =
      salesValue > 0
        ? Math.round((paymentReceivedAmount / salesValue) * 100)
        : 0;

    // Commission eligibility is now gated on paid % of the sales value
    // (paidAmount / totalAmount), matching the customer page percentage.
    const eligibleForCommission =
      minPaymentPct <= 0 || paymentReceivedPercent >= minPaymentPct;

    // Commission = salesValue (CustomerPayment.totalAmount) × rate, NOT the
    // booking/token amount. Matches "Sales Value" column in the same row.
    const rawCommission =
      baseRate > 0 ? (salesValue * baseRate) / 100 : 0;
    const commissionAmount = eligibleForCommission ? rawCommission : 0;

    return {
      ...obj,
      commissionRate: baseRate,
      commissionAmount,
      commissionEligible: eligibleForCommission,
      // Keep `basePrice` as an alias of salesValue for clients reading the
      // older field name; primary is `salesValue`.
      basePrice: salesValue,
      salesValue,
      paymentReceivedAmount,
      paymentReceivedPercent,
      cpCompanyName: cpCompanyDoc?.companyName || '',
    };
  });

  return { ...result, results: enriched, docs: enriched };
};
