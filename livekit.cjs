/* Gives a signed-in Esar user a short-lived LiveKit token for a call they belong to.
   Needs LIVEKIT_API_KEY and LIVEKIT_API_SECRET in the server's environment. */
const crypto = require("crypto");
const FIREBASE_KEY = "AIzaSyD59KsB6b516Zc7rciKB8a-YGmtN0SNIP0"; // public web config
const DB = "https://jeko-b63b0-default-rtdb.firebaseio.com";

const b64 = o => Buffer.from(JSON.stringify(o)).toString("base64url");

function token(identity, name, room) {
  const now = Math.floor(Date.now() / 1000);
  const body = b64({ alg: "HS256", typ: "JWT" }) + "." + b64({
    iss: process.env.LIVEKIT_API_KEY, sub: identity, name, nbf: now - 10, exp: now + 2 * 3600,
    video: { room, roomJoin: true, canPublish: true, canSubscribe: true }
  });
  return body + "." + crypto.createHmac("sha256", process.env.LIVEKIT_API_SECRET).update(body).digest("base64url");
}

const readBody = req => new Promise((ok, no) => {
  let s = "";
  req.on("data", c => { s += c; if (s.length > 10000) req.destroy(); });
  req.on("end", () => ok(s));
  req.on("error", no);
});

module.exports = app => {
  app.post("/livekit/token", async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    const reply = (code, data) => res.status(code).json(data);
    try {
      if (!process.env.LIVEKIT_API_KEY || !process.env.LIVEKIT_API_SECRET) return reply(503, { error: "not-configured" });
      const { idToken, callId } = JSON.parse(await readBody(req));
      if (!idToken || !/^[\w-]{10,40}$/.test(callId || "")) return reply(400, { error: "bad-request" });
      const who = await fetch("https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=" + FIREBASE_KEY, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idToken })
      }).then(r => r.json());
      const user = who.users && who.users[0];
      if (!user) return reply(401, { error: "sign-in" });
      const call = await fetch(`${DB}/calls/${callId}.json?auth=${encodeURIComponent(idToken)}`).then(r => r.json());
      if (!call || (call.callerId !== user.localId && call.receiverId !== user.localId)) return reply(403, { error: "not-your-call" });
      reply(200, { token: token(user.localId, user.displayName || "Esar", callId) });
    } catch (e) {
      console.error("livekit token", e.message);
      reply(500, { error: "failed" });
    }
  });
};
