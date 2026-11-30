import type { WithdrawalStatus } from '@raise/api-client';
import { StatusChip, type StatusChipVariant } from '@/components/ui';

/** Short labels for review reasons in tables (the detail page shows the full sentence). */
export const REASON_SHORT: Record<string, string> = {
  over_review_threshold: 'Large amount',
  open_dispute: 'Open dispute',
  active_sanction: 'Sanctioned',
  fraud_signals: 'Fraud signals',
  name_mismatch: 'Name mismatch',
  name_unverified: 'Name not verified',
};

const STATUS: Record<WithdrawalStatus, { label: string; variant: StatusChipVariant }> = {
  requested: { label: 'Requested', variant: 'neutral' },
  review: { label: 'Needs review', variant: 'dispute' },
  approved: { label: 'Approved', variant: 'accent' },
  processing: { label: 'Processing', variant: 'accent' },
  paid: { label: 'Paid', variant: 'win' },
  failed: { label: 'Failed', variant: 'loss' },
  rejected: { label: 'Rejected', variant: 'muted' },
  reversed: { label: 'Returned', variant: 'muted' },
};

export function WithdrawalStatusChip({ status }: { status: WithdrawalStatus }) {
  const s = STATUS[status];
  return <StatusChip label={s.label} variant={s.variant} />;
}
