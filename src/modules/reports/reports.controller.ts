import { Request, Response } from 'express';
import ExcelJS from 'exceljs';
import dayjs from 'dayjs';

import * as reportsService from '@/modules/reports/reports.service';
import catchAsync from '@/shared/utils/catchAsync';
import responseCodes from '@/shared/utils/responseCode/responseCode';
import { pick } from '@/shared/utils';
import { getVisibleProjectIdsForUser } from '@/modules/project/project.access';

const { ReportsResponseCodes } = responseCodes;

export const getReports = catchAsync(async (req: Request, res: Response) => {
  const companyId = req.user?.company?.id;
  const userId = req.user?.id;
  const { type, time } = pick(req.query, ['type', 'time']);

  // Phase 5: strict project-visibility for reports. Admins / super-admins
  // get `null` (sentinel) and skip the filter entirely. For non-admins we
  // resolve the set once and pass it into every report service so they
  // can drop rows on projects the user can't see. Same data flows into
  // the dashboards via dashboard.controller.
  const visibleProjectIds = companyId
    ? await getVisibleProjectIdsForUser({
        userId: userId,
        companyId,
        userType: req.user?.userType,
        userTeamIds: req.user?.team,
      })
    : null;

  const filter = pick(req.query, [
    'company',
    'leadStage',
    'leadStageId',
    'companyName',
    'source',
    'sourceId',
    'search',
    'createdBy',
    'assignedTo',
    'activityType',
    'status',
    'userType',
    'startDate',
    'endDate',
    'projectId',
    'project',
    'propertyId',
    'categoryId',
    'subCategoryId',
    'dateRange',
    'view',
    'cpCompany',
    'soldBy',
    'customerSearch',
    // Receivables tab — Builder /payments page
    'statuses',
    'includeCarryOverOverdue',
    // GST Collection Report
    'bookingStatus',
  ]);
  const options = pick(req.query, [
    'sortBy',
    'limit',
    'page',
    'fields',
    'populate',
    'includeTimeStamps',
    'alias',
  ]);

  let reports;

  switch (type) {
    case 'lead-stage-distribution':
      reports = await reportsService.leadDistributionStage(
        companyId,
        filter,
        visibleProjectIds,
      );
      break;

    case 'lost-leads-analysis':
      reports = await reportsService.lostLeadAnalysis(
        companyId,
        filter,
        options,
        visibleProjectIds,
      );
      break;

    case 'team-activity-summary':
      reports = await reportsService.teamActivityPerformance(
        userId,
        companyId,
        filter,
        visibleProjectIds,
      );
      break;

    case 'team-activity-details':
      reports = await reportsService.teamActivityDetailsReport(
        companyId,
        filter,
        options,
        visibleProjectIds,
      );
      break;

    case 'lead-source-performance-analysis':
      reports = await reportsService.leadSourcePerformance(
        companyId,
        filter,
        visibleProjectIds,
      );
      break;

    case 'sales-by-lead-source':
      reports = await reportsService.salesByLeadSource(
        companyId,
        filter,
        visibleProjectIds,
      );
      break;

    case 'sales-conversion-rate':
      reports = await reportsService.salesConversionRate(
        userId,
        companyId,
        filter,
        visibleProjectIds,
      );
      break;

    case 'sales-performance-by-agent':
      reports = await reportsService.salesPerformanceByAgent(
        companyId,
        filter,
        visibleProjectIds,
      );
      break;

    case 'sales-by-property-type':
      reports = await reportsService.salesByPropertyType(
        companyId,
        filter,
        visibleProjectIds,
      );
      break;

    case 'monthly-yearly-sales-comparison':
      reports = await reportsService.monthlyYearlySalesComparison(
        companyId,
        time,
        visibleProjectIds,
      );
      break;

    case 'sales-aging-report':
      reports = await reportsService.salesAgingReport(
        companyId,
        filter,
        {
          userId,
          userType: req.user?.userType,
        },
        visibleProjectIds,
      );
      break;

    case 'sales-summary':
      reports = await reportsService.salesSummary({
        companyId,
        filter,
        options,
        visibleProjectIds,
      });
      break;

    case 'unit-sales-collections':
      reports = await reportsService.unitSalesAndCollections(
        companyId,
        {
          projectId: (filter as any).projectId || (filter as any).project,
          soldBy: (filter as any).createdBy,
          cpCompany: (filter as any).cpCompany,
          startDate: (filter as any).startDate,
          endDate: (filter as any).endDate,
        },
        visibleProjectIds,
      );
      break;

    case 'payment-forecast':
      if (!req.user) {
        return res.success(
          null,
          ReportsResponseCodes.INVALID_TYPE,
          'User context required for payment forecast',
        );
      }
      reports = await reportsService.paymentForecast({
        user: req.user as any,
        filter: filter as Record<string, string>,
        visibleProjectIds,
      });
      break;

    // Operational receivables view — drives the Builder /payments page
    // Receivables tab. Same data source as `payment-forecast` but with
    // carry-over overdue + per-row daysOverdue + last-demand-letter lookup.
    case 'receivables':
      if (!req.user) {
        return res.success(
          null,
          ReportsResponseCodes.INVALID_TYPE,
          'User context required for receivables',
        );
      }
      reports = await reportsService.operationalReceivables({
        user: req.user as any,
        filter: filter as Record<string, string>,
        visibleProjectIds,
      });
      break;

    // Operational view of money received — drives the /payments page
    // Received tab. Bulk records (same `reference`) collapse to one row.
    case 'payments-received':
      if (!req.user) {
        return res.success(
          null,
          ReportsResponseCodes.INVALID_TYPE,
          'User context required for payments-received',
        );
      }
      reports = await reportsService.operationalPaymentsReceived({
        user: req.user as any,
        filter: filter as Record<string, string>,
        visibleProjectIds,
      });
      break;

    // GST Collection Report — per-receipt GST share over a date window,
    // grouped by customer + project. Drives /reports/gst-collection-report.
    case 'gst-collection':
      if (!req.user) {
        return res.success(
          null,
          ReportsResponseCodes.INVALID_TYPE,
          'User context required for gst-collection',
        );
      }
      reports = await reportsService.gstCollection({
        user: req.user as any,
        filter: filter as Record<string, string>,
        visibleProjectIds,
      });
      break;

    default:
      return res.success(
        null,
        ReportsResponseCodes.INVALID_TYPE,
        `Invalid report type: ${type}`,
      );
  }

  res.success(
    reports,
    ReportsResponseCodes.SUCCESS,
    'Report fetched successfully',
  );
});

/**
 * Excel export for the GST Collection Report. Same data the on-screen
 * report shows, just streamed as a .xlsx. Filters come from the query
 * string (startDate, endDate, project, bookingStatus, customerSearch).
 * Follows the same exceljs / streamed-response pattern as tasks.exportTasks.
 */
export const exportGstCollection = catchAsync(
  async (req: Request, res: Response) => {
    if (!req.user) {
      return res.success(
        null,
        ReportsResponseCodes.INVALID_TYPE,
        'User context required',
      );
    }

    const filter = pick(req.query, [
      'startDate',
      'endDate',
      'projectId',
      'project',
      'customerSearch',
      'bookingStatus',
    ]);

    const visibleProjectIds = req.user?.company?.id
      ? await getVisibleProjectIdsForUser({
          userId: req.user.id,
          companyId: req.user.company.id,
          userType: req.user.userType,
          userTeamIds: req.user.team,
        })
      : null;

    const data = await reportsService.gstCollection({
      user: req.user as any,
      filter: filter as Record<string, string>,
      visibleProjectIds,
    });

    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('GST Collection');

    sheet.columns = [
      { header: 'Date', key: 'date', width: 12 },
      { header: 'Customer', key: 'customer', width: 28 },
      { header: 'Phone', key: 'phone', width: 14 },
      { header: 'Project', key: 'project', width: 24 },
      { header: 'Unit', key: 'unit', width: 12 },
      { header: 'Receipt Ref', key: 'reference', width: 18 },
      { header: 'Payment Method', key: 'method', width: 14 },
      { header: 'Bank', key: 'bank', width: 20 },
      { header: 'Amount Received', key: 'amount', width: 18 },
      { header: 'GST Collected', key: 'gst', width: 16 },
      { header: 'Status', key: 'status', width: 12 },
    ];

    sheet.getRow(1).font = { bold: true };
    sheet.getRow(1).fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFE6E6FA' },
    };

    for (const row of data.detailedList.results as any[]) {
      const unitLabel =
        row.unitBlock && row.unitNumber
          ? `${row.unitBlock}-${row.unitNumber}`
          : row.unitNumber || row.unitBlock || '-';
      sheet.addRow({
        date: row.receivedAt
          ? dayjs(row.receivedAt).format('DD-MM-YYYY')
          : '-',
        customer: row.customerName || '-',
        phone: row.customerPhone || '-',
        project: row.projectName || '-',
        unit: unitLabel,
        reference: row.reference || '-',
        method: row.method || '-',
        bank: row.bankName || '-',
        amount: Number(row.amount || 0),
        gst: Number(row.gstCollected || 0),
        status:
          String(row.bookingStatus || 'active').toLowerCase() === 'cancelled'
            ? 'Cancelled'
            : 'Active',
      });
    }

    // Totals row at the bottom — matches the on-screen summary card so
    // accountants reconcile against a single page.
    const totalsRow = sheet.addRow({
      date: '',
      customer: '',
      phone: '',
      project: '',
      unit: '',
      reference: '',
      method: '',
      bank: 'Total',
      amount: Number(data.analytics.totalAmountReceived || 0),
      gst: Number(data.analytics.totalGstCollected || 0),
      status: '',
    });
    totalsRow.font = { bold: true };

    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader(
      'Content-Disposition',
      `attachment; filename=gst-collection-${dayjs().format('DD-MM-YYYY')}.xlsx`,
    );

    const buffer = await workbook.xlsx.writeBuffer();
    res.send(buffer);
  },
);
