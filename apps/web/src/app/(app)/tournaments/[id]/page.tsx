import { Suspense } from 'react';
import { SkeletonCard } from '@/components/ui';
import { TournamentClient } from './tournament-client';

/** Tournament detail (Stage 3). useParams needs a Suspense boundary under Cache Components. */
export default function TournamentPage() {
  return (
    <Suspense
      fallback={
        <div className="space-y-4" aria-busy="true" aria-label="Loading tournament">
          <SkeletonCard />
          <SkeletonCard />
        </div>
      }
    >
      <TournamentClient />
    </Suspense>
  );
}
