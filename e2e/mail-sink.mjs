// A minimal SMTP server for the browser tests, on 127.0.0.1 only: it accepts every message and appends it to a
// JSON-lines file (`to`, `subject`, `text`), so tests read the links and notices the console e-mails without a
// real mail service. Plain SMTP without extensions: enough for nodemailer, which the server sends with.
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";

/** The decoded subject and text of a single-part message as nodemailer writes it. */
function parse(raw) {
  const split = raw.indexOf("\r\n\r\n");
  const head = raw.slice(0, split).replace(/\r\n[ \t]+/g, " ");
  const body = raw.slice(split + 4);
  const header = (name) => new RegExp(`^${name}:\\s*(.*)$`, "im").exec(head)?.[1]?.trim() ?? "";
  // Encoded words (=?UTF-8?Q?…?= or =?UTF-8?B?…?=) in the subject.
  const subject = header("subject").replace(/=\?utf-8\?([qb])\?([^?]*)\?=\s*/gi, (_, kind, text) =>
    kind.toLowerCase() === "b"
      ? Buffer.from(text, "base64").toString("utf8")
      : Buffer.from(text.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (__, h) => String.fromCharCode(parseInt(h, 16))), "latin1").toString("utf8"),
  );
  const encoding = header("content-transfer-encoding").toLowerCase();
  const text =
    encoding === "base64"
      ? Buffer.from(body.replace(/\s+/g, ""), "base64").toString("utf8")
      : encoding === "quoted-printable"
        ? Buffer.from(body.replace(/=\r\n/g, "").replace(/=([0-9a-f]{2})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))), "latin1").toString("utf8")
        : body;
  return { subject, text };
}

/** Starts the sink on a free port; every message received goes to `file` (emptied first). */
export function startMailSink(file) {
  writeFileSync(file, "");
  return new Promise((resolve) => {
    const server = createServer((socket) => {
      socket.setEncoding("latin1");
      let buffer = "";
      let inData = false;
      let to = [];
      const reply = (line) => socket.write(`${line}\r\n`);
      reply("220 e2e mail sink");
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        buffer += chunk;
        for (;;) {
          if (inData) {
            const end = buffer.indexOf("\r\n.\r\n");
            if (end < 0) return;
            const raw = buffer.slice(0, end).replace(/^\.\./gm, ".");
            buffer = buffer.slice(end + 5);
            inData = false;
            appendFileSync(file, `${JSON.stringify({ to, ...parse(raw) })}\n`);
            to = [];
            reply("250 queued");
            continue;
          }
          const nl = buffer.indexOf("\r\n");
          if (nl < 0) return;
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 2);
          const verb = line.slice(0, 4).toUpperCase();
          if (verb === "EHLO" || verb === "HELO") reply("250 e2e");
          else if (verb === "MAIL" || verb === "RSET" || verb === "NOOP") reply("250 ok");
          else if (verb === "RCPT") {
            to.push((/<([^>]*)>/.exec(line)?.[1] ?? "").toLowerCase());
            reply("250 ok");
          } else if (verb === "DATA") {
            inData = true;
            reply("354 end with a dot");
          } else if (verb === "QUIT") {
            reply("221 bye");
            socket.end();
            return;
          } else reply("502 not here");
        }
      });
    });
    server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, close: () => server.close() }));
  });
}
