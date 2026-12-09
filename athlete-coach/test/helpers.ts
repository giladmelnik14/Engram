import { randomUUID } from 'node:crypto';
import { allSessions } from '../src/engine/plan.ts';
import { EventBus } from '../src/events.ts';
import { MemoryRepo } from '../src/repo/memory.ts';
import { Coach } from '../src/services/coach.ts';
import type { Goal, PlannedSession } from '../src/types.ts';

export async function setup(now = new Date('2026-12-09T18:00:00Z'), timezone = 'UTC') {
  let clock = now;
  const repo = new MemoryRepo();
  const bus = new EventBus();
  const coach = new Coach(repo, bus, () => clock);
  const userId = randomUUID();
  await repo.createUser({ id: userId, email: `${userId}@test.dev`, passwordHash: 'x', createdAt: now.toISOString() });
  const athlete = await coach.createAthlete({ userId, name: 'Test', timezone, maxHr: 190 });
  await repo.saveLink({ provider: 'garmin', providerUserId: 'g-user-1', athleteId: athlete.id, accessToken: 't', connectedAt: now.toISOString() });

  const plan = async () => (await repo.plan(athlete.id))!;
  return {
    repo,
    bus,
    coach,
    athlete,
    plan,
    setNow(d: Date) {
      clock = d;
    },
    async session(date: string): Promise<PlannedSession> {
      return allSessions(await plan()).find((s) => s.date === date)!;
    },
    async editSession(date: string, patch: Partial<PlannedSession>) {
      const p = await plan();
      Object.assign(allSessions(p).find((s) => s.date === date)!, patch);
      await repo.savePlan(p);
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
