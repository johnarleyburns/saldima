// SPDX-License-Identifier: AGPL-3.0-only
//
// Local-only dummy SMTP server for Playwright e2e (and anyone running the
// local test stack): every test email is captured by this process instead of
// ever leaving the machine, so a developer's real Zoho Mail account never
// gets delivery failures or bounce notices from @example.test recipients.
// It answers enough of SMTP for Saldima's client to connect, then refuses
// STARTTLS/AUTH/mail delivery cleanly -- test flows detach email sends and
// do not depend on delivery, so nothing is ever actually sent.
//
// Mail the app sends over `EMAIL_SINK_URL` (local only) is kept in memory for
// the tests to read: POST and GET /messages. It also stands in for the App Store
// at `APP_STORE_TEST_URL`: POST /purchases, then ask as Apple is asked.
import http from "node:http";
import net from "node:net";

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? Number(args[index + 1]) : fallback;
}

const smtpPort = argValue("--smtp-port", 2525);
const httpPort = argValue("--http-port", 2526);
let connections = 0;
let messagesRefused = 0;

const smtp = net.createServer((socket) => {
  connections += 1;
  socket.write("220 dummy-smtp.saldima.localhost Dummy SMTP ready\r\n");
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const line = buffer.slice(0, newline).replace(/\r$/, "");
      buffer = buffer.slice(newline + 1);
      const verb = line.split(" ")[0]?.toUpperCase() ?? "";
      if (verb === "EHLO" || verb === "HELO") {
        socket.write("250-dummy-smtp.saldima.localhost\r\n250 AUTH LOGIN\r\n");
      } else if (verb === "STARTTLS") {
        messagesRefused += 1;
        socket.write("454 4.7.0 TLS not available on the dummy test SMTP server\r\n");
      } else if (verb === "AUTH") {
        socket.write("503 5.5.1 Authentication is not available here\r\n");
      } else if (verb === "MAIL" || verb === "RCPT" || verb === "DATA") {
        messagesRefused += 1;
        socket.write("550 5.7.1 Dummy SMTP server discards test mail\r\n");
      } else if (verb === "QUIT") {
        socket.write("221 2.0.0 Bye\r\n");
        socket.end();
      } else if (verb === "RSET" || verb === "NOOP") {
        socket.write("250 2.0.0 OK\r\n");
      } else {
        socket.write("500 5.5.2 Unrecognized command\r\n");
      }
    }
  });
  socket.on("error", () => {});
});

const messages = [];
const purchases = new Map();
const jws = (value) =>
  `x.${Buffer.from(JSON.stringify(value)).toString("base64url")}.x`;

const health = http.createServer(async (request, response) => {
  if (request.url === "/messages") {
    if (request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      messages.push(JSON.parse(body));
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(request.method === "POST" ? {} : messages));
    return;
  }
  if (request.url === "/purchases") {
    let body = "";
    for await (const chunk of request) body += chunk;
    const purchase = JSON.parse(body);
    purchases.set(purchase.originalTransactionId, purchase);
    response.writeHead(200).end();
    return;
  }
  const asked = /^\/inApps\/v1\/subscriptions\/(\d+)$/.exec(request.url ?? "")?.[1];
  if (asked) {
    const purchase = purchases.get(asked);
    const bundleId = "guru.parso.saldima";
    response.writeHead(purchase ? 200 : 404, { "content-type": "application/json" });
    response.end(
      JSON.stringify(
        purchase
          ? {
              bundleId,
              data: [
                {
                  lastTransactions: [
                    {
                      status: purchase.status,
                      signedTransactionInfo: jws({ ...purchase, bundleId }),
                      signedRenewalInfo: jws({ autoRenewStatus: 1 }),
                    },
                  ],
                },
              ],
            }
          : { errorCode: 4040010 },
      ),
    );
    return;
  }
  if (request.url === "/health") {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, connections, messagesRefused }));
    return;
  }
  response.writeHead(404, { "content-type": "text/plain" });
  response.end("Not found");
});

function closeAll() {
  smtp.close();
  health.close();
}
process.on("SIGTERM", closeAll);
process.on("SIGINT", closeAll);

smtp.listen(smtpPort, "127.0.0.1");
health.listen(httpPort, "127.0.0.1", () => {
  console.log(
    `dummy SMTP on 127.0.0.1:${smtpPort} (health http://127.0.0.1:${httpPort}/health)`,
  );
});
