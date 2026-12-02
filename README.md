# Can Salada Meteo 🌤️

Sistema de monitorització meteorològica amb estació GW2000, backend Node.js i frontend Astro.

## 📋 Arquitectura

```
Estació GW2000 (local)
    ↓
Collector.js (Raspberry Pi)
    ↓ POST /api/lectures (HTTPS, amb clau)
server.js (VPS de Nubulus, darrere del WAF) + SQLite (/var/lib/meteo-api/meteo.db, 48 hores)
    ↓
Frontend  (Vercel)
```

## 🗂️ Estructura del projecte

- **collector.js**: Recull dades de l'estació meteorològica local cada minut i les envia a l'API (`POST /api/lectures`)
- **server.js**: API REST. Rep les lectures del collector, les guarda en SQLite (només 48 hores) i les publica

## 🚀 Desplegament

### 1️⃣ Collector (Raspberry Pi)

El collector s'ha d'executar en una **Raspberry Pi** dins de la **mateixa xarxa local** que l'estació GW2000.

#### Requisits

- Raspberry Pi (qualsevol model amb connectivitat de xarxa)
- Raspbian OS / Raspberry Pi OS
- Node.js 18+

#### Instal·lació a la Raspberry Pi

```bash
# 1. Connectar-se a la Raspberry Pi
ssh pi@ip-raspberry-pi

# 2. Instal·lar Node.js 18.x (o superior)
curl -fsSL https://deb.nodesource.com/setup_18.x | sudo -E bash -
sudo apt install -y nodejs

# 3. Verificar instal·lació
node -v
npm -v

# 4. Crear directori del projecte
mkdir -p ~/cansalada-meteo
cd ~/cansalada-meteo

# 5. Copiar fitxers del projecte
# Des del teu ordinador local:
# scp collector.js package.json .env pi@ip-raspberry-pi:~/cansalada-meteo/

# 6. Instal·lar dependències
npm install

# 7. Configurar variables d'entorn
nano .env
# Afegir METEO_API_TOKEN (la mateixa clau que INGEST_TOKEN del servidor)

# 8. Instal·lar PM2 globalment
sudo npm install -g pm2

# 9. Iniciar collector
pm2 start collector.js --name "cansalada-meteo-collector"

# 10. Configurar inici automàtic al reiniciar la Raspberry Pi
pm2 startup
# Executar la comanda que et retorna PM2
pm2 save

# 11. Veure logs
pm2 logs cansalada-meteo-collector
```

#### Verificar que funciona

```bash
# Veure estat del procés
pm2 status

# Veure logs en temps real
pm2 logs cansalada-meteo-collector --lines 50

# Verificar connectivitat amb l'estació
ping 192.168.1.57
curl http://192.168.1.57/get_livedata_info
```

### 2️⃣ Server (Servidor Debian)

El servidor API es desplega en un servidor Debian amb accés públic.

#### Requisits

- Node.js 18+
- Nginx

L'API l'engega systemd (sense PM2): el VPS té poca RAM i PM2 hi ocupava uns 40 MB.

#### Instal·lació a Debian

```bash
# 1. Instal·lar Node.js 20.x
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs

# 2. Crear directori del projecte
sudo mkdir -p /var/www/cansalada-meteo
cd /var/www/cansalada-meteo

# 3. Clonar o copiar fitxers del projecte
# git clone el-teu-repo.git .
# O amb scp:
# scp -r server.js package.json .env usuari@servidor:/var/www/cansalada-meteo/

# 4. Instal·lar dependències
npm install

# 5. Configurar variables d'entorn
nano .env
```

Contingut del fitxer `.env`:
```env
INGEST_TOKEN=          # clau llarga i aleatòria (openssl rand -hex 32); la mateixa que METEO_API_TOKEN del collector
# DB_PATH=/var/lib/meteo-api/meteo.db   (per defecte)
```

La carpeta de la base de dades ha de ser de l'usuari del servei: `sudo install -d -o debian -g debian -m 750 /var/lib/meteo-api`.

Crear el servei `/etc/systemd/system/meteo-api.service`:
```ini
[Unit]
Description=API de Can Salada Meteo (meteo-api.cnsld.cc)
After=network-online.target
Wants=network-online.target

[Service]
User=debian
WorkingDirectory=/var/www/cansalada-meteo
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
# Si s'acaba la memòria, que el sistema mati abans qualsevol altra cosa que l'API
OOMScoreAdjust=-500

[Install]
WantedBy=multi-user.target
```

```bash
# 6. Engegar-lo i que arrenqui sol
sudo systemctl daemon-reload
sudo systemctl enable --now meteo-api

# 7. Veure estat i logs
systemctl status meteo-api
journalctl -u meteo-api -f
```

#### Configurar Nginx (Recomanat)

```bash
# Instal·lar Nginx
sudo apt install nginx

# Crear configuració
sudo nano /etc/nginx/sites-available/weather-api
```

Contingut del fitxer:
```nginx
server {
    listen 80;
    server_name meteo-api.cnsld.cc;

    # Logs personalitzats per a l'API
    access_log /var/log/nginx/weather-api-access.log;
    error_log /var/log/nginx/weather-api-error.log;

    location /api {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection 'upgrade';
        proxy_set_header Host $host;
        proxy_cache_bypass $http_upgrade;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;

        # Log específic per a proxying
        proxy_set_header X-Request-ID $request_id;
    }
}
```

```bash
# Activar configuració
sudo ln -s /etc/nginx/sites-available/weather-api /etc/nginx/sites-enabled/
sudo nginx -t
sudo systemctl restart nginx
```

### 3️⃣ Frontend Astro (Netlify)

#### Configurar a Netlify

1. Connecta el teu repositori del frontend
2. Build settings:
   - **Build command**: `npm run build`
   - **Publish directory**: `dist`
3. A **Domain settings** → Afegir custom domain: `meteo.cnsld.cc`

### 4️⃣ Configurar Cloudflare

#### DNS Records

Afegeix aquests registres a Cloudflare:

```
Tipus   Nom     Contingut                      Proxy
CNAME   meteo   cansalada-meteo.netlify.app    ✅ Proxied
A       meteo-api 85.117.241.101               ❌ Proxied
```

## 🔌 Endpoints de l'API

### `GET /api/current`
Obté l'últim registre meteorològic.

**Resposta:**
```json
{
  "data": {
    "temperature": 18.5,
    "humidity": 65,
    "wind_speed": 5.2,
    "rain_daily": 0,
    ...
  }
}
```

### `GET /api/daily-stats`
Estadístiques del dia actual (màxims i mínims).

**Resposta:**
```json
{
  "data": {
    "temp_max": 22.3,
    "temp_min": 14.1,
    "humidity_max": 85,
    "humidity_min": 45,
    "records_count": 240
  }
}
```

### `GET /api/history`
Històric de les últimes 24 hores.

**Resposta:**
```json
{
  "data": [
    {
      "temperature": 18.5,
      "humidity": 65,
      "created_at": "2026-01-20T10:30:00Z",
      ...
    },
    ...
  ]
}
```

## 🛠️ Comandes útils

### API (servidor, systemd)

```bash
systemctl status meteo-api
journalctl -u meteo-api -f
sudo systemctl restart meteo-api
sudo systemctl stop meteo-api
```

### Collector (Raspberry Pi, PM2)

```bash
pm2 status
pm2 logs cansalada-meteo-collector
pm2 restart cansalada-meteo-collector
pm2 monit
```

### Nginx

```bash
# Verificar configuració
sudo nginx -t

# Reiniciar Nginx
sudo systemctl restart nginx

# Veure logs de l'API en temps real
sudo tail -f /var/log/nginx/weather-api-access.log
sudo tail -f /var/log/nginx/weather-api-error.log

# Veure logs generals de Nginx
sudo tail -f /var/log/nginx/access.log
sudo tail -f /var/log/nginx/error.log

# Veure les últimes 100 línies
sudo tail -n 100 /var/log/nginx/weather-api-access.log

# Buscar errors específics
sudo grep "error" /var/log/nginx/weather-api-error.log

# Veure logs filtrats per codi d'estat (ex: 500, 404)
sudo grep " 500 " /var/log/nginx/weather-api-access.log
sudo grep " 404 " /var/log/nginx/weather-api-access.log

# Analitzar peticions més freqüents
sudo awk '{print $7}' /var/log/nginx/weather-api-access.log | sort | uniq -c | sort -rn | head -10

# Rotar logs manualment (si cal)
sudo logrotate -f /etc/logrotate.d/nginx
```

## 🔐 Variables d'entorn

Servidor (`.env` al VPS):

```env
INGEST_TOKEN=
```

Collector (`.env` a la Raspberry Pi):

```env
METEO_API_TOKEN=       # igual que INGEST_TOKEN
# METEO_API_URL=https://meteo-api.cnsld.cc/api/lectures   (per defecte)
```

Mentre `SUPABASE_URL` i `SUPABASE_ANON_KEY` siguin al `.env` del servidor, l'API copia cada minut a SQLite les lectures noves de Supabase. Només serveix per al canvi: quan el collector ja envia a l'API, es treuen.

## 📊 Base de dades (SQLite)

Al VPS, `/var/lib/meteo-api/meteo.db`, taula `lectures`: `id`, `created_at` (UTC, ISO) i `dades` (JSON amb els camps). Només hi ha les últimes 48 hores; l'historial llarg és a Home Assistant i InfluxDB, a casa.

Camps:

- `temperature`: Temperatura (°C)
- `humidity`: Humitat relativa (%)
- `dew_point`: Punt de rosada (°C)
- `wind_speed`: Velocitat del vent (km/h)
- `wind_gust`: Ràfega de vent (km/h)
- `wind_gust_max`: Ràfega màxima (km/h)
- `wind_direction`: Direcció del vent (°)
- `solar_radiation`: Radiació solar (W/m²)
- `uv_index`: Índex UV
- `vdo`: Dèficit de pressió de vapor (kPa)
- `rain_event`: Pluja per esdeveniment (mm)
- `rain_rate`: Intensitat de pluja (mm/h)
- `rain_daily`: Pluja diària (mm)
- `rain_weekly`: Pluja setmanal (mm)
- `rain_monthly`: Pluja mensual (mm)
- `rain_total`: Pluja total (mm)

## 🔄 Flux de dades

1. **Collector** consulta l'estació GW2000 cada 60 segons
2. **Collector** les envia a l'API, que les desa a SQLite
3. **Server** exposa les dades mitjançant una API REST
4. **Frontend** consumeix l'API i mostra les dades a l'usuari

## 🐛 Troubleshooting

### El collector no pot connectar amb l'estació

```bash
# Connectar-se a la Raspberry Pi
ssh pi@ip-raspberry-pi

# Verificar que l'estació és accessible des de la Raspberry Pi
ping 192.168.1.57

# Provar endpoint manualment
curl http://192.168.1.57/get_livedata_info

# Verificar que el collector està executant-se
pm2 status
pm2 logs cansalada-meteo-collector
```

### El server no respon

```bash
# Verificar que el servei està executant-se
systemctl status meteo-api

# Veure logs d'errors
journalctl -u meteo-api -p err

# Reiniciar el servei
sudo systemctl restart meteo-api

# Verificar que el port 3000 està escoltant (només a 127.0.0.1: des de fora no s'hi ha de poder arribar)
sudo ss -tlnp | grep 3000
```

### Errors de CORS al frontend

L'API no té CORS (des del 2026-11-17): el frontend demana les dades des del servidor, no des del navegador, i no li cal. Si algun dia el navegador ha de cridar l'API directament, cal instal·lar `@fastify/cors` (`npm install @fastify/cors`, també al servidor) i afegir a `server.js`:

```javascript
fastify.register(require('@fastify/cors'), {
	origin: [
		'http://localhost:4321',
		'https://meteo.cnsld.cc',
	],
	credentials: true
});
```

## 📝 Llicència

ISC
