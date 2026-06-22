import { Document, Types } from 'mongoose';

import { IPaginateModel } from '@/shared/interfaces/model.interface';
import { AuditFields } from '@/shared/types/common';
import { TargetType } from '@/shared/constants/enum.constant';

export type PeriodType = 'monthly' | 'quarterly' | 'yearly';

export type TargetMetric = {
  target: number;
  achieved: number;
};

export type TargetMetricInputs = {
  salesAmount?: number;
  unitsSold?: number;
  meetings?: number;
  siteVisits?: number;
  calls?: number;
};

export interface ITargetPeriod {
  type: PeriodType;
  month?: number; // 1-12, set when type='monthly'
  quarter?: number; // 1-4, set when type='quarterly' (Indian FY: Q1=Apr-Jun)
  year: number; // calendar year for monthly; FY start year for quarterly/yearly
  startDate: Date; // inclusive
  endDate: Date; // inclusive
}

export interface ITargetRevision {
  changedAt: Date;
  changedBy: Types.ObjectId;
  reason?: string;
  before: TargetMetricInputs;
  after: TargetMetricInputs;
}

export interface ITargetsBase {
  companyId: Types.ObjectId;
  period: ITargetPeriod;
  targetType: TargetType;
  team?: Types.ObjectId;
  member?: Types.ObjectId;
  salesAmount: TargetMetric;
  unitsSold: TargetMetric;
  meetings: TargetMetric;
  siteVisits: TargetMetric;
  calls: TargetMetric;
  revisions: ITargetRevision[];
  deletedAt?: Date | null;
  deletedBy?: Types.ObjectId | null;
}

export interface ITargetsPayload {
  companyId: Types.ObjectId;
  period: {
    type: PeriodType;
    month?: number;
    quarter?: number;
    year: number;
  };
  targetType: TargetType;
  team?: Types.ObjectId;
  member?: Types.ObjectId;
  salesAmount?: number;
  unitsSold?: number;
  meetings?: number;
  siteVisits?: number;
  calls?: number;
  reason?: string;
}

export interface ITargets extends ITargetsBase, AuditFields {}

export interface ITargetsDoc extends ITargets, Document {}

export interface ITargetsModel extends IPaginateModel<ITargetsDoc> {}

export type NewCreatedTargets = ITargetsPayload &
  Partial<Pick<AuditFields, 'createdBy' | 'updatedBy'>>;
export type UpdateTargetsBody = Partial<ITargetsBase>;

export interface PersonalTarget {
  salesAmount: TargetMetric;
  unitsSold: TargetMetric;
  meetings: TargetMetric;
  siteVisits: TargetMetric;
  calls: TargetMetric;
}

export interface TeamMemberRow extends PersonalTarget {
  memberId?: string;
  name: string;
  targetId?: string;
}

export interface BrokerageBreakdownEntry {
  listingType: 'sell' | 'rent' | 'lease' | 'preLeased';
  amount: number;
  deals: number;
}

export interface ScorecardResponse {
  period: {
    type: PeriodType;
    label: string;
    startDate: string;
    endDate: string;
    daysElapsed: number;
    daysTotal: number;
    daysRemaining: number;
  };
  scope: 'individual' | 'team' | 'company';
  companyType: 'builder' | 'broker';
  hero: {
    salesPercent: number;
    salesPaceProjection: number;
    statusBucket: 'ahead' | 'onTrack' | 'behind';
  };
  metrics: PersonalTarget;
  brokerageBreakdown?: BrokerageBreakdownEntry[];
  missingBrokerageDeals?: number;
  teamMembers?: TeamMemberRow[];
}

export interface HistoryRow {
  id: string;
  periodType: PeriodType;
  periodLabel: string;
  startDate: string;
  endDate: string;
  scope: 'individual' | 'team';
  scopeLabel: string;
  metrics: PersonalTarget;
}

export interface TargetDetailResponse {
  id: string;
  period: ScorecardResponse['period'];
  scope: 'individual' | 'team';
  scopeLabel: string;
  metrics: PersonalTarget;
  revisions: {
    changedAt: string;
    changedBy: { id: string; name: string };
    reason?: string;
    before: TargetMetricInputs;
    after: TargetMetricInputs;
  }[];
  createdBy?: { id: string; name: string };
  createdAt: string;
}
