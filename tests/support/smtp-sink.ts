// A stand-in mail server for tests: accepts everything and hands each message to `received`.
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";

export async function startSmtpSink(received: (message: { to: string; text: string }) => void, port = 0) {
  const server = createServer((socket) => {
    let pending = "", data: string[] | null = null, to = "";
    const say = (line: string) => socket.write(`${line}\r\n`);
    socket.on("error", () => undefined);
    say("220 sink");
    socket.on("data", (chunk) => {
      const lines = (pending + chunk.toString()).split("\r\n");
      pending = lines.pop()!;
      for (const line of lines) {
        if (data) {
          if (line !== ".") { data.push(line.replace(/^\.\./, ".")); continue; }
          const message = data.join("\r\n"), body = message.slice(message.indexOf("\r\n\r\n") + 4);
          const text = /quoted-printable/i.test(message) ? body.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/g, (_match, hex: string) => String.fromCharCode(parseInt(hex, 16))) : body;
          received({ to, text });
          data = null;
          say("250 stored");
        } else if (/^(EHLO|HELO)/i.test(line)) say("250 sink");
        else if (/^RCPT TO:<(.*)>/i.test(line)) { to = /<(.*)>/.exec(line)![1]!; say("250 ok"); }
        else if (/^DATA/i.test(line)) { data = []; say("354 go on"); }
        else if (/^QUIT/i.test(line)) { say("221 bye"); socket.end(); }
        else if (/^STARTTLS/i.test(line)) say("502 no encryption here");
        else say("250 ok");
      }
    });
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return { port: (server.address() as AddressInfo).port, stop: () => server.close() };
}
