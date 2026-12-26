// Registro compartido de pedidos en MongoDB (Atlas).
// Lo usan los bots para repartirse los videos, no repetir stickers y retomar lo pendiente al volver a montarse.
import { BufferJSON } from '@whiskeysockets/baileys';

export async function crearRegistro({ uri, botId, leaseMs = 180_000, maxEdadMs = 24 * 3600_000, maxIntentos = 3 }) {
  let MongoClient;
  try {
    ({ MongoClient } = await import('mongodb'));
  } catch {
    throw new Error("falta el paquete 'mongodb' en package.json");
  }

  const cliente = new MongoClient(uri, { serverSelectionTimeoutMS: 15_000, maxPoolSize: 5 });
  await cliente.connect();
  const base = cliente.db(process.env.REGISTRO_DB || 'registro');
  const col = base.collection('pedidos');
  const avisos = base.collection('avisos');
  await col.createIndex({ creado: 1 }, { expireAfterSeconds: 7 * 24 * 3600 }); // limpia pedidos de más de 7 días
  await col.createIndex({ estado: 1, creado: 1 });

  const idDe = (msg) => `${msg.key.remoteJid}|${msg.key.id}`;
  const valor = (r) => (r && Object.prototype.hasOwnProperty.call(r, 'value') ? r.value : r);

  return {
    // Anota el pedido (los dos bots lo intentan; solo se guarda una vez).
    async registrar(msg, comando) {
      await col.updateOne(
        { _id: idDe(msg) },
        {
          $setOnInsert: {
            comando,
            grupo: msg.key.remoteJid,
            msg: JSON.stringify(msg, BufferJSON.replacer),
            estado: 'pendiente',
            intentos: 0,
            hasta: 0,
            creado: new Date()
          }
        },
        { upsert: true }
      );
    },

    // Reclamo atómico: solo UN bot lo consigue. También retoma pedidos cuyo bot se cayó (lease vencido).
    async reclamar(msg) {
      const ahora = Date.now();
      const r = await col.findOneAndUpdate(
        {
          _id: idDe(msg),
          intentos: { $lt: maxIntentos },
          $or: [{ estado: 'pendiente' }, { estado: 'procesando', hasta: { $lt: ahora } }]
        },
        { $set: { estado: 'procesando', bot: botId, hasta: ahora + leaseMs }, $inc: { intentos: 1 } },
        { returnDocument: 'after' }
      );
      return Boolean(valor(r));
    },

    // 'hecho' cuando terminó; 'pendiente' si falló y debe reintentarse.
    async terminar(msg, estado) {
      const cambio = estado === 'hecho'
        ? { $set: { estado: 'hecho', terminado: new Date() } }
        : { $set: { estado: 'pendiente', hasta: 0 } };
      await col.updateOne({ _id: idDe(msg), bot: botId }, cambio);
    },

    // Pedidos viejos sin atender (o con su bot caído), para retomarlos.
    async rescatables(limite) {
      const ahora = Date.now();
      const lista = await col
        .find({
          intentos: { $lt: maxIntentos },
          creado: { $gt: new Date(ahora - maxEdadMs), $lt: new Date(ahora - 20_000) },
          $or: [{ estado: 'pendiente' }, { estado: 'procesando', hasta: { $lt: ahora } }]
        })
        .sort({ creado: 1 })
        .limit(limite)
        .toArray();
      return lista;
    },

    restaurar(doc) {
      return JSON.parse(doc.msg, BufferJSON.reviver);
    },

    // Tras un /reset: el primer bot que vuelva toma el aviso y avisa al grupo.
    async guardarAviso(jid) {
      await avisos.updateOne({ _id: 'reset' }, { $set: { jid, creado: new Date() } }, { upsert: true });
    },
    async tomarAviso() {
      const r = await avisos.findOneAndDelete({ _id: 'reset', creado: { $gt: new Date(Date.now() - 5 * 60_000) } });
      return valor(r)?.jid || null;
    },

    async resumen() {
      const filas = await col
        .aggregate([{ $match: { creado: { $gt: new Date(Date.now() - maxEdadMs) } } }, { $group: { _id: '$estado', n: { $sum: 1 } } }])
        .toArray();
      return Object.fromEntries(filas.map((f) => [f._id, f.n]));
    }
  };
}
