import { create } from 'zustand';

interface CombatAlertStore {
  /** 新敌接近告警截止时间戳（ms） */
  enemyAlertUntil: number;
  enemyAlertName: string;
  triggerEnemyAlert: (name?: string) => void;
  clear: () => void;
}

let lastTriggerAt = 0;

export const useCombatAlerts = create<CombatAlertStore>((set) => ({
  enemyAlertUntil: 0,
  enemyAlertName: '',
  triggerEnemyAlert: (name = '') => {
    const now = Date.now();
    if (now - lastTriggerAt < 8_000) return;
    lastTriggerAt = now;
    set({ enemyAlertUntil: now + 5_000, enemyAlertName: name });
  },
  clear: () => set({ enemyAlertUntil: 0, enemyAlertName: '' }),
}));
