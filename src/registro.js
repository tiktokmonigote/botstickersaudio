// Registro compartido de pedidos en Upstash Redis (REST, sin dependencias extra).
// Lo usan los bots para repartirse los videos, no repetir stickers y retomar lo pendiente al volver a montarse.
import { BufferJSON } from '@whiskeysockets/baileys';

// Cliente mínimo de la API REST de Upstash.
export function crearClienteUpstash(url, token) {
  const base = String(url).replace(/\/+$/, '');
  async function pedir(ruta, cuerpo) {
    const r = await fetch(base + ruta, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(cuerpo),
      signal: AbortSignal.timeout(10_000)
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || `Upstash HTTP ${r.status}`);
    return j;
  }
  return {
    async cmd(...args) {
      const j = await pedir('', args.map(String));
      if (j.error) throw new Error(j.error);
      return j.result;
    },
    async pipeline(cmds) {
      const j = await pedir('/pipeline', cmds.map((c) => c.map(String)));
      return j.map((x) => {
        if (x.error) throw new Error(x.error);
        return x.result;
      });
    }
  };
}

// KEYS[1]=pedido, KEYS[2]=índice de pendientes. ARGV: comando, grupo, msg, creado(ms), ttl(s)
const LUA_REGISTRAR = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
redis.call('HSET', KEYS[1], 'comando', ARGV[1], 'grupo', ARGV[2], 'msg', ARGV[3], 'estado', 'pendiente', 'intentos', '0', 'creado', ARGV[4], 'hasta', '0')
redis.call('EXPIRE', KEYS[1], ARGV[5])
redis.call('ZADD', KEYS[2], ARGV[4], KEYS[1])
return 1`;

// Reclamo atómico. ARGV: ahora(ms), botId, maxIntentos, leaseMs
const LUA_RECLAMAR = `
local estado = redis.call('HGET', KEYS[1], 'estado')
if not estado then return 0 end
if tonumber(redis.call('HGET', KEYS[1], 'intentos') or '0') >= tonumber(ARGV[3]) then return 0 end
local ahora = tonumber(ARGV[1])
local hasta = tonumber(redis.call('HGET', KEYS[1], 'hasta') or '0')
if estado == 'pendiente' or (estado == 'procesando' and hasta < ahora) then
  redis.call('HSET', KEYS[1], 'estado', 'procesando', 'bot', ARGV[2], 'hasta', tostring(ahora + tonumber(ARGV[4])))
  redis.call('HINCRBY', KEYS[1], 'intentos', 1)
  return 1
end
return 0`;

// KEYS: pedido, índice de pendientes, contador de hechos. ARGV: botId, estado
const LUA_TERMINAR = `
if redis.call('HGET', KEYS[1], 'bot') ~= ARGV[1] then return 0 end
if ARGV[2] == 'hecho' then
  redis.call('HSET', KEYS[1], 'estado', 'hecho')
  redis.call('ZREM', KEYS[2], KEYS[1])
  redis.call('INCR', KEYS[3])
else
  redis.call('HSET', KEYS[1], 'estado', 'pendiente', 'hasta', '0')
end
return 1`;

export async function crearRegistro({ url, token, botId, prefijo = process.env.REGISTRO_PREFIJO || 'kley', leaseMs = 180_000, maxEdadMs = 24 * 3600_000, maxIntentos = 3 }) {
  const r = crearClienteUpstash(url, token);
  await r.cmd('PING'); // falla aquí si la URL o el token están mal

  const kPend = `${prefijo}:pend`;
  const kHechos = `${prefijo}:hechos`;
  const kPed = (msg) => `${prefijo}:ped:${msg.key.remoteJid}|${msg.key.id}`;
  const aObjeto = (plano) => {
    const o = {};
    for (let i = 0; i < (plano || []).length; i += 2) o[plano[i]] = plano[i + 1];
    return o;
  };

  return {
    async registrar(msg, comando) {
      await r.cmd('EVAL', LUA_REGISTRAR, 2, kPed(msg), kPend, comando, msg.key.remoteJid, JSON.stringify(msg, BufferJSON.replacer), Date.now(), 7 * 24 * 3600);
    },

    // true solo para UN bot; también retoma pedidos cuyo bot se cayó (lease vencido).
    async reclamar(msg) {
      return Number(await r.cmd('EVAL', LUA_RECLAMAR, 1, kPed(msg), Date.now(), botId, maxIntentos, leaseMs)) === 1;
    },

    // 'hecho' cuando terminó; 'pendiente' si falló y debe reintentarse.
    async terminar(msg, estado) {
      await r.cmd('EVAL', LUA_TERMINAR, 3, kPed(msg), kPend, kHechos, botId, estado);
    },

    // Pedidos viejos sin atender (o con su bot caído), para retomarlos.
    async rescatables(limite) {
      const ahora = Date.now();
      const ids = await r.cmd('ZRANGEBYSCORE', kPend, ahora - maxEdadMs, ahora - 20_000, 'LIMIT', 0, 20);
      if (!ids?.length) return [];
      const planos = await r.pipeline(ids.map((id) => ['HGETALL', id]));
      const salida = [];
      for (let i = 0; i < ids.length; i++) {
        const d = aObjeto(planos[i]);
        if (!d.estado) { r.cmd('ZREM', kPend, ids[i]).catch(() => {}); continue; } // ya expiró
        const libre = d.estado === 'pendiente' || (d.estado === 'procesando' && Number(d.hasta) < ahora);
        if (libre && Number(d.intentos) < maxIntentos) salida.push({ ...d, _id: ids[i] });
        if (salida.length >= limite) break;
      }
      return salida;
    },

    restaurar(doc) {
      return JSON.parse(doc.msg, BufferJSON.reviver);
    },

    // Tras un /reset: el primer bot que vuelva toma el aviso (GETDEL es atómico) y avisa al grupo.
    async guardarAviso(jid) {
      await r.cmd('SET', `${prefijo}:aviso`, jid, 'EX', 300);
    },
    async tomarAviso() {
      return r.cmd('GETDEL', `${prefijo}:aviso`);
    },

    async resumen() {
      await r.cmd('ZREMRANGEBYSCORE', kPend, '-inf', Date.now() - maxEdadMs).catch(() => {});
      const [sinTerminar, hechos] = await r.pipeline([['ZCARD', kPend], ['GET', kHechos]]);
      return { sinTerminar: Number(sinTerminar || 0), hechosTotal: Number(hechos || 0) };
    }
  };
}
