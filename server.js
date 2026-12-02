// API de Can Salada Meteo (meteo-api.cnsld.cc).
// Les lectures les envia el collector de la Raspberry Pi (POST /api/lectures)
// i es guarden en un fitxer SQLite al mateix VPS. Només se'n guarden 48 hores.
// Només escolta en local: hi arriba Nginx, el port no s'exposa a internet.
require("dotenv").config({ quiet: true });
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const Fastify = require("fastify");
const Database = require("better-sqlite3");

const DB_PATH = process.env.DB_PATH || "/var/lib/meteo-api/meteo.db";
const INGEST_TOKEN = process.env.INGEST_TOKEN || "";
const ZONA = "Europe/Madrid";
const RETENCIO_HORES = 48;

// Camps que es guarden. La resta del que arribi s'ignora.
const CAMPS = [
	"temperature", "humidity", "dew_point",
	"wind_speed", "wind_gust", "wind_gust_max", "wind_direction",
	"solar_radiation", "uv_index", "vdo",
	"rain_event", "rain_rate", "rain_daily", "rain_weekly", "rain_monthly", "rain_total",
];

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.exec(`
	CREATE TABLE IF NOT EXISTS lectures (
		id TEXT PRIMARY KEY,
		created_at TEXT NOT NULL,
		dades TEXT NOT NULL
	);
	CREATE INDEX IF NOT EXISTS lectures_created_at ON lectures (created_at);
`);

const insereix = db.prepare("INSERT OR IGNORE INTO lectures (id, created_at, dades) VALUES (?, ?, ?)");
const ultima = db.prepare("SELECT * FROM lectures ORDER BY created_at DESC LIMIT 1");
const desDe = db.prepare("SELECT * FROM lectures WHERE created_at >= ? ORDER BY created_at ASC");
const esborraAbans = db.prepare("DELETE FROM lectures WHERE created_at < ?");

// Mateix format que donava Supabase: id, created_at i després els camps.
function fila(r) {
	return { id: r.id, created_at: r.created_at, ...JSON.parse(r.dades) };
}

// Inici del dia d'avui a Madrid, en UTC (ISO).
function iniciDelDia(ara = new Date()) {
	const p = Object.fromEntries(
		new Intl.DateTimeFormat("en-CA", {
			timeZone: ZONA, hourCycle: "h23",
			year: "numeric", month: "2-digit", day: "2-digit",
			hour: "2-digit", minute: "2-digit", second: "2-digit",
		}).formatToParts(ara).map((x) => [x.type, Number(x.value)]),
	);
	const localComUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
	const desfasament = localComUtc - Math.floor(ara.getTime() / 1000) * 1000;
	return new Date(Date.UTC(p.year, p.month - 1, p.day) - desfasament).toISOString();
}

function tokenCorrecte(capcalera) {
	if (!INGEST_TOKEN || !capcalera || !capcalera.startsWith("Bearer ")) return false;
	const a = Buffer.from(capcalera.slice(7));
	const b = Buffer.from(INGEST_TOKEN);
	return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const fastify = Fastify({ logger: { level: "warn" }, bodyLimit: 4096 });

// Lectura nova del collector
fastify.post("/api/lectures", async (request, reply) => {
	if (!tokenCorrecte(request.headers.authorization)) return reply.code(401).send({ error: "no autoritzat" });
	const cos = request.body && typeof request.body === "object" ? request.body : {};
	const dades = {};
	for (const camp of CAMPS) {
		const v = cos[camp];
		if (typeof v === "number" && Number.isFinite(v)) dades[camp] = v;
	}
	if (Object.keys(dades).length === 0) return reply.code(400).send({ error: "cap camp vàlid" });
	const id = crypto.randomUUID();
	const created_at = new Date().toISOString();
	insereix.run(id, created_at, JSON.stringify(dades));
	return reply.code(201).send({ data: { id, created_at } });
});

// Última lectura
fastify.get("/api/current", async () => {
	const r = ultima.get();
	return { data: r ? fila(r) : undefined };
});

// Màxima i mínima d'avui (dia de Madrid, des de mitjanit)
fastify.get("/api/daily-stats", async () => {
	const dades = desDe.all(iniciDelDia()).map(fila);
	const temperatures = dades.map((d) => d.temperature).filter((t) => t != null);
	const humitats = dades.map((d) => d.humidity).filter((h) => h != null);
	return {
		data: {
			temp_max: temperatures.length > 0 ? Math.max(...temperatures) : null,
			temp_min: temperatures.length > 0 ? Math.min(...temperatures) : null,
			humidity_max: humitats.length > 0 ? Math.max(...humitats) : null,
			humidity_min: humitats.length > 0 ? Math.min(...humitats) : null,
			records_count: dades.length,
		},
	};
});

// Històric de les últimes 24 hores
fastify.get("/api/history", async () => {
	const desDeQuan = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
	return { data: desDe.all(desDeQuan).map(fila) };
});

// Neteja: cada hora s'esborra el que té més de 48 hores
function neteja() {
	esborraAbans.run(new Date(Date.now() - RETENCIO_HORES * 60 * 60 * 1000).toISOString());
}
neteja();
setInterval(neteja, 60 * 60 * 1000).unref();

// Transició des de Supabase: mentre SUPABASE_URL sigui al .env, cada minut es
// copien a SQLite les lectures noves de Supabase. Quan el collector ja envia
// aquí directament, es treu SUPABASE_URL del .env i això deixa de fer res.
if (process.env.SUPABASE_URL && process.env.SUPABASE_ANON_KEY) {
	const { createClient } = require("@supabase/supabase-js");
	const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_ANON_KEY);
	const copia = db.transaction((files) => {
		for (const f of files) {
			const { id, created_at, ...dades } = f;
			for (const k of Object.keys(dades)) if (dades[k] == null) delete dades[k];
			insereix.run(id, new Date(created_at).toISOString(), JSON.stringify(dades));
		}
	});
	// Supabase torna com a màxim 1000 files per consulta: es repeteix fins que no en queden.
	async function sincronitza() {
		try {
			for (let i = 0; i < 10; i++) {
				const r = ultima.get();
				const des = r ? r.created_at : new Date(Date.now() - RETENCIO_HORES * 60 * 60 * 1000).toISOString();
				const { data, error } = await supabase
					.from("weather").select("*").gt("created_at", des)
					.order("created_at", { ascending: true }).limit(1000);
				if (error) throw error;
				if (data.length) copia(data);
				if (data.length < 1000) break;
			}
		} catch (err) {
			fastify.log.warn({ err: err.message }, "sincronització amb Supabase");
		}
	}
	sincronitza();
	setInterval(sincronitza, 60_000).unref();
}

fastify.listen({ port: Number(process.env.PORT) || 3000, host: "127.0.0.1" });
