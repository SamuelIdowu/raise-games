import { Suspense } from 'react';
import { SkeletonCard } from '@/components/ui';
import { WithdrawalDetailClient } from './withdrawal-client';

export default function AdminWithdrawalPage() {
  return (
    <Suspense fallback={<SkeletonCard />}>
      <WithdrawalDetailClient />
    </Suspense>
  );
}
