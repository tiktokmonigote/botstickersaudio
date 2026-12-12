// Sesión de WhatsApp guardada en Upstash Redis: sobrevive a reinicios y despliegues (no pide código de nuevo).
import { initAuthCreds, BufferJSON, proto } from '@whiskeysockets/baileys';
import { crearClienteUpstash } from './registro.js';

export async function usarAuthRedis({ url, token, prefijo }) {
  const r = crearClienteUpstash(url, token);
  const k = (n) => `${prefijo}:${n}`;
  const serializar = (v) => JSON.stringify(v, BufferJSON.replacer);
  const leer = (t) => JSON.parse(t, BufferJSON.reviver);

  const guardado = await r.cmd('GET', k('creds'));
  const creds = guardado ? leer(guardado) : initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (tipo, ids) => {
          const res = {};
          if (!ids.length) return res;
          const vals = await r.pipeline(ids.map((id) => ['GET', k(`${tipo}-${id}`)]));
          ids.forEach((id, i) => {
            let v = vals[i] ? leer(vals[i]) : null;
            if (tipo === 'app-state-sync-key' && v) v = proto.Message.AppStateSyncKeyData.fromObject(v);
            res[id] = v;
          });
          return res;
        },
        set: async (data) => {
          const cmds = [];
          for (const tipo in data) {
            for (const id in data[tipo]) {
              const v = data[tipo][id];
              cmds.push(v ? ['SET', k(`${tipo}-${id}`), serializar(v)] : ['DEL', k(`${tipo}-${id}`)]);
            }
          }
          if (cmds.length) await r.pipeline(cmds);
        }
      }
    },
    saveCreds: async () => {
      await r.cmd('SET', k('creds'), serializar(creds));
    },
    // Borra toda la sesión guardada (cuando WhatsApp la cierra desde el teléfono).
    limpiar: async () => {
      let cursor = '0';
      do {
        const [sig, claves] = await r.cmd('SCAN', cursor, 'MATCH', `${prefijo}:*`, 'COUNT', 200);
        cursor = String(sig);
        if (claves?.length) await r.cmd('DEL', ...claves);
      } while (cursor !== '0');
    }
  };
}
