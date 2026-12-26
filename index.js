import express from 'express';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadContentFromMessage,
  fetchLatestBaileysVersion,
  prepareWAMessageMedia,
  generateWAMessageFromContent
} from '@whiskeysockets/baileys';
import pino from 'pino';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { construirExif, inyectarExif } from './src/exif.js';
import { sondear, videoAWebp, videoAOpus } from './src/media.js';
import { crearRegistro } from './src/registro.js';

// ---------- Configuración (todo ajustable por variables de entorno en Render) ----------
const DURACION_MAX = Number(process.env.DURACION_MAX || 7);          // segundos máximos de video (límite duro)
const MAX_VIDEO_BYTES = Number(process.env.MAX_VIDEO_BYTES || 25_000_000); // no descarga videos más pesados que esto
const MSJ_LARGO = process.env.MSJ_LARGO || `Sube un video de máximo ${DURACION_MAX} segundos ⏲️`;
const MAX_STICKER_BYTES = Number(process.env.MAX_STICKER_BYTES || 1_000_000);
const MODO_CUADRO = process.env.MODO_CUADRO || 'recortar';           // 'recortar' | 'bordes'
const PACK = process.env.STICKER_PACK || 'Kley🔥Bot☄️';
const AUTOR = process.env.STICKER_AUTOR || 'Kley🔥Bot☄️';
const SESION_DIR = process.env.SESION_DIR || './sesion_bot';          // apúntalo a un disco persistente
const TMP = process.env.TMP_DIR || '/tmp';
const MAX_COLA = Number(process.env.MAX_COLA || 50);                  // pedidos pendientes antes de pedir que reintenten
const CONCURRENCIA = Math.max(1, Number(process.env.CONCURRENCIA || 1)); // videos convertidos a la vez (sube a 2-3 con mas CPU)
const MSJ_SATURADO = process.env.MSJ_SATURADO || 'Vuelve a subir el video en pocos segundos, hay mucha demanda de stickers, perdón 🥺';
const PORT = process.env.PORT || 3000;
const URL_PUBLICA = process.env.RENDER_EXTERNAL_URL || process.env.URL_PUBLICA || '';

// Protección anti-bloqueo (todo ajustable en Render)
const LIMITES_COMPLETOS = (process.env.LIMITES_COMPLETOS ?? 'true') !== 'false'; // 'false' deja solo el límite base
const LIM_CMD_USUARIO = Number(process.env.LIM_CMD_USUARIO || 10);       // comandos cada 10 s por persona (siempre activo)
const LIM_CMD_GRUPO = Number(process.env.LIM_CMD_GRUPO || 25);           // comandos cada 10 s en un mismo grupo
const LIM_CONV_MIN = Number(process.env.LIM_CONV_MIN || 6);              // conversiones de video por minuto por persona
const LIM_STICKERS_HORA = Number(process.env.LIM_STICKERS_HORA || 40);   // stickers por hora por persona
const STICKERS_POR_MIN = Number(process.env.STICKERS_POR_MIN || 20);     // tope de stickers enviados por minuto (todo el bot)
const DUENOS = (process.env.OWNER_NUMBERS || '').split(',').map((n) => n.replace(/\D/g, '')).filter(Boolean); // sin límites
const ONDA_BARRAS = Number(process.env.ONDA_BARRAS || 32);               // barras de la forma de onda del audio

const logger = pino({ level: 'silent' });
const EXIF = construirExif({ pack: PACK, autor: AUTOR, packId: 'com.kleybot.stickers' });

// ---------- Servidor web + keep-alive (evita que Render duerma el servicio) ----------
const app = express();
let estado = 'iniciando';
app.get('/', (_req, res) => res.send('Kley🔥Bot☄️ activo'));
app.get('/ping', (_req, res) => res.type('text/plain').send('ok')); // para cron-job.org
app.get('/salud', (_req, res) => res.json({ ok: true, whatsapp: estado, uptime: Math.round(process.uptime()) }));
app.listen(PORT, () => console.log(`Servidor web escuchando en puerto ${PORT}`));

if (URL_PUBLICA) {
  setInterval(() => {
    fetch(`${URL_PUBLICA.replace(/\/$/, '')}/salud`).catch((e) => console.log('Keep-alive fallo:', e.message));
  }, 10 * 60 * 1000);
  console.log(`Keep-alive activo contra ${URL_PUBLICA}`);
} else {
  console.log('AVISO: sin RENDER_EXTERNAL_URL; el keep-alive no se activa (Render lo define solo).');
}

process.on('unhandledRejection', (e) => console.error('unhandledRejection:', e));
process.on('uncaughtException', (e) => console.error('uncaughtException:', e));

// ---------- Utilidades ----------
function borrar(...rutas) {
  for (const r of rutas) {
    try { if (fs.existsSync(r)) fs.unlinkSync(r); } catch (e) { console.error('No se pudo borrar', r, e.message); }
  }
}

function desenvolver(m) {
  let c = m;
  while (c) {
    const n = c.ephemeralMessage?.message || c.viewOnceMessage?.message || c.viewOnceMessageV2?.message || c.documentWithCaptionMessage?.message;
    if (!n) break;
    c = n;
  }
  return c;
}

async function descargar(contenido, tipo) {
  const flujo = await downloadContentFromMessage(contenido, tipo);
  const partes = [];
  for await (const p of flujo) partes.push(p);
  return Buffer.concat(partes);
}

// Cola con hasta CONCURRENCIA videos a la vez (ffmpeg es pesado: en el plan gratuito deja 1).
const TAREA_MAX_SEG = Number(process.env.TAREA_MAX_SEG || 240);
// Vigilante de silencio: si el bot está "conectado" pero no recibe ningún mensaje en SILENCIO_MAX_MIN, fuerza una reconexión.
const SILENCIO_MAX_MIN = Number(process.env.SILENCIO_MAX_MIN || 20);
const RESETS_MAX = Number(process.env.RESETS_MAX || 1); // códigos nuevos automáticos seguidos tras cerrarse la sesión
let resetsSeguidos = 0;
const APPEND_MAX_MIN = Number(process.env.APPEND_MAX_MIN || 45); // edad máxima de pedidos que llegan en diferido
let ultimoMensaje = Date.now();
let recibidos = 0;
const cola = [];
let activos = 0;
const pendientes = () => cola.length + activos;
function encolar(tarea) {
  cola.push(tarea);
  bombear();
}
function bombear() {
  while (activos < CONCURRENCIA && cola.length) {
    const t = cola.shift();
    activos++;
    let reloj;
    Promise.race([
      t(),
      new Promise((_, rechazar) => { reloj = setTimeout(() => rechazar(new Error(`Tarea colgada más de ${TAREA_MAX_SEG}s: libero el turno`)), TAREA_MAX_SEG * 1000); })
    ])
      .catch((e) => console.error('Error en tarea:', e))
      .finally(() => { clearTimeout(reloj); activos--; bombear(); });
  }
}

// PROTECCION-INICIO
// ---------- Límites por persona (evita que WhatsApp lo tome como spam) ----------
const VENTANAS = {
  usuario: { ms: 10_000, max: LIM_CMD_USUARIO, hits: new Map() },
  grupo: { ms: 10_000, max: LIM_CMD_GRUPO, hits: new Map() },
  conversion: { ms: 60_000, max: LIM_CONV_MIN, hits: new Map() },
  sticker: { ms: 3_600_000, max: LIM_STICKERS_HORA, hits: new Map() }
};
const AVISO_CADA_MS = 30_000;
const ultimoAviso = new Map();
const soloNumero = (j) => String(j || '').split('@')[0].split(':')[0].replace(/\D/g, '');

function recientes(v, id, ahora) {
  const lista = v.hits.get(id);
  if (!lista) return [];
  while (lista.length && ahora - lista[0] >= v.ms) lista.shift();
  if (!lista.length) v.hits.delete(id);
  return lista;
}

setInterval(() => {
  const ahora = Date.now();
  for (const v of Object.values(VENTANAS)) for (const id of [...v.hits.keys()]) recientes(v, id, ahora);
  for (const [id, t] of ultimoAviso) if (ahora - t >= AVISO_CADA_MS) ultimoAviso.delete(id);
}, 60_000).unref();

function debeAvisar(id, ahora) {
  const t = ultimoAviso.get(id);
  if (t && ahora - t < AVISO_CADA_MS) return false;
  ultimoAviso.set(id, ahora);
  return true;
}

// comando: 'crea' (video, pesado) | 'brat' | 'analizar'
function revisarLimite(msg, comando) {
  const jid = msg.key.remoteJid;
  const esGrupo = jid.endsWith('@g.us');
  const k = msg.key;
  const candidatos = (esGrupo ? [k.participantAlt, k.participant] : [k.remoteJidAlt, k.senderPn, jid]).filter(Boolean);
  if (candidatos.some((c) => DUENOS.includes(soloNumero(c)))) return { limitado: false };
  const usuario = soloNumero(candidatos[0]) || jid;

  const ahora = Date.now();
  const chequeos = [];
  if (LIMITES_COMPLETOS && esGrupo) chequeos.push(['grupo', jid]);
  chequeos.push(['usuario', usuario]);
  if (LIMITES_COMPLETOS && comando === 'crea') chequeos.push(['conversion', usuario]);
  if (LIMITES_COMPLETOS && (comando === 'crea' || comando === 'brat')) chequeos.push(['sticker', usuario]);

  for (const [motivo, id] of chequeos) {
    const v = VENTANAS[motivo];
    const lista = recientes(v, id, ahora);
    if (lista.length >= v.max) {
      const restante = Math.max(1, Math.ceil((lista[0] + v.ms - ahora) / 1000));
      return { limitado: true, motivo, restante, avisar: debeAvisar(motivo === 'grupo' ? `grupo:${id}` : usuario, ahora) };
    }
  }
  for (const [motivo, id] of chequeos) {
    const v = VENTANAS[motivo];
    if (!v.hits.has(id)) v.hits.set(id, []);
    v.hits.get(id).push(ahora);
  }
  return { limitado: false };
}

function mensajeLimite({ motivo, restante }) {
  if (motivo === 'sticker') return `Llegaste al límite de ${LIM_STICKERS_HORA} stickers por hora. Podrás hacer más en ${Math.ceil(restante / 60)} min.`;
  if (motivo === 'grupo') return `El bot está recibiendo muchos comandos en este grupo. Esperen ${restante}s.`;
  if (motivo === 'conversion') return `Solo puedes hacer ${LIM_CONV_MIN} conversiones por minuto. Espera ${restante}s.`;
  return `Vas muy rápido. Espera ${restante}s.`;
}

// ---------- Envío escalonado: pausas al azar y tope de stickers por minuto ----------
const CARRILES = {
  sticker: { cola: [], activo: false, ultimo: 0, enviados: [], pausa: [1000, 3000], porMin: STICKERS_POR_MIN },
  general: { cola: [], activo: false, ultimo: 0, enviados: [], pausa: [250, 750], porMin: 0 }
};
const DESCARTAR_REACCIONES_EN = 15;
const entre = ([a, b]) => a + Math.random() * (b - a);
const dormir = (ms) => new Promise((r) => setTimeout(r, ms));

async function bombearCarril(c) {
  if (c.activo) return;
  c.activo = true;
  try {
    while (c.cola.length) {
      let espera = c.ultimo + entre(c.pausa) - Date.now();
      if (c.porMin) {
        const ahora = Date.now();
        while (c.enviados.length && ahora - c.enviados[0] >= 60_000) c.enviados.shift();
        if (c.enviados.length >= c.porMin) espera = Math.max(espera, c.enviados[0] + 60_000 - ahora);
      }
      if (espera > 0) await dormir(espera);
      const trabajo = c.cola.shift();
      c.ultimo = Date.now();
      if (c.porMin) c.enviados.push(c.ultimo);
      Promise.resolve().then(trabajo.fn).then(trabajo.ok, trabajo.fallo);
    }
  } finally {
    c.activo = false;
  }
}

function programarEnvio(tipo, fn) {
  if (tipo === 'reaccion' && CARRILES.general.cola.length >= DESCARTAR_REACCIONES_EN) return Promise.resolve(undefined);
  const c = tipo === 'sticker' ? CARRILES.sticker : CARRILES.general;
  return new Promise((ok, fallo) => {
    c.cola.push({ fn, ok, fallo });
    if (c.cola.length % 10 === 0) console.log(`[envios] ${c.cola.length} en espera (${tipo === 'sticker' ? 'stickers' : 'mensajes'}).`);
    bombearCarril(c);
  });
}

const tipoContenido = (x) => (x?.sticker ? 'sticker' : x?.react ? 'reaccion' : 'general');
const tipoMensaje = (m) => (m?.stickerMessage || m?.audioStickerMessage ? 'sticker' : m?.reactionMessage ? 'reaccion' : 'general');

function instalarLimitadorEnvios(sock) {
  if (!sock || sock.__enviosLimitados) return sock;
  sock.__enviosLimitados = true;
  const enviar = sock.sendMessage.bind(sock);
  sock.sendMessage = (jid, contenido, opciones) => programarEnvio(tipoContenido(contenido), () => enviar(jid, contenido, opciones));
  const retransmitir = sock.relayMessage.bind(sock);
  sock.relayMessage = (jid, mensaje, opciones) => programarEnvio(tipoMensaje(mensaje), () => retransmitir(jid, mensaje, opciones));
  return sock;
}

// ---------- Caché de datos de grupos (menos consultas a WhatsApp al enviar a grupos) ----------
const GRUPO_TTL_MS = 5 * 60_000;
const gruposCache = new Map();
const gruposPendientes = new Map();
let consultarGrupo = null;

function conectarCacheGrupos(sock) {
  consultarGrupo = (jid) => sock.groupMetadata(jid);
  gruposCache.clear();
}
const invalidarGrupo = (jid) => { if (jid) gruposCache.delete(jid); };

async function metadatosGrupo(jid) {
  const e = gruposCache.get(jid);
  if (e && Date.now() - e.ts < GRUPO_TTL_MS) return e.datos;
  if (gruposPendientes.has(jid)) return gruposPendientes.get(jid);
  if (!consultarGrupo) return undefined;
  const p = consultarGrupo(jid)
    .then((datos) => {
      if (gruposCache.size >= 300) gruposCache.delete(gruposCache.keys().next().value);
      gruposCache.set(jid, { datos, ts: Date.now() });
      return datos;
    })
    .catch((err) => { console.log('Caché de grupos fallo:', err.message); return undefined; })
    .finally(() => gruposPendientes.delete(jid));
  gruposPendientes.set(jid, p);
  return p;
}

// ---------- Forma de onda del audio (la que WhatsApp dibuja en el sticker con sonido) ----------
function calcularOnda(archivo, barras = ONDA_BARRAS) {
  return new Promise((resolve) => {
    execFile(
      'ffmpeg',
      ['-nostdin', '-loglevel', 'error', '-i', archivo, '-f', 's16le', '-ac', '1', '-ar', '8000', 'pipe:1'],
      { encoding: 'buffer', maxBuffer: 32 * 1024 * 1024, timeout: 30_000 },
      (err, salida) => {
        if (err || !salida?.length) return resolve(null);
        const muestras = salida.length >> 1;
        const por = Math.max(1, Math.floor(muestras / barras));
        const picos = new Array(barras).fill(0);
        for (let b = 0; b < barras; b++) {
          const fin = Math.min(muestras, (b + 1) * por);
          for (let i = b * por; i < fin; i++) {
            const v = Math.abs(salida.readInt16LE(i * 2));
            if (v > picos[b]) picos[b] = v;
          }
        }
        const max = Math.max(...picos) || 1;
        resolve(Buffer.from(picos.map((p) => Math.round((p / max) * 99))));
      }
    );
  });
}
// PROTECCION-FIN

// ---------- Envío del sticker con sonido ----------
// Formato real de WhatsApp: audioStickerMessage (134) > stickerMessage > audioMessage (26).
async function enviarStickerSonoro(sock, jid, webp, lado, ogg, segundosAudio, onda, citar) {
  const subida = { upload: sock.waUploadToServer, logger };

  const [{ stickerMessage }, { audioMessage }] = await Promise.all([
    prepareWAMessageMedia({ sticker: webp }, subida),
    prepareWAMessageMedia({ audio: ogg }, subida)
  ]);
  stickerMessage.isAnimated = true;
  stickerMessage.width = lado;
  stickerMessage.height = lado;
  audioMessage.mimetype = 'audio/ogg; codecs=opus';
  audioMessage.ptt = false;
  if (!audioMessage.seconds) audioMessage.seconds = Math.max(1, Math.round(segundosAudio));
  if (onda) audioMessage.waveform = onda;
  stickerMessage.stickerSentTs = Date.now();
  stickerMessage.isAvatar = false;
  stickerMessage.isAiSticker = false;
  stickerMessage.isLottie = false;
  stickerMessage.audioMessage = audioMessage;
  // Responde (cita) al video de la persona. Se puede apagar con CITAR_STICKER_SONORO=false.
  if (process.env.CITAR_STICKER_SONORO !== 'false' && citar?.key?.id && citar?.message) {
    stickerMessage.contextInfo = {
      stanzaId: citar.key.id,
      participant: citar.key.participant || citar.key.remoteJid,
      quotedMessage: citar.message
    };
  }

  const waMsg = generateWAMessageFromContent(
    jid,
    { audioStickerMessage: { message: { stickerMessage } } },
    { userJid: sock.user.id }
  );
  await sock.relayMessage(jid, waMsg.message, { messageId: waMsg.key.id });
  return waMsg.key.id;
}

async function manejarSticker(sock, msg, contenido) {
  const jid = msg.key.remoteJid;
  const ext = contenido.extendedTextMessage?.contextInfo;
  const videoDirecto = contenido.videoMessage;
  const videoCitado = desenvolver(ext?.quotedMessage)?.videoMessage;
  // El sticker responde al mensaje del video de la persona, no al comando.
  const objetivo = videoDirecto || !ext?.stanzaId || !ext?.quotedMessage
    ? msg
    : { key: { remoteJid: jid, fromMe: false, id: ext.stanzaId, participant: ext.participant }, message: ext.quotedMessage };

  if (!videoDirecto && !videoCitado) {
    await sock.sendMessage(jid, { text: 'Envía un video corto con /crea o responde /crea a un video.' }, { quoted: msg });
    return;
  }

  // Respuesta inmediata: el reloj aparece al instante mientras se convierte.
  const reaccionar = (emoji) => sock.sendMessage(jid, { react: { text: emoji, key: msg.key } }).catch(() => {});

  const id = Date.now();
  const entrada = path.join(TMP, `in_${id}.mp4`);
  const salidaWebp = path.join(TMP, `out_${id}.webp`);
  const salidaOgg = path.join(TMP, `audio_${id}.ogg`);

  try {
    const inicio = Date.now();
    const fuente = videoDirecto || videoCitado;
    const buffer = await descargar(fuente, 'video');
    fs.writeFileSync(entrada, buffer);

    const { tieneAudio, duracion, ladoMin } = await sondear(entrada);
    if (duracion > DURACION_MAX + 0.6) {
      await sock.sendMessage(jid, { text: MSJ_LARGO }, { quoted: msg });
      reaccionar('❌');
      return;
    }
    const segundos = Math.min(DURACION_MAX, duracion || DURACION_MAX);
    console.log(`Video ${buffer.length} B, ${duracion}s, audio=${tieneAudio}`);

    const [{ webp, lado }, ogg] = await Promise.all([
      videoAWebp(entrada, salidaWebp, { segundos, maxBytes: MAX_STICKER_BYTES, exif: EXIF, modo: MODO_CUADRO, ladoMin }),
      tieneAudio
        ? videoAOpus(entrada, salidaOgg, { segundos: Math.max(0.5, segundos - 0.1) }).catch((e) => {
            console.log('Audio no disponible:', e.message);
            return null;
          })
        : Promise.resolve(null)
    ]);
    console.log(`Conversión lista en ${Date.now() - inicio} ms`);

    if (ogg) {
      try {
        const onda = await calcularOnda(salidaOgg);
        const idEnviado = await enviarStickerSonoro(sock, jid, webp, lado, ogg, segundos - 0.1, onda, objetivo);
        console.log(`Sticker con sonido enviado (${idEnviado}) en ${Date.now() - inicio} ms`);
        reaccionar('✅');
        return;
      } catch (e) {
        console.error('Fallo el sticker con sonido, uso el plan B:', e);
        await sock.sendMessage(jid, { sticker: webp }, { quoted: objetivo });
        await sock.sendMessage(jid, { audio: ogg, mimetype: 'audio/ogg; codecs=opus', ptt: true }, { quoted: objetivo });
        return;
      }
    }

    // Video sin audio: sticker animado normal
    await sock.sendMessage(jid, { sticker: webp }, { quoted: objetivo });
    console.log(`Sticker (sin audio) enviado en ${Date.now() - inicio} ms`);
    reaccionar('✅');
  } catch (e) {
    reaccionar('❌');
    console.error('Error procesando mensaje:', e);
    try { await sock.sendMessage(jid, { text: 'No pude convertir el video.' }, { quoted: msg }); } catch {}
  } finally {
    borrar(entrada, salidaWebp, salidaOgg, `${salidaOgg}.paso1.ogg`);
  }
}

// BRAT-INICIO
// ---------- /brat: texto -> sticker blanco con letras negras ----------
const BRAT_FUENTE = process.env.BRAT_FUENTE || '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf';
const BRAT_DESENFOQUE = Number(process.env.BRAT_DESENFOQUE ?? 0.6);          // 0 = nítido; 1 = más difuminado
const BRAT_MAX_CARACTERES = Number(process.env.BRAT_MAX_CARACTERES || 150);
const BRAT_MAX_SIMULTANEOS = Number(process.env.BRAT_MAX_SIMULTANEOS || 2);
let bratActivos = 0;

// Ancho aproximado de cada letra (en "em", como Arial) para repartir el texto sin cortarlo.
function anchoLetra(c) {
  if (c === ' ') return 0.278;
  if ('ijl'.includes(c)) return 0.222;
  if ('tfI.,:;\'!|'.includes(c)) return 0.278;
  if (c === 'r') return 0.333;
  if (c === 'm') return 0.833;
  if (c === 'w') return 0.722;
  if (c === 'W') return 0.944;
  if (c === 'M') return 0.833;
  if (/[0-9]/.test(c)) return 0.556;
  if (c !== c.toLowerCase()) return 0.7; // mayúsculas
  return 0.556;
}
const anchoTexto = (t, size) => [...t].reduce((n, c) => n + anchoLetra(c), 0) * size * 1.04;

function envolverTexto(texto, size) {
  const max = 456; // 512 menos márgenes
  const lineas = [];
  for (const parrafo of texto.split('\n')) {
    let linea = '';
    for (let palabra of parrafo.split(/\s+/).filter(Boolean)) {
      while (anchoTexto(palabra, size) > max) { // palabra más ancha que la línea: se parte
        if (linea) { lineas.push(linea); linea = ''; }
        let n = palabra.length;
        while (n > 1 && anchoTexto(palabra.slice(0, n), size) > max) n--;
        lineas.push(palabra.slice(0, n));
        palabra = palabra.slice(n);
      }
      if (!linea) linea = palabra;
      else if (anchoTexto(`${linea} ${palabra}`, size) <= max) linea += ` ${palabra}`;
      else { lineas.push(linea); linea = palabra; }
    }
    if (linea) lineas.push(linea);
  }
  return lineas;
}

function maquetarBrat(texto) {
  for (let size = 150; size >= 24; size -= 2) {
    const lineas = envolverTexto(texto, size);
    if (lineas.length * size * 1.15 <= 456) return { lineas, size };
  }
  return { lineas: envolverTexto(texto, 24), size: 24 };
}

async function generarBrat(texto, id) {
  const { lineas, size } = maquetarBrat(texto);
  const archivoTxt = path.join(TMP, `brat_${id}.txt`);
  const salida = path.join(TMP, `brat_${id}.webp`);
  try {
    fs.writeFileSync(archivoTxt, lineas.join('\n'));
    const blur = BRAT_DESENFOQUE > 0 ? `,gblur=sigma=${BRAT_DESENFOQUE}` : '';
    const filtro =
      `drawtext=fontfile=${BRAT_FUENTE}:textfile=${archivoTxt}:expansion=none:fontsize=${size}` +
      `:fontcolor=black:x=28:y=24:line_spacing=${Math.round(size * 0.15)}${blur}`;
    await new Promise((resolve, reject) => {
      execFile('ffmpeg', [
        '-nostdin', '-loglevel', 'error', '-y',
        '-f', 'lavfi', '-i', 'color=c=white:s=512x512:d=1',
        '-vf', filtro,
        '-frames:v', '1',
        '-c:v', 'libwebp', '-lossless', '0', '-q:v', '85', '-compression_level', '4',
        salida
      ], { timeout: 30_000 }, (err, _out, stderr) => {
        if (err) reject(new Error(String(stderr || err.message).trim().split('\n').slice(-2).join(' | ')));
        else resolve();
      });
    });
    return inyectarExif(fs.readFileSync(salida), EXIF, { ancho: 512, alto: 512 });
  } finally {
    borrar(archivoTxt, salida);
  }
}

async function manejarBrat(sock, msg, contenido) {
  const jid = msg.key.remoteJid;
  const quitarEmojis = (t) => t.replace(/[\p{Extended_Pictographic}\uFE0F\u200D]/gu, '').replace(/[\u0000-\u0008\u000B-\u001F]/g, '').trim();
  const original = (contenido.conversation || contenido.extendedTextMessage?.text || contenido.imageMessage?.caption || '').trim();
  let texto = quitarEmojis(original.replace(/^\/brat\s*/i, ''));
  if (!texto) {
    const citado = desenvolver(contenido.extendedTextMessage?.contextInfo?.quotedMessage);
    texto = quitarEmojis(citado?.conversation || citado?.extendedTextMessage?.text || '');
  }
  if (!texto) {
    await sock.sendMessage(jid, { text: 'Escribe el texto después del comando. Ejemplo: /brat Hola gente' }, { quoted: msg });
    return;
  }
  if (texto.length > BRAT_MAX_CARACTERES) {
    await sock.sendMessage(jid, { text: `Máximo ${BRAT_MAX_CARACTERES} caracteres.` }, { quoted: msg });
    return;
  }
  if (bratActivos >= BRAT_MAX_SIMULTANEOS) {
    await sock.sendMessage(jid, { text: MSJ_SATURADO }, { quoted: msg });
    return;
  }
  bratActivos++;
  try {
    const webp = await generarBrat(texto, `${Date.now()}_${Math.floor(Math.random() * 1000)}`);
    await sock.sendMessage(jid, { sticker: webp }, { quoted: msg });
    console.log(`/brat enviado (${texto.length} caracteres, ${webp.length} B)`);
  } catch (e) {
    console.error('Error en /brat:', e);
    try { await sock.sendMessage(jid, { text: 'No pude crear el sticker.' }, { quoted: msg }); } catch {}
  } finally {
    bratActivos--;
  }
}
// BRAT-FIN

// ---------- /analizar (ahora también reconoce stickers con sonido) ----------
async function manejarAnalizar(sock, msg, contenido) {
  const jid = msg.key.remoteJid;
  const citado = desenvolver(contenido.extendedTextMessage?.contextInfo?.quotedMessage);
  const conSonido = citado?.audioStickerMessage?.message?.stickerMessage;
  const sticker = conSonido || citado?.stickerMessage;

  if (!sticker) {
    await sock.sendMessage(jid, { text: 'Responde /analizar a un sticker para analizarlo.' }, { quoted: msg });
    return;
  }

  try {
    const webp = await descargar(sticker, 'sticker');
    const lineas = [
      `Tipo: ${conSonido ? 'STICKER CON SONIDO (audioStickerMessage)' : 'sticker normal'}`,
      `Animado: ${!!sticker.isAnimated}`,
      `WebP: ${webp.length} bytes`
    ];
    let ogg = null;
    if (sticker.audioMessage) {
      ogg = await descargar(sticker.audioMessage, 'audio');
      lineas.push(`Audio: ${ogg.length} bytes, ${sticker.audioMessage.seconds ?? '?'} s, ${sticker.audioMessage.mimetype}`);
    }

    const campos = JSON.stringify(
      sticker,
      function (k, v) {
        const o = this[k];
        if (o instanceof Uint8Array) return `<${o.length} bytes>`;
        if (o && typeof o.toNumber === 'function') return o.toNumber();
        return v;
      },
      2
    );
    console.log('[ANALIZAR] ' + lineas.join(' | ') + '\n' + campos);

    await sock.sendMessage(jid, { text: 'Análisis:\n' + lineas.join('\n') }, { quoted: msg });
    await sock.sendMessage(jid, { document: webp, mimetype: 'application/octet-stream', fileName: `sticker_${Date.now()}.webp` }, { quoted: msg });
    if (ogg) {
      await sock.sendMessage(jid, { document: ogg, mimetype: 'application/octet-stream', fileName: `audio_${Date.now()}.ogg` }, { quoted: msg });
    }
  } catch (e) {
    console.error('[ANALIZAR] Error:', e);
    try { await sock.sendMessage(jid, { text: 'No pude analizar ese sticker.' }, { quoted: msg }); } catch {}
  }
}

// ---------- Bot ----------
let intentos = 0;

// WhatsApp rechaza (error 405) las versiones viejas de WhatsApp Web. La lista que trae Baileys
// está desactualizada, así que se pide la versión actual a WhatsApp Web (con reintentos).
// Si todo falla, se usa la última versión que se sabe que funciona (no la de Baileys).
const VERSION_RESPALDO = [2, 3000, 1057578925];
const UA_WA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

async function leerVersionSwJs() {
  const r = await fetch('https://web.whatsapp.com/sw.js', {
    headers: { 'sec-fetch-site': 'none', 'user-agent': UA_WA },
    signal: AbortSignal.timeout(10_000)
  });
  const m = (await r.text()).match(/\\?"client_revision\\?":\s*(\d+)/);
  return m ? [2, 3000, Number(m[1])] : null;
}

async function leerVersionCheckUpdate() {
  const r = await fetch('https://web.whatsapp.com/check-update?version=2.3000.0&platform=web', {
    headers: { 'user-agent': UA_WA },
    signal: AbortSignal.timeout(10_000)
  });
  const j = await r.json();
  const m = String(j.currentVersion || '').match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

async function obtenerVersionWA() {
  const manual = (process.env.WA_VERSION || '').match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (manual) {
    console.log(`Versión de WhatsApp Web (manual): ${manual.slice(1).join('.')}`);
    return manual.slice(1).map(Number);
  }
  for (let i = 1; i <= 3; i++) {
    for (const leer of [leerVersionSwJs, leerVersionCheckUpdate]) {
      try {
        const v = await leer();
        if (v) {
          console.log(`Versión de WhatsApp Web: ${v.join('.')}`);
          return v;
        }
      } catch (e) {
        console.error(`No se pudo leer la versión (${leer.name}, intento ${i}):`, e.message);
      }
    }
    await new Promise((res) => setTimeout(res, 1500));
  }
  console.log(`Versión de respaldo fija: ${VERSION_RESPALDO.join('.')}`);
  return VERSION_RESPALDO;
}

// ---------- Reparto entre varios bots en el mismo grupo ----------
// BOT_TOTAL = cuántos bots hay en el grupo; BOT_INDEX = el turno de este bot (0, 1, 2...).
// Cada comando recibido en un grupo lo atiende solo UN bot, según el ID del mensaje.
// Con BOT_TOTAL=1 (por defecto) el bot funciona como siempre.
const BOT_TOTAL = Math.max(1, Number(process.env.BOT_TOTAL || 1));
const BOT_INDEX = Number(process.env.BOT_INDEX || 0);

function esMiTurno(idMensaje) {
  if (BOT_TOTAL <= 1) return true;
  let h = 0;
  for (const c of String(idMensaje)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return h % BOT_TOTAL === BOT_INDEX;
}

// ---------- Pedidos con respaldo entre bots (registro compartido en MongoDB) ----------
// Con REGISTRO_URI los bots anotan cada pedido; el bot "dueño" (según el ID) lo atiende primero y,
// si en FALLBACK_MS nadie lo tomó (bot caído u ocupado), el otro lo reclama. Al reiniciar retoman lo pendiente.
const BOT_ID = `${(process.env.NUMERO_BOT || 'bot').replace(/\D/g, '') || 'bot'}-${BOT_INDEX}`;
const FALLBACK_MS = Number(process.env.FALLBACK_MS || 10_000);
const UPSTASH_URL = process.env.UPSTASH_REDIS_REST_URL || '';
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
let registro = null;
let sockActual = null;

const aNumero = (v) => (v && typeof v === 'object' ? (v.toNumber ? v.toNumber() : (v.low >>> 0) + (v.high || 0) * 4294967296) : Number(v || 0));

async function atenderPedido(sock, msg, comando) {
  const contenido = desenvolver(msg.message);
  if (!contenido) return;
  if (comando === 'brat') return manejarBrat(sock, msg, contenido);
  const fuenteVideo = contenido.videoMessage || desenvolver(contenido.extendedTextMessage?.contextInfo?.quotedMessage)?.videoMessage;
  const segundosVideo = aNumero(fuenteVideo?.seconds);
  const bytesVideo = aNumero(fuenteVideo?.fileLength);
  if (fuenteVideo && (segundosVideo > DURACION_MAX || bytesVideo > MAX_VIDEO_BYTES)) {
    console.log(`Video rechazado: ${segundosVideo}s, ${bytesVideo} B (limite ${DURACION_MAX}s)`);
    await sock.sendMessage(msg.key.remoteJid, { text: MSJ_LARGO }, { quoted: msg }).catch(() => {});
    return;
  }
  return manejarSticker(sock, msg, contenido);
}

function tareaPedido(sock, msg, comando, conRegistro, reaccionar) {
  return async () => {
    const s = sockActual || sock;
    if (conRegistro) {
      const ok = await registro.reclamar(msg).catch((e) => { console.error('Reclamar:', e.message); return false; });
      if (!ok) { console.log(`Pedido ${msg.key.id} ya lo atiende o atendió otro bot`); return; }
    }
    if (reaccionar && comando === 'crea') s.sendMessage(msg.key.remoteJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
    try {
      await atenderPedido(s, msg, comando);
      if (conRegistro) await registro.terminar(msg, 'hecho').catch(() => {});
    } catch (e) {
      console.error('Error en pedido:', e);
      if (conRegistro) await registro.terminar(msg, 'pendiente').catch(() => {});
    }
  };
}

function iniciarRescate() {
  if (!registro) return;
  registro.resumen().then((r) => console.log('Pedidos (24 h):', JSON.stringify(r))).catch(() => {});
  const cada = Number(process.env.RESCATE_CADA_SEG || 30) * 1000;
  setInterval(async () => {
    if (estado !== 'conectado' || !sockActual || pendientes() >= CONCURRENCIA * 2) return;
    try {
      for (const p of await registro.rescatables(CONCURRENCIA)) {
        console.log(`Rescate: retomo ${p.comando} ${p._id}`);
        const msgRec = registro.restaurar(p);
        const t = tareaPedido(sockActual, msgRec, p.comando, true, true);
        if (p.comando === 'brat') t().catch(() => {}); else encolar(t);
      }
    } catch (e) {
      console.error('Rescate:', e.message);
    }
  }, cada).unref();
}

// ---------- /reset: solo administradores del grupo (o dueños en OWNER_NUMEROS) ----------
// Reinicia el bot. Si la sesión está guardada (Upstash/Mongo) reinicia el proceso entero y vuelve solo;
// si no, hace una reconexión suave para no perder la sesión.
const OWNER_NUMEROS = (process.env.OWNER_NUMEROS || '').split(',').map((x) => x.replace(/\D/g, '')).filter(Boolean);
let sesionPersistente = false;
let ultimoReset = 0;
const avisosReset = new Map(); // para no repetirle el aviso a quien insiste

const MSJ_RESET_OK = '♻️ *Reinicio en curso.*\nLos bots se están reiniciando. Espera aproximadamente *1 minuto* antes de enviar videos para crear stickers.';
const MSJ_RESET_LISTO = '✅ *Bots reiniciados.* Ya puedes usar /crea y /brat.';
const MSJ_RESET_NO_ADMIN = '⛔ *Comando restringido.*\nSolo los administradores del grupo pueden usar /reset. Por favor evita enviar este comando: no será atendido.';

const limpiarId = (id) => String(id || '').replace(/:\d+(?=@)/, '').toLowerCase();
const digitos = (id) => limpiarId(id).split('@')[0].replace(/\D/g, '');

function quienEnvia(msg) {
  return new Set([msg.key.participant, msg.key.participantAlt, msg.key.participantPn].filter(Boolean).map(limpiarId));
}

function esDueno(msg) {
  return [...quienEnvia(msg)].some((x) => OWNER_NUMEROS.includes(digitos(x)));
}

// Admin, superadmin o creador del grupo.
async function esAdminDelGrupo(sock, msg) {
  const jid = msg.key.remoteJid;
  if (!String(jid).endsWith('@g.us')) return false;
  const quien = quienEnvia(msg);
  const meta = await sock.groupMetadata(jid);
  const ids = (p) => [p.id, p.lid, p.phoneNumber, p.jid].filter(Boolean).map(limpiarId);
  const coincide = (lista) => lista.some((x) => quien.has(x));
  const creador = [meta.owner, meta.ownerPn, meta.ownerJid].filter(Boolean).map(limpiarId);
  const admins = meta.participants.filter((p) => p.admin);
  const ok = coincide(creador) || admins.some((p) => coincide(ids(p)));
  if (!ok) console.log(`Reset: remitente=[${[...quien].join(', ')}] admins=[${admins.map((p) => ids(p).join('|')).join(', ')}] creador=[${creador.join(', ')}]`);
  return ok;
}

async function manejarReset(sock, msg, mio) {
  const jid = msg.key.remoteJid;
  const quien = msg.key.participant || jid;
  let permitido = false;
  try {
    permitido = esDueno(msg) || (await esAdminDelGrupo(sock, msg));
  } catch (e) {
    console.error('Reset (permisos):', e.message);
  }
  if (!permitido) {
    console.log(`Reset rechazado: ${quien} no es admin`);
    const antes = avisosReset.get(quien) || 0;
    if (mio && Date.now() - antes > 5 * 60_000) {
      avisosReset.set(quien, Date.now());
      await sock.sendMessage(jid, { text: MSJ_RESET_NO_ADMIN }, { quoted: msg }).catch(() => {});
    }
    return;
  }
  if (Date.now() - ultimoReset < 60_000) return; // evita reinicios repetidos
  ultimoReset = Date.now();
  console.log(`Reset pedido por ${quien}`);
  sock.sendMessage(jid, { react: { text: '♻️', key: msg.key } }).catch(() => {});
  if (mio) await sock.sendMessage(jid, { text: MSJ_RESET_OK }, { quoted: msg }).catch(() => {});
  cola.length = 0; // los pedidos anotados en el registro se retoman solos al volver
  if (registro && sesionPersistente) await registro.guardarAviso(jid).catch(() => {});
  setTimeout(() => {
    if (sesionPersistente) {
      console.log('Reinicio completo del proceso (la sesión queda guardada).');
      process.exit(0);
    } else {
      console.log('Reinicio suave: reconexión (sin salir del proceso para no perder la sesión).');
      try { sockActual?.end(new Error('reset')); } catch {}
    }
  }, 2500);
}

async function iniciarBot() {
  // Si defines MONGODB_URI en Render, la sesión se guarda en MongoDB y no se pierde al reiniciar.
  let auth;
  if (process.env.MONGODB_URI && process.env.SESION_EN_MONGO !== 'false') {
    const { usarAuthMongoDB } = await import('./src/auth-mongodb.js');
    auth = await usarAuthMongoDB({ uri: process.env.MONGODB_URI, logger, dbName: `sesion_${BOT_ID.replace(/\W/g, '_')}` });
    console.log(`Sesión guardada en MongoDB (${BOT_ID})`);
    sesionPersistente = true;
  } else if (UPSTASH_URL && UPSTASH_TOKEN && process.env.SESION_EN_REDIS !== 'false') {
    const { usarAuthRedis } = await import('./src/auth-redis.js');
    auth = await usarAuthRedis({ url: UPSTASH_URL, token: UPSTASH_TOKEN, prefijo: `ses:${BOT_ID}` });
    console.log(`Sesión guardada en Upstash (${BOT_ID})`);
    sesionPersistente = true;
  } else {
    auth = await useMultiFileAuthState(SESION_DIR);
  }
  const { state, saveCreds } = auth;
  const version = await obtenerVersionWA();

  const sock = makeWASocket({
    version,
    logger,
    auth: state,
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
    markOnlineOnConnect: process.env.MARCAR_EN_LINEA !== 'false',   // en línea para que WhatsApp entregue los mensajes en tiempo real
    cachedGroupMetadata: (jid) => metadatosGrupo(jid),
    keepAliveIntervalMs: 25_000,
    connectTimeoutMs: 60_000,
    syncFullHistory: false
  });

  sockActual = sock;
  instalarLimitadorEnvios(sock);
  conectarCacheGrupos(sock);
  sock.ev.on('groups.update', (cambios) => cambios.forEach((c) => invalidarGrupo(c.id)));
  sock.ev.on('group-participants.update', ({ id }) => invalidarGrupo(id));

  if (!sock.authState.creds.registered) {
    const numero = (process.env.NUMERO_BOT || '').replace(/[^0-9]/g, '');
    if (numero) {
      setTimeout(async () => {
        try {
          const codigo = await sock.requestPairingCode(numero);
          console.log('=========================================');
          console.log('TU CODIGO DE VINCULACION ES:', codigo);
          console.log('=========================================');
        } catch (err) {
          console.error('Error al pedir codigo de vinculacion:', err);
        }
      }, 4000);
    } else {
      console.log('AVISO: Agrega la variable NUMERO_BOT en Render (ej: 584121234567)');
    }
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
    if (connection === 'open') {
      intentos = 0;
      resetsSeguidos = 0;
      estado = 'conectado';
      console.log('Bot conectado a WhatsApp correctamente.');
      if (registro) {
        registro.tomarAviso().then((g) => { if (g) sock.sendMessage(g, { text: MSJ_RESET_LISTO }).catch(() => {}); }).catch(() => {});
      }
    } else if (connection === 'close') {
      estado = 'reconectando';
      const codigo = lastDisconnect?.error?.output?.statusCode;
      if (codigo === DisconnectReason.connectionReplaced) {
        estado = 'sesion en otra instancia';
        console.log('Sesión abierta en otra instancia; no reintento.');
        return;
      }
      if (codigo === DisconnectReason.loggedOut) {
        estado = 'sesion cerrada';
        if (auth.limpiar && resetsSeguidos >= RESETS_MAX) {
          console.log(`Sesion cerrada ${resetsSeguidos + 1} veces seguidas sin vincularse: me detengo para no pedir más códigos. Reinicia el servicio cuando vayas a vincular.`);
          try { auth.limpiar().catch(() => {}); } catch {}
        } else if (auth.limpiar) {
          resetsSeguidos++;
          const espera = Number(process.env.RESET_ESPERA_SEG || 300) * 1000;
          console.log(`Sesion cerrada. Borro la sesión guardada y pido un código nuevo en ${espera / 1000}s.`);
          try { sock.ev.removeAllListeners(); } catch {}
          auth.limpiar().catch((e) => console.error('Limpiar sesión:', e.message)).finally(() => {
            setTimeout(() => iniciarBot().catch((e) => { console.error('Error al reiniciar:', e); setTimeout(iniciarBot, 10_000); }), espera);
          });
        } else {
          console.log('Sesion cerrada. Borra la carpeta de sesion y vincula de nuevo.');
        }
        return;
      }
      const espera = codigo === 405 ? 120_000 : Math.min(30_000, 2_000 * 2 ** Math.min(intentos++, 4));
      console.log(`Conexión cerrada (código ${codigo}). Reintentando en ${espera / 1000}s...`);
      try { sock.ev.removeAllListeners(); } catch {}
      setTimeout(() => iniciarBot().catch((e) => { console.error('Error al reiniciar:', e); setTimeout(iniciarBot, 10_000); }), espera);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    ultimoMensaje = Date.now();
    recibidos += messages.length;
    const esBacklog = type !== 'notify';
    if (esBacklog && type !== 'append') { console.log(`Mensajes tipo '${type}' ignorados: ${messages.length}`); return; }
    if (esBacklog) console.log(`Mensajes en diferido ('append'): ${messages.length}; solo se atienden /crea y /brat recientes`);
    for (const msg of messages) {
      if (!msg.message || msg.key.fromMe) continue;
      const contenido = desenvolver(msg.message);
      if (!contenido) continue;

      const texto = (
        contenido.conversation ||
        contenido.extendedTextMessage?.text ||
        contenido.videoMessage?.caption ||
        ''
      ).trim().toLowerCase();

      const comando = texto.startsWith('/analizar') ? 'analizar' : /^\/brat(\s|$)/.test(texto) ? 'brat' : texto.startsWith('/crea') ? 'crea' : /^\/(reset|reiniciar)(\s|$)/.test(texto) ? 'reset' : null;
      if (!comando) continue;
      if (esBacklog) {
        const ts = aNumero(msg.messageTimestamp);
        const edadMin = ts ? (Date.now() / 1000 - ts) / 60 : 0;
        if ((comando !== 'crea' && comando !== 'brat') || edadMin > APPEND_MAX_MIN) {
          console.log(`Diferido ignorado: /${comando} de hace ${Math.round(edadMin)} min`);
          continue;
        }
      }
      console.log(`Comando /${comando} de ${msg.key.participant || msg.key.remoteJid} en ${msg.key.remoteJid} (cola ${pendientes()})`);
      const limite = revisarLimite(msg, comando);
      if (limite.limitado) {
        console.log(`Límite (${limite.motivo}) en ${msg.key.remoteJid}`);
        if (limite.avisar) sock.sendMessage(msg.key.remoteJid, { text: mensajeLimite(limite) }, { quoted: msg }).catch(() => {});
        continue;
      }

      const esGrupo = String(msg.key.remoteJid).endsWith('@g.us');
      const mio = !(esGrupo && BOT_TOTAL > 1) || esMiTurno(msg.key.id);

      if (comando === 'analizar') {
        if (mio) encolar(() => manejarAnalizar(sock, msg, contenido));
        continue;
      }
      if (comando === 'reset') {
        await manejarReset(sock, msg, mio);
        continue;
      }

      // /crea y /brat: se anotan en el registro (si hay) y se atienden con respaldo entre bots
      let enRegistro = false;
      if (registro) {
        enRegistro = await registro.registrar(msg, comando).then(() => true).catch((e) => { console.error('Registro:', e.message); return false; });
      }
      console.log(`  -> mio=${mio} registro=${enRegistro}`);
      const correr = (t) => (comando === 'brat' ? t().catch((e) => console.error('Error en /brat:', e)) : encolar(t));

      if (mio) {
        if (comando === 'crea') {
          if (!enRegistro && pendientes() >= MAX_COLA) {
            console.log(`Saturado (${pendientes()} pendientes): pido reintentar`);
            sock.sendMessage(msg.key.remoteJid, { text: MSJ_SATURADO }, { quoted: msg }).catch(() => {});
            continue;
          }
          // Reacción inmediata al recibirlo (aunque esté esperando turno en la cola).
          const hayVideo = contenido.videoMessage || desenvolver(contenido.extendedTextMessage?.contextInfo?.quotedMessage)?.videoMessage;
          if (hayVideo) sock.sendMessage(msg.key.remoteJid, { react: { text: '⏳', key: msg.key } }).catch(() => {});
        }
        correr(tareaPedido(sock, msg, comando, enRegistro, false));
      } else if (enRegistro) {
        // No me toca: espero por si el otro bot está caído u ocupado.
        setTimeout(() => correr(tareaPedido(sock, msg, comando, true, true)), FALLBACK_MS);
      }
    }
  });
}

(async () => {
  if (process.env.REGISTRO_URI || process.env.MONGODB_URI) {
    try {
      registro = await crearRegistro({ uri: process.env.REGISTRO_URI || process.env.MONGODB_URI, botId: BOT_ID });
      console.log(`Registro de pedidos activo (${BOT_ID})`);
      iniciarRescate();
    } catch (e) {
      console.error('Registro de pedidos desactivado:', e.message);
    }
  }
  console.log('Código: reset-admin v6 tope-de-códigos (2026-12-26)');
  setInterval(() => {
    if (estado !== 'conectado' || !sockActual) return;
    const silencioMin = (Date.now() - ultimoMensaje) / 60_000;
    if (silencioMin >= SILENCIO_MAX_MIN) {
      console.log(`Vigilante: ${Math.round(silencioMin)} min sin recibir mensajes; fuerzo reconexión.`);
      ultimoMensaje = Date.now();
      try { sockActual.end(new Error('silencio prolongado')); } catch (e) { console.error('Vigilante:', e.message); }
    }
  }, 120_000).unref();
  setInterval(() => {
    console.log(`Latido: ${recibidos} mensajes recibidos en 10 min, cola ${pendientes()}, estado ${estado}`);
    recibidos = 0;
  }, 600_000).unref();
  await iniciarBot();
})().catch((e) => {
  console.error('Error fatal al iniciar:', e);
  process.exit(1);
});
