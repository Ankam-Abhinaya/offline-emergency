import type { ActiveResponderDevice } from '../types/sos';

export const CRITICAL_BATTERY_THRESHOLD = 15;
export const LOW_BATTERY_THRESHOLD = 35;

export type BatteryHealthState =
  | 'CRITICAL'
  | 'LOW'
  | 'HEALTHY'
  | 'CHARGING'
  | 'UNKNOWN';

export interface ResponderBatteryAssessment {
  level: number | null;
  isCharging: boolean;
  state: BatteryHealthState;
  isCriticallyLow: boolean;
  dispatchPriorityRank: number;
}

export function assessResponderBattery(
  batteryLevel?: number | null,
  isCharging?: boolean | null
): ResponderBatteryAssessment {
  const level =
    typeof batteryLevel === 'number' && Number.isFinite(batteryLevel)
      ? Math.max(0, Math.min(100, Math.round(batteryLevel)))
      : null;

  if (level === null) {
    return {
      level: null,
      isCharging: false,
      state: 'UNKNOWN',
      isCriticallyLow: false,
      dispatchPriorityRank: 1,
    };
  }

  const charging = isCharging === true;
  if (charging) {
    return {
      level,
      isCharging: true,
      state: 'CHARGING',
      isCriticallyLow: false,
      dispatchPriorityRank: 0,
    };
  }

  if (level < CRITICAL_BATTERY_THRESHOLD) {
    return {
      level,
      isCharging: false,
      state: 'CRITICAL',
      isCriticallyLow: true,
      dispatchPriorityRank: 3,
    };
  }

  if (level < LOW_BATTERY_THRESHOLD) {
    return {
      level,
      isCharging: false,
      state: 'LOW',
      isCriticallyLow: false,
      dispatchPriorityRank: 2,
    };
  }

  return {
    level,
    isCharging: false,
    state: 'HEALTHY',
    isCriticallyLow: false,
    dispatchPriorityRank: 0,
  };
}

/**
 * Orders responders so teams with sufficient power (healthy / charging)
 * appear first for dispatch, while critically low (< 15%) devices are
 * flagged and placed lower in the dispatch queue.
 */
export function sortRespondersByPowerReadiness(
  peers: ActiveResponderDevice[]
): ActiveResponderDevice[] {
  return [...peers].sort((a, b) => {
    const aEval = assessResponderBattery(a.batteryLevel, a.isCharging);
    const bEval = assessResponderBattery(b.batteryLevel, b.isCharging);
    if (aEval.dispatchPriorityRank !== bEval.dispatchPriorityRank) {
      return aEval.dispatchPriorityRank - bEval.dispatchPriorityRank;
    }
    if (a.wsConnected !== b.wsConnected) {
      return a.wsConnected ? -1 : 1;
    }
    if (aEval.level !== null && bEval.level !== null && aEval.level !== bEval.level) {
      return bEval.level - aEval.level;
    }
    return b.updatedAtMs - a.updatedAtMs;
  });
}
