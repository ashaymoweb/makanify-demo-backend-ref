export enum PaymentStatus {
  PENDING = 'pending',
  PARTIAL = 'partial',
  PAID = 'paid',
  OVERDUE = 'overdue',
}

export enum PaymentMethod {
  CASH = 'cash',
  CARD = 'card',
  UPI = 'upi',
  NEFT = 'neft',
  RTGS = 'rtgs',
  IMPS = 'imps',
  CHEQUE = 'cheque',
  OTHER = 'other',
}

/** Round amount to max 2 decimal places */
const roundToTwoDecimals = (amount: number): number => {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
};

export const isStageBalanceFullyPaid = (
  _paid: number,
  dueAmount: number,
): boolean => {
  const d = Number.isFinite(Number(dueAmount)) ? Number(dueAmount) : 0;
  return Math.round(d) <= 0;
};

/**
 * Calculate stage status.
 * `dueAmount` is usually **remaining** after payments, but may match **gross** due on some timelines.
 */
export const calculateStageStatus = (
  paid: number,
  dueAmount: number,
  dueDate: Date,
): string => {
  const d = Number.isFinite(Number(dueAmount)) ? Number(dueAmount) : 0;
  const p = Number.isFinite(Number(paid)) ? Number(paid) : 0;

  if (isStageBalanceFullyPaid(p, d)) return 'paid';

  if (p > 0) return 'partial';

  return new Date() > dueDate ? 'overdue' : 'pending';
};

/**
 * Calculate overall payment status — all stages must read as fully paid.
 */
export const calculateOverallStatus = (stages): string => {
  if (!stages?.length) return 'pending';

  const totalPaid = roundToTwoDecimals(
    stages.reduce(
      (sum, stage) => sum + Number(stage?.paid ?? 0),
      0,
    )
  );

  const allPaid = stages.every((stage) =>
    isStageBalanceFullyPaid(
      Number(stage?.paid ?? 0),
      Number(stage?.dueAmount ?? 0),
    ),
  );

  if (allPaid) return 'paid';

  if (totalPaid === 0) {
    const hasOverdue = stages.some(
      (stage) =>
        Number(stage?.paid ?? 0) === 0 &&
        stage?.dueDate &&
        new Date() > new Date(stage.dueDate),
    );
    return hasOverdue ? 'overdue' : 'pending';
  }

  const hasOverdue = stages.some(
    (stage) =>
      Number(stage?.paid ?? 0) === 0 &&
      stage?.dueDate &&
      new Date() > new Date(stage.dueDate),
  );

  return hasOverdue && totalPaid === 0 ? 'overdue' : 'partial';
};
