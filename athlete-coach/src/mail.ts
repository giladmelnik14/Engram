// Outgoing email. In production, set RESEND_API_KEY (https://resend.com) and
// MAIL_FROM; any provider with an HTTP API fits the same small interface.
// Without a key, mail is printed to the console (development only).

export interface Mail {
  to: string;
  subject: string;
  text: string;
}

export interface Mailer {
  send(mail: Mail): Promise<void>;
}

export class ConsoleMailer implements Mailer {
  readonly sent: Mail[] = [];
  private readonly quiet: boolean;
  constructor(quiet = false) {
    this.quiet = quiet;
  }
  async send(mail: Mail): Promise<void> {
    this.sent.push(mail);
    if (!this.quiet) console.log(`\n[mail] To: ${mail.to}\n[mail] Subject: ${mail.subject}\n${mail.text}\n`);
  }
}

export class ResendMailer implements Mailer {
  private readonly apiKey: string;
  private readonly from: string;
  private readonly fetchFn: typeof fetch;
  constructor(apiKey: string, from: string, fetchFn: typeof fetch = fetch) {
    this.apiKey = apiKey;
    this.from = from;
    this.fetchFn = fetchFn;
  }
  async send(mail: Mail): Promise<void> {
    const res = await this.fetchFn('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: this.from, to: [mail.to], subject: mail.subject, text: mail.text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Email provider answered ${res.status}`);
  }
}

export function mailerFromEnv(env: NodeJS.ProcessEnv, production: boolean): Mailer {
  if (env.RESEND_API_KEY && env.MAIL_FROM) return new ResendMailer(env.RESEND_API_KEY, env.MAIL_FROM);
  if (production) console.warn('Email is not configured (RESEND_API_KEY, MAIL_FROM): password reset and verification mail will only be logged');
  return new ConsoleMailer();
}
