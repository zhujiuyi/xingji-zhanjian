import { v3 } from '@xj/shared/math/vec3';
import type { ShipEntity } from '../space/entity';

const deploying = new WeakMap<ShipEntity, () => boolean>();
const transiting = new WeakMap<ShipEntity, number>();

export function beaconDeploying(ship: ShipEntity): boolean {
  return deploying.get(ship)?.() ?? false;
}

export function jumpInProgress(ship: ShipEntity): boolean {
  return (transiting.get(ship) ?? 0) > 0;
}

export function holdAtBeacon(ship: ShipEntity, active: () => boolean): void {
  deploying.set(ship, active);
  ship.cmd = { kind: 'stop' };
  ship.state = 'idle';
  ship.vel = v3();
  ship.afterWarp = null;
  ship.warpReady = false;
}

export async function withJumpLock<T>(ship: ShipEntity, fn: () => Promise<T>): Promise<T> {
  transiting.set(ship, (transiting.get(ship) ?? 0) + 1);
  try {
    return await fn();
  } finally {
    const remaining = (transiting.get(ship) ?? 1) - 1;
    if (remaining) transiting.set(ship, remaining);
    else transiting.delete(ship);
  }
}
