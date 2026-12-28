import { Suspense } from 'react';
import { SkeletonCard } from '@/components/ui';
import { RoomClient } from './room-client';

/** One game's community room. 404s while the feature is off. */
export default function RoomPage() {
  return (
    <Suspense fallback={<SkeletonCard />}>
      <RoomClient />
    </Suspense>
  );
}
