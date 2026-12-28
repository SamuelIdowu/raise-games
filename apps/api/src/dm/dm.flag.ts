import { CanActivate, Injectable, NotFoundException } from '@nestjs/common';
import { stageFlagEnabled } from '../shared/stage-flag';
import { DM_FLAG_KEY } from './dm.rules';

/**
 * `messaging.dm` (Sprint 14, F14.1). Default off, so a "no" from the owner turns the whole
 * feature off without a deploy.
 */
export function dmEnabled(): Promise<boolean> {
  return stageFlagEnabled(DM_FLAG_KEY);
}

/**
 * Every DM route sits behind this. Off means 404 (not 403): the feature does not exist,
 * so deep links and probes learn nothing about it.
 */
@Injectable()
export class DmEnabledGuard implements CanActivate {
  async canActivate(): Promise<boolean> {
    if (!(await dmEnabled())) throw new NotFoundException();
    return true;
  }
}
