// Equiption: sends overdue reminders as phone and computer notifications.
// Supabase: Edge Functions > Deploy a new function > Via Editor. Paste all of this,
// deploy, put the last part of its URL in config.js and photos-backups-reminders.sql, then turn "Verify JWT" off in the function's settings.
// There are no keys to fill in: it makes its own signing keys the first time it runs.
//
// It's safe for anyone to call: it takes no input, only sends what is due (each reminder once),
// and answers with nothing but the public half of the signing key.
import webpush from "npm:web-push@3.6.7";

const APP = "https://faezal97.github.io/Gear-Room/";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

async function rpc(name: string, args: Record<string, unknown> = {}) {
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const r = await fetch(`${Deno.env.get("SUPABASE_URL")}/rest/v1/rpc/${name}`, {
    method: "POST",
    headers: {
      apikey: key,
      "Content-Type": "application/json",
      ...(key.startsWith("sb_") ? {} : { Authorization: `Bearer ${key}` }),
    },
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error(`${name}: ${r.status} ${await r.text()}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

type Device = { endpoint: string; p256dh: string; auth: string };
type Due = {
  id: string; kind: string | null; seg: string | null; person: string; shoot: string | null;
  names: string[]; mine: boolean | null; hours: number; devices: Device[];
};

function message(d: Due) {
  const what = d.names[0].replace(/\s+/g, " ") + (d.names.length > 1 ? ` and ${d.names.length - 1} more` : "");
  const late = d.hours < 1 ? "just now" : d.hours < 48 ? `${d.hours} hour${d.hours === 1 ? "" : "s"} ago` : `${Math.floor(d.hours / 24)} days ago`;
  const shoot = d.shoot ? ` (${d.shoot})` : "";
  const were = d.names.length > 1 ? "were" : "was";
  if (d.kind === "panel") return { title: "Editing panel over time", body: `${what} was booked until ${late}${shoot}. Free it up if you're done.`, url: "#panels" };
  if (d.kind === "sent") return { title: "Not back yet", body: `${what} ${were} expected back from ${d.person} ${late}${shoot}.`, url: "#sent" };
  const who = d.mine === false ? ` ${d.person} has ${d.names.length > 1 ? "them" : "it"}.` : "";
  return { title: "Overdue", body: `${what} ${were} due back ${late}${shoot}.${who}`, url: d.seg === "np" ? "#sent" : "#out" };
}

async function send(dev: Device, payload: unknown, keys: { publicKey: string; privateKey: string }) {
  try {
    const q = webpush.generateRequestDetails(
      { endpoint: dev.endpoint, keys: { p256dh: dev.p256dh, auth: dev.auth } },
      JSON.stringify(payload),
      { vapidDetails: { subject: APP, ...keys }, TTL: 12 * 3600, urgency: "high" },
    );
    const headers = { ...q.headers } as Record<string, string>;
    delete headers["Content-Length"];
    const r = await fetch(q.endpoint, { method: q.method, headers, body: new Uint8Array(q.body), signal: AbortSignal.timeout(10000) });
    await r.body?.cancel();
    if (r.status === 404 || r.status === 410) await rpc("drop_push", { p_endpoint: dev.endpoint });
    if (!r.ok) console.error("push refused", r.status, new URL(dev.endpoint).host);
    return r.ok;
  } catch (e) {
    console.error("push failed", (e as Error).message);
    return false;
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    let keys = await rpc("push_keypair");
    if (!keys) {
      const k = webpush.generateVAPIDKeys();
      keys = await rpc("push_keypair", { p_public: k.publicKey, p_private: k.privateKey });
    }
    const { due, tests } = await rpc("claim_reminders");
    await Promise.all([
      ...tests.map((d: Device) => send(d, { title: "Reminders are on", body: "You'll get a message here when something in your name is overdue.", tag: "test", url: "" }, keys)),
      ...due.flatMap((d: Due) => d.devices.map((x) => send(x, { ...message(d), tag: d.id }, keys))),
    ]);
    return Response.json({ key: keys.publicKey }, { headers: cors });
  } catch (e) {
    console.error((e as Error).message);
    return Response.json({ error: "Reminders could not run. See the function's logs." }, { status: 500, headers: cors });
  }
});
