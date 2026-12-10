import { useState, useMemo, useEffect } from "react";
import { AlertTriangle, Plus, Receipt, Users, User, Lock, Wallet, TrendingUp, X, ChevronRight, ChevronLeft, Trash2, Pencil, Loader2, Search, Shield, ArrowLeft, Calendar, Clock, UserCheck, Building2, Phone, History, Banknote, CreditCard, PiggyBank, Bell, Activity, Landmark } from "lucide-react";
import { doc, getDoc, setDoc, collection, getDocs, writeBatch } from "firebase/firestore";
import { db } from "./firebase";

// ID de este negocio en la nube. Cambia este valor por cada cliente distinto
// para que cada empresa tenga sus datos completamente separados (ver README).
const EMPRESA_ID = "master-delivery-eliezer";

// ── Estructura de datos en la nube ─────────────────────────────────────────
// empresas/{EMPRESA_ID}               → datos generales (usuarios, repartidores, caja, logs…)
// empresas/{EMPRESA_ID}/dias/{AAAA-MM-DD} → comprobantes de ese día  { items: [...] }
// empresas/{EMPRESA_ID}/referencias/{r_ref} → una por número de referencia (solo se puede CREAR,
//                                      nunca modificar: así una referencia repetida es rechazada
//                                      por la propia base de datos).
// Los comprobantes ya no viven en el documento principal porque Firestore limita cada documento a 1 MB.
const empresaRef = () => doc(db, "empresas", EMPRESA_ID);
const diasCol = () => collection(db, "empresas", EMPRESA_ID, "dias");
const refsCol = () => collection(db, "empresas", EMPRESA_ID, "referencias");

const refKey = (r) => {
  const n = (r || "").trim().toLowerCase();
  return n ? "r_" + encodeURIComponent(n) : null;
};
const diaKey = (f) => (/^\d{4}-\d{2}-\d{2}/.test(f || "") ? f.slice(0, 10) : "sin-fecha");
const limpio = (x) => JSON.parse(JSON.stringify(x));

function agruparPorDia(comprobantes) {
  const m = new Map();
  for (const c of comprobantes) {
    const k = diaKey(c.fecha);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(c);
  }
  return m;
}
// Agrupa por número de referencia. "dueños" indica qué comprobante ya es dueño de cada referencia
// en la nube, para que nunca cambie de dueño por accidente.
function refsDe(comprobantes, dueños) {
  const grupos = new Map();
  for (const c of comprobantes) {
    const k = refKey(c.referencia);
    if (!k) continue;
    if (!grupos.has(k)) grupos.set(k, []);
    grupos.get(k).push(c);
  }
  const refs = new Map();
  for (const [k, g] of grupos) {
    const dueño = dueños && dueños.get(k);
    refs.set(k, ((dueño && g.find((x) => x.id === dueño)) || g[0]).id);
  }
  return { refs, grupos };
}

// Lo que ya está guardado en la nube (para guardar solo las diferencias)
let persisted = { dias: new Map(), refs: new Map(), claves: new Map() };
function marcarGuardado(comprobantes) {
  const dias = new Map();
  for (const [k, items] of agruparPorDia(comprobantes)) dias.set(k, JSON.stringify(limpio(items)));
  persisted = {
    dias,
    refs: refsDe(comprobantes).refs,
    claves: new Map(comprobantes.map((c) => [c.id, refKey(c.referencia)])),
  };
}

async function commitEnLotes(ops, onProgreso) {
  for (let i = 0; i < ops.length; i += 400) {
    if (onProgreso) onProgreso(i, ops.length);
    const batch = writeBatch(db);
    for (const op of ops.slice(i, i + 400)) {
      if (op.tipo === "set") batch.set(op.ref, op.data);
      else batch.delete(op.ref);
    }
    await batch.commit();
  }
  if (onProgreso) onProgreso(ops.length, ops.length);
}

// Devuelve { main, comprobantes } o { main, necesitaMigracion: true } si los comprobantes
// siguen en el documento viejo.
async function cloudLoad() {
  const snap = await getDoc(empresaRef());
  if (!snap.exists()) return null;
  const main = snap.data();
  const viejos = Array.isArray(main.comprobantes) ? main.comprobantes : [];
  if (!main.comprobantesMigrados && viejos.length > 0) return { main, necesitaMigracion: true };
  const ds = await getDocs(diasCol());
  const dias = ds.docs
    .map((d) => [d.id, Array.isArray(d.data().items) ? d.data().items : []])
    .sort((a, b) => b[0].localeCompare(a[0]));
  const comprobantes = dias.flatMap(([, items]) => items);
  const { comprobantes: _ignorado, ...resto } = main;
  return { main: { ...resto, comprobantes } };
}

async function cloudSave(data) {
  const { comprobantes, ...resto } = data;
  const dias = agruparPorDia(comprobantes);
  const { refs, grupos } = refsDe(comprobantes, persisted.refs);

  // 0) Rechazar, antes de escribir nada, cualquier referencia repetida que no existiera ya antes
  for (const [k, g] of grupos) {
    if (g.length < 2) continue;
    const dueño = refs.get(k);
    for (const c of g) {
      if (c.id !== dueño && persisted.claves.get(c.id) !== k) {
        throw Object.assign(new Error("Referencia repetida: " + (c.referencia || "").trim()), { code: "permission-denied" });
      }
    }
  }

  // 1) Liberar referencias que ya no existen o cambiaron de comprobante
  const borrarRefs = [...persisted.refs].filter(([k, id]) => refs.get(k) !== id).map(([k]) => k);
  const borrarDias = [...persisted.dias.keys()].filter((d) => !dias.has(d));
  const ops1 = [
    ...borrarRefs.map((k) => ({ tipo: "del", ref: doc(refsCol(), k) })),
    ...borrarDias.map((d) => ({ tipo: "del", ref: doc(diasCol(), d) })),
  ];
  if (ops1.length) {
    await commitEnLotes(ops1);
    borrarRefs.forEach((k) => persisted.refs.delete(k));
    borrarDias.forEach((d) => persisted.dias.delete(d));
  }

  // 2) Crear referencias nuevas (la base de datos rechaza las repetidas) y guardar los días cambiados
  const crearRefs = [...refs].filter(([k, id]) => persisted.refs.get(k) !== id);
  const cambiaDias = [...dias]
    .map(([d, items]) => [d, JSON.stringify(limpio(items))])
    .filter(([d, str]) => persisted.dias.get(d) !== str);
  const ops2 = [
    ...crearRefs.map(([k, id]) => ({ tipo: "set", ref: doc(refsCol(), k), data: { cid: id } })),
    ...cambiaDias.map(([d, str]) => ({ tipo: "set", ref: doc(diasCol(), d), data: { items: JSON.parse(str) } })),
  ];
  if (ops2.length) {
    await commitEnLotes(ops2);
    crearRefs.forEach(([k, id]) => persisted.refs.set(k, id));
    cambiaDias.forEach(([d, str]) => persisted.dias.set(d, str));
  }
  persisted.claves = new Map(comprobantes.map((c) => [c.id, refKey(c.referencia)]));

  // 3) Datos generales (pequeños)
  await setDoc(empresaRef(), { ...limpio(resto), comprobantesMigrados: true });
}

const money = (n) =>
  new Intl.NumberFormat("es-DO", { style: "currency", currency: "DOP", minimumFractionDigits: 2 }).format(n || 0);

const STORAGE_KEY = "libro-caja-delivery-v1";

const BANCOS_RD = [
  "Banreservas",
  "Banco Popular Dominicano",
  "Banco BHD",
  "Scotiabank",
  "Banco Santa Cruz",
  "Banco Caribe",
  "Banco Vimenca",
  "Banco Promerica",
  "Banco Ademi",
  "Banco López de Haro",
  "Banco Múltiple de las Américas (BANCAMÉRICA)",
  "Citibank",
  "APAP",
  "Asociación Cibao",
  "Asociación La Nacional",
  "Billetera digital / otra plataforma",
];

const seedData = {
  empresa: { nombre: "", telefono: "" },
  usuarios: [],
  repartidores: [
    { id: "r1", nombre: "Ely Manuel Guerrero", comisionPct: 15 },
    { id: "r2", nombre: "Junior Peña", comisionPct: 15 },
    { id: "r3", nombre: "Katiuska Reyes", comisionPct: 12 },
  ],
  beneficiarios: [
    { id: "b1", nombre: "Prestamos Central" },
    { id: "b2", nombre: "Katiuska Reyes" },
    { id: "b3", nombre: "Junior Peña" },
  ],
  comprobantes: [
    { id: "c1", monto: 50000, referencia: "9605376202", beneficiario: "Prestamos Central", beneficiarioId: "b1", fecha: "2026-08-03T08:20", repartidorId: "r1", nota: "Pago pedido #4471", duplicado: false, comisionManual: null },
    { id: "c2", monto: 1200, referencia: "7841122390", beneficiario: "Katiuska Reyes", beneficiarioId: "b2", fecha: "2026-08-03T11:05", repartidorId: "r3", nota: "Entrega zona colonial", duplicado: false, comisionManual: null },
    { id: "c3", monto: 850, referencia: "5502217744", beneficiario: "Junior Peña", beneficiarioId: "b3", fecha: "2026-08-03T13:40", repartidorId: "r2", nota: "Pedido restaurante Sol", duplicado: false, comisionManual: null },
  ],
  gastos: [
    { id: "g1", concepto: "Combustible motor r1", monto: 900, fecha: "2026-08-03", beneficiarioId: null },
    { id: "g2", concepto: "Mantenimiento moto r2", monto: 1500, fecha: "2026-08-02", beneficiarioId: null },
  ],
  entregas: [],
  fondos: [],
  deudores: [],
  movimientosDeuda: [],
  turnosCaja: [],
  gastosCaja: [],
  logs: [],
};

function normalizeData(parsed) {
  const beneficiarios = Array.isArray(parsed.beneficiarios) ? [...parsed.beneficiarios] : [];
  const comprobantes = Array.isArray(parsed.comprobantes) ? parsed.comprobantes : [];

  function findOrCreateBeneficiario(nombre) {
    if (!nombre) return null;
    let b = beneficiarios.find((x) => x.nombre.toLowerCase() === nombre.toLowerCase());
    if (!b) {
      b = { id: "b" + Date.now() + Math.floor(Math.random() * 1000), nombre };
      beneficiarios.push(b);
    }
    return b.id;
  }

  const migratedComprobantes = comprobantes.map((c) => {
    const withBeneficiario = c.beneficiarioId ? c : { ...c, beneficiarioId: findOrCreateBeneficiario(c.beneficiario) };
    return { comisionManual: null, ...withBeneficiario };
  });

  // Migrar entregas del formato viejo (objeto {repartidorId: total}) al nuevo (lista con fecha y nota)
  let entregas = [];
  if (Array.isArray(parsed.entregas)) {
    entregas = parsed.entregas;
  } else if (parsed.entregas && typeof parsed.entregas === "object") {
    entregas = Object.entries(parsed.entregas)
      .filter(([, monto]) => Number(monto) > 0)
      .map(([repartidorId, monto]) => ({
        id: "e" + repartidorId + "-migrado",
        repartidorId,
        monto: Number(monto),
        fecha: new Date().toISOString().split("T")[0],
        nota: "Saldo migrado de versión anterior",
      }));
  }

  return {
    empresa: parsed.empresa && typeof parsed.empresa === "object"
      ? { nombre: parsed.empresa.nombre || "", telefono: parsed.empresa.telefono || "", direccion: parsed.empresa.direccion || "", logo: parsed.empresa.logo || "", fondo: parsed.empresa.fondo || "" }
      : { nombre: "", telefono: "", direccion: "", logo: "", fondo: "" },
    usuarios: Array.isArray(parsed.usuarios) ? parsed.usuarios : [],
    repartidores: Array.isArray(parsed.repartidores) ? parsed.repartidores : [],
    beneficiarios,
    comprobantes: migratedComprobantes,
    gastos: Array.isArray(parsed.gastos) ? parsed.gastos : [],
    entregas,
    fondos: Array.isArray(parsed.fondos) ? parsed.fondos : [],
    deudores: Array.isArray(parsed.deudores) ? parsed.deudores : [],
    movimientosDeuda: Array.isArray(parsed.movimientosDeuda) ? parsed.movimientosDeuda : [],
    turnosCaja: (Array.isArray(parsed.turnosCaja) ? parsed.turnosCaja : []).map((t) =>
      Array.isArray(t.cuentas) ? t : { ...t, cuentas: [{ cuenta: "Efectivo", montoInicial: t.montoInicial ?? 0, montoFinal: t.montoFinal ?? null }] }
    ),
    gastosCaja: Array.isArray(parsed.gastosCaja) ? parsed.gastosCaja : [],
    logs: Array.isArray(parsed.logs) ? parsed.logs : [],
  };
}


function coincideBanco(bancoComprobante, cuentaNombre) {
  return (bancoComprobante || "").trim().toLowerCase() === (cuentaNombre || "").trim().toLowerCase();
}

function isDuplicate(nuevo, lista, excludeId) {
  return lista.some(
    (c) =>
      c.id !== excludeId &&
      c.referencia.trim().toLowerCase() === nuevo.referencia.trim().toLowerCase()
  );
}

// Convierte un PIN en un hash (huella digital) irreversible antes de guardarlo.
// Así, aunque alguien vea directamente la base de datos, nunca ve el PIN real.
async function hashPin(pin) {
  const datos = new TextEncoder().encode(pin + "::mde-salt::");
  const buffer = await crypto.subtle.digest("SHA-256", datos);
  return Array.from(new Uint8Array(buffer)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const TABS = [
  { id: "resumen", label: "Resumen", icon: TrendingUp },
  { id: "comprobantes", label: "Comprobantes", icon: Receipt },
  { id: "repartidores", label: "Repartidores", icon: Users },
  { id: "bancos", label: "Por banco", icon: Landmark },
  { id: "beneficiarios", label: "Beneficiarios", icon: UserCheck },
  { id: "caja", label: "Caja", icon: PiggyBank },
  { id: "usuarios", label: "Usuarios", icon: Shield },
  { id: "actividad", label: "Actividad", icon: Activity },
];

export default function App() {
  const [tab, setTab] = useState("resumen");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [session, setSession] = useState(null); // { role: 'admin' } o { role: 'repartidor', repartidorId }

  const [pendiente, setPendiente] = useState(null); // documento viejo que aún hay que migrar

  async function cargar() {
    setLoading(true);
    try {
      const r = await cloudLoad();
      if (!r) {
        marcarGuardado(seedData.comprobantes);
        setPendiente(null);
        setData(seedData);
      } else if (r.necesitaMigracion) {
        setPendiente(r.main);
        setData(normalizeData(r.main));
      } else {
        const norm = normalizeData(r.main);
        marcarGuardado(norm.comprobantes);
        setPendiente(null);
        setData(norm);
      }
    } catch (e) {
      setPendiente(null);
      setData(seedData);
      setError("No se pudieron cargar los datos (" + (e?.code || e?.message || "error") + "). Recarga la página.");
    } finally {
      setLoading(false);
    }
  }

  // Cargar datos guardados al iniciar
  useEffect(() => {
    cargar();
  }, []);

  // Guardar cada vez que cambian los datos (no mientras falte migrar el documento viejo)
  useEffect(() => {
    if (!data || loading || pendiente) return;
    setSaving(true);
    const t = setTimeout(async () => {
      try {
        await cloudSave(data);
        setError(null);
      } catch (e) {
        const code = e?.code || e?.message || "error";
        setError(
          code === "permission-denied"
            ? "No se pudo guardar: esa referencia ya está registrada (quizás por otra persona) o falta permiso. Recarga la página (Ctrl+F5) e inténtalo de nuevo."
            : "No se pudo guardar (" + code + "). Verifica tu conexión."
        );
      } finally {
        setSaving(false);
      }
    }, 400);
    return () => clearTimeout(t);
  }, [data, loading, pendiente]);

  if (loading) {
    return (
      <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#0D0A08", fontFamily: "'Inter', sans-serif" }}>
        <style>{`@import url('https://fonts.googleapis.com/css2?family=Inter:wght@500;600&display=swap');`}</style>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10, color: "#C9BFB2" }}>
          <Loader2 size={26} className="spin" />
          <style>{`.spin { animation: spin 1s linear infinite; } @keyframes spin { to { transform: rotate(360deg); } }`}</style>
          <span style={{ fontSize: 14, fontWeight: 600 }}>Cargando datos guardados…</span>
        </div>
      </div>
    );
  }

  if (!session) {
    return <AuthScreen data={data} setData={setData} onLogin={setSession} />;
  }

  if (pendiente) {
    if (session.rol !== "Administrador") {
      return (
        <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", background: "#0D0A08", color: "#EDE3D6", fontFamily: "'Inter', sans-serif", padding: 20, textAlign: "center" }}>
          <div>
            <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>Sistema en actualización</div>
            <div style={{ color: "#A99C8C", fontSize: 14 }}>El administrador está terminando una actualización. Intenta de nuevo en unos minutos.</div>
            <button onClick={() => setSession(null)} style={{ marginTop: 16, padding: "10px 18px", borderRadius: 10, border: "1px solid #3a2a1c", background: "transparent", color: "#EDE3D6" }}>Salir</button>
          </div>
        </div>
      );
    }
    return <Migracion viejo={pendiente} onTerminar={() => { setSession(null); cargar(); }} />;
  }

  return (
    <Dashboard
      data={data}
      setData={setData}
      tab={tab}
      setTab={setTab}
      saving={saving}
      error={error}
      setError={setError}
      session={session}
      onLogout={() => setSession(null)}
    />
  );
}

function Migracion({ viejo, onTerminar }) {
  const comps = Array.isArray(viejo.comprobantes) ? viejo.comprobantes : [];
  const [respaldado, setRespaldado] = useState(false);
  const [copiado, setCopiado] = useState(false);
  const [verif, setVerif] = useState(null); // { ok, enNube, esperados, refsEnNube, refsEsperadas }
  const [trabajando, setTrabajando] = useState("");
  const [err, setErr] = useState("");

  const card = { background: "rgba(20,14,10,0.95)", border: "1px solid rgba(249,115,22,0.25)", borderRadius: 18, padding: 22, marginBottom: 14 };
  const btn = (on) => ({ padding: "12px 18px", borderRadius: 12, border: "none", fontWeight: 700, fontSize: 14, color: "#fff", background: on ? "linear-gradient(135deg,#FB923C,#EA580C)" : "#3a2a1c", opacity: on ? 1 : 0.55, cursor: on ? "pointer" : "not-allowed" });

  function descargarRespaldo() {
    const blob = new Blob([JSON.stringify(viejo, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "respaldo-master-delivery-" + new Date().toISOString().slice(0, 10) + ".json";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setRespaldado(true);
  }

  async function copiar() {
    setErr("");
    try {
      setTrabajando("Copiando…");
      const rs = await getDocs(refsCol());
      const existentes = new Set(rs.docs.map((d) => d.id));
      const ops = [];
      for (const [d, items] of agruparPorDia(comps)) ops.push({ tipo: "set", ref: doc(diasCol(), d), data: { items: limpio(items) } });
      for (const [k, id] of refsDe(comps).refs) if (!existentes.has(k)) ops.push({ tipo: "set", ref: doc(refsCol(), k), data: { cid: id } });
      await commitEnLotes(ops, (hecho, total) => setTrabajando("Copiando… " + hecho + " de " + total));
      setCopiado(true);
      await verificar();
    } catch (e) {
      setErr("Error al copiar (" + (e?.code || e?.message) + "). No se tocó el documento original. Puedes volver a pulsar el botón.");
    } finally {
      setTrabajando("");
    }
  }

  async function verificar() {
    setTrabajando("Verificando…");
    const ds = await getDocs(diasCol());
    const ids = new Set(ds.docs.flatMap((d) => (Array.isArray(d.data().items) ? d.data().items : []).map((c) => c.id)));
    const rs = await getDocs(refsCol());
    const refsEsperadas = refsDe(comps).refs.size;
    const faltan = comps.filter((c) => !ids.has(c.id)).length;
    setVerif({ ok: faltan === 0 && rs.size >= refsEsperadas, enNube: ids.size, esperados: comps.length, refsEnNube: rs.size, refsEsperadas });
  }

  async function finalizar() {
    setErr("");
    try {
      setTrabajando("Finalizando…");
      const { comprobantes: _x, ...resto } = viejo;
      await setDoc(empresaRef(), { ...limpio(resto), comprobantesMigrados: true });
      onTerminar();
    } catch (e) {
      setErr("No se pudo finalizar (" + (e?.code || e?.message) + "). Tus datos siguen intactos.");
    } finally {
      setTrabajando("");
    }
  }

  return (
    <div style={{ minHeight: "100vh", background: "#0D0A08", color: "#EDE3D6", fontFamily: "'Inter', sans-serif", padding: 20 }}>
      <div style={{ maxWidth: 560, margin: "0 auto" }}>
        <h2 style={{ fontFamily: "'Oswald', sans-serif", textTransform: "uppercase", margin: "10px 0 6px" }}>Actualización del sistema</h2>
        <p style={{ color: "#A99C8C", fontSize: 14, marginTop: 0 }}>
          La base de datos se llenó ({comps.length} comprobantes) y ya no puede guardar. Vamos a pasar los comprobantes a una estructura sin límite. Es de una sola vez y no se borra nada hasta que tú confirmes.
        </p>

        <div style={card}>
          <b>Paso 1 — Respaldo</b>
          <p style={{ color: "#A99C8C", fontSize: 13 }}>Descarga una copia completa y guárdala en un lugar seguro (por ejemplo, tu correo o Google Drive).</p>
          <button style={btn(true)} onClick={descargarRespaldo}>{respaldado ? "Descargar otra vez" : "Descargar respaldo"}</button>
          {respaldado && <div style={{ color: "#86EFAC", fontSize: 13, marginTop: 8 }}>✓ Respaldo descargado. Revisa que el archivo esté en tu computadora.</div>}
        </div>

        <div style={card}>
          <b>Paso 2 — Copiar a la estructura nueva</b>
          <p style={{ color: "#A99C8C", fontSize: 13 }}>Copia los {comps.length} comprobantes. El documento original no se modifica.</p>
          <button style={btn(respaldado && !trabajando)} disabled={!respaldado || !!trabajando} onClick={copiar}>{copiado ? "Copiar de nuevo" : "Copiar comprobantes"}</button>
        </div>

        <div style={card}>
          <b>Paso 3 — Verificar y finalizar</b>
          {verif ? (
            <div style={{ fontSize: 13.5, marginTop: 8 }}>
              <div style={{ color: verif.ok ? "#86EFAC" : "#FCA5A5" }}>
                {verif.ok ? "✓ Todo coincide." : "✗ Hay diferencias, no finalices."} Comprobantes: {verif.enNube} de {verif.esperados}. Referencias protegidas: {verif.refsEnNube} de {verif.refsEsperadas}.
              </div>
              <button style={{ ...btn(verif.ok && !trabajando), marginTop: 12 }} disabled={!verif.ok || !!trabajando} onClick={finalizar}>Finalizar actualización</button>
              <p style={{ color: "#A99C8C", fontSize: 12, marginTop: 8 }}>Al finalizar, el sistema vuelve a abrirse y ya podrás guardar comprobantes.</p>
            </div>
          ) : (
            <p style={{ color: "#A99C8C", fontSize: 13 }}>Disponible cuando termine el paso 2.</p>
          )}
        </div>

        {trabajando && <div style={{ color: "#FDBA74", fontSize: 14 }}>{trabajando}</div>}
        {err && <div style={{ color: "#FCA5A5", fontSize: 14, marginTop: 8 }}>{err}</div>}
      </div>
    </div>
  );
}

// Reduce una imagen elegida por el usuario para que quepa en la base de datos sin pesar.
function comprimirImagen(file, { maxDim, tipo, maxChars }) {
  return new Promise((resolve, reject) => {
    if (!file || !file.type.startsWith("image/")) return reject(new Error("Elige un archivo de imagen."));
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      let dim = maxDim;
      let calidad = 0.8;
      for (let intento = 0; intento < 12; intento++) {
        const esc = Math.min(1, dim / Math.max(img.width, img.height));
        const canvas = document.createElement("canvas");
        canvas.width = Math.max(1, Math.round(img.width * esc));
        canvas.height = Math.max(1, Math.round(img.height * esc));
        const ctx = canvas.getContext("2d");
        if (tipo === "image/jpeg") { ctx.fillStyle = "#000"; ctx.fillRect(0, 0, canvas.width, canvas.height); }
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const out = canvas.toDataURL(tipo, calidad);
        if (out.length <= maxChars) return resolve(out);
        dim = Math.round(dim * 0.8);
        calidad = Math.max(0.4, calidad - 0.08);
      }
      reject(new Error("La imagen es muy pesada. Prueba con otra más pequeña."));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("No se pudo leer la imagen.")); };
    img.src = url;
  });
}

function AuthScreen({ data, setData, onLogin }) {
  const [usuario, setUsuario] = useState("");
  const [pin, setPin] = useState("");
  const [err, setErr] = useState("");

  const [suNombre, setSuNombre] = useState("");
  const [suUsuario, setSuUsuario] = useState("");
  const [suPin, setSuPin] = useState("");
  const [suPinConfirm, setSuPinConfirm] = useState("");
  const [empresaNombre, setEmpresaNombre] = useState("");
  const [empresaTelefono, setEmpresaTelefono] = useState("");

  const necesitaSetup = data.usuarios.length === 0;

  async function crearPrimerAdmin(e) {
    e.preventDefault();
    try {
      if (!suNombre || !suUsuario) return setErr("Completa tu nombre y usuario.");
      if (suPin.length < 4) return setErr("El PIN debe tener al menos 4 dígitos.");
      if (suPin !== suPinConfirm) return setErr("Los PIN no coinciden.");
      const pinHash = await hashPin(suPin);
      const nuevoAdmin = { id: "u" + Date.now(), nombre: suNombre, usuario: suUsuario.toLowerCase().trim(), pin: pinHash, rol: "Administrador", repartidorId: null };
      setData((prev) => ({ ...prev, usuarios: [nuevoAdmin], empresa: { nombre: empresaNombre.trim(), telefono: empresaTelefono.trim() } }));
      onLogin({ rol: "Administrador", usuarioId: nuevoAdmin.id, repartidorId: null });
    } catch (ex) {
      setErr("Error inesperado: " + ex.message);
    }
  }

  async function entrar(e) {
    e.preventDefault();
    try {
      const u = data.usuarios.find((x) => x.usuario.toLowerCase() === usuario.toLowerCase().trim());
      if (!u) return setErr("Usuario no encontrado.");
      const pinHash = await hashPin(pin);
      if (u.pin === pinHash) {
        onLogin({ rol: u.rol, usuarioId: u.id, repartidorId: u.repartidorId || null });
        return;
      }
      // Compatibilidad con cuentas creadas antes de encriptar los PIN:
      // si coincide con el PIN guardado en texto plano, se actualiza solo al formato seguro.
      if (u.pin === pin) {
        setData((prev) => ({ ...prev, usuarios: prev.usuarios.map((x) => (x.id === u.id ? { ...x, pin: pinHash } : x)) }));
        onLogin({ rol: u.rol, usuarioId: u.id, repartidorId: u.repartidorId || null });
        return;
      }
      setErr("PIN incorrecto.");
    } catch (ex) {
      setErr("Error inesperado: " + ex.message);
    }
  }

  return (
    <div style={{ minHeight: "100vh", background: "radial-gradient(ellipse 900px 600px at 50% -10%, rgba(249,115,22,0.16), transparent), linear-gradient(160deg, #120C08 0%, #1A130D 55%, #0D0A07 100%)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20, position: "relative", overflow: "hidden" }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Oswald:wght@500;600;700&family=Inter:wght@400;500;600;700&family=IBM+Plex+Mono:wght@600&display=swap');
        * { box-sizing: border-box; }
        body { margin:0; }
        input, button, select { font-family: inherit; }
        button { cursor: pointer; }
        .auth-fade { animation: authFade .5s ease both; }
        @keyframes authFade { from { opacity: 0; transform: translateY(8px); } to { opacity: 1; transform: translateY(0); } }
        .pin-input:focus, .auth-select:focus { outline: none; border-color: #F97316 !important; box-shadow: 0 0 0 3px rgba(249,115,22,0.18); }
        .auth-btn-primary:hover { filter: brightness(1.08); }
        .scene { position:absolute; inset:0; pointer-events:none; z-index:0; overflow:hidden; }
        .scene-city { position:absolute; left:0; bottom:92px; width:200%; height:150px; opacity:.55; animation: cityMove 70s linear infinite; }
        .scene-road { position:absolute; left:0; right:0; bottom:0; height:92px; background:linear-gradient(#17110c,#0d0907); border-top:2px solid rgba(249,115,22,.35); }
        .scene-dash { position:absolute; left:0; top:44px; width:200%; height:4px; background:repeating-linear-gradient(90deg, rgba(249,115,22,.55) 0 46px, transparent 46px 96px); animation: dashMove 1.6s linear infinite; }
        .scene-bike { position:absolute; bottom:46px; left:0; width:120px; animation: bikeRide 14s linear infinite; }
        .scene-bike svg { animation: bikeBounce .45s ease-in-out infinite; }
        .scene-pin { position:absolute; animation: pinFloat 5s ease-in-out infinite; opacity:.5; }
        .scene-star { position:absolute; width:2px; height:2px; background:#fff; border-radius:50%; animation: twinkle 3s ease-in-out infinite; }
        .scene-wheel { transform-box: fill-box; transform-origin:center; animation: wheelSpin .5s linear infinite; }
        @keyframes cityMove { from { transform: translateX(0); } to { transform: translateX(-50%); } }
        @keyframes dashMove { from { transform: translateX(0); } to { transform: translateX(-96px); } }
        @keyframes bikeRide { from { transform: translateX(-160px); } to { transform: translateX(calc(100vw + 40px)); } }
        @keyframes bikeBounce { 0%,100% { transform: translateY(0); } 50% { transform: translateY(-3px); } }
        @keyframes pinFloat { 0%,100% { transform: translateY(0); } 50% { transform: translateY(-12px); } }
        @keyframes twinkle { 0%,100% { opacity:.15; } 50% { opacity:.9; } }
        @keyframes wheelSpin { to { transform: rotate(360deg); } }
        @media (prefers-reduced-motion: reduce) { .scene * { animation: none !important; } }
      `}</style>

      {data.empresa?.fondo && (
        <div aria-hidden="true" style={{ position: "fixed", inset: 0, zIndex: 0, backgroundImage: `linear-gradient(rgba(14,10,7,0.55), rgba(14,10,7,0.75)), url(${data.empresa.fondo})`, backgroundSize: "cover", backgroundPosition: "center" }} />
      )}
      {!data.empresa?.fondo && (
      <div className="scene" aria-hidden="true">
        {[[8,12],[18,30],[30,8],[44,22],[58,10],[70,28],[82,14],[92,24],[12,44],[64,40],[88,46]].map(([l,t],i)=>(
          <span key={i} className="scene-star" style={{ left: l+"%", top: t+"%", animationDelay: (i*0.35)+"s" }} />
        ))}
        <svg className="scene-city" viewBox="0 0 1200 150" preserveAspectRatio="none">
          <g fill="#241911">
            {[0,100,200,300,400,500,600,700,800,900,1000,1100].map((x,i)=>(
              <g key={i}>
                <rect x={x+6} y={150-[70,110,60,95,120,75,100,65,115,85,70,105][i]} width="38" height={[70,110,60,95,120,75,100,65,115,85,70,105][i]} />
                <rect x={x+50} y={150-[95,60,105,70,80,115,60,100,75,110,90,65][i]} width="34" height={[95,60,105,70,80,115,60,100,75,110,90,65][i]} />
              </g>
            ))}
          </g>
          <g fill="#F97316" opacity=".55">
            {[24,66,130,172,236,278,340,382,448,500,560,620,684,742,810,866,930,990,1050,1120].map((x,i)=>(
              <rect key={i} x={x} y={40+((i*29)%90)} width="5" height="6" />
            ))}
          </g>
        </svg>
        <svg className="scene-pin" style={{ left:"12%", top:"26%" }} width="26" height="34" viewBox="0 0 24 32"><path d="M12 0C5.4 0 0 5.2 0 11.6 0 20 12 32 12 32s12-12 12-20.4C24 5.2 18.6 0 12 0z" fill="#F97316"/><circle cx="12" cy="11.5" r="4.5" fill="#1A130D"/></svg>
        <svg className="scene-pin" style={{ right:"10%", top:"18%", animationDelay:"1.4s" }} width="22" height="30" viewBox="0 0 24 32"><path d="M12 0C5.4 0 0 5.2 0 11.6 0 20 12 32 12 32s12-12 12-20.4C24 5.2 18.6 0 12 0z" fill="#FB923C"/><circle cx="12" cy="11.5" r="4.5" fill="#1A130D"/></svg>
        <div className="scene-road"><div className="scene-dash" /></div>
        <div className="scene-bike">
          <svg viewBox="0 0 120 72" width="120" height="72">
            <rect x="6" y="8" width="30" height="26" rx="3" fill="#F97316" />
            <rect x="6" y="8" width="30" height="6" rx="3" fill="#FB923C" />
            <path d="M40 40h30l10-12h14l8 14" stroke="#EDE3D6" strokeWidth="5" fill="none" strokeLinecap="round" strokeLinejoin="round" />
            <circle cx="56" cy="22" r="7" fill="#EDE3D6" />
            <path d="M56 29l6 12" stroke="#EDE3D6" strokeWidth="6" strokeLinecap="round" />
            <path d="M100 42l-4 8" stroke="#EDE3D6" strokeWidth="4" strokeLinecap="round" />
            <circle className="scene-wheel" cx="30" cy="56" r="11" fill="none" stroke="#EDE3D6" strokeWidth="4" strokeDasharray="14 6" />
            <circle className="scene-wheel" cx="98" cy="56" r="11" fill="none" stroke="#EDE3D6" strokeWidth="4" strokeDasharray="14 6" />
            <rect x="108" y="34" width="8" height="5" rx="2" fill="#FDE68A" />
          </svg>
        </div>
      </div>
      )}

      <div className="auth-fade" style={{ width: "100%", maxWidth: 400, position: "relative", zIndex: 1 }}>
        <div style={{ textAlign: "center", marginBottom: 22 }}>
          {data.empresa?.logo ? (
            <img src={data.empresa.logo} alt="Logo" style={{ maxWidth: 120, maxHeight: 90, objectFit: "contain", margin: "0 auto 14px", display: "block", filter: "drop-shadow(0 6px 16px rgba(0,0,0,0.5))" }} />
          ) : (
          <div style={{ width: 58, height: 58, borderRadius: 16, background: "linear-gradient(135deg, #FB923C, #EA580C)", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px", boxShadow: "0 10px 28px rgba(234,88,12,0.45)" }}>
            <Receipt size={26} color="#fff" />
          </div>
          )}
          <div style={{ fontFamily: "'Oswald', sans-serif", fontWeight: 700, fontSize: 26, color: "#fff", letterSpacing: 0.5, textTransform: "uppercase" }}>
            {data.empresa?.nombre || "Master Delivery Eliezer"}
          </div>
          <div style={{ fontSize: 12, color: "#F97316", fontWeight: 600, letterSpacing: 2.5, marginTop: 5, textTransform: "uppercase" }}>
            {data.empresa?.nombre ? "Delivery · Sistema de control" : "Delivery · Sistema de control"}
          </div>
          {data.empresa?.telefono && (
            <div style={{ fontSize: 12, color: "#A99C8C", marginTop: 4, display: "flex", alignItems: "center", justifyContent: "center", gap: 5 }}>
              <Phone size={12} /> {data.empresa.telefono}
            </div>
          )}
          {data.empresa?.direccion && (
            <div style={{ fontSize: 12, color: "#A99C8C", marginTop: 4 }}>{data.empresa.direccion}</div>
          )}
          <div style={{ width: 60, height: 2, background: "linear-gradient(90deg, transparent, #F97316, transparent)", margin: "14px auto 0" }} />
        </div>

        <div style={{ background: "rgba(20,14,10,0.92)", backdropFilter: "blur(14px)", border: "1px solid rgba(249,115,22,0.25)", borderRadius: 22, padding: "30px 26px", boxShadow: "0 24px 60px rgba(0,0,0,0.5)" }}>
          {necesitaSetup ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }} onKeyDown={(e) => { if (e.key === "Enter") crearPrimerAdmin(e); }}>
              <div style={{ textAlign: "center", marginBottom: 2 }}>
                <div style={{ fontWeight: 700, fontSize: 15, color: "#fff", textTransform: "uppercase", letterSpacing: 0.5 }}>Crea la cuenta principal</div>
                <div style={{ fontSize: 12.5, color: "#A99C8C", marginTop: 3 }}>Primera vez — este usuario será Administrador con acceso total.</div>
              </div>
              <Divider text="Configuración inicial" />
              <TextField label="Tu nombre" value={suNombre} onChange={setSuNombre} icon={User} />
              <TextField label="Nombre de usuario" value={suUsuario} onChange={setSuUsuario} placeholder="ej. carlos.admin" icon={User} />
              <PinField label="Crear PIN" value={suPin} onChange={setSuPin} />
              <PinField label="Confirmar PIN" value={suPinConfirm} onChange={setSuPinConfirm} />
              <Divider text="Datos de la empresa" />
              <TextField label="Nombre de la empresa" value={empresaNombre} onChange={setEmpresaNombre} placeholder="ej. Delivery Express" icon={Building2} />
              <TextField label="Teléfono" value={empresaTelefono} onChange={setEmpresaTelefono} placeholder="ej. 809-555-1234" icon={Phone} />
              {err && <div style={errStyle}>{err}</div>}
              <button type="button" onClick={crearPrimerAdmin} className="auth-btn-primary" style={authBtnPrimary}><span>→]</span> Crear y entrar</button>
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }} onKeyDown={(e) => { if (e.key === "Enter") entrar(e); }}>
              <div style={{ textAlign: "center", marginBottom: 2 }}>
                <div style={{ fontWeight: 700, fontSize: 15, color: "#fff", textTransform: "uppercase", letterSpacing: 0.5 }}>Bienvenido</div>
              </div>
              <Divider text="Acceso seguro" />
              <TextField label="Usuario" value={usuario} onChange={setUsuario} autoFocus icon={User} />
              <PinField label="PIN" value={pin} onChange={setPin} icon={Lock} />
              {err && <div style={errStyle}>{err}</div>}
              <button type="button" onClick={entrar} className="auth-btn-primary" style={authBtnPrimary}><span>→]</span> Iniciar sesión</button>
            </div>
          )}
        </div>
        <div style={{ textAlign: "center", marginTop: 18, fontSize: 11, color: "#B5A898", textShadow: "0 1px 6px #000", letterSpacing: 0.5 }}>
          © Diseñado y creado por Psintech Solutions
          <br />
          809-268-3025 · Sistema POS v1.0
        </div>
      </div>
    </div>
  );
}

function Divider({ text }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "2px 0 4px" }}>
      <div style={{ flex: 1, height: 1, background: "rgba(255,255,255,0.12)" }} />
      <span style={{ fontSize: 10.5, fontWeight: 700, color: "#A99C8C", letterSpacing: 1.5, textTransform: "uppercase", whiteSpace: "nowrap" }}>{text}</span>
      <div style={{ flex: 1, height: 1, background: "rgba(255,255,255,0.12)" }} />
    </div>
  );
}

function TextField({ label, value, onChange, placeholder, autoFocus, icon: Icon }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <span style={{ fontSize: 11.5, fontWeight: 600, color: "#A99C8C", textTransform: "uppercase", letterSpacing: 0.8 }}>{label}</span>
      <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
        {Icon && <Icon size={16} color="#A99C8C" style={{ position: "absolute", left: 16, pointerEvents: "none" }} />}
        <input
          className="pin-input"
          type="text"
          autoFocus={autoFocus}
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          style={{ ...pinInputStyle, fontSize: 15, letterSpacing: 0.3, fontFamily: "'Inter', sans-serif", width: "100%", paddingLeft: Icon ? 42 : 14 }}
        />
      </div>
    </label>
  );
}

function PinField({ label, value, onChange, autoFocus, icon: Icon }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <span style={{ fontSize: 11.5, fontWeight: 600, color: "#A99C8C", textTransform: "uppercase", letterSpacing: 0.8 }}>{label}</span>
      <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
        {Icon && <Icon size={16} color="#A99C8C" style={{ position: "absolute", left: 16, pointerEvents: "none" }} />}
        <input
          className="pin-input"
          type="password"
          inputMode="numeric"
          autoFocus={autoFocus}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          style={{ ...pinInputStyle, width: "100%", paddingLeft: Icon ? 42 : 14 }}
        />
      </div>
    </label>
  );
}

const pinInputStyle = {
  border: "1.5px solid rgba(255,255,255,0.14)",
  background: "rgba(0,0,0,0.3)",
  borderRadius: 999,
  padding: "12px 14px",
  fontSize: 20,
  letterSpacing: 6,
  fontFamily: "'IBM Plex Mono', monospace",
  color: "#fff",
  transition: "border-color .15s, box-shadow .15s",
};

const selectStyle = {
  border: "1.5px solid rgba(255,255,255,0.14)",
  background: "rgba(0,0,0,0.3)",
  borderRadius: 999,
  padding: "11px 16px",
  fontSize: 14,
  color: "#fff",
  transition: "border-color .15s, box-shadow .15s",
};

const authBtnPrimary = {
  background: "linear-gradient(135deg, #FB923C, #EA580C)",
  color: "#fff",
  border: "none",
  borderRadius: 11,
  padding: "13px 14px",
  fontWeight: 700,
  fontSize: 14.5,
  letterSpacing: 0.5,
  textTransform: "uppercase",
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 8,
  boxShadow: "0 8px 22px rgba(234,88,12,0.4)",
  transition: "filter .15s",
};

const authBtnGhost = {
  background: "rgba(255,255,255,0.04)",
  color: "#F3EEE7",
  border: "1.5px solid rgba(255,255,255,0.14)",
  borderRadius: 11,
  padding: "13px 14px",
  fontWeight: 700,
  fontSize: 14.5,
  letterSpacing: 0.5,
  textTransform: "uppercase",
  transition: "background .15s",
};

const backBtn = {
  background: "none",
  border: "none",
  color: "#A99C8C",
  fontSize: 12.5,
  fontWeight: 600,
  padding: "4px 0",
  textAlign: "left",
};

const errStyle = {
  fontSize: 12.5,
  color: "#FCA5A5",
  background: "rgba(248,113,113,0.14)",
  padding: "9px 11px",
  borderRadius: 8,
  fontWeight: 500,
};

function Dashboard({ data, setData, tab, setTab, saving, error, setError, session, onLogout }) {
  const { repartidores, comprobantes, gastos, entregas, beneficiarios, fondos, deudores, movimientosDeuda, turnosCaja, gastosCaja, logs } = data;
  const [showForm, setShowForm] = useState(false);
  const [dupWarning, setDupWarning] = useState(null);
  const [editingComprobanteId, setEditingComprobanteId] = useState(null);
  const isAdmin = session.rol === "Administrador";
  const miUsuario = data.usuarios.find((u) => u.id === session.usuarioId);
  const miRepartidor = !isAdmin ? repartidores.find((r) => r.id === session.repartidorId) : null;

  const emptyForm = { monto: "", referencia: "", beneficiario: "", beneficiarioId: "", banco: "", fecha: "", repartidorId: "", nota: "", comisionManual: "" };
  const [form, setForm] = useState(emptyForm);

  const totales = useMemo(() => {
    const porRepartidor = repartidores.map((r) => {
      const cobros = comprobantes.filter((c) => c.repartidorId === r.id && !c.duplicado);
      const totalCobrado = cobros.reduce((s, c) => s + Number(c.monto), 0);
      const comision = cobros.reduce((s, c) => {
        const monto = Number(c.monto);
        const propia = c.comisionManual !== null && c.comisionManual !== undefined && c.comisionManual !== "" ? Number(c.comisionManual) : monto * (r.comisionPct / 100);
        return s + propia;
      }, 0);
      const misEntregas = entregas.filter((e) => e.repartidorId === r.id);
      const entregado = misEntregas.reduce((s, e) => s + Number(e.monto), 0);
      const saldo = comision - entregado;
      const misFondos = fondos.filter((f) => f.repartidorId === r.id);
      const fondoEntregado = misFondos.filter((f) => f.tipo === "entregado").reduce((s, f) => s + Number(f.monto), 0);
      const fondoRendido = misFondos.filter((f) => f.tipo === "rendido").reduce((s, f) => s + Number(f.monto), 0);
      const fondoPendiente = fondoEntregado - fondoRendido;
      return { ...r, totalCobrado, comision, entregado, saldo, cantidadPedidos: cobros.length, fondoEntregado, fondoRendido, fondoPendiente };
    });
    const porBeneficiario = beneficiarios.map((b) => {
      const ingresos = comprobantes.filter((c) => c.beneficiarioId === b.id && !c.duplicado).reduce((s, c) => s + Number(c.monto), 0);
      const gastosVinculados = gastos.filter((g) => g.beneficiarioId === b.id).reduce((s, g) => s + Number(g.monto), 0);
      const cantidadComprobantes = comprobantes.filter((c) => c.beneficiarioId === b.id && !c.duplicado).length;
      return { ...b, ingresos, gastos: gastosVinculados, neto: ingresos - gastosVinculados, cantidadComprobantes };
    });
    const porDeudor = deudores.map((d) => {
      const misMovimientos = movimientosDeuda.filter((m) => m.deudorId === d.id);
      const totalCargos = misMovimientos.filter((m) => m.tipo === "cargo").reduce((s, m) => s + Number(m.monto), 0);
      const totalPagos = misMovimientos.filter((m) => m.tipo === "pago").reduce((s, m) => s + Number(m.monto), 0);
      const saldo = totalCargos - totalPagos;
      return { ...d, totalCargos, totalPagos, saldo, cantidadMovimientos: misMovimientos.length };
    });
    const nombresBanco = [...new Set(comprobantes.map((c) => (c.banco && c.banco.trim() ? c.banco.trim() : "Sin banco especificado")))];
    const porBanco = nombresBanco
      .map((nombre) => {
        const propios = comprobantes.filter((c) => (c.banco && c.banco.trim() ? c.banco.trim() : "Sin banco especificado") === nombre);
        const validos = propios.filter((c) => !c.duplicado);
        const ingresos = validos.reduce((s, c) => s + Number(c.monto), 0);
        return { nombre, ingresos, cantidad: validos.length, comprobantes: propios };
      })
      .sort((a, b) => b.ingresos - a.ingresos);
    const totalCobradoGeneral = porRepartidor.reduce((s, r) => s + r.totalCobrado, 0);
    const totalComisiones = porRepartidor.reduce((s, r) => s + r.comision, 0);
    const totalGastos = gastos.reduce((s, g) => s + Number(g.monto), 0);
    const totalDuplicados = comprobantes.filter((c) => c.duplicado).reduce((s, c) => s + Number(c.monto), 0);
    const pendientePagar = porRepartidor.reduce((s, r) => s + Math.max(r.saldo, 0), 0);
    const totalFondosPendientes = porRepartidor.reduce((s, r) => s + Math.max(r.fondoPendiente, 0), 0);
    const totalDeudaPendiente = porDeudor.reduce((s, d) => s + Math.max(d.saldo, 0), 0);
    return { porRepartidor, porBeneficiario, porDeudor, porBanco, totalCobradoGeneral, totalComisiones, totalGastos, totalDuplicados, pendientePagar, totalFondosPendientes, totalDeudaPendiente };
  }, [repartidores, beneficiarios, deudores, movimientosDeuda, comprobantes, entregas, gastos, fondos]);

  function updateData(patch) {
    setData((prev) => ({ ...prev, ...patch }));
  }

  function registrarLog(accion, detalle) {
    const entrada = {
      id: "log" + Date.now() + Math.floor(Math.random() * 1000),
      usuarioId: session.usuarioId,
      usuarioNombre: miUsuario?.nombre || (isAdmin ? "Administrador" : "Repartidor"),
      accion,
      detalle: detalle || "",
      fecha: new Date().toISOString(),
    };
    setData((prev) => ({ ...prev, logs: [entrada, ...(prev.logs || [])].slice(0, 500) }));
  }

  function handleSubmitComprobante(e) {
    if (e && e.preventDefault) e.preventDefault();
    if (!form.monto || !form.referencia || !form.fecha) return;
    if (!form.repartidorId || !repartidores.some((r) => r.id === form.repartidorId)) {
      setError("Elige el repartidor de este comprobante (escribe su nombre y toca el cuadrito).");
      return;
    }

    const turnoAbierto = turnosCaja.find((t) => t.estado === "abierta");
    if (!turnoAbierto) {
      setError('Primero debes abrir la caja antes de registrar comprobantes. Ve a la pestaña "Caja".');
      return;
    }
    if (!form.banco) {
      setError("Selecciona el banco o plataforma de este comprobante.");
      return;
    }
    const cuentaAbierta = turnoAbierto.cuentas.some((c) => coincideBanco(c.cuenta, form.banco));
    if (!cuentaAbierta) {
      setError(`Primero abre la cuenta "${form.banco}" en la pestaña Caja (puedes agregarla al turno que ya tienes abierto) antes de registrar este comprobante.`);
      return;
    }

    const comisionManual = form.comisionManual === "" || form.comisionManual === null || form.comisionManual === undefined ? null : Number(form.comisionManual);
    const dup = isDuplicate(form, comprobantes, editingComprobanteId);

    if (dup) {
      const existente = comprobantes.find(
        (c) => c.id !== editingComprobanteId && c.referencia.trim().toLowerCase() === form.referencia.trim().toLowerCase()
      );
      setDupWarning({ ...form, monto: Number(form.monto), existente });
      return;
    }

    if (editingComprobanteId) {
      updateData({
        comprobantes: comprobantes.map((c) =>
          c.id === editingComprobanteId ? { ...c, ...form, monto: Number(form.monto), comisionManual, turnoId: c.turnoId || turnoAbierto.id } : c
        ),
      });
      registrarLog("Editó comprobante", `Ref. ${form.referencia} · ${money(Number(form.monto))}`);
    } else {
      const nuevo = { ...form, id: "c" + Date.now(), monto: Number(form.monto), comisionManual, turnoId: turnoAbierto.id };
      updateData({ comprobantes: [nuevo, ...comprobantes] });
      registrarLog("Registró comprobante", `Ref. ${form.referencia} · ${money(Number(form.monto))}`);
    }
    setEditingComprobanteId(null);
    setShowForm(false);
    setDupWarning(null);
    setForm(emptyForm);
  }

  function startEditComprobante(c) {
    setForm({ monto: c.monto, referencia: c.referencia, beneficiario: c.beneficiario, beneficiarioId: c.beneficiarioId || "", banco: c.banco || "", fecha: c.fecha, repartidorId: c.repartidorId, nota: c.nota, comisionManual: c.comisionManual !== null && c.comisionManual !== undefined ? c.comisionManual : "" });
    setEditingComprobanteId(c.id);
    setShowForm(true);
  }

  function deleteComprobante(id) {
    const c = comprobantes.find((x) => x.id === id);
    updateData({ comprobantes: comprobantes.filter((c) => c.id !== id) });
    registrarLog("Eliminó comprobante", c ? `Ref. ${c.referencia} · ${money(c.monto)}` : id);
  }

  function registrarEntrega(repartidorId, monto, nota, fecha) {
    const nueva = { id: "e" + Date.now(), repartidorId, monto: Number(monto), fecha: fecha || new Date().toISOString().split("T")[0], nota: nota || "" };
    updateData({ entregas: [nueva, ...entregas] });
    registrarLog("Registró pago a repartidor", `${money(monto)}${nota ? " · " + nota : ""}`);
  }

  function deleteEntrega(id) {
    updateData({ entregas: entregas.filter((e) => e.id !== id) });
    registrarLog("Eliminó pago a repartidor", id);
  }

  function addFondo(repartidorId, monto, concepto, tipo, fecha) {
    const nuevo = { id: "f" + Date.now(), repartidorId, monto: Number(monto), concepto: concepto || "", tipo, fecha: fecha || new Date().toISOString().split("T")[0] };
    updateData({ fondos: [nuevo, ...fondos] });
    registrarLog(tipo === "entregado" ? "Entregó fondo" : "Registró fondo rendido", `${money(monto)}${concepto ? " · " + concepto : ""}`);
  }

  function deleteFondo(id) {
    updateData({ fondos: fondos.filter((f) => f.id !== id) });
    registrarLog("Eliminó movimiento de fondo", id);
  }

  function addDeudor(nombre, telefono) {
    const nuevo = { id: "d" + Date.now(), nombre, telefono: telefono || "" };
    updateData({ deudores: [...deudores, nuevo] });
    registrarLog("Registró cliente con deuda", nombre);
    return nuevo;
  }

  function updateDeudor(id, patch) {
    updateData({ deudores: deudores.map((d) => (d.id === id ? { ...d, ...patch } : d)) });
    registrarLog("Editó cliente", patch.nombre || id);
  }

  function deleteDeudor(id) {
    const enUso = movimientosDeuda.some((m) => m.deudorId === id);
    if (enUso) {
      setError("Este cliente tiene movimientos de deuda registrados. Elimínalos primero.");
      return;
    }
    const d = deudores.find((x) => x.id === id);
    updateData({ deudores: deudores.filter((d) => d.id !== id) });
    registrarLog("Eliminó cliente con deuda", d ? d.nombre : id);
  }

  function addMovimientoDeuda(deudorId, monto, tipo, concepto, fecha) {
    const nuevo = { id: "m" + Date.now(), deudorId, monto: Number(monto), tipo, concepto: concepto || "", fecha: fecha || new Date().toISOString().split("T")[0] };
    updateData({ movimientosDeuda: [nuevo, ...movimientosDeuda] });
    const cliente = deudores.find((d) => d.id === deudorId);
    registrarLog(tipo === "cargo" ? "Registró deuda nueva" : "Registró pago de cliente", `${cliente ? cliente.nombre + " · " : ""}${money(monto)}${concepto ? " · " + concepto : ""}`);
  }

  function deleteMovimientoDeuda(id) {
    updateData({ movimientosDeuda: movimientosDeuda.filter((m) => m.id !== id) });
    registrarLog("Eliminó movimiento de deuda", id);
  }

  function abrirCaja(cuentas, nota, fecha) {
    // cuentas: [{ cuenta: "Efectivo", montoInicial: 500 }, ...]
    const nuevo = {
      id: "tc" + Date.now(),
      cuentas: cuentas.map((c) => ({ cuenta: c.cuenta, montoInicial: Number(c.monto), montoFinal: null })),
      notaApertura: nota || "",
      fechaApertura: fecha || new Date().toISOString().split("T")[0],
      horaApertura: new Date().toISOString(),
      estado: "abierta",
      notaCierre: "",
      fechaCierre: null,
    };
    updateData({ turnosCaja: [nuevo, ...turnosCaja] });
    registrarLog("Abrió caja", cuentas.map((c) => `${c.cuenta}: ${money(c.monto)}`).join(" · "));
  }

  function agregarCuentaATurno(turnoId, cuenta, montoInicial) {
    const turno = turnosCaja.find((t) => t.id === turnoId);
    if (!turno) return;
    if (turno.cuentas.some((c) => coincideBanco(c.cuenta, cuenta))) {
      setError(`La cuenta "${cuenta}" ya está abierta en este turno.`);
      return;
    }
    updateData({
      turnosCaja: turnosCaja.map((t) =>
        t.id === turnoId
          ? { ...t, cuentas: [...t.cuentas, { cuenta, montoInicial: Number(montoInicial), montoFinal: null, horaApertura: new Date().toISOString() }] }
          : t
      ),
    });
    registrarLog("Agregó cuenta a caja abierta", `${cuenta}: ${money(montoInicial)}`);
  }

  function calcularIngresosCuenta(cuentaNombre, turnoId) {
    return comprobantes
      .filter((c) => coincideBanco(c.banco, cuentaNombre) && !c.duplicado && c.turnoId === turnoId)
      .reduce((s, c) => s + Number(c.monto), 0);
  }

  function calcularGastosCuenta(cuentaNombre, turnoId) {
    return gastosCaja
      .filter((g) => coincideBanco(g.cuenta, cuentaNombre) && g.turnoId === turnoId)
      .reduce((s, g) => s + Number(g.monto), 0);
  }

  function addGastoCaja(turnoId, cuenta, monto, concepto, fecha) {
    const nuevo = { id: "gc" + Date.now(), turnoId, cuenta, monto: Number(monto), concepto: concepto || "", fecha: fecha || new Date().toISOString().split("T")[0] };
    updateData({ gastosCaja: [nuevo, ...gastosCaja] });
    registrarLog("Registró gasto de caja", `${cuenta}: ${money(monto)}${concepto ? " · " + concepto : ""}`);
  }

  function deleteGastoCaja(id) {
    updateData({ gastosCaja: gastosCaja.filter((g) => g.id !== id) });
    registrarLog("Eliminó gasto de caja", id);
  }

  function cerrarCaja(id, montosFinales, nota, fecha) {
    // montosFinales: { "Efectivo": 480, "Banco Popular": 1200 }
    const ahora = new Date().toISOString();
    updateData({
      turnosCaja: turnosCaja.map((t) =>
        t.id === id
          ? {
              ...t,
              cuentas: t.cuentas.map((c) => ({
                ...c,
                ingresos: calcularIngresosCuenta(c.cuenta, t.id),
                gastos: calcularGastosCuenta(c.cuenta, t.id),
                montoFinal: Number(montosFinales[c.cuenta] || 0),
              })),
              notaCierre: nota || "",
              fechaCierre: fecha || new Date().toISOString().split("T")[0],
              horaCierre: ahora,
              estado: "cerrada",
            }
          : t
      ),
    });
    registrarLog("Cerró caja", Object.entries(montosFinales).map(([cuenta, monto]) => `${cuenta}: ${money(monto)}`).join(" · "));
  }

  function deleteTurnoCaja(id) {
    updateData({ turnosCaja: turnosCaja.filter((t) => t.id !== id) });
    registrarLog("Eliminó turno de caja", id);
  }

  function addRepartidor(nombre, comisionPct) {
    updateData({ repartidores: [...repartidores, { id: "r" + Date.now(), nombre, comisionPct: Number(comisionPct) }] });
    registrarLog("Agregó repartidor", nombre);
  }

  function updateRepartidor(id, patch) {
    updateData({ repartidores: repartidores.map((r) => (r.id === id ? { ...r, ...patch } : r)) });
    registrarLog("Editó repartidor", id);
  }

  function deleteRepartidor(id) {
    const tieneComprobantes = comprobantes.some((c) => c.repartidorId === id);
    if (tieneComprobantes) {
      setError("Este repartidor tiene comprobantes registrados. Elimínalos primero o reasígnalos.");
      return;
    }
    const r = repartidores.find((x) => x.id === id);
    updateData({ repartidores: repartidores.filter((r) => r.id !== id) });
    registrarLog("Eliminó repartidor", r ? r.nombre : id);
  }

  function addBeneficiario(nombre) {
    const nuevo = { id: "b" + Date.now(), nombre };
    updateData({ beneficiarios: [...beneficiarios, nuevo] });
    registrarLog("Agregó beneficiario", nombre);
    return nuevo;
  }

  function updateBeneficiario(id, patch) {
    updateData({ beneficiarios: beneficiarios.map((b) => (b.id === id ? { ...b, ...patch } : b)) });
    registrarLog("Editó beneficiario", patch.nombre || id);
  }

  function deleteBeneficiario(id) {
    const enUso = comprobantes.some((c) => c.beneficiarioId === id) || gastos.some((g) => g.beneficiarioId === id);
    if (enUso) {
      setError("Este beneficiario tiene comprobantes o gastos vinculados. Elimínalos o reasígnalos primero.");
      return;
    }
    const b = beneficiarios.find((x) => x.id === id);
    updateData({ beneficiarios: beneficiarios.filter((b) => b.id !== id) });
    registrarLog("Eliminó beneficiario", b ? b.nombre : id);
  }

  function addGasto(gasto) {
    updateData({ gastos: [{ ...gasto, id: "g" + Date.now(), monto: Number(gasto.monto) }, ...gastos] });
    registrarLog("Registró gasto", `${gasto.concepto || ""} · ${money(gasto.monto)}`);
  }

  function deleteGasto(id) {
    updateData({ gastos: gastos.filter((g) => g.id !== id) });
    registrarLog("Eliminó gasto", id);
  }

  function addUsuario(u) {
    updateData({ usuarios: [...data.usuarios, { ...u, id: "u" + Date.now() }] });
    registrarLog("Creó usuario", `${u.nombre} (${u.rol})`);
  }

  function updateEmpresa(patch) {
    updateData({ empresa: { ...data.empresa, ...patch } });
    registrarLog("Editó datos de la empresa", patch.nombre || "");
  }

  function updateUsuario(id, patch) {
    updateData({ usuarios: data.usuarios.map((u) => (u.id === id ? { ...u, ...patch } : u)) });
    registrarLog("Editó usuario", id);
  }

  function deleteUsuario(id) {
    const esUltimoAdmin = data.usuarios.filter((u) => u.rol === "Administrador").length === 1 && data.usuarios.find((u) => u.id === id)?.rol === "Administrador";
    if (esUltimoAdmin) {
      setError("No puedes eliminar al único Administrador. Crea otro primero.");
      return;
    }
    if (id === session.usuarioId) {
      setError("No puedes eliminar tu propio usuario mientras tienes la sesión iniciada.");
      return;
    }
    const u = data.usuarios.find((x) => x.id === id);
    updateData({ usuarios: data.usuarios.filter((u) => u.id !== id) });
    registrarLog("Eliminó usuario", u ? u.nombre : id);
  }

  return (
    <div style={{ minHeight: "100vh", background: "#0D0A08", fontFamily: "'Inter', sans-serif", color: "#F3EEE7" }}>
      <style>{`
        @import url('https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600;700&family=Inter:wght@400;500;600;700&family=IBM+Plex+Mono:wght@500;600&display=swap');
        * { box-sizing: border-box; }
        body { margin: 0; }
        .mono { font-family: 'IBM Plex Mono', monospace; }
        .display { font-family: 'Space Grotesk', sans-serif; }
        ::-webkit-scrollbar { width: 8px; height: 8px; }
        ::-webkit-scrollbar-thumb { background: #3A342C; border-radius: 4px; }
        button { cursor: pointer; font-family: inherit; }
        input, select, textarea { font-family: inherit; }
      `}</style>

      <header style={{ background: "#1C140E", padding: "24px 20px 60px", position: "relative", overflow: "hidden" }}>
        <div style={{ position: "absolute", inset: 0, backgroundImage: "repeating-linear-gradient(90deg, transparent, transparent 39px, rgba(255,255,255,0.03) 40px)" }} />
        <div style={{ maxWidth: "100%", margin: "0 auto", position: "relative" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 6 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              {data.empresa?.logo ? (
                <img src={data.empresa.logo} alt="Logo" style={{ height: 36, maxWidth: 90, objectFit: "contain" }} />
              ) : (
              <div style={{ width: 34, height: 34, borderRadius: 8, background: "#F97316", display: "flex", alignItems: "center", justifyContent: "center" }}>
                <Receipt size={18} color="#fff" />
              </div>
              )}
              <span className="mono" style={{ color: "#9CA9C4", fontSize: 12, letterSpacing: 2 }}>MASTER DELIVERY ELIEZER</span>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
              <div style={{ fontSize: 11.5, color: saving ? "#FBBF24" : "#6EC9BB", fontWeight: 600, display: "flex", alignItems: "center", gap: 5 }}>
                {saving ? (
                  <>
                    <Loader2 size={12} className="spin" /> Guardando…
                  </>
                ) : (
                  "Datos guardados"
                )}
              </div>
              <button onClick={onLogout} style={{ fontSize: 12, fontWeight: 600, color: "#B7C0D6", background: "none", border: "1px solid rgba(255,255,255,0.25)", borderRadius: 7, padding: "5px 10px" }}>
                {miUsuario?.nombre || (isAdmin ? "Administrador" : miRepartidor?.nombre)} · Salir
              </button>
            </div>
          </div>
          <h1 className="display" style={{ color: "#fff", fontSize: 30, fontWeight: 700, margin: "4px 0 4px" }}>
            Control de comprobantes y cuentas
          </h1>
          <p style={{ color: "#B7C0D6", fontSize: 14.5, margin: 0, maxWidth: 560 }}>
            {isAdmin ? "Los datos quedan guardados automáticamente, aunque cierres la ventana." : "Aquí ves tu propio saldo y tus comprobantes registrados."}
          </p>
        </div>
      </header>

      <div style={{ maxWidth: "100%", margin: "-34px auto 0", padding: "0 32px", position: "relative" }}>
        <nav style={{ display: "flex", gap: 6, background: "rgba(255,255,255,0.045)", borderRadius: 14, padding: 6, boxShadow: "0 8px 24px rgba(18,32,61,0.12)", border: "1px solid rgba(255,255,255,0.08)", flexWrap: "wrap" }}>
          {(isAdmin ? TABS : TABS.filter((t) => t.id === "resumen")).map((t) => {
            const Icon = t.icon;
            const active = tab === t.id;
            const badge = 0;
            return (
              <button
                key={t.id}
                onClick={() => setTab(t.id)}
                style={{
                  flex: "1 1 auto",
                  position: "relative",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 7,
                  padding: "10px 8px",
                  borderRadius: 9,
                  border: "none",
                  background: active ? "#1C140E" : "transparent",
                  color: active ? "#fff" : "#C9BFB2",
                  fontWeight: 600,
                  fontSize: 13.5,
                  transition: "all .15s",
                  whiteSpace: "nowrap",
                }}
              >
                <Icon size={16} />
                {t.label}
                {badge > 0 && (
                  <span
                    style={{
                      position: "absolute",
                      top: 2,
                      right: 2,
                      background: "#F87171",
                      color: "#1C140E",
                      fontSize: 10,
                      fontWeight: 800,
                      borderRadius: 20,
                      minWidth: 16,
                      height: 16,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      padding: "0 3px",
                    }}
                  >
                    {badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>
      </div>

      <main style={{ maxWidth: "100%", margin: "0 auto", padding: "24px 32px 80px" }}>
        {error && (
          <Card style={{ borderColor: "rgba(248,113,113,0.35)", background: "rgba(248,113,113,0.10)", marginBottom: 16, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ color: "#F87171", fontSize: 13.5, fontWeight: 600 }}>{error}</span>
            <button onClick={() => setError(null)} style={{ background: "none", border: "none", color: "#F87171" }}>
              <X size={16} />
            </button>
          </Card>
        )}

        {tab === "resumen" && isAdmin && <Resumen totales={totales} comprobantes={comprobantes} />}
        {tab === "resumen" && !isAdmin && (
          <MiCuenta
            repartidor={totales.porRepartidor.find((r) => r.id === session.repartidorId)}
            comprobantes={comprobantes.filter((c) => c.repartidorId === session.repartidorId)}
          />
        )}

        {tab === "comprobantes" && isAdmin && (
          <Comprobantes
            comprobantes={comprobantes}
            repartidores={repartidores}
            beneficiarios={beneficiarios}
            addBeneficiario={addBeneficiario}
            showForm={showForm}
            setShowForm={(v) => {
              setShowForm(v);
              if (!v) {
                setEditingComprobanteId(null);
                setForm(emptyForm);
              }
            }}
            form={form}
            setForm={setForm}
            handleSubmit={handleSubmitComprobante}
            deleteComprobante={deleteComprobante}
            startEdit={startEditComprobante}
            editingComprobanteId={editingComprobanteId}
            dupWarning={dupWarning}
            setDupWarning={setDupWarning}
          />
        )}

        {tab === "repartidores" && isAdmin && (
          <Repartidores
            porRepartidor={totales.porRepartidor}
            registrarEntrega={registrarEntrega}
            addRepartidor={addRepartidor}
            updateRepartidor={updateRepartidor}
            deleteRepartidor={deleteRepartidor}
            addFondo={addFondo}
            fondos={fondos}
            deleteFondo={deleteFondo}
          />
        )}

        {tab === "bancos" && isAdmin && <PorBanco comprobantes={comprobantes} repartidores={repartidores} />}

        {tab === "beneficiarios" && isAdmin && (
          <Beneficiarios
            porBeneficiario={totales.porBeneficiario}
            addBeneficiario={addBeneficiario}
            updateBeneficiario={updateBeneficiario}
            deleteBeneficiario={deleteBeneficiario}
          />
        )}

        {tab === "caja" && isAdmin && (
          <Caja
            turnosCaja={turnosCaja}
            comprobantes={comprobantes}
            gastosCaja={gastosCaja}
            abrirCaja={abrirCaja}
            cerrarCaja={cerrarCaja}
            deleteTurnoCaja={deleteTurnoCaja}
            agregarCuentaATurno={agregarCuentaATurno}
            addGastoCaja={addGastoCaja}
            deleteGastoCaja={deleteGastoCaja}
          />
        )}

        {tab === "usuarios" && isAdmin && (
          <Usuarios
            usuarios={data.usuarios}
            repartidores={repartidores}
            addUsuario={addUsuario}
            updateUsuario={updateUsuario}
            deleteUsuario={deleteUsuario}
            miUsuarioId={session.usuarioId}
            empresa={data.empresa}
            updateEmpresa={updateEmpresa}
          />
        )}

        {tab === "actividad" && isAdmin && <Actividad logs={logs} />}
      </main>
    </div>
  );
}

function Card({ children, style }) {
  return <div style={{ background: "rgba(255,255,255,0.045)", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 14, padding: 20, ...style }}>{children}</div>;
}

function StatCard({ label, value, sub, accent }) {
  return (
    <Card style={{ flex: "1 1 200px" }}>
      <div style={{ fontSize: 12.5, color: "#A99C8C", fontWeight: 600, letterSpacing: 0.3, marginBottom: 8 }}>{label}</div>
      <div className="mono" style={{ fontSize: 24, fontWeight: 600, color: accent || "#F3EEE7" }}>{value}</div>
      {sub && <div style={{ fontSize: 12.5, color: "#A99C8C", marginTop: 4 }}>{sub}</div>}
    </Card>
  );
}

function Resumen({ totales, comprobantes }) {
  const duplicadosCount = comprobantes.filter((c) => c.duplicado).length;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
        <StatCard label="COBRADO POR REPARTIDORES" value={money(totales.totalCobradoGeneral)} sub="Suma de comprobantes válidos" />
        <StatCard label="COMISIONES GENERADAS" value={money(totales.totalComisiones)} sub="Lo que le corresponde a cada repartidor" accent="#F97316" />
        <StatCard label="PENDIENTE POR PAGAR" value={money(totales.pendientePagar)} sub="Saldo a favor de repartidores" accent="#FBBF24" />
        <StatCard label="GASTOS OPERATIVOS" value={money(totales.totalGastos)} sub="Combustible, mantenimiento, otros" accent="#D64545" />
      </div>

      {duplicadosCount > 0 && (
        <Card style={{ borderColor: "rgba(251,191,36,0.35)", background: "rgba(251,191,36,0.12)", display: "flex", alignItems: "center", gap: 12 }}>
          <AlertTriangle size={20} color="#FBBF24" />
          <div>
            <div style={{ fontWeight: 700, fontSize: 14, color: "#FBBF24" }}>
              {duplicadosCount} comprobante{duplicadosCount > 1 ? "s" : ""} marcado{duplicadosCount > 1 ? "s" : ""} como duplicado
            </div>
            <div style={{ fontSize: 13, color: "#FBBF24" }}>
              Total sin contabilizar por duplicados: <span className="mono">{money(totales.totalDuplicados)}</span>
            </div>
          </div>
        </Card>
      )}

      <Card>
        <div className="display" style={{ fontWeight: 700, fontSize: 16, marginBottom: 14 }}>Saldo por repartidor</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {totales.porRepartidor.length === 0 && (
            <div style={{ fontSize: 13.5, color: "#A99C8C" }}>Aún no hay repartidores. Agrega uno en la pestaña "Repartidores".</div>
          )}
          {totales.porRepartidor.map((r) => (
            <div key={r.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 0", borderBottom: "1px solid rgba(255,255,255,0.08)" }}>
              <div>
                <div style={{ fontWeight: 600, fontSize: 14 }}>{r.nombre}</div>
                <div style={{ fontSize: 12.5, color: "#A99C8C" }}>{r.cantidadPedidos} pedido{r.cantidadPedidos !== 1 ? "s" : ""} · comisión {r.comisionPct}%</div>
              </div>
              <div className="mono" style={{ fontWeight: 600, color: r.saldo > 0 ? "#F97316" : r.saldo < 0 ? "#D64545" : "#C9BFB2" }}>
                {r.saldo === 0 ? "Al día" : r.saldo > 0 ? `Le debemos ${money(r.saldo)}` : `Nos debe ${money(Math.abs(r.saldo))}`}
              </div>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}

function MiCuenta({ repartidor, comprobantes }) {
  if (!repartidor) {
    return <Card style={{ textAlign: "center", color: "#A99C8C" }}>No se encontró tu información.</Card>;
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", gap: 14, flexWrap: "wrap" }}>
        <StatCard label="COBRADO EN PEDIDOS" value={money(repartidor.totalCobrado)} sub={`${repartidor.cantidadPedidos} pedidos`} />
        <StatCard label="TU COMISIÓN" value={money(repartidor.comision)} sub={`${repartidor.comisionPct}% por pedido`} accent="#F97316" />
        <StatCard label="YA TE ENTREGARON" value={money(repartidor.entregado)} />
        <StatCard
          label={repartidor.saldo >= 0 ? "TE DEBEN" : "DEBES"}
          value={money(Math.abs(repartidor.saldo))}
          accent={repartidor.saldo > 0 ? "#F97316" : repartidor.saldo < 0 ? "#D64545" : "#C9BFB2"}
        />
      </div>

      <Card>
        <div className="display" style={{ fontWeight: 700, fontSize: 16, marginBottom: 14 }}>Tus comprobantes</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {comprobantes.length === 0 && <div style={{ fontSize: 13.5, color: "#A99C8C" }}>Aún no tienes comprobantes registrados.</div>}
          {comprobantes.map((c) => (
            <div key={c.id} style={{ borderBottom: "1px solid rgba(255,255,255,0.08)", paddingBottom: 10 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span className="mono" style={{ fontWeight: 600, fontSize: 14.5 }}>{money(c.monto)}</span>
                {c.duplicado && (
                  <span style={{ fontSize: 11, fontWeight: 700, color: "#F87171", background: "rgba(248,113,113,0.14)", padding: "2px 7px", borderRadius: 20 }}>DUPLICADO</span>
                )}
              </div>
              <div style={{ fontSize: 12, color: "#A99C8C" }}>
                Ref. {c.referencia}{c.banco ? ` · ${c.banco}` : ""} · {c.fecha.replace("T", " ")}
              </div>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}

// Elegir repartidor escribiendo parte del nombre y tocando un cuadrito.
// Sin texto: salen primero los repartidores usados más recientemente.
function RepartidorPicker({ repartidores, comprobantes, value, onChange }) {
  const [q, setQ] = useState("");
  const norm = (t) => (t || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

  const orden = useMemo(() => {
    const vistos = [];
    for (const c of comprobantes) {
      if (c.repartidorId && !vistos.includes(c.repartidorId)) vistos.push(c.repartidorId);
      if (vistos.length >= 12) break;
    }
    const recientes = vistos.map((id) => repartidores.find((r) => r.id === id)).filter(Boolean);
    const resto = repartidores
      .filter((r) => !vistos.includes(r.id))
      .sort((a, b) => a.nombre.localeCompare(b.nombre));
    return [...recientes, ...resto];
  }, [repartidores, comprobantes]);

  const t = norm(q.trim());
  const lista = t
    ? orden
        .filter((r) => norm(r.nombre).includes(t))
        .sort((a, b) => (norm(b.nombre).startsWith(t) ? 1 : 0) - (norm(a.nombre).startsWith(t) ? 1 : 0))
    : orden.slice(0, 12);
  const elegido = repartidores.find((r) => r.id === value);

  return (
    <div>
      {elegido ? (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, background: "rgba(249,115,22,0.16)", border: "1px solid rgba(249,115,22,0.5)", borderRadius: 10, padding: "10px 12px" }}>
          <span style={{ fontWeight: 700, fontSize: 14 }}>✓ {elegido.nombre}</span>
          <button type="button" onClick={() => { onChange(""); setQ(""); }} style={{ background: "none", border: "1px solid rgba(255,255,255,0.2)", color: "#F3EEE7", borderRadius: 8, padding: "5px 10px", fontSize: 12.5, fontWeight: 600 }}>
            Cambiar
          </button>
        </div>
      ) : (
        <>
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Escribe el nombre del repartidor… (ej. M)"
            style={inputStyle}
            autoComplete="off"
          />
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
            {lista.map((r) => (
              <button
                type="button"
                key={r.id}
                onClick={() => { onChange(r.id); setQ(""); }}
                style={{ background: "rgba(255,255,255,0.07)", border: "1px solid rgba(255,255,255,0.16)", color: "#F3EEE7", borderRadius: 9, padding: "8px 12px", fontSize: 13.5, fontWeight: 600 }}
              >
                {r.nombre}
              </button>
            ))}
            {lista.length === 0 && <span style={{ fontSize: 12.5, color: "#A99C8C" }}>Ningún repartidor coincide con "{q}".</span>}
          </div>
          {!t && repartidores.length > 12 && (
            <div style={{ fontSize: 11.5, color: "#A99C8C", marginTop: 6 }}>Se muestran los más recientes. Escribe para buscar al resto.</div>
          )}
        </>
      )}
    </div>
  );
}

function Comprobantes({ comprobantes, repartidores, beneficiarios, addBeneficiario, showForm, setShowForm, form, setForm, handleSubmit, deleteComprobante, startEdit, editingComprobanteId, dupWarning, setDupWarning }) {
  const nombreRepartidor = (id) => repartidores.find((r) => r.id === id)?.nombre || "—";
  const [query, setQuery] = useState("");
  const [filtroFecha, setFiltroFecha] = useState("");
  const [filtroRep, setFiltroRep] = useState("");
  const [tam, setTam] = useState(50);
  const [limite, setLimite] = useState(50);
  useEffect(() => { setLimite(tam); }, [query, filtroFecha, filtroRep, tam]);
  const [nuevoBeneficiario, setNuevoBeneficiario] = useState("");
  const [creandoBeneficiario, setCreandoBeneficiario] = useState(false);

  const filtrados = useMemo(() => {
    const q = query.trim().toLowerCase();
    return comprobantes.filter((c) => {
      const rep = nombreRepartidor(c.repartidorId).toLowerCase();
      const coincideTexto =
        !q ||
        c.referencia.toLowerCase().includes(q) ||
        (c.beneficiario || "").toLowerCase().includes(q) ||
        (c.banco || "").toLowerCase().includes(q) ||
        (c.nota || "").toLowerCase().includes(q) ||
        rep.includes(q) ||
        String(c.monto).includes(q);
      const coincideFecha = !filtroFecha || (c.fecha && c.fecha.startsWith(filtroFecha));
      const coincideRep = !filtroRep || c.repartidorId === filtroRep;
      return coincideTexto && coincideFecha && coincideRep;
    });
  }, [query, filtroFecha, filtroRep, comprobantes, repartidores]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
        <div className="display" style={{ fontWeight: 700, fontSize: 18 }}>Comprobantes registrados</div>
        <button
          onClick={() => setShowForm(!showForm)}
          disabled={repartidores.length === 0}
          style={{ display: "flex", alignItems: "center", gap: 6, background: repartidores.length === 0 ? "rgba(255,255,255,0.14)" : "#1C140E", color: "#fff", border: "none", borderRadius: 9, padding: "9px 14px", fontWeight: 600, fontSize: 13.5 }}
        >
          {showForm ? <X size={15} /> : <Plus size={15} />}
          {showForm ? "Cerrar" : "Registrar comprobante"}
        </button>
      </div>

      <div style={{ position: "relative" }}>
        <Search size={16} color="#A99C8C" style={{ position: "absolute", left: 12, top: "50%", transform: "translateY(-50%)", pointerEvents: "none" }} />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Buscar por número de referencia, monto, repartidor o beneficiario…"
          style={{ ...inputStyle, width: "100%", padding: "11px 12px 11px 36px", fontSize: 14 }}
        />
        {query && (
          <button onClick={() => setQuery("")} style={{ position: "absolute", right: 10, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", color: "#A99C8C" }}>
            <X size={15} />
          </button>
        )}
      </div>

      <div style={{ display: "flex", gap: 10, alignItems: "end", flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 220px" }}>
          <Field label="Ver solo los de un día específico">
            <DateField value={filtroFecha} onChange={setFiltroFecha} clearable />
          </Field>
        </div>
        <div style={{ flex: "1 1 200px" }}>
          <Field label="Ver solo los de un repartidor">
            <select value={filtroRep} onChange={(e) => setFiltroRep(e.target.value)} style={inputStyle}>
              <option value="">Todos los repartidores</option>
              {repartidores.map((r) => (
                <option key={r.id} value={r.id}>{r.nombre}</option>
              ))}
            </select>
          </Field>
        </div>
        <div style={{ flex: "0 1 150px" }}>
          <Field label="Mostrar">
            <select value={tam} onChange={(e) => setTam(Number(e.target.value))} style={inputStyle}>
              <option value={50}>Últimos 50</option>
              <option value={100}>Últimos 100</option>
              <option value={200}>Últimos 200</option>
            </select>
          </Field>
        </div>
        {(filtroFecha || filtroRep) && (
          <button
            onClick={() => { setFiltroFecha(""); setFiltroRep(""); }}
            style={{ background: "none", border: "1px solid rgba(255,255,255,0.14)", color: "#A99C8C", borderRadius: 8, padding: "9px 12px", fontWeight: 600, fontSize: 12.5, height: 38 }}
          >
            Quitar filtros
          </button>
        )}
      </div>

      {(query || filtroFecha || filtroRep) && (
        <div style={{ fontSize: 12.5, color: "#A99C8C" }}>
          {filtrados.length} resultado{filtrados.length !== 1 ? "s" : ""}
          {query ? ` para "${query}"` : ""}
          {filtroRep ? ` de ${nombreRepartidor(filtroRep)}` : ""}
          {filtroFecha ? ` del día seleccionado` : ""}
          {" · Total: "}{money(filtrados.reduce((a, c) => a + Number(c.monto || 0), 0))}
        </div>
      )}

      {repartidores.length === 0 && (
        <Card style={{ background: "rgba(251,191,36,0.12)", borderColor: "rgba(251,191,36,0.35)" }}>
          <span style={{ fontSize: 13.5, color: "#FBBF24" }}>Agrega al menos un repartidor antes de registrar comprobantes.</span>
        </Card>
      )}

      {dupWarning && (
        <Card style={{ borderColor: "rgba(248,113,113,0.35)", background: "rgba(248,113,113,0.10)", display: "flex", gap: 12, alignItems: "flex-start" }}>
          <AlertTriangle size={20} color="#F87171" style={{ flexShrink: 0, marginTop: 2 }} />
          <div style={{ flex: 1 }}>
            <div style={{ fontWeight: 700, fontSize: 14, color: "#F87171" }}>No se puede registrar — referencia repetida</div>
            <div style={{ fontSize: 13, color: "#F87171", marginTop: 2 }}>
              Ya existe un comprobante con la referencia <strong>{dupWarning.referencia}</strong>
              {dupWarning.existente ? ` registrado a nombre de ${nombreRepartidor(dupWarning.existente.repartidorId)} el ${dupWarning.existente.fecha.replace("T", " ")} por ${money(dupWarning.existente.monto)}.` : "."}
              {" "}Ese comprobante ya fue registrado y no puede volver a guardarse. Si el número de referencia está mal escrito, corrígelo e inténtalo de nuevo.
            </div>
            <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
              <button onClick={() => setDupWarning(null)} style={{ fontSize: 12, fontWeight: 600, color: "#A99C8C", background: "none", border: "1px solid rgba(255,255,255,0.14)", borderRadius: 7, padding: "6px 10px" }}>
                Entendido
              </button>
            </div>
          </div>
          <button onClick={() => setDupWarning(null)} style={{ background: "none", border: "none", color: "#F87171" }}>
            <X size={16} />
          </button>
        </Card>
      )}

      {showForm && (
        <Card>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12 }}>
            {editingComprobanteId ? "Editar comprobante" : "Nuevo comprobante"}
          </div>
          <form onSubmit={handleSubmit} style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <Field label="Monto (RD$)">
              <input type="number" step="0.01" required value={form.monto} onChange={(e) => setForm({ ...form, monto: e.target.value })} style={inputStyle} />
            </Field>
            <Field label="Referencia / No. confirmación">
              <input required value={form.referencia} onChange={(e) => setForm({ ...form, referencia: e.target.value })} style={inputStyle} />
            </Field>
            <Field label="Banco / plataforma">
              <select
                value={BANCOS_RD.includes(form.banco) || form.banco === "" ? form.banco : "__otro__"}
                onChange={(e) => setForm({ ...form, banco: e.target.value === "__otro__" ? " " : e.target.value })}
                style={inputStyle}
              >
                <option value="">Selecciona…</option>
                {BANCOS_RD.map((b) => (
                  <option key={b} value={b}>{b}</option>
                ))}
                <option value="__otro__">Otro (escribir)</option>
              </select>
              {(!BANCOS_RD.includes(form.banco) && form.banco !== "") && (
                <input
                  placeholder="Nombre del banco o plataforma"
                  value={form.banco.trim()}
                  onChange={(e) => setForm({ ...form, banco: e.target.value })}
                  style={{ ...inputStyle, marginTop: 6 }}
                />
              )}
            </Field>
            <Field label="Beneficiario">
              {creandoBeneficiario ? (
                <div style={{ display: "flex", gap: 6 }}>
                  <input
                    autoFocus
                    placeholder="Nombre del nuevo beneficiario"
                    value={nuevoBeneficiario}
                    onChange={(e) => setNuevoBeneficiario(e.target.value)}
                    style={{ ...inputStyle, flex: 1 }}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (!nuevoBeneficiario.trim()) return;
                      const creado = addBeneficiario(nuevoBeneficiario.trim());
                      setForm({ ...form, beneficiario: creado.nombre, beneficiarioId: creado.id });
                      setNuevoBeneficiario("");
                      setCreandoBeneficiario(false);
                    }}
                    style={{ background: "#F97316", color: "#fff", border: "none", borderRadius: 8, padding: "0 12px", fontWeight: 600, fontSize: 13 }}
                  >
                    Crear
                  </button>
                  <button type="button" onClick={() => setCreandoBeneficiario(false)} style={{ background: "none", border: "1px solid rgba(255,255,255,0.14)", borderRadius: 8, padding: "0 10px", color: "#A99C8C" }}>
                    <X size={14} />
                  </button>
                </div>
              ) : (
                <select
                  value={form.beneficiarioId || ""}
                  onChange={(e) => {
                    if (e.target.value === "__nuevo__") {
                      setCreandoBeneficiario(true);
                      return;
                    }
                    const b = beneficiarios.find((x) => x.id === e.target.value);
                    setForm({ ...form, beneficiarioId: e.target.value, beneficiario: b ? b.nombre : "" });
                  }}
                  style={inputStyle}
                >
                  <option value="">Selecciona…</option>
                  {beneficiarios.map((b) => (
                    <option key={b.id} value={b.id}>{b.nombre}</option>
                  ))}
                  <option value="__nuevo__">+ Registrar nuevo beneficiario</option>
                </select>
              )}
            </Field>
            <Field label="Fecha y hora">
              <DateTimeField
                value={form.fecha}
                onChange={(v) => setForm({ ...form, fecha: v })}
              />
            </Field>
            <Field label="Repartidor (obligatorio)">
              <RepartidorPicker
                repartidores={repartidores}
                comprobantes={comprobantes}
                value={form.repartidorId}
                onChange={(id) => setForm({ ...form, repartidorId: id })}
              />
            </Field>
            <Field label="Nota / pedido">
              <input value={form.nota} onChange={(e) => setForm({ ...form, nota: e.target.value })} style={inputStyle} />
            </Field>
            <Field label="Comisión de este pedido (RD$, opcional)">
              <input
                type="number"
                step="0.01"
                placeholder={`Por defecto: ${repartidores.find((r) => r.id === form.repartidorId)?.comisionPct || 0}% del monto`}
                value={form.comisionManual}
                onChange={(e) => setForm({ ...form, comisionManual: e.target.value })}
                style={inputStyle}
              />
            </Field>
            <div style={{ gridColumn: "1 / -1", fontSize: 11.5, color: "#A99C8C" }}>
              Si dejas este campo vacío, se usa el % de comisión que tiene configurado el repartidor. Si este pedido paga distinto, escribe aquí el monto exacto en pesos.
            </div>
            <div style={{ gridColumn: "1 / -1" }}>
              <button type="submit" style={{ background: "#F97316", color: "#fff", border: "none", borderRadius: 9, padding: "10px 16px", fontWeight: 600, fontSize: 13.5 }}>
                {editingComprobanteId ? "Guardar cambios" : "Guardar comprobante"}
              </button>
            </div>
          </form>
        </Card>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {comprobantes.length === 0 && (
          <Card style={{ textAlign: "center", color: "#A99C8C", fontSize: 13.5 }}>Todavía no hay comprobantes registrados.</Card>
        )}
        {comprobantes.length > 0 && filtrados.length === 0 && (
          <Card style={{ textAlign: "center", color: "#A99C8C", fontSize: 13.5 }}>No se encontró ningún comprobante{query ? ` con "${query}"` : ""}{filtroFecha || filtroRep ? " con esos filtros" : ""}.</Card>
        )}
        {filtrados.slice(0, limite).map((c) => (
          <div
            key={c.id}
            style={{
              background: "rgba(255,255,255,0.045)",
              border: `1px solid ${c.duplicado ? "rgba(248,113,113,0.35)" : "rgba(255,255,255,0.08)"}`,
              borderLeft: `4px solid ${c.duplicado ? "#D64545" : "#F97316"}`,
              borderRadius: 10,
              padding: "14px 16px",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap",
            }}
          >
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 3 }}>
                <span className="mono" style={{ fontWeight: 600, fontSize: 15 }}>{money(c.monto)}</span>
                {c.duplicado && (
                  <span style={{ fontSize: 11, fontWeight: 700, color: "#F87171", background: "rgba(248,113,113,0.14)", padding: "2px 7px", borderRadius: 20 }}>DUPLICADO</span>
                )}
                {c.comisionManual !== null && c.comisionManual !== undefined && c.comisionManual !== "" && (
                  <span style={{ fontSize: 11, fontWeight: 700, color: "#34D399", background: "rgba(52,211,153,0.14)", padding: "2px 7px", borderRadius: 20 }}>Comisión: {money(Number(c.comisionManual))}</span>
                )}
              </div>
              <div style={{ fontSize: 12.5, color: "#A99C8C" }}>
                Ref. {c.referencia}{c.banco ? ` · ${c.banco}` : ""} · {nombreRepartidor(c.repartidorId)} · {c.fecha.replace("T", " ")}
                {c.nota ? ` · ${c.nota}` : ""}
              </div>
            </div>
            <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
              <button onClick={() => startEdit(c)} style={iconBtnStyle} title="Editar">
                <Pencil size={14} />
              </button>
              <button onClick={() => deleteComprobante(c.id)} style={{ ...iconBtnStyle, color: "#D64545" }} title="Eliminar">
                <Trash2 size={14} />
              </button>
            </div>
          </div>
        ))}
        {filtrados.length > limite && (
          <button
            onClick={() => setLimite(limite + tam)}
            style={{ background: "rgba(255,255,255,0.06)", border: "1px solid rgba(255,255,255,0.14)", color: "#fff", borderRadius: 10, padding: "11px 14px", fontWeight: 600, fontSize: 13.5 }}
          >
            Mostrar {tam} más (viendo {Math.min(limite, filtrados.length)} de {filtrados.length})
          </button>
        )}
      </div>
    </div>
  );
}

function Field({ label, children }) {
  return (
    <label style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 12.5, fontWeight: 600, color: "#C9BFB2" }}>
      {label}
      {children}
    </label>
  );
}

const inputStyle = {
  border: "1px solid rgba(255,255,255,0.14)",
  background: "rgba(0,0,0,0.25)",
  borderRadius: 8,
  padding: "9px 10px",
  fontSize: 13.5,
  outline: "none",
  color: "#F3EEE7",
};

const iconBtnStyle = {
  border: "1px solid rgba(255,255,255,0.14)",
  background: "rgba(255,255,255,0.045)",
  borderRadius: 7,
  padding: "6px 8px",
  display: "flex",
  alignItems: "center",
  color: "#C9BFB2",
};

function Repartidores({ porRepartidor, registrarEntrega, addRepartidor, updateRepartidor, deleteRepartidor, addFondo, fondos, deleteFondo }) {
  const [montos, setMontos] = useState({});
  const [notas, setNotas] = useState({});
  const [showAdd, setShowAdd] = useState(false);
  const [nuevo, setNuevo] = useState({ nombre: "", comisionPct: "15" });
  const [editingId, setEditingId] = useState(null);
  const [editComision, setEditComision] = useState("");
  const [fondosAbiertos, setFondosAbiertos] = useState(null);
  const [fondoForm, setFondoForm] = useState({ monto: "", concepto: "" });

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div className="display" style={{ fontWeight: 700, fontSize: 18 }}>Cuentas por repartidor</div>
        <button
          onClick={() => setShowAdd((s) => !s)}
          style={{ display: "flex", alignItems: "center", gap: 6, background: "#1C140E", color: "#fff", border: "none", borderRadius: 9, padding: "9px 14px", fontWeight: 600, fontSize: 13.5 }}
        >
          {showAdd ? <X size={15} /> : <Plus size={15} />}
          {showAdd ? "Cerrar" : "Nuevo repartidor"}
        </button>
      </div>

      {showAdd && (
        <Card>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!nuevo.nombre) return;
              addRepartidor(nuevo.nombre, nuevo.comisionPct);
              setNuevo({ nombre: "", comisionPct: "15" });
              setShowAdd(false);
            }}
            style={{ display: "grid", gridTemplateColumns: "2fr 1fr auto", gap: 10, alignItems: "end" }}
          >
            <Field label="Nombre del repartidor">
              <input required value={nuevo.nombre} onChange={(e) => setNuevo({ ...nuevo, nombre: e.target.value })} style={inputStyle} />
            </Field>
            <Field label="Comisión % por defecto">
              <input type="number" step="0.1" required value={nuevo.comisionPct} onChange={(e) => setNuevo({ ...nuevo, comisionPct: e.target.value })} style={inputStyle} />
            </Field>
            <button type="submit" style={{ background: "#F97316", color: "#fff", border: "none", borderRadius: 8, padding: "9px 14px", fontWeight: 600, fontSize: 13, height: 38 }}>
              Agregar
            </button>
          </form>
          <div style={{ fontSize: 12, color: "#A99C8C", marginTop: 8 }}>
            Este % se usa como comisión por defecto. Si un pedido paga distinto, puedes escribir el monto exacto al registrar ese comprobante. Para darle acceso al sistema a este repartidor, créale una cuenta en la pestaña "Usuarios".
          </div>
        </Card>
      )}

      {porRepartidor.length === 0 && (
        <Card style={{ textAlign: "center", color: "#A99C8C", fontSize: 13.5 }}>Aún no hay repartidores registrados.</Card>
      )}

      {porRepartidor.map((r) => {
        const misFondos = fondos.filter((f) => f.repartidorId === r.id);
        return (
        <Card key={r.id}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 12 }}>
            <div>
              <div style={{ fontWeight: 700, fontSize: 15.5 }}>{r.nombre}</div>
              {editingId === r.id ? (
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 4 }}>
                  <input
                    type="number"
                    step="0.1"
                    value={editComision}
                    onChange={(e) => setEditComision(e.target.value)}
                    style={{ ...inputStyle, width: 70, padding: "4px 7px" }}
                  />
                  <span style={{ fontSize: 12.5, color: "#A99C8C" }}>%</span>
                  <button
                    onClick={() => {
                      updateRepartidor(r.id, { comisionPct: Number(editComision) });
                      setEditingId(null);
                    }}
                    style={{ fontSize: 12, fontWeight: 600, color: "#F97316", background: "none", border: "1px solid currentColor", borderRadius: 6, padding: "3px 8px" }}
                  >
                    Guardar
                  </button>
                </div>
              ) : (
                <div style={{ fontSize: 12.5, color: "#A99C8C", display: "flex", alignItems: "center", gap: 6 }}>
                  Comisión por defecto {r.comisionPct}% · {r.cantidadPedidos} pedidos registrados
                  <button
                    onClick={() => {
                      setEditingId(r.id);
                      setEditComision(String(r.comisionPct));
                    }}
                    style={{ ...iconBtnStyle, padding: "3px 5px" }}
                    title="Editar comisión por defecto"
                  >
                    <Pencil size={12} />
                  </button>
                </div>
              )}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <div
                className="mono"
                style={{
                  fontWeight: 700,
                  fontSize: 15,
                  padding: "6px 12px",
                  borderRadius: 20,
                  background: r.saldo > 0 ? "rgba(52,211,153,0.14)" : r.saldo < 0 ? "rgba(248,113,113,0.14)" : "rgba(255,255,255,0.08)",
                  color: r.saldo > 0 ? "#F97316" : r.saldo < 0 ? "#D64545" : "#C9BFB2",
                }}
              >
                {r.saldo === 0 ? "Al día" : r.saldo > 0 ? `Le debemos ${money(r.saldo)}` : `Nos debe ${money(Math.abs(r.saldo))}`}
              </div>
              <button onClick={() => deleteRepartidor(r.id)} style={{ ...iconBtnStyle, color: "#D64545" }} title="Eliminar repartidor">
                <Trash2 size={14} />
              </button>
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: 10, marginTop: 16 }}>
            <MiniStat label="Cobrado en pedidos" value={money(r.totalCobrado)} />
          </div>

          <div style={{ display: "flex", gap: 8, marginTop: 14, flexWrap: "wrap" }}>
            <input
              type="number"
              placeholder="Monto a entregar"
              value={montos[r.id] || ""}
              onChange={(e) => setMontos({ ...montos, [r.id]: e.target.value })}
              style={{ ...inputStyle, flex: "1 1 120px" }}
            />
            <input
              type="text"
              placeholder="Nota (opcional)"
              value={notas[r.id] || ""}
              onChange={(e) => setNotas({ ...notas, [r.id]: e.target.value })}
              style={{ ...inputStyle, flex: "1 1 140px" }}
            />
            <button
              onClick={() => {
                if (!montos[r.id]) return;
                registrarEntrega(r.id, montos[r.id], notas[r.id] || "");
                setMontos({ ...montos, [r.id]: "" });
                setNotas({ ...notas, [r.id]: "" });
              }}
              style={{ background: "#1C140E", color: "#fff", border: "none", borderRadius: 8, padding: "9px 14px", fontWeight: 600, fontSize: 13, display: "flex", alignItems: "center", gap: 5 }}
            >
              Registrar pago <ChevronRight size={14} />
            </button>
          </div>

          <div style={{ marginTop: 16, borderTop: "1px solid rgba(255,255,255,0.08)", paddingTop: 14 }}>
            <button
              onClick={() => setFondosAbiertos(fondosAbiertos === r.id ? null : r.id)}
              style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", background: "none", border: "none", padding: 0, cursor: "pointer" }}
            >
              <span style={{ fontSize: 13, fontWeight: 700, color: "#F3EEE7", display: "flex", alignItems: "center", gap: 6 }}>
                <Banknote size={14} color="#F97316" /> Fondo de la empresa en su poder
              </span>
              <span
                className="mono"
                style={{
                  fontSize: 13,
                  fontWeight: 700,
                  color: r.fondoPendiente > 0 ? "#FBBF24" : "#A99C8C",
                }}
              >
                {money(r.fondoPendiente)}
              </span>
            </button>

            {fondosAbiertos === r.id && (
              <div style={{ marginTop: 12 }}>
                <div style={{ fontSize: 11.5, color: "#A99C8C", marginBottom: 10 }}>
                  Dinero de la empresa que le has entregado para comprar algo a un cliente. Al rendir cuentas o devolver el sobrante, regístralo aquí para saber cuánto queda pendiente.
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
                  <input
                    type="number"
                    placeholder="Monto"
                    value={fondoForm.monto}
                    onChange={(e) => setFondoForm({ ...fondoForm, monto: e.target.value })}
                    style={{ ...inputStyle, flex: "1 1 100px" }}
                  />
                  <input
                    type="text"
                    placeholder="Concepto (ej. compra de X)"
                    value={fondoForm.concepto}
                    onChange={(e) => setFondoForm({ ...fondoForm, concepto: e.target.value })}
                    style={{ ...inputStyle, flex: "1 1 160px" }}
                  />
                  <button
                    onClick={() => {
                      if (!fondoForm.monto) return;
                      addFondo(r.id, fondoForm.monto, fondoForm.concepto, "entregado");
                      setFondoForm({ monto: "", concepto: "" });
                    }}
                    style={{ background: "#F97316", color: "#fff", border: "none", borderRadius: 8, padding: "9px 12px", fontWeight: 600, fontSize: 12.5 }}
                  >
                    Entregar fondo
                  </button>
                  <button
                    onClick={() => {
                      if (!fondoForm.monto) return;
                      addFondo(r.id, fondoForm.monto, fondoForm.concepto, "rendido");
                      setFondoForm({ monto: "", concepto: "" });
                    }}
                    style={{ background: "none", border: "1px solid #34D399", color: "#34D399", borderRadius: 8, padding: "9px 12px", fontWeight: 600, fontSize: 12.5 }}
                  >
                    Rendir / devolver
                  </button>
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {misFondos.length === 0 && <div style={{ fontSize: 12, color: "#A99C8C" }}>Sin movimientos de fondo registrados.</div>}
                  {misFondos.map((f) => (
                    <div key={f.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12.5, background: "rgba(255,255,255,0.03)", borderRadius: 6, padding: "6px 10px" }}>
                      <span>
                        <span style={{ fontWeight: 700, color: f.tipo === "entregado" ? "#FBBF24" : "#34D399" }}>
                          {f.tipo === "entregado" ? "Entregado" : "Rendido"}: {money(f.monto)}
                        </span>
                        {f.concepto ? ` · ${f.concepto}` : ""} · {f.fecha}
                      </span>
                      <button onClick={() => deleteFondo(f.id)} style={{ background: "none", border: "none", color: "#D64545" }}>
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </Card>
      );})}
    </div>
  );
}

function MiniStat({ label, value }) {
  return (
    <div style={{ background: "rgba(255,255,255,0.045)", borderRadius: 8, padding: "10px 12px" }}>
      <div style={{ fontSize: 11.5, color: "#A99C8C", fontWeight: 600, marginBottom: 4 }}>{label}</div>
      <div className="mono" style={{ fontWeight: 600, fontSize: 14 }}>{value}</div>
    </div>
  );
}

function Gastos({ gastos, beneficiarios, addGasto, deleteGasto }) {
  const [form, setForm] = useState({ concepto: "", monto: "", fecha: "", beneficiarioId: "" });
  const total = gastos.reduce((s, g) => s + Number(g.monto), 0);
  const nombreBeneficiario = (id) => beneficiarios.find((b) => b.id === id)?.nombre || null;

  function handleAdd(e) {
    e.preventDefault();
    if (!form.concepto || !form.monto || !form.fecha) return;
    addGasto({ ...form, beneficiarioId: form.beneficiarioId || null });
    setForm({ concepto: "", monto: "", fecha: "", beneficiarioId: "" });
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div className="display" style={{ fontWeight: 700, fontSize: 18 }}>Gastos operativos</div>
        <div className="mono" style={{ fontWeight: 700, color: "#D64545" }}>{money(total)} total</div>
      </div>

      <Card>
        <form onSubmit={handleAdd} style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <Field label="Concepto">
            <input required value={form.concepto} onChange={(e) => setForm({ ...form, concepto: e.target.value })} style={inputStyle} />
          </Field>
          <Field label="Monto (RD$)">
            <input type="number" step="0.01" required value={form.monto} onChange={(e) => setForm({ ...form, monto: e.target.value })} style={inputStyle} />
          </Field>
          <Field label="Fecha">
            <DateField value={form.fecha} onChange={(d) => setForm({ ...form, fecha: d })} />
          </Field>
          <Field label="Beneficiario (opcional)">
            <select value={form.beneficiarioId} onChange={(e) => setForm({ ...form, beneficiarioId: e.target.value })} style={inputStyle}>
              <option value="">Ninguno</option>
              {beneficiarios.map((b) => (
                <option key={b.id} value={b.id}>{b.nombre}</option>
              ))}
            </select>
          </Field>
          <div style={{ gridColumn: "1 / -1" }}>
            <button type="submit" style={{ background: "#F97316", color: "#fff", border: "none", borderRadius: 9, padding: "10px 16px", fontWeight: 600, fontSize: 13.5 }}>
              Agregar
            </button>
          </div>
        </form>
      </Card>

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {gastos.length === 0 && <Card style={{ textAlign: "center", color: "#A99C8C", fontSize: 13.5 }}>No hay gastos registrados.</Card>}
        {gastos.map((g) => (
          <div key={g.id} style={{ background: "rgba(255,255,255,0.045)", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 10, padding: "12px 16px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <div>
              <div style={{ fontWeight: 600, fontSize: 14 }}>{g.concepto}</div>
              <div style={{ fontSize: 12.5, color: "#A99C8C" }}>{g.fecha}{nombreBeneficiario(g.beneficiarioId) ? ` · ${nombreBeneficiario(g.beneficiarioId)}` : ""}</div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <div className="mono" style={{ fontWeight: 600, color: "#D64545" }}>{money(g.monto)}</div>
              <button onClick={() => deleteGasto(g.id)} style={{ ...iconBtnStyle, color: "#D64545" }} title="Eliminar">
                <Trash2 size={14} />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function Usuarios({ usuarios, repartidores, addUsuario, updateUsuario, deleteUsuario, miUsuarioId, empresa, updateEmpresa }) {
  const [showAdd, setShowAdd] = useState(false);
  const [nuevo, setNuevo] = useState({ nombre: "", usuario: "", pin: "", rol: "Repartidor", repartidorId: repartidores[0]?.id || "" });
  const [err, setErr] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [editPin, setEditPin] = useState("");
  const [editandoEmpresa, setEditandoEmpresa] = useState(false);
  const [empNombre, setEmpNombre] = useState(empresa?.nombre || "");
  const [empTelefono, setEmpTelefono] = useState(empresa?.telefono || "");
  const [empDireccion, setEmpDireccion] = useState(empresa?.direccion || "");
  const [empLogo, setEmpLogo] = useState(empresa?.logo || "");
  const [empFondo, setEmpFondo] = useState(empresa?.fondo || "");
  const [imgErr, setImgErr] = useState("");

  async function elegirImagen(e, campo) {
    const file = e.target.files && e.target.files[0];
    e.target.value = "";
    if (!file) return;
    setImgErr("");
    try {
      if (campo === "logo") setEmpLogo(await comprimirImagen(file, { maxDim: 300, tipo: "image/png", maxChars: 90000 }));
      else setEmpFondo(await comprimirImagen(file, { maxDim: 1400, tipo: "image/jpeg", maxChars: 220000 }));
    } catch (er) {
      setImgErr(er.message || "No se pudo usar esa imagen.");
    }
  }

  async function handleAdd(e) {
    e.preventDefault();
    setErr("");
    if (!nuevo.nombre || !nuevo.usuario) return setErr("Completa el nombre y el usuario.");
    if (nuevo.pin.length < 4) return setErr("El PIN debe tener al menos 4 dígitos.");
    if (usuarios.some((u) => u.usuario.toLowerCase() === nuevo.usuario.toLowerCase().trim())) return setErr("Ese nombre de usuario ya existe.");
    if (nuevo.rol === "Repartidor" && !nuevo.repartidorId) return setErr("Selecciona a qué repartidor pertenece esta cuenta.");
    const pinHash = await hashPin(nuevo.pin);
    addUsuario({
      nombre: nuevo.nombre,
      usuario: nuevo.usuario.toLowerCase().trim(),
      pin: pinHash,
      rol: nuevo.rol,
      repartidorId: nuevo.rol === "Repartidor" ? nuevo.repartidorId : null,
    });
    setNuevo({ nombre: "", usuario: "", pin: "", rol: "Repartidor", repartidorId: repartidores[0]?.id || "" });
    setShowAdd(false);
  }

  const nombreRepartidor = (id) => repartidores.find((r) => r.id === id)?.nombre || "—";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <Card>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: editandoEmpresa ? 12 : 0 }}>
          <div className="display" style={{ fontWeight: 700, fontSize: 16 }}>Datos de la empresa</div>
          {!editandoEmpresa && (
            <button onClick={() => setEditandoEmpresa(true)} style={{ ...iconBtnStyle, padding: "5px 8px" }} title="Editar">
              <Pencil size={13} />
            </button>
          )}
        </div>
        {editandoEmpresa ? (
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <Field label="Nombre de la empresa">
              <input value={empNombre} onChange={(e) => setEmpNombre(e.target.value)} style={inputStyle} placeholder="ej. Delivery Express" />
            </Field>
            <Field label="Teléfono">
              <input value={empTelefono} onChange={(e) => setEmpTelefono(e.target.value)} style={inputStyle} placeholder="ej. 809-555-1234" />
            </Field>
            <div style={{ gridColumn: "1 / -1" }}>
              <Field label="Dirección">
                <input value={empDireccion} onChange={(e) => setEmpDireccion(e.target.value)} style={inputStyle} placeholder="ej. Calle Principal #12, Punta Cana" />
              </Field>
            </div>
            <div>
              <Field label="Logo de la empresa">
                {empLogo && <img src={empLogo} alt="Logo" style={{ maxHeight: 70, maxWidth: "100%", objectFit: "contain", display: "block", marginBottom: 8, background: "rgba(255,255,255,0.06)", borderRadius: 8, padding: 6 }} />}
                <input type="file" accept="image/*" onChange={(e) => elegirImagen(e, "logo")} style={{ fontSize: 12.5, color: "#A99C8C", maxWidth: "100%" }} />
                {empLogo && <button type="button" onClick={() => setEmpLogo("")} style={{ marginTop: 6, background: "none", border: "none", color: "#F87171", fontSize: 12.5, fontWeight: 600, padding: 0 }}>Quitar logo</button>}
              </Field>
            </div>
            <div>
              <Field label="Fondo de la pantalla de entrada">
                {empFondo && <img src={empFondo} alt="Fondo" style={{ maxHeight: 70, maxWidth: "100%", objectFit: "cover", display: "block", marginBottom: 8, borderRadius: 8 }} />}
                <input type="file" accept="image/*" onChange={(e) => elegirImagen(e, "fondo")} style={{ fontSize: 12.5, color: "#A99C8C", maxWidth: "100%" }} />
                {empFondo && <button type="button" onClick={() => setEmpFondo("")} style={{ marginTop: 6, background: "none", border: "none", color: "#F87171", fontSize: 12.5, fontWeight: 600, padding: 0 }}>Quitar fondo (vuelve la moto animada)</button>}
              </Field>
            </div>
            {imgErr && <div style={{ gridColumn: "1 / -1", color: "#F87171", fontSize: 12.5 }}>{imgErr}</div>}
            <div style={{ gridColumn: "1 / -1", display: "flex", gap: 8 }}>
              <button
                onClick={() => { updateEmpresa({ nombre: empNombre.trim(), telefono: empTelefono.trim(), direccion: empDireccion.trim(), logo: empLogo, fondo: empFondo }); setEditandoEmpresa(false); }}
                style={{ background: "#F97316", color: "#fff", border: "none", borderRadius: 8, padding: "8px 14px", fontWeight: 600, fontSize: 13 }}
              >
                Guardar
              </button>
              <button onClick={() => setEditandoEmpresa(false)} style={{ background: "none", border: "1px solid rgba(255,255,255,0.14)", color: "#A99C8C", borderRadius: 8, padding: "8px 14px", fontWeight: 600, fontSize: 13 }}>
                Cancelar
              </button>
            </div>
          </div>
        ) : (
          <div style={{ fontSize: 13.5, color: empresa?.nombre ? "#F3EEE7" : "#A99C8C" }}>
            {empresa?.nombre || "Sin nombre de empresa configurado"}
            {empresa?.telefono && ` · ${empresa.telefono}`}
            {empresa?.direccion && ` · ${empresa.direccion}`}
          </div>
        )}
      </Card>

      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div className="display" style={{ fontWeight: 700, fontSize: 18 }}>Usuarios y roles</div>
        <button
          onClick={() => { setShowAdd((s) => !s); setErr(""); }}
          style={{ display: "flex", alignItems: "center", gap: 6, background: "#1C140E", color: "#fff", border: "none", borderRadius: 9, padding: "9px 14px", fontWeight: 600, fontSize: 13.5 }}
        >
          {showAdd ? <X size={15} /> : <Plus size={15} />}
          {showAdd ? "Cerrar" : "Nuevo usuario"}
        </button>
      </div>

      {showAdd && (
        <Card>
          <form onSubmit={handleAdd} style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            <Field label="Nombre completo">
              <input required value={nuevo.nombre} onChange={(e) => setNuevo({ ...nuevo, nombre: e.target.value })} style={inputStyle} />
            </Field>
            <Field label="Nombre de usuario (para entrar)">
              <input required value={nuevo.usuario} onChange={(e) => setNuevo({ ...nuevo, usuario: e.target.value })} style={inputStyle} placeholder="ej. junior.pena" />
            </Field>
            <Field label="PIN (mínimo 4 dígitos)">
              <input value={nuevo.pin} onChange={(e) => setNuevo({ ...nuevo, pin: e.target.value })} style={inputStyle} placeholder="1234" />
            </Field>
            <Field label="Rol">
              <select value={nuevo.rol} onChange={(e) => setNuevo({ ...nuevo, rol: e.target.value })} style={inputStyle}>
                <option value="Administrador">Administrador — acceso total</option>
                <option value="Repartidor">Repartidor — solo su cuenta</option>
              </select>
            </Field>
            {nuevo.rol === "Repartidor" && (
              <Field label="¿Cuál repartidor es?">
                <select value={nuevo.repartidorId} onChange={(e) => setNuevo({ ...nuevo, repartidorId: e.target.value })} style={inputStyle}>
                  {repartidores.length === 0 && <option value="">Primero crea un repartidor</option>}
                  {repartidores.map((r) => (
                    <option key={r.id} value={r.id}>{r.nombre}</option>
                  ))}
                </select>
              </Field>
            )}
            {err && (
              <div style={{ gridColumn: "1 / -1", fontSize: 12.5, color: "#F87171", background: "rgba(248,113,113,0.14)", padding: "8px 10px", borderRadius: 7 }}>{err}</div>
            )}
            <div style={{ gridColumn: "1 / -1" }}>
              <button type="submit" style={{ background: "#F97316", color: "#fff", border: "none", borderRadius: 9, padding: "10px 16px", fontWeight: 600, fontSize: 13.5 }}>
                Crear usuario
              </button>
            </div>
          </form>
        </Card>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {usuarios.length === 0 && <Card style={{ textAlign: "center", color: "#A99C8C", fontSize: 13.5 }}>No hay usuarios todavía.</Card>}
        {usuarios.map((u) => (
          <div key={u.id} style={{ background: "rgba(255,255,255,0.045)", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 10, padding: "14px 16px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <span style={{ fontWeight: 600, fontSize: 14.5 }}>{u.nombre}</span>
                {u.id === miUsuarioId && (
                  <span style={{ fontSize: 10.5, fontWeight: 700, color: "#F97316", background: "rgba(249,115,22,0.14)", padding: "2px 6px", borderRadius: 20 }}>TÚ</span>
                )}
                <span
                  style={{
                    fontSize: 10.5,
                    fontWeight: 700,
                    letterSpacing: 0.4,
                    textTransform: "uppercase",
                    padding: "2px 8px",
                    borderRadius: 20,
                    background: u.rol === "Administrador" ? "rgba(249,115,22,0.16)" : "rgba(52,211,153,0.14)",
                    color: u.rol === "Administrador" ? "#F97316" : "#34D399",
                  }}
                >
                  {u.rol}
                </span>
              </div>
              <div style={{ fontSize: 12.5, color: "#A99C8C", marginTop: 3 }}>
                Usuario: <span className="mono">{u.usuario}</span>
                {u.rol === "Repartidor" && u.repartidorId && ` · Cuenta de ${nombreRepartidor(u.repartidorId)}`}
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              {editingId === u.id ? (
                <>
                  <input value={editPin} onChange={(e) => setEditPin(e.target.value)} placeholder="Nuevo PIN" style={{ ...inputStyle, width: 100, padding: "6px 8px" }} />
                  <button
                    onClick={async () => {
                      if (editPin.length < 4) return;
                      const pinHash = await hashPin(editPin);
                      updateUsuario(u.id, { pin: pinHash });
                      setEditingId(null);
                      setEditPin("");
                    }}
                    style={{ fontSize: 12, fontWeight: 600, color: "#F97316", background: "none", border: "1px solid currentColor", borderRadius: 6, padding: "5px 9px" }}
                  >
                    Guardar
                  </button>
                </>
              ) : (
                <button
                  onClick={() => { setEditingId(u.id); setEditPin(""); }}
                  style={{ fontSize: 12, fontWeight: 600, color: "#C9BFB2", background: "none", border: "1px solid rgba(255,255,255,0.14)", borderRadius: 6, padding: "5px 9px" }}
                >
                  Cambiar PIN
                </button>
              )}
              <button onClick={() => deleteUsuario(u.id)} style={{ ...iconBtnStyle, color: "#D64545" }} title="Eliminar usuario">
                <Trash2 size={14} />
              </button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

const MESES = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
const MESES_ABREV = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
const DIAS_SEMANA = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];

function DateField({ value, onChange, clearable = false }) {
  const [open, setOpen] = useState(false);
  const initial = value ? new Date(value + "T00:00:00") : new Date();
  const [viewYear, setViewYear] = useState(initial.getFullYear());
  const [viewMonth, setViewMonth] = useState(initial.getMonth());

  function displayText() {
    if (!value) return "Selecciona una fecha";
    const d = new Date(value + "T00:00:00");
    return `${String(d.getDate()).padStart(2, "0")} ${MESES_ABREV[d.getMonth()]} ${d.getFullYear()}`;
  }

  function buildCells() {
    const firstWeekday = new Date(viewYear, viewMonth, 1).getDay();
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const daysInPrevMonth = new Date(viewYear, viewMonth, 0).getDate();
    const cells = [];
    for (let i = firstWeekday - 1; i >= 0; i--) {
      cells.push({ day: daysInPrevMonth - i, dateStr: null });
    }
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${viewYear}-${String(viewMonth + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      cells.push({ day: d, dateStr });
    }
    let next = 1;
    while (cells.length < 42) {
      cells.push({ day: next++, dateStr: null });
    }
    return cells;
  }

  function goMonth(delta) {
    let m = viewMonth + delta;
    let y = viewYear;
    if (m < 0) { m = 11; y -= 1; }
    if (m > 11) { m = 0; y += 1; }
    setViewMonth(m);
    setViewYear(y);
  }

  const todayStr = (() => { const n = new Date(); return `${n.getFullYear()}-${String(n.getMonth() + 1).padStart(2, "0")}-${String(n.getDate()).padStart(2, "0")}`; })();
  const cells = buildCells();

  return (
    <div style={{ position: "relative" }}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        style={{ ...inputStyle, width: "100%", textAlign: "left", display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}
      >
        <Calendar size={15} color="#A99C8C" />
        <span style={{ color: value ? "#F3EEE7" : "#A99C8C" }}>{displayText()}</span>
      </button>

      {open && (
        <>
          <div onClick={() => setOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 40 }} />
          <div
            style={{
              position: "absolute",
              top: "calc(100% + 6px)",
              left: 0,
              zIndex: 50,
              width: 280,
              background: "#1A130D",
              border: "1px solid rgba(249,115,22,0.25)",
              borderRadius: 14,
              padding: 14,
              boxShadow: "0 20px 50px rgba(0,0,0,0.5)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
              <button type="button" onClick={() => goMonth(-1)} style={{ background: "none", border: "none", color: "#A99C8C", padding: 4, display: "flex" }}>
                <ChevronLeft size={18} />
              </button>
              <span style={{ fontWeight: 700, fontSize: 14, color: "#fff" }}>{MESES[viewMonth]} {viewYear}</span>
              <button type="button" onClick={() => goMonth(1)} style={{ background: "none", border: "none", color: "#A99C8C", padding: 4, display: "flex" }}>
                <ChevronRight size={18} />
              </button>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 2, marginBottom: 4 }}>
              {DIAS_SEMANA.map((d) => (
                <div key={d} style={{ textAlign: "center", fontSize: 10.5, fontWeight: 700, color: "#F97316", padding: "4px 0" }}>{d}</div>
              ))}
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 2 }}>
              {cells.map((c, i) => {
                const isCurrent = !!c.dateStr;
                const isSelected = c.dateStr && c.dateStr === value;
                const isToday = c.dateStr && c.dateStr === todayStr;
                return (
                  <button
                    type="button"
                    key={i}
                    disabled={!isCurrent}
                    onClick={() => { onChange(c.dateStr); setOpen(false); }}
                    style={{
                      aspectRatio: "1",
                      border: isToday && !isSelected ? "1px solid #F97316" : "none",
                      borderRadius: 8,
                      background: isSelected ? "linear-gradient(135deg, #FB923C, #EA580C)" : "transparent",
                      color: !isCurrent ? "rgba(255,255,255,0.2)" : isSelected ? "#fff" : "#F3EEE7",
                      fontWeight: isSelected ? 700 : 500,
                      fontSize: 13,
                      cursor: isCurrent ? "pointer" : "default",
                    }}
                  >
                    {c.day}
                  </button>
                );
              })}
            </div>

            {clearable && (
              <div style={{ display: "flex", justifyContent: "space-between", marginTop: 10 }}>
                <button
                  type="button"
                  onClick={() => { onChange(""); setOpen(false); }}
                  style={{ background: "none", border: "1px solid rgba(255,255,255,0.14)", color: "#A99C8C", borderRadius: 8, padding: "7px 12px", fontWeight: 600, fontSize: 12.5 }}
                >
                  Quitar fecha
                </button>
                <button
                  type="button"
                  onClick={() => { onChange(todayStr); setOpen(false); }}
                  style={{ background: "none", border: "1px solid rgba(249,115,22,0.4)", color: "#FB923C", borderRadius: 8, padding: "7px 12px", fontWeight: 600, fontSize: 12.5 }}
                >
                  Hoy
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

function DateTimeField({ value, onChange }) {
  const [open, setOpen] = useState(false);
  const dateStr = value && value.includes("T") ? value.split("T")[0] : "";
  const timeStr = value && value.includes("T") ? value.split("T")[1] : "";
  const initial = dateStr ? new Date(dateStr + "T00:00:00") : new Date();
  const [viewYear, setViewYear] = useState(initial.getFullYear());
  const [viewMonth, setViewMonth] = useState(initial.getMonth());

  function nowParts() {
    const now = new Date();
    return {
      date: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`,
      time: `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`,
    };
  }

  function displayText() {
    if (!dateStr) return "Selecciona fecha y hora";
    const d = new Date(dateStr + "T00:00:00");
    const fechaTxt = `${String(d.getDate()).padStart(2, "0")} ${MESES_ABREV[d.getMonth()]} ${d.getFullYear()}`;
    return timeStr ? `${fechaTxt}, ${formatHora12(timeStr)}` : fechaTxt;
  }

  function formatHora12(t) {
    const [h, m] = t.split(":").map(Number);
    const ampm = h >= 12 ? "p.m." : "a.m.";
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${String(m).padStart(2, "0")} ${ampm}`;
  }

  function selectDay(d) {
    const t = timeStr || nowParts().time;
    onChange(`${d}T${t}`);
  }

  function setTime(t) {
    const d = dateStr || nowParts().date;
    onChange(`${d}T${t}`);
  }

  function useNow() {
    const n = nowParts();
    onChange(`${n.date}T${n.time}`);
    setOpen(false);
  }

  function buildCells() {
    const firstWeekday = new Date(viewYear, viewMonth, 1).getDay();
    const daysInMonth = new Date(viewYear, viewMonth + 1, 0).getDate();
    const daysInPrevMonth = new Date(viewYear, viewMonth, 0).getDate();
    const cells = [];
    for (let i = firstWeekday - 1; i >= 0; i--) cells.push({ day: daysInPrevMonth - i, dateStr: null });
    for (let d = 1; d <= daysInMonth; d++) {
      cells.push({ day: d, dateStr: `${viewYear}-${String(viewMonth + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}` });
    }
    let next = 1;
    while (cells.length < 42) cells.push({ day: next++, dateStr: null });
    return cells;
  }

  function goMonth(delta) {
    let m = viewMonth + delta, y = viewYear;
    if (m < 0) { m = 11; y -= 1; }
    if (m > 11) { m = 0; y += 1; }
    setViewMonth(m);
    setViewYear(y);
  }

  const todayStr = new Date().toISOString().split("T")[0];
  const cells = buildCells();

  return (
    <div style={{ position: "relative" }}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        style={{ ...inputStyle, width: "100%", textAlign: "left", display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}
      >
        <Calendar size={15} color="#A99C8C" />
        <span style={{ color: dateStr ? "#F3EEE7" : "#A99C8C" }}>{displayText()}</span>
      </button>

      {open && (
        <>
          <div onClick={() => setOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 40 }} />
          <div
            style={{
              position: "absolute",
              top: "calc(100% + 6px)",
              left: 0,
              zIndex: 50,
              width: 288,
              background: "#1A130D",
              border: "1px solid rgba(249,115,22,0.25)",
              borderRadius: 14,
              padding: 14,
              boxShadow: "0 20px 50px rgba(0,0,0,0.5)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
              <button type="button" onClick={() => goMonth(-1)} style={{ background: "none", border: "none", color: "#A99C8C", padding: 4, display: "flex" }}>
                <ChevronLeft size={18} />
              </button>
              <span style={{ fontWeight: 700, fontSize: 14, color: "#fff" }}>{MESES[viewMonth]} {viewYear}</span>
              <button type="button" onClick={() => goMonth(1)} style={{ background: "none", border: "none", color: "#A99C8C", padding: 4, display: "flex" }}>
                <ChevronRight size={18} />
              </button>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 2, marginBottom: 4 }}>
              {DIAS_SEMANA.map((d) => (
                <div key={d} style={{ textAlign: "center", fontSize: 10.5, fontWeight: 700, color: "#F97316", padding: "4px 0" }}>{d}</div>
              ))}
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 2, marginBottom: 12 }}>
              {cells.map((c, i) => {
                const isCurrent = !!c.dateStr;
                const isSelected = c.dateStr && c.dateStr === dateStr;
                const isToday = c.dateStr && c.dateStr === todayStr;
                return (
                  <button
                    type="button"
                    key={i}
                    disabled={!isCurrent}
                    onClick={() => selectDay(c.dateStr)}
                    style={{
                      aspectRatio: "1",
                      border: isToday && !isSelected ? "1px solid #F97316" : "none",
                      borderRadius: 8,
                      background: isSelected ? "linear-gradient(135deg, #FB923C, #EA580C)" : "transparent",
                      color: !isCurrent ? "rgba(255,255,255,0.2)" : isSelected ? "#fff" : "#F3EEE7",
                      fontWeight: isSelected ? 700 : 500,
                      fontSize: 13,
                      cursor: isCurrent ? "pointer" : "default",
                    }}
                  >
                    {c.day}
                  </button>
                );
              })}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 8, borderTop: "1px solid rgba(255,255,255,0.08)", paddingTop: 12 }}>
              <Clock size={14} color="#A99C8C" style={{ flexShrink: 0 }} />
              <input
                type="time"
                value={timeStr}
                onChange={(e) => setTime(e.target.value)}
                style={{ ...pinInputStyleSmall, flex: 1 }}
              />
              <button type="button" onClick={useNow} style={{ fontSize: 11.5, fontWeight: 700, color: "#F97316", background: "rgba(249,115,22,0.12)", border: "1px solid rgba(249,115,22,0.3)", borderRadius: 7, padding: "8px 10px", whiteSpace: "nowrap" }}>
                Ahora
              </button>
            </div>

            <button
              type="button"
              onClick={() => setOpen(false)}
              style={{ width: "100%", marginTop: 10, background: "#F97316", color: "#fff", border: "none", borderRadius: 8, padding: "8px 0", fontWeight: 700, fontSize: 12.5 }}
            >
              Listo
            </button>
          </div>
        </>
      )}
    </div>
  );
}

const pinInputStyleSmall = {
  border: "1px solid rgba(255,255,255,0.14)",
  background: "rgba(0,0,0,0.3)",
  borderRadius: 8,
  padding: "6px 8px",
  fontSize: 13,
  fontFamily: "'IBM Plex Mono', monospace",
  color: "#fff",
};

function Beneficiarios({ porBeneficiario, addBeneficiario, updateBeneficiario, deleteBeneficiario }) {
  const [showAdd, setShowAdd] = useState(false);
  const [nombre, setNombre] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [editNombre, setEditNombre] = useState("");

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div className="display" style={{ fontWeight: 700, fontSize: 18 }}>Beneficiarios</div>
        <button
          onClick={() => setShowAdd((s) => !s)}
          style={{ display: "flex", alignItems: "center", gap: 6, background: "#1C140E", color: "#fff", border: "none", borderRadius: 9, padding: "9px 14px", fontWeight: 600, fontSize: 13.5 }}
        >
          {showAdd ? <X size={15} /> : <Plus size={15} />}
          {showAdd ? "Cerrar" : "Nuevo beneficiario"}
        </button>
      </div>

      <div style={{ fontSize: 12.5, color: "#A99C8C" }}>
        Cada beneficiario lleva su propio control: cuánto ha recibido en comprobantes (ingresos) y cuánto se le ha gastado o pagado por fuera (gastos vinculados).
      </div>

      {showAdd && (
        <Card>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!nombre.trim()) return;
              addBeneficiario(nombre.trim());
              setNombre("");
              setShowAdd(false);
            }}
            style={{ display: "flex", gap: 10 }}
          >
            <input required placeholder="Nombre del beneficiario" value={nombre} onChange={(e) => setNombre(e.target.value)} style={{ ...inputStyle, flex: 1 }} />
            <button type="submit" style={{ background: "#F97316", color: "#fff", border: "none", borderRadius: 8, padding: "9px 16px", fontWeight: 600, fontSize: 13 }}>
              Agregar
            </button>
          </form>
        </Card>
      )}

      {porBeneficiario.length === 0 && (
        <Card style={{ textAlign: "center", color: "#A99C8C", fontSize: 13.5 }}>Aún no hay beneficiarios registrados.</Card>
      )}

      {porBeneficiario.map((b) => (
        <Card key={b.id}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 12 }}>
            <div style={{ flex: 1, minWidth: 160 }}>
              {editingId === b.id ? (
                <div style={{ display: "flex", gap: 6 }}>
                  <input value={editNombre} onChange={(e) => setEditNombre(e.target.value)} style={{ ...inputStyle, flex: 1 }} />
                  <button
                    onClick={() => { updateBeneficiario(b.id, { nombre: editNombre }); setEditingId(null); }}
                    style={{ fontSize: 12, fontWeight: 600, color: "#F97316", background: "none", border: "1px solid currentColor", borderRadius: 6, padding: "3px 10px" }}
                  >
                    Guardar
                  </button>
                </div>
              ) : (
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ fontWeight: 700, fontSize: 15.5 }}>{b.nombre}</span>
                  <button onClick={() => { setEditingId(b.id); setEditNombre(b.nombre); }} style={{ ...iconBtnStyle, padding: "3px 5px" }} title="Editar nombre">
                    <Pencil size={12} />
                  </button>
                </div>
              )}
              <div style={{ fontSize: 12.5, color: "#A99C8C", marginTop: 3 }}>{b.cantidadComprobantes} comprobante{b.cantidadComprobantes !== 1 ? "s" : ""} recibidos</div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <div
                className="mono"
                style={{
                  fontWeight: 700,
                  fontSize: 14,
                  padding: "6px 12px",
                  borderRadius: 20,
                  background: b.neto >= 0 ? "rgba(52,211,153,0.14)" : "rgba(248,113,113,0.14)",
                  color: b.neto >= 0 ? "#34D399" : "#F87171",
                }}
              >
                Neto {money(b.neto)}
              </div>
              <button onClick={() => deleteBeneficiario(b.id)} style={{ ...iconBtnStyle, color: "#D64545" }} title="Eliminar beneficiario">
                <Trash2 size={14} />
              </button>
            </div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(2, 1fr)", gap: 10, marginTop: 14 }}>
            <MiniStat label="Ingresos (comprobantes)" value={money(b.ingresos)} />
            <MiniStat label="Gastos vinculados" value={money(b.gastos)} />
          </div>
        </Card>
      ))}
    </div>
  );
}

function HistorialPagos({ entregas, comprobantes, repartidores, deleteEntrega }) {
  const [query, setQuery] = useState("");
  const [desde, setDesde] = useState("");
  const [hasta, setHasta] = useState("");
  const nombreRepartidor = (id) => repartidores.find((r) => r.id === id)?.nombre || "—";

  const filtrados = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entregas.filter((e) => {
      const rep = nombreRepartidor(e.repartidorId).toLowerCase();
      const coincideTexto = !q || rep.includes(q) || (e.nota || "").toLowerCase().includes(q);
      const coincideDesde = !desde || (e.fecha && e.fecha >= desde);
      const coincideHasta = !hasta || (e.fecha && e.fecha <= hasta);
      return coincideTexto && coincideDesde && coincideHasta;
    });
  }, [query, desde, hasta, entregas, repartidores]);

  const porMes = useMemo(() => {
    const grupos = {};
    filtrados.forEach((e) => {
      const mes = e.fecha ? e.fecha.slice(0, 7) : "Sin fecha";
      if (!grupos[mes]) grupos[mes] = [];
      grupos[mes].push(e);
    });
    return Object.entries(grupos).sort((a, b) => (a[0] < b[0] ? 1 : -1));
  }, [filtrados]);

  function formatMes(mesStr) {
    if (mesStr === "Sin fecha") return mesStr;
    const [y, m] = mesStr.split("-").map(Number);
    return `${MESES[m - 1]} ${y}`;
  }

  const totalGeneral = filtrados.reduce((s, e) => s + Number(e.monto), 0);
  const hayFiltro = query || desde || hasta;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
        <div className="display" style={{ fontWeight: 700, fontSize: 18 }}>Historial de pagos a repartidores</div>
        <div className="mono" style={{ fontWeight: 700, color: "#F97316" }}>{money(totalGeneral)} total</div>
      </div>

      <div style={{ position: "relative" }}>
        <Search size={16} color="#A99C8C" style={{ position: "absolute", left: 12, top: "50%", transform: "translateY(-50%)", pointerEvents: "none" }} />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Buscar por nombre del repartidor o nota del pago…"
          style={{ ...inputStyle, width: "100%", padding: "11px 12px 11px 36px", fontSize: 14 }}
        />
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 10, alignItems: "end" }}>
        <Field label="Desde">
          <DateField value={desde} onChange={setDesde} />
        </Field>
        <Field label="Hasta">
          <DateField value={hasta} onChange={setHasta} />
        </Field>
        {(desde || hasta) && (
          <button
            onClick={() => { setDesde(""); setHasta(""); }}
            style={{ background: "none", border: "1px solid rgba(255,255,255,0.14)", color: "#A99C8C", borderRadius: 8, padding: "9px 12px", fontWeight: 600, fontSize: 12.5, height: 38 }}
          >
            Quitar fechas
          </button>
        )}
      </div>

      {entregas.length === 0 && <Card style={{ textAlign: "center", color: "#A99C8C", fontSize: 13.5 }}>Todavía no has registrado pagos a repartidores.</Card>}
      {entregas.length > 0 && filtrados.length === 0 && <Card style={{ textAlign: "center", color: "#A99C8C", fontSize: 13.5 }}>No se encontró ningún pago {hayFiltro ? "con esos filtros" : ""}.</Card>}

      {porMes.map(([mes, lista]) => {
        const subtotal = lista.reduce((s, e) => s + Number(e.monto), 0);
        return (
          <Card key={mes}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
              <div style={{ fontWeight: 700, fontSize: 14, textTransform: "capitalize" }}>{formatMes(mes)}</div>
              <div className="mono" style={{ fontSize: 13, fontWeight: 700, color: "#A99C8C" }}>{money(subtotal)}</div>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {lista.map((e) => (
                <div key={e.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", background: "rgba(255,255,255,0.03)", borderRadius: 8, padding: "8px 12px" }}>
                  <div>
                    <span className="mono" style={{ fontWeight: 600, fontSize: 13.5 }}>{money(e.monto)}</span>
                    <span style={{ fontSize: 12.5, color: "#A99C8C" }}> · {nombreRepartidor(e.repartidorId)} · {e.fecha}{e.nota ? ` · ${e.nota}` : ""}</span>
                  </div>
                  <button onClick={() => deleteEntrega(e.id)} style={{ background: "none", border: "none", color: "#D64545" }}>
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
            </div>
          </Card>
        );
      })}
    </div>
  );
}

function Deudores({ porDeudor, movimientosDeuda, addDeudor, updateDeudor, deleteDeudor, addMovimientoDeuda, deleteMovimientoDeuda }) {
  const [showAdd, setShowAdd] = useState(false);
  const [nuevo, setNuevo] = useState({ nombre: "", telefono: "" });
  const [abierto, setAbierto] = useState(null);
  const [movForm, setMovForm] = useState({ monto: "", concepto: "", fecha: new Date().toISOString().split("T")[0] });
  const [editingId, setEditingId] = useState(null);
  const [editNombre, setEditNombre] = useState("");

  // Formulario rápido: registrar deuda o pago a un cliente ya guardado, sin buscar su tarjeta
  const [rapido, setRapido] = useState({ deudorId: "", monto: "", concepto: "", fecha: new Date().toISOString().split("T")[0] });
  const [creandoCliente, setCreandoCliente] = useState(false);
  const [nuevoClienteRapido, setNuevoClienteRapido] = useState("");

  function registrarRapido(tipo) {
    if (!rapido.deudorId || !rapido.monto) return;
    addMovimientoDeuda(rapido.deudorId, rapido.monto, tipo, rapido.concepto, rapido.fecha);
    setRapido({ deudorId: rapido.deudorId, monto: "", concepto: "", fecha: new Date().toISOString().split("T")[0] });
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <div className="display" style={{ fontWeight: 700, fontSize: 18 }}>Clientes con deuda</div>
        <button
          onClick={() => setShowAdd((s) => !s)}
          style={{ display: "flex", alignItems: "center", gap: 6, background: "#1C140E", color: "#fff", border: "none", borderRadius: 9, padding: "9px 14px", fontWeight: 600, fontSize: 13.5 }}
        >
          {showAdd ? <X size={15} /> : <Plus size={15} />}
          {showAdd ? "Cerrar" : "Nuevo cliente"}
        </button>
      </div>

      <div style={{ fontSize: 12.5, color: "#A99C8C" }}>
        Registra aquí los clientes que te quedan debiendo dinero. Cada vez que le fíes algo o te haga un pago, regístralo para llevar el saldo al día.
      </div>

      {showAdd && (
        <Card>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              if (!nuevo.nombre.trim()) return;
              addDeudor(nuevo.nombre.trim(), nuevo.telefono.trim());
              setNuevo({ nombre: "", telefono: "" });
              setShowAdd(false);
            }}
            style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 10, alignItems: "end" }}
          >
            <Field label="Nombre del cliente">
              <input required value={nuevo.nombre} onChange={(e) => setNuevo({ ...nuevo, nombre: e.target.value })} style={inputStyle} />
            </Field>
            <Field label="Teléfono (opcional)">
              <input value={nuevo.telefono} onChange={(e) => setNuevo({ ...nuevo, telefono: e.target.value })} style={inputStyle} placeholder="809-000-0000" />
            </Field>
            <button type="submit" style={{ background: "#F97316", color: "#fff", border: "none", borderRadius: 8, padding: "9px 16px", fontWeight: 600, fontSize: 13, height: 38 }}>
              Agregar
            </button>
          </form>
        </Card>
      )}

      {porDeudor.length > 0 && (
        <Card>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12 }}>Registrar deuda o pago rápido</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
            <Field label="Cliente">
              {creandoCliente ? (
                <div style={{ display: "flex", gap: 6 }}>
                  <input
                    autoFocus
                    placeholder="Nombre del nuevo cliente"
                    value={nuevoClienteRapido}
                    onChange={(e) => setNuevoClienteRapido(e.target.value)}
                    style={{ ...inputStyle, flex: 1 }}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (!nuevoClienteRapido.trim()) return;
                      const creado = addDeudor(nuevoClienteRapido.trim(), "");
                      setRapido({ ...rapido, deudorId: creado.id });
                      setNuevoClienteRapido("");
                      setCreandoCliente(false);
                    }}
                    style={{ background: "#F97316", color: "#fff", border: "none", borderRadius: 8, padding: "0 12px", fontWeight: 600, fontSize: 13 }}
                  >
                    Crear
                  </button>
                  <button type="button" onClick={() => setCreandoCliente(false)} style={{ background: "none", border: "1px solid rgba(255,255,255,0.14)", borderRadius: 8, padding: "0 10px", color: "#A99C8C" }}>
                    <X size={14} />
                  </button>
                </div>
              ) : (
                <select
                  value={rapido.deudorId}
                  onChange={(e) => {
                    if (e.target.value === "__nuevo__") {
                      setCreandoCliente(true);
                      return;
                    }
                    setRapido({ ...rapido, deudorId: e.target.value });
                  }}
                  style={inputStyle}
                >
                  <option value="">Selecciona…</option>
                  {porDeudor.map((d) => (
                    <option key={d.id} value={d.id}>{d.nombre}</option>
                  ))}
                  <option value="__nuevo__">+ Registrar nuevo cliente</option>
                </select>
              )}
            </Field>
            <Field label="Fecha">
              <DateField value={rapido.fecha} onChange={(v) => setRapido({ ...rapido, fecha: v })} />
            </Field>
            <Field label="Monto">
              <input type="number" placeholder="Monto" value={rapido.monto} onChange={(e) => setRapido({ ...rapido, monto: e.target.value })} style={inputStyle} />
            </Field>
            <Field label="Nota">
              <input placeholder="ej. pedido a crédito" value={rapido.concepto} onChange={(e) => setRapido({ ...rapido, concepto: e.target.value })} style={inputStyle} />
            </Field>
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 12 }}>
            <button
              onClick={() => registrarRapido("cargo")}
              style={{ background: "#F87171", color: "#1C140E", border: "none", borderRadius: 8, padding: "9px 14px", fontWeight: 700, fontSize: 13 }}
            >
              + Nueva deuda
            </button>
            <button
              onClick={() => registrarRapido("pago")}
              style={{ background: "none", border: "1px solid #34D399", color: "#34D399", borderRadius: 8, padding: "9px 14px", fontWeight: 600, fontSize: 13 }}
            >
              Registrar pago
            </button>
          </div>
        </Card>
      )}

      {porDeudor.length === 0 && (
        <Card style={{ textAlign: "center", color: "#A99C8C", fontSize: 13.5 }}>Aún no hay clientes con deuda registrados.</Card>
      )}

      {porDeudor.map((d) => (
        <Card key={d.id}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", flexWrap: "wrap", gap: 12 }}>
            <div>
              {editingId === d.id ? (
                <div style={{ display: "flex", gap: 6 }}>
                  <input value={editNombre} onChange={(e) => setEditNombre(e.target.value)} style={{ ...inputStyle, flex: 1 }} />
                  <button
                    onClick={() => { updateDeudor(d.id, { nombre: editNombre }); setEditingId(null); }}
                    style={{ fontSize: 12, fontWeight: 600, color: "#F97316", background: "none", border: "1px solid currentColor", borderRadius: 6, padding: "3px 10px" }}
                  >
                    Guardar
                  </button>
                </div>
              ) : (
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <span style={{ fontWeight: 700, fontSize: 15.5 }}>{d.nombre}</span>
                  <button onClick={() => { setEditingId(d.id); setEditNombre(d.nombre); }} style={{ ...iconBtnStyle, padding: "3px 5px" }} title="Editar nombre">
                    <Pencil size={12} />
                  </button>
                </div>
              )}
              <div style={{ fontSize: 12.5, color: "#A99C8C", marginTop: 3 }}>
                {d.telefono ? `${d.telefono} · ` : ""}{d.cantidadMovimientos} movimiento{d.cantidadMovimientos !== 1 ? "s" : ""}
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <div
                className="mono"
                style={{
                  fontWeight: 700,
                  fontSize: 14,
                  padding: "6px 12px",
                  borderRadius: 20,
                  background: d.saldo > 0 ? "rgba(248,113,113,0.14)" : "rgba(52,211,153,0.14)",
                  color: d.saldo > 0 ? "#F87171" : "#34D399",
                }}
              >
                {d.saldo > 0 ? `Debe ${money(d.saldo)}` : "Al día"}
              </div>
              <button onClick={() => deleteDeudor(d.id)} style={{ ...iconBtnStyle, color: "#D64545" }} title="Eliminar cliente">
                <Trash2 size={14} />
              </button>
            </div>
          </div>

          <button
            onClick={() => setAbierto(abierto === d.id ? null : d.id)}
            style={{ fontSize: 12, fontWeight: 600, color: "#F97316", background: "none", border: "none", padding: "10px 0 0", cursor: "pointer" }}
          >
            {abierto === d.id ? "Ocultar historial" : "Ver historial y registrar movimiento"}
          </button>

          {abierto === d.id && (
            <div style={{ marginTop: 10, borderTop: "1px solid rgba(255,255,255,0.08)", paddingTop: 12 }}>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
                <input
                  type="number"
                  placeholder="Monto"
                  value={movForm.monto}
                  onChange={(e) => setMovForm({ ...movForm, monto: e.target.value })}
                  style={{ ...inputStyle, flex: "1 1 100px" }}
                />
                <input
                  type="text"
                  placeholder="Nota (ej. pedido a crédito)"
                  value={movForm.concepto}
                  onChange={(e) => setMovForm({ ...movForm, concepto: e.target.value })}
                  style={{ ...inputStyle, flex: "1 1 160px" }}
                />
                <div style={{ flex: "1 1 160px" }}>
                  <DateField value={movForm.fecha} onChange={(d2) => setMovForm({ ...movForm, fecha: d2 })} />
                </div>
                <button
                  onClick={() => {
                    if (!movForm.monto) return;
                    addMovimientoDeuda(d.id, movForm.monto, "cargo", movForm.concepto, movForm.fecha);
                    setMovForm({ monto: "", concepto: "", fecha: new Date().toISOString().split("T")[0] });
                  }}
                  style={{ background: "#F87171", color: "#1C140E", border: "none", borderRadius: 8, padding: "9px 12px", fontWeight: 700, fontSize: 12.5 }}
                >
                  + Nueva deuda
                </button>
                <button
                  onClick={() => {
                    if (!movForm.monto) return;
                    addMovimientoDeuda(d.id, movForm.monto, "pago", movForm.concepto, movForm.fecha);
                    setMovForm({ monto: "", concepto: "", fecha: new Date().toISOString().split("T")[0] });
                  }}
                  style={{ background: "none", border: "1px solid #34D399", color: "#34D399", borderRadius: 8, padding: "9px 12px", fontWeight: 600, fontSize: 12.5 }}
                >
                  Registrar pago
                </button>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {movimientosDeuda.filter((m) => m.deudorId === d.id).length === 0 && (
                  <div style={{ fontSize: 12, color: "#A99C8C" }}>Sin movimientos todavía.</div>
                )}
                {movimientosDeuda
                  .filter((m) => m.deudorId === d.id)
                  .map((m) => (
                    <div key={m.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12.5, background: "rgba(255,255,255,0.03)", borderRadius: 6, padding: "6px 10px" }}>
                      <span>
                        <span style={{ fontWeight: 700, color: m.tipo === "cargo" ? "#F87171" : "#34D399" }}>
                          {m.tipo === "cargo" ? "Deuda nueva" : "Pago"}: {money(m.monto)}
                        </span>
                        {m.concepto ? ` · ${m.concepto}` : ""} · {m.fecha}
                      </span>
                      <button onClick={() => deleteMovimientoDeuda(m.id)} style={{ background: "none", border: "none", color: "#D64545" }}>
                        <Trash2 size={12} />
                      </button>
                    </div>
                  ))}
              </div>
            </div>
          )}
        </Card>
      ))}
    </div>
  );
}

function Caja({ turnosCaja, comprobantes, gastosCaja, abrirCaja, cerrarCaja, deleteTurnoCaja, agregarCuentaATurno, addGastoCaja, deleteGastoCaja }) {
  const OPCIONES_CUENTA = ["Efectivo", ...BANCOS_RD];

  const [filas, setFilas] = useState([{ cuenta: "Efectivo", monto: "" }]);
  const [notaApertura, setNotaApertura] = useState("");
  const [fechaApertura, setFechaApertura] = useState(new Date().toISOString().split("T")[0]);

  const [cierreForm, setCierreForm] = useState({});
  const [nuevaCuenta, setNuevaCuenta] = useState("");
  const [nuevoMontoInicial, setNuevoMontoInicial] = useState("");
  const [gastoAbiertoPara, setGastoAbiertoPara] = useState(null);
  const [gastoForm, setGastoForm] = useState({ monto: "", concepto: "" });
  const [notaCierre, setNotaCierre] = useState("");
  const [fechaCierre, setFechaCierre] = useState(new Date().toISOString().split("T")[0]);

  const turnoAbierto = turnosCaja.find((t) => t.estado === "abierta");
  const [buscarDesde, setBuscarDesde] = useState("");
  const [buscarHasta, setBuscarHasta] = useState("");
  const cerrados = turnosCaja
    .filter((t) => t.estado === "cerrada")
    .filter((t) => (!buscarDesde || t.fechaCierre >= buscarDesde) && (!buscarHasta || t.fechaCierre <= buscarHasta));

  function ingresosDesde(cuentaNombre, turnoId) {
    return comprobantes
      .filter((c) => coincideBanco(c.banco, cuentaNombre) && !c.duplicado && c.turnoId === turnoId)
      .reduce((s, c) => s + Number(c.monto), 0);
  }

  function gastosDeCuenta(cuentaNombre, turnoId) {
    return gastosCaja.filter((g) => coincideBanco(g.cuenta, cuentaNombre) && g.turnoId === turnoId);
  }

  function totalGastosDeCuenta(cuentaNombre, turnoId) {
    return gastosDeCuenta(cuentaNombre, turnoId).reduce((s, g) => s + Number(g.monto), 0);
  }

  function actualizarFila(i, campo, valor) {
    setFilas(filas.map((f, idx) => (idx === i ? { ...f, [campo]: valor } : f)));
  }

  function agregarFila() {
    setFilas([...filas, { cuenta: "", monto: "" }]);
  }

  function quitarFila(i) {
    setFilas(filas.filter((_, idx) => idx !== i));
  }

  function handleAbrir() {
    const validas = filas.filter((f) => f.cuenta && f.monto !== "");
    if (validas.length === 0) return;
    abrirCaja(validas, notaApertura, fechaApertura);
    setFilas([{ cuenta: "Efectivo", monto: "" }]);
    setNotaApertura("");
  }

  function handleCerrar() {
    if (!turnoAbierto) return;
    const completo = turnoAbierto.cuentas.every((c) => cierreForm[c.cuenta] !== undefined && cierreForm[c.cuenta] !== "");
    if (!completo) return;
    cerrarCaja(turnoAbierto.id, cierreForm, notaCierre, fechaCierre);
    setCierreForm({});
    setNotaCierre("");
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="display" style={{ fontWeight: 700, fontSize: 18 }}>Caja</div>
      <div style={{ fontSize: 12.5, color: "#A99C8C" }}>
        Abre la caja anotando con cuánto empiezas el día en efectivo y en cada cuenta bancaria. Mientras está abierta, cada cuenta suma automáticamente los comprobantes que vayas registrando de ese banco. Al cerrar, cuentas cuánto quedó realmente y ves la diferencia contra lo esperado.
      </div>

      {!turnoAbierto ? (
        <Card style={{ borderColor: "rgba(52,211,153,0.3)", background: "rgba(52,211,153,0.06)" }}>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 4, color: "#34D399" }}>Caja cerrada — abre un nuevo turno</div>
          <div style={{ fontSize: 12, color: "#A99C8C", marginBottom: 12 }}>Agrega cada cuenta con la que vas a empezar (efectivo y/o bancos) y su monto inicial.</div>

          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {filas.map((f, i) => (
              <div key={i} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <select
                  value={f.cuenta}
                  onChange={(e) => actualizarFila(i, "cuenta", e.target.value)}
                  style={{ ...inputStyle, flex: "1 1 200px" }}
                >
                  <option value="">Selecciona cuenta…</option>
                  {OPCIONES_CUENTA.map((op) => (
                    <option key={op} value={op}>{op}</option>
                  ))}
                </select>
                <input
                  type="number"
                  step="0.01"
                  placeholder="Monto inicial"
                  value={f.monto}
                  onChange={(e) => actualizarFila(i, "monto", e.target.value)}
                  style={{ ...inputStyle, flex: "1 1 140px" }}
                />
                {filas.length > 1 && (
                  <button onClick={() => quitarFila(i)} style={{ background: "none", border: "none", color: "#D64545" }}>
                    <X size={16} />
                  </button>
                )}
              </div>
            ))}
          </div>
          <button
            onClick={agregarFila}
            style={{ marginTop: 8, background: "none", border: "1px dashed rgba(255,255,255,0.2)", color: "#A99C8C", borderRadius: 8, padding: "7px 12px", fontWeight: 600, fontSize: 12.5, display: "flex", alignItems: "center", gap: 5 }}
          >
            <Plus size={13} /> Agregar otra cuenta
          </button>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginTop: 14 }}>
            <Field label="Fecha de apertura">
              <DateField value={fechaApertura} onChange={setFechaApertura} />
            </Field>
            <Field label="Nota (opcional)">
              <input value={notaApertura} onChange={(e) => setNotaApertura(e.target.value)} style={inputStyle} placeholder="ej. turno de la mañana" />
            </Field>
          </div>
          <button
            onClick={handleAbrir}
            style={{ marginTop: 12, background: "#34D399", color: "#1C140E", border: "none", borderRadius: 9, padding: "10px 18px", fontWeight: 700, fontSize: 13.5 }}
          >
            Abrir caja
          </button>
        </Card>
      ) : (
        <Card style={{ borderColor: "rgba(249,115,22,0.35)", background: "rgba(249,115,22,0.08)" }}>
          <div style={{ fontWeight: 700, fontSize: 14, color: "#F97316", marginBottom: 4 }}>Caja abierta</div>
          <div style={{ fontSize: 12, color: "#A99C8C", marginBottom: 12 }}>
            Abierta el {turnoAbierto.fechaApertura}{turnoAbierto.notaApertura ? ` · ${turnoAbierto.notaApertura}` : ""}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 14 }}>
            {turnoAbierto.cuentas.map((c) => {
              const ingresos = ingresosDesde(c.cuenta, turnoAbierto.id);
              const gastosLista = gastosDeCuenta(c.cuenta, turnoAbierto.id);
              const totalGastos = totalGastosDeCuenta(c.cuenta, turnoAbierto.id);
              const esperado = Number(c.montoInicial) + ingresos - totalGastos;
              return (
                <div key={c.cuenta} style={{ background: "rgba(255,255,255,0.04)", borderRadius: 8, padding: "10px 12px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                    <span style={{ fontSize: 13.5, fontWeight: 700 }}>{c.cuenta}</span>
                    <span className="mono" style={{ fontSize: 14, fontWeight: 700, color: "#F97316" }}>Esperado: {money(esperado)}</span>
                  </div>
                  <div style={{ fontSize: 11.5, color: "#A99C8C", marginTop: 3 }}>
                    Inicial {money(c.montoInicial)}
                    {ingresos > 0 ? ` + ingresos ${money(ingresos)}` : ""}
                    {totalGastos > 0 ? ` − gastos ${money(totalGastos)}` : ""}
                    {ingresos === 0 && totalGastos === 0 ? " · sin movimientos todavía" : ""}
                  </div>

                  <button
                    onClick={() => setGastoAbiertoPara(gastoAbiertoPara === c.cuenta ? null : c.cuenta)}
                    style={{ fontSize: 11.5, fontWeight: 700, color: "#F87171", background: "none", border: "none", padding: "8px 0 0", cursor: "pointer" }}
                  >
                    {gastoAbiertoPara === c.cuenta ? "Cerrar" : "+ Registrar gasto de esta cuenta"}
                  </button>

                  {gastoAbiertoPara === c.cuenta && (
                    <div style={{ marginTop: 8, borderTop: "1px solid rgba(255,255,255,0.08)", paddingTop: 10 }}>
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 8 }}>
                        <input
                          type="number"
                          step="0.01"
                          placeholder="Monto del gasto"
                          value={gastoForm.monto}
                          onChange={(e) => setGastoForm({ ...gastoForm, monto: e.target.value })}
                          style={{ ...inputStyle, flex: "1 1 120px" }}
                        />
                        <input
                          type="text"
                          placeholder="Concepto (ej. pago a proveedor)"
                          value={gastoForm.concepto}
                          onChange={(e) => setGastoForm({ ...gastoForm, concepto: e.target.value })}
                          style={{ ...inputStyle, flex: "1 1 160px" }}
                        />
                        <button
                          onClick={() => {
                            if (!gastoForm.monto) return;
                            addGastoCaja(turnoAbierto.id, c.cuenta, gastoForm.monto, gastoForm.concepto);
                            setGastoForm({ monto: "", concepto: "" });
                          }}
                          style={{ background: "#F87171", color: "#1C140E", border: "none", borderRadius: 8, padding: "9px 12px", fontWeight: 700, fontSize: 12.5 }}
                        >
                          Registrar gasto
                        </button>
                      </div>
                      {gastosLista.length === 0 && <div style={{ fontSize: 11.5, color: "#A99C8C" }}>Sin gastos registrados en esta cuenta todavía.</div>}
                      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                        {gastosLista.map((g) => (
                          <div key={g.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12, background: "rgba(255,255,255,0.03)", borderRadius: 6, padding: "6px 10px" }}>
                            <span>
                              <span className="mono" style={{ fontWeight: 700, color: "#F87171" }}>{money(g.monto)}</span>
                              {g.concepto ? ` · ${g.concepto}` : ""} · {g.fecha}
                            </span>
                            <button onClick={() => deleteGastoCaja(g.id)} style={{ background: "none", border: "none", color: "#D64545" }}>
                              <Trash2 size={12} />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          <div style={{ borderTop: "1px solid rgba(255,255,255,0.1)", paddingTop: 12, marginBottom: 14 }}>
            <div style={{ fontSize: 12.5, color: "#A99C8C", marginBottom: 8 }}>
              ¿Llegó una transferencia de un banco que no abriste hoy? Agrégalo aquí sin cerrar el turno:
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              <select value={nuevaCuenta} onChange={(e) => setNuevaCuenta(e.target.value)} style={{ ...inputStyle, flex: "1 1 200px" }}>
                <option value="">Selecciona cuenta…</option>
                {OPCIONES_CUENTA.filter((op) => !turnoAbierto.cuentas.some((c) => c.cuenta === op)).map((op) => (
                  <option key={op} value={op}>{op}</option>
                ))}
              </select>
              <input
                type="number"
                step="0.01"
                placeholder="Monto inicial"
                value={nuevoMontoInicial}
                onChange={(e) => setNuevoMontoInicial(e.target.value)}
                style={{ ...inputStyle, flex: "1 1 140px" }}
              />
              <button
                onClick={() => {
                  if (!nuevaCuenta || nuevoMontoInicial === "") return;
                  agregarCuentaATurno(turnoAbierto.id, nuevaCuenta, nuevoMontoInicial);
                  setNuevaCuenta("");
                  setNuevoMontoInicial("");
                }}
                style={{ background: "#34D399", color: "#1C140E", border: "none", borderRadius: 8, padding: "9px 14px", fontWeight: 700, fontSize: 12.5 }}
              >
                Agregar cuenta
              </button>
            </div>
          </div>

          <div style={{ fontSize: 12.5, color: "#A99C8C", marginBottom: 10 }}>Cuenta el efectivo/saldo real de cada una ahora para cerrar el turno:</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {turnoAbierto.cuentas.map((c) => (
              <div key={c.cuenta} style={{ display: "flex", gap: 8, alignItems: "center" }}>
                <span style={{ fontSize: 13, fontWeight: 600, flex: "1 1 160px" }}>{c.cuenta}</span>
                <input
                  type="number"
                  step="0.01"
                  placeholder="Monto final"
                  value={cierreForm[c.cuenta] || ""}
                  onChange={(e) => setCierreForm({ ...cierreForm, [c.cuenta]: e.target.value })}
                  style={{ ...inputStyle, flex: "1 1 140px" }}
                />
              </div>
            ))}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginTop: 14 }}>
            <Field label="Fecha de cierre">
              <DateField value={fechaCierre} onChange={setFechaCierre} />
            </Field>
            <Field label="Nota (opcional)">
              <input value={notaCierre} onChange={(e) => setNotaCierre(e.target.value)} style={inputStyle} placeholder="ej. todo cuadrado" />
            </Field>
          </div>
          <button
            onClick={handleCerrar}
            style={{ marginTop: 12, background: "#F97316", color: "#fff", border: "none", borderRadius: 9, padding: "10px 18px", fontWeight: 700, fontSize: 13.5 }}
          >
            Cerrar caja
          </button>
        </Card>
      )}

      <Card>
        <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 12 }}>Historial de turnos</div>
        <div style={{ display: "flex", gap: 10, alignItems: "end", flexWrap: "wrap", marginBottom: 14 }}>
          <div style={{ flex: "1 1 180px" }}>
            <Field label="Desde">
              <DateField value={buscarDesde} onChange={setBuscarDesde} />
            </Field>
          </div>
          <div style={{ flex: "1 1 180px" }}>
            <Field label="Hasta">
              <DateField value={buscarHasta} onChange={setBuscarHasta} />
            </Field>
          </div>
          {(buscarDesde || buscarHasta) && (
            <button
              onClick={() => { setBuscarDesde(""); setBuscarHasta(""); }}
              style={{ background: "none", border: "1px solid rgba(255,255,255,0.14)", color: "#A99C8C", borderRadius: 8, padding: "9px 12px", fontWeight: 600, fontSize: 12.5, height: 38 }}
            >
              Quitar fechas
            </button>
          )}
        </div>
        {cerrados.length === 0 && (
          <div style={{ fontSize: 13, color: "#A99C8C" }}>
            {buscarDesde || buscarHasta ? "No hay turnos cerrados en ese rango de fechas." : "Todavía no has cerrado ningún turno de caja."}
          </div>
        )}
        <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {cerrados.map((t) => {
            const diferenciaTotal = t.cuentas.reduce((s, c) => s + (Number(c.montoFinal) - Number(c.montoInicial) - Number(c.ingresos || 0) + Number(c.gastos || 0)), 0);
            return (
              <div key={t.id} style={{ background: "rgba(255,255,255,0.03)", borderRadius: 8, padding: "10px 12px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <div style={{ fontSize: 12.5, color: "#A99C8C" }}>
                    {t.fechaApertura} → {t.fechaCierre}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                    <span className="mono" style={{ fontSize: 13.5, fontWeight: 700, color: diferenciaTotal >= 0 ? "#34D399" : "#D64545" }}>
                      {diferenciaTotal >= 0 ? "+" : ""}{money(diferenciaTotal)}
                    </span>
                    <button onClick={() => deleteTurnoCaja(t.id)} style={{ background: "none", border: "none", color: "#D64545" }}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 8 }}>
                  {t.cuentas.map((c) => {
                    const esperado = Number(c.montoInicial) + Number(c.ingresos || 0) - Number(c.gastos || 0);
                    const diferencia = Number(c.montoFinal) - esperado;
                    return (
                      <div key={c.cuenta} style={{ display: "flex", justifyContent: "space-between", fontSize: 12.5, flexWrap: "wrap", gap: 4 }}>
                        <span style={{ color: "#C9BFB2" }}>{c.cuenta}</span>
                        <span className="mono">
                          Inicial {money(c.montoInicial)} + Ingresos {money(c.ingresos || 0)} − Gastos {money(c.gastos || 0)} = Esperado {money(esperado)} → Final {money(c.montoFinal)}{" "}
                          <span style={{ color: diferencia >= 0 ? "#34D399" : "#D64545", fontWeight: 700 }}>
                            ({diferencia >= 0 ? "+" : ""}{money(diferencia)})
                          </span>
                        </span>
                      </div>
                    );
                  })}
                </div>
                {(t.notaApertura || t.notaCierre) && (
                  <div style={{ fontSize: 11.5, color: "#A99C8C", marginTop: 6 }}>
                    {t.notaApertura ? `Apertura: ${t.notaApertura}` : ""}{t.notaApertura && t.notaCierre ? " · " : ""}{t.notaCierre ? `Cierre: ${t.notaCierre}` : ""}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Card>
    </div>
  );
}

function Actividad({ logs }) {
  const [query, setQuery] = useState("");

  const filtrados = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return logs;
    return logs.filter(
      (l) =>
        l.usuarioNombre.toLowerCase().includes(q) ||
        l.accion.toLowerCase().includes(q) ||
        (l.detalle || "").toLowerCase().includes(q)
    );
  }, [query, logs]);

  function formatFechaHora(iso) {
    try {
      const d = new Date(iso);
      const fecha = `${String(d.getDate()).padStart(2, "0")} ${MESES_ABREV[d.getMonth()]} ${d.getFullYear()}`;
      const hora = d.toLocaleTimeString("es-DO", { hour: "2-digit", minute: "2-digit" });
      return `${fecha}, ${hora}`;
    } catch {
      return iso;
    }
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div className="display" style={{ fontWeight: 700, fontSize: 18 }}>Registro de actividad</div>
      <div style={{ fontSize: 12.5, color: "#A99C8C" }}>
        Aquí queda anotado cada registro, edición o eliminación que hace cada usuario dentro del sistema, con fecha y hora.
      </div>

      <div style={{ position: "relative" }}>
        <Search size={16} color="#A99C8C" style={{ position: "absolute", left: 12, top: "50%", transform: "translateY(-50%)", pointerEvents: "none" }} />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Buscar por usuario, acción o detalle…"
          style={{ ...inputStyle, width: "100%", padding: "11px 12px 11px 36px", fontSize: 14 }}
        />
      </div>

      {logs.length === 0 && <Card style={{ textAlign: "center", color: "#A99C8C", fontSize: 13.5 }}>Todavía no hay actividad registrada.</Card>}
      {logs.length > 0 && filtrados.length === 0 && <Card style={{ textAlign: "center", color: "#A99C8C", fontSize: 13.5 }}>No se encontró actividad con "{query}".</Card>}

      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {filtrados.map((l) => (
          <div key={l.id} style={{ background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 10, padding: "10px 14px" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
              <div style={{ fontSize: 13.5 }}>
                <span style={{ fontWeight: 700, color: "#F97316" }}>{l.usuarioNombre}</span>
                <span style={{ color: "#C9BFB2" }}> {l.accion}</span>
              </div>
              <span style={{ fontSize: 11.5, color: "#A99C8C" }}>{formatFechaHora(l.fecha)}</span>
            </div>
            {l.detalle && <div style={{ fontSize: 12, color: "#A99C8C", marginTop: 3 }}>{l.detalle}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}

function PorBanco({ comprobantes, repartidores }) {
  const [abierto, setAbierto] = useState(null);
  const [query, setQuery] = useState("");
  const [filtroFecha, setFiltroFecha] = useState("");
  const nombreRepartidor = (id) => repartidores.find((r) => r.id === id)?.nombre || "—";

  const porBanco = useMemo(() => {
    const base = filtroFecha ? comprobantes.filter((c) => c.fecha && c.fecha.startsWith(filtroFecha)) : comprobantes;
    const nombresBanco = [...new Set(base.map((c) => (c.banco && c.banco.trim() ? c.banco.trim() : "Sin banco especificado")))];
    return nombresBanco
      .map((nombre) => {
        const propios = base.filter((c) => (c.banco && c.banco.trim() ? c.banco.trim() : "Sin banco especificado") === nombre);
        const validos = propios.filter((c) => !c.duplicado);
        const ingresos = validos.reduce((s, c) => s + Number(c.monto), 0);
        return { nombre, ingresos, cantidad: validos.length, comprobantes: propios };
      })
      .sort((a, b) => b.ingresos - a.ingresos);
  }, [filtroFecha, comprobantes]);

  const totalGeneral = porBanco.reduce((s, b) => s + b.ingresos, 0);

  const filtrados = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return porBanco;
    return porBanco.filter((b) => b.nombre.toLowerCase().includes(q));
  }, [query, porBanco]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
        <div className="display" style={{ fontWeight: 700, fontSize: 18 }}>Ingresos por banco</div>
        <div className="mono" style={{ fontWeight: 700, color: "#F97316" }}>{money(totalGeneral)} total</div>
      </div>

      <div style={{ fontSize: 12.5, color: "#A99C8C" }}>
        Cuánto ha entrado en comprobantes válidos según el banco o plataforma de donde vino cada pago.
      </div>

      <div style={{ position: "relative" }}>
        <Search size={16} color="#A99C8C" style={{ position: "absolute", left: 12, top: "50%", transform: "translateY(-50%)", pointerEvents: "none" }} />
        <input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Buscar banco…"
          style={{ ...inputStyle, width: "100%", padding: "11px 12px 11px 36px", fontSize: 14 }}
        />
      </div>

      <div style={{ display: "flex", gap: 10, alignItems: "end", flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 220px" }}>
          <Field label="Ver solo un día específico">
            <DateField value={filtroFecha} onChange={setFiltroFecha} />
          </Field>
        </div>
        {filtroFecha && (
          <button
            onClick={() => setFiltroFecha("")}
            style={{ background: "none", border: "1px solid rgba(255,255,255,0.14)", color: "#A99C8C", borderRadius: 8, padding: "9px 12px", fontWeight: 600, fontSize: 12.5, height: 38 }}
          >
            Quitar fecha
          </button>
        )}
      </div>

      {porBanco.length === 0 && <Card style={{ textAlign: "center", color: "#A99C8C", fontSize: 13.5 }}>{filtroFecha ? "No hay comprobantes en ese día." : "Todavía no hay comprobantes registrados."}</Card>}
      {porBanco.length > 0 && filtrados.length === 0 && <Card style={{ textAlign: "center", color: "#A99C8C", fontSize: 13.5 }}>No se encontró ningún banco con "{query}".</Card>}

      {filtrados.map((b) => (
        <Card key={b.nombre}>
          <button
            onClick={() => setAbierto(abierto === b.nombre ? null : b.nombre)}
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", width: "100%", background: "none", border: "none", padding: 0, cursor: "pointer", color: "#F3EEE7" }}
          >
            <div style={{ textAlign: "left" }}>
              <div style={{ fontWeight: 700, fontSize: 15, color: "#F3EEE7" }}>{b.nombre}</div>
              <div style={{ fontSize: 12, color: "#A99C8C" }}>{b.cantidad} comprobante{b.cantidad !== 1 ? "s" : ""}</div>
            </div>
            <div className="mono" style={{ fontWeight: 700, fontSize: 15, color: "#F97316" }}>{money(b.ingresos)}</div>
          </button>

          {abierto === b.nombre && (
            <div style={{ marginTop: 12, borderTop: "1px solid rgba(255,255,255,0.08)", paddingTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
              {b.comprobantes.map((c) => (
                <div key={c.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", background: "rgba(255,255,255,0.03)", borderRadius: 8, padding: "8px 12px" }}>
                  <div>
                    <span className="mono" style={{ fontWeight: 600, fontSize: 13.5, color: "#F3EEE7" }}>{money(c.monto)}</span>
                    {c.duplicado && (
                      <span style={{ fontSize: 10.5, fontWeight: 700, color: "#F87171", background: "rgba(248,113,113,0.14)", padding: "2px 6px", borderRadius: 20, marginLeft: 6 }}>DUPLICADO</span>
                    )}
                    <span style={{ fontSize: 12, color: "#A99C8C" }}> · Ref. {c.referencia} · {nombreRepartidor(c.repartidorId)} · {c.fecha.replace("T", " ")}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      ))}
    </div>
  );
}
