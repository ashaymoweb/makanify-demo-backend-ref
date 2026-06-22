import { Document, Types } from 'mongoose';
import { IPaginateModel } from '@/shared/interfaces/model.interface';
import { AuditFields } from '@/shared/types/common';

export interface ILeadStageBase {
  stageName: string;
  description?: string;
  color: string;
  position: number;
  isDefault?: boolean;
  isProtected?: boolean;
  company: Types.ObjectId;
  isActive?: boolean;
  /**
   * True if this stage represents a closed-won deal. Used by reports
   * (Sales Performance, Sales Conversion, Sales Aging, etc.) to identify
   * "won" leads without fragile string matching on stageName.
   */
  isWon?: boolean;
  /**
   * True if this stage represents a closed-lost deal. Used by Lost Leads
   * Analysis and other reports.
   */
  isLost?: boolean;
}

export interface ILeadStage extends ILeadStageBase, AuditFields {}

export interface ILeadStageDoc extends ILeadStage, Document {}

export interface ILeadStageModel extends IPaginateModel<ILeadStageDoc> {}

export type NewCreatedLeadStage = ILeadStageBase &
  Partial<Pick<AuditFields, 'createdBy'>>;

export type UpdateLeadStageBody = Partial<ILeadStageBase> &
  Partial<Pick<AuditFields, 'updatedBy'>>;