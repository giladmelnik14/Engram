// Account lifecycle beyond sign-in: data export and account deletion.

import type { Integrations } from '../integrations/integrations.ts';
import type { Mailer } from '../mail.ts';
import type { Coach } from './coach.ts';

export class Accounts {
  private readonly coach: Coach;
  private readonly integrations: Integrations;
  private readonly mailer: Mailer;

  constructor(coach: Coach, integrations: Integrations, mailer: Mailer) {
    this.coach = coach;
    this.integrations = integrations;
    this.mailer = mailer;
  }

  /** Everything we hold about the athlete, minus secrets (password hash, tokens). */
  async export(userId: string) {
    const repo = this.coach.repo;
    const user = await repo.user(userId);
    const athlete = await repo.athleteByUser(userId);
    if (!user || !athlete) return undefined;
    const links = [];
    for (const p of ['garmin', 'strava'] as const) {
      const l = await repo.linkForAthlete(athlete.id, p);
      if (l) links.push({ provider: l.provider, providerUserId: l.providerUserId, scope: l.scope, permissions: l.permissions, connectedAt: l.connectedAt });
    }
    const { deviceTokenHash, ...athleteData } = athlete;
    return {
      exportedAt: this.coach.now().toISOString(),
      account: { email: user.email, createdAt: user.createdAt, emailVerifiedAt: user.emailVerifiedAt },
      athlete: { ...athleteData, iphonePaired: !!deviceTokenHash },
      connections: links,
      plan: (await repo.plan(athlete.id)) ?? null,
      workouts: await repo.workouts(athlete.id),
      checkIns: await repo.checkins(athlete.id),
      pushSubscriptions: (await repo.pushSubscriptions(athlete.id)).length,
    };
  }

  /**
   * Delete the account: deregister from Garmin and revoke Strava first (both
   * require it), then remove every record, then confirm by email.
   */
  async delete(userId: string): Promise<void> {
    const repo = this.coach.repo;
    const user = await repo.user(userId);
    if (!user) return;
    const athlete = await repo.athleteByUser(userId);
    if (athlete) await this.integrations.disconnectAll(athlete.id);
    await repo.deleteUser(userId);
    await this.mailer
      .send({
        to: user.email,
        subject: 'Your Stride Coach account has been deleted',
        text:
          `As you asked, we have deleted your Stride Coach account and all the data we held for it: your profile, ` +
          `training plan, workouts, check-ins and connections. Garmin and Strava have been told to stop sending us your data.\n\n` +
          `Deleted on ${this.coach.now().toUTCString()}. This email is your confirmation; there is nothing else to do.`,
      })
      .catch((e) => console.error('[accounts] deletion confirmation failed', e));
  }
}
