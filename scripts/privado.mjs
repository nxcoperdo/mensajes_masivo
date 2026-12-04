#!/usr/bin/env node
/**
 * Documentos privados dentro de un repo público.
 *
 * Los .md de docs/privado/ NO se suben (están en .gitignore). Lo que se
 * sube es su versión cifrada (.md.enc, AES-256-GCM), que sin la llave no
 * se puede leer.
 *
 *   npm run privado:cerrar   cifra docs/privado/*.md  -> *.md.enc  (antes de commit)
 *   npm run privado:abrir    descifra *.md.enc        -> *.md      (después de clonar/pull)
 *   npm run privado:llave    crea la llave la primera vez
 *
 * La llave se lee de la variable PRIVADO_KEY o del archivo .privado.key
 * (raíz del repo, también en .gitignore). Guárdala en tu gestor de
 * contraseñas: si se pierde, los .enc no se pueden recuperar.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(RAIZ, 'docs', 'privado');
const ARCHIVO_LLAVE = path.join(RAIZ, '.privado.key');
const CABECERA = 'DLPRIV1';

function leerLlave() {
  const cruda = (process.env.PRIVADO_KEY || (fs.existsSync(ARCHIVO_LLAVE) ? fs.readFileSync(ARCHIVO_LLAVE, 'utf8') : '')).trim();
  if (!cruda) {
    console.error('Falta la llave: define PRIVADO_KEY o crea .privado.key (npm run privado:llave).');
    process.exit(1);
  }
  const llave = Buffer.from(cruda, 'base64');
  if (llave.length !== 32) {
    console.error('La llave debe ser de 32 bytes en base64.');
    process.exit(1);
  }
  return llave;
}

function cifrar(texto, llave) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', llave, iv);
  const datos = Buffer.concat([cipher.update(texto, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  // Base64 partido en líneas para que git lo trate como texto.
  const b64 = Buffer.concat([iv, tag, datos]).toString('base64').replace(/(.{76})/g, '$1\n');
  return `${CABECERA}\n${b64}\n`;
}

function descifrar(contenido, llave) {
  const [cabecera, ...resto] = contenido.trim().split('\n');
  if (cabecera !== CABECERA) throw new Error('formato desconocido');
  const bin = Buffer.from(resto.join(''), 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', llave, bin.subarray(0, 12));
  decipher.setAuthTag(bin.subarray(12, 28));
  return Buffer.concat([decipher.update(bin.subarray(28)), decipher.final()]).toString('utf8');
}

const accion = process.argv[2];

if (accion === 'llave') {
  if (fs.existsSync(ARCHIVO_LLAVE)) {
    console.error('.privado.key ya existe; no se sobrescribe.');
    process.exit(1);
  }
  fs.writeFileSync(ARCHIVO_LLAVE, crypto.randomBytes(32).toString('base64') + '\n', { mode: 0o600 });
  console.log('Llave creada en .privado.key. Cópiala a tu gestor de contraseñas.');
} else if (accion === 'cerrar') {
  const llave = leerLlave();
  const md = fs.readdirSync(DIR).filter((f) => f.endsWith('.md'));
  for (const f of md) {
    const origen = path.join(DIR, f);
    const destino = `${origen}.enc`;
    const texto = fs.readFileSync(origen, 'utf8');
    // No reescribir si no cambió (evita commits con ruido por el IV aleatorio).
    if (fs.existsSync(destino)) {
      try {
        if (descifrar(fs.readFileSync(destino, 'utf8'), llave) === texto) continue;
      } catch { /* se reescribe */ }
    }
    fs.writeFileSync(destino, cifrar(texto, llave));
    console.log(`cifrado: docs/privado/${f}.enc`);
  }
} else if (accion === 'abrir') {
  const llave = leerLlave();
  for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.md.enc'))) {
    const destino = path.join(DIR, f.slice(0, -4));
    try {
      fs.writeFileSync(destino, descifrar(fs.readFileSync(path.join(DIR, f), 'utf8'), llave));
      console.log(`descifrado: docs/privado/${f.slice(0, -4)}`);
    } catch {
      console.error(`No se pudo descifrar ${f}: la llave no es la correcta.`);
      process.exitCode = 1;
    }
  }
} else {
  console.log('Uso: node scripts/privado.mjs llave | cerrar | abrir');
}
