// =========================================================
// Función "wa-push": avisa por notificación push (aunque la agenda esté cerrada)
// cuando llega un pedido nuevo por WhatsApp. La llama la función "whatsapp" con la llave x-cron.
// · Pedidos normales: admin y despachador del grupo.
// · Número de pruebas (nombre que empieza con "Prueba"): solo admin.
// "Verify JWT" apagado (la protege la llave x-cron guardada en la tabla config).
// =========================================================
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const json = (o: unknown, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { "Content-Type": "application/json" } });
const b64url = (x: string | Uint8Array) => {
  const s = typeof x === "string" ? x : String.fromCharCode(...x);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
let fcmTok: { t: string; exp: number } | null = null;
async function fcmAcceso(sa: { client_email: string; private_key: string }): Promise<string> {
  if (fcmTok && fcmTok.exp > Date.now() + 60000) return fcmTok.t;
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = b64url(JSON.stringify({ iss: sa.client_email, scope: "https://www.googleapis.com/auth/firebase.messaging", aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600 }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head + "." + claim)));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=" + head + "." + claim + "." + b64url(sig),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error("fcm acceso: " + JSON.stringify(j).slice(0, 200));
  fcmTok = { t: j.access_token, exp: Date.now() + 50 * 60000 };
  return fcmTok.t;
}
async function mandarUno(s: { endpoint: string; p256dh: string; auth: string }, cuerpo: string) {
  if (!s.endpoint.startsWith("fcm:")) {
    return await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, cuerpo, { TTL: 3600, urgency: "high" });
  }
  const raw = Deno.env.get("FCM_SA");
  if (!raw) throw new Error("falta FCM_SA");
  const sa = JSON.parse(raw);
  const p = JSON.parse(cuerpo);
  const at = await fcmAcceso(sa);
  const r = await fetch("https://fcm.googleapis.com/v1/projects/" + sa.project_id + "/messages:send", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + at },
    body: JSON.stringify({
      message: {
        token: s.endpoint.slice(4),
        data: { url: String(p.url || "./"), tag: String(p.tag || "") },
        android: {
          priority: "high", ttl: "3600s",
          notification: { title: String(p.title || "TaxiCentral"), body: String(p.body || ""), channel_id: "servicios", sound: "servicio", tag: String(p.tag || "servicio"), notification_priority: "PRIORITY_MAX", visibility: "PUBLIC" },
        },
      },
    }),
  });
  if (!r.ok) {
    const t = await r.text();
    if (r.status === 404 || /UNREGISTERED|registration-token-not-registered/i.test(t) || (r.status === 400 && /token/i.test(t))) throw { statusCode: 410 };
    throw new Error("fcm " + r.status + ": " + t.slice(0, 200));
  }
}

Deno.serve(async (req) => {
  try {
    const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
    const k = req.headers.get("x-cron");
    if (!k) return json({ error: "no autorizado" }, 401);
    const { data: cfg } = await admin.from("config").select("valor").eq("clave", "cron").maybeSingle();
    if (!cfg || cfg.valor !== k) return json({ error: "no autorizado" }, 401);
    let cuerpo: { id?: string } = {};
    try { cuerpo = await req.json(); } catch (_e) { /* */ }
    if (!cuerpo.id) return json({ enviados: 0 });
    const { data: ped } = await admin.from("wa_pedidos").select("id,grupo_id,phone_number_id,estado,urgente,datos,cliente_nombre,cliente_wa").eq("id", cuerpo.id).maybeSingle();
    if (!ped || ped.estado !== "nuevo") return json({ enviados: 0 });
    const { data: num } = await admin.from("wa_numeros").select("nombre").eq("phone_number_id", ped.phone_number_id).maybeSingle();
    const prueba = /^\s*prueba/i.test(num?.nombre ?? "");
    const { data: per } = await admin.from("perfiles").select("id").eq("grupo_id", ped.grupo_id).eq("activo", true).in("rol", prueba ? ["admin"] : ["admin", "despachador"]);
    const ids = (per || []).map((p: { id: string }) => p.id);
    if (!ids.length) return json({ enviados: 0 });
    const { data: subs, error } = await admin.from("push_subs").select("id,endpoint,p256dh,auth").in("usuario_id", ids);
    if (error) return json({ error: "push_subs", detalle: error.message }, 500);
    webpush.setVapidDetails(Deno.env.get("VAPID_SUBJECT")!, Deno.env.get("VAPID_PUBLIC")!, Deno.env.get("VAPID_PRIVATE")!);
    const d = (ped.datos ?? {}) as { resumen?: string };
    const texto = String(d.resumen || ped.cliente_nombre || ped.cliente_wa || "Pedido nuevo");
    const payload = JSON.stringify({
      title: (ped.urgente ? "✈️ URGENTE · " : "") + "📥 Pedido por WhatsApp" + (prueba ? " (PRUEBA)" : ""),
      body: texto.length > 150 ? texto.slice(0, 147) + "…" : texto,
      tag: "wa-" + ped.id, expres: true, url: "./?wa=1",
    });
    let enviados = 0;
    const borrar: string[] = [];
    await Promise.all((subs || []).map(async (s: { id: string; endpoint: string; p256dh: string; auth: string }) => {
      try { await mandarUno(s, payload); enviados++; }
      catch (e) {
        const c = (e as { statusCode?: number }).statusCode;
        if (c === 404 || c === 410) borrar.push(s.id); else console.error("push", String(e));
      }
    }));
    if (borrar.length) await admin.from("push_subs").delete().in("id", borrar);
    return json({ enviados });
  } catch (e) {
    console.error(e);
    return json({ error: String(e).slice(0, 200) }, 500);
  }
});
