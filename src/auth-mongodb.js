// Sesión de WhatsApp guardada en MongoDB: sobrevive a reinicios y despliegues (no pide código de nuevo).
// Cada bot usa su propia base de datos (dbName), dentro del mismo clúster.
import * as Baileys from '@whiskeysockets/baileys';

const { initAuthCreds, BufferJSON, proto } = Baileys;

// Una sola conexión por proceso: cada reconexión del bot reutiliza el mismo cliente (evita fugas de conexiones).
let clientePromesa = null;
async function obtenerCliente(uri) {
  if (!clientePromesa) {
    const { MongoClient } = await import('mongodb');
    const c = new MongoClient(uri, { serverSelectionTimeoutMS: 15_000, maxPoolSize: 5 });
    clientePromesa = c.connect().catch((e) => { clientePromesa = null; throw e; });
  }
  return clientePromesa;
}

export async function usarAuthMongoDB({ uri, logger, dbName }) {
  const cliente = await obtenerCliente(uri);
  const col = cliente.db(dbName || undefined).collection('sesion');

  const serializar = (v) => JSON.stringify(v, BufferJSON.replacer);
  const leer = (t) => JSON.parse(t, BufferJSON.reviver);

  const guardado = await col.findOne({ _id: 'creds' });
  const creds = guardado ? leer(guardado.v) : initAuthCreds();

  const llaves = {
    get: async (tipo, ids) => {
      const res = {};
      if (!ids.length) return res;
      const docs = await col.find({ _id: { $in: ids.map((id) => `${tipo}-${id}`) } }).toArray();
      const porId = new Map(docs.map((d) => [d._id, d.v]));
      for (const id of ids) {
        const t = porId.get(`${tipo}-${id}`);
        let v = t ? leer(t) : null;
        if (tipo === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v);
        res[id] = v;
      }
      return res;
    },
    set: async (data) => {
      const ops = [];
      for (const tipo in data) {
        for (const id in data[tipo]) {
          const v = data[tipo][id];
          const _id = `${tipo}-${id}`;
          ops.push(v
            ? { updateOne: { filter: { _id }, update: { $set: { v: serializar(v) } }, upsert: true } }
            : { deleteOne: { filter: { _id } } });
        }
      }
      if (ops.length) await col.bulkWrite(ops, { ordered: false });
    }
  };

  // Caché en memoria de las claves: menos consultas a la base de datos.
  const keys = typeof Baileys.makeCacheableSignalKeyStore === 'function'
    ? Baileys.makeCacheableSignalKeyStore(llaves, logger)
    : llaves;

  return {
    state: { creds, keys },
    saveCreds: async () => {
      await col.updateOne({ _id: 'creds' }, { $set: { v: serializar(creds) } }, { upsert: true });
    },
    // Borra toda la sesión guardada (cuando WhatsApp la cierra desde el teléfono).
    limpiar: async () => {
      await col.deleteMany({});
    }
  };
}
