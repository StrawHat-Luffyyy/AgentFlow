import { createTransport } from "nodemailer";

export interface Mail { to: string; subject: string; text: string }
export interface Mailer { send(mail: Mail): Promise<void> }

/** `requireTls` refuses a server that offers no encryption: reset links would cross the network readable. */
export function smtpMailer({ url, from, requireTls }: { url: string; from: string; requireTls: boolean }): Mailer {
  const transport = createTransport({
    url, requireTLS: requireTls, connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 20_000,
    // Everything sent is plain text written here, so nothing may be read from disk or fetched.
    disableFileAccess: true, disableUrlAccess: true,
  });
  return { send: async (mail) => { await transport.sendMail({ from, ...mail }); } };
}
