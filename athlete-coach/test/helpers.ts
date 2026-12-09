import { EventBus } from '../src/events.ts';
import { Coach } from '../src/services/coach.ts';
import { Store } from '../src/store.ts';
import type { Goal } from '../src/types.ts';

export function setup(now = new Date('2026-12-09T18:00:00Z')) {
  let clock = now;
  const store = new Store(null);
  const bus = new EventBus();
  const coach = new Coach(store, bus, () => clock);
  const athlete = coach.createAthlete({ name: 'Test', maxHr: 190, links: { garmin: 'g-user-1' } });
  return {
    store,
    bus,
    coach,
    athlete,
    setNow(d: Date) {
      clock = d;
    },
  };
}

export const halfGoal: Goal = { race: 'half', raceDate: '2027-03-21', daysPerWeek: 5, currentWeeklyMin: 180 };

export function garminRun(opts: { id: string; start: string; minutes: number; avgHr?: number; userId?: string }) {
  return {
    activities: [
      {
        userId: opts.userId ?? 'g-user-1',
        summaryId: opts.id,
        activityType: 'RUNNING',
        startTimeInSeconds: Math.floor(Date.parse(opts.start) / 1000),
        durationInSeconds: opts.minutes * 60,
        distanceInMeters: opts.minutes * 170,
        averageHeartRateInBeatsPerMinute: opts.avgHr ?? 140,
        maxHeartRateInBeatsPerMinute: (opts.avgHr ?? 140) + 15,
      },
    ],
  };
}

export const goodAnswers = { rpe: 3, completion: 'as_planned', legs: 2, pain: false, sleep: 4, energy: 4 };
