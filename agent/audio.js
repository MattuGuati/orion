// Transcripción de audios con faster-whisper local (sin API externa: el audio no sale del server).
import { spawn } from 'child_process'
import { writeFile, unlink, mkdtemp } from 'fs/promises'
import { tmpdir } from 'os'
import path from 'path'
import { fileURLToPath } from 'url'

const DIR = path.dirname(fileURLToPath(import.meta.url))
const PYTHON = path.join(DIR, '..', '.venv-whisper', 'bin', 'python')
const SCRIPT = path.join(DIR, 'transcribir.py')

export function audioDisponible() {
  return process.env.ORION_AUDIO !== '0'
}

// Corre whisper sobre un archivo y devuelve el texto
function correrWhisper(archivo) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env, ORION_WHISPER_MODEL: process.env.ORION_WHISPER_MODEL || 'small' }
    const p = spawn(PYTHON, [SCRIPT, archivo], { env, timeout: 180000 })
    let out = ''; let err = ''
    p.stdout.on('data', d => { out += d })
    p.stderr.on('data', d => { err += d })
    p.on('close', code => {
      if (code !== 0) return reject(new Error(err.trim().split('\n').pop() || `whisper exit ${code}`))
      resolve(out.trim())
    })
    p.on('error', reject)
  })
}

// Recibe el buffer del audio (ogg/opus de Telegram o WhatsApp) y devuelve la transcripción
export async function transcribirBuffer(buffer, extension = 'ogg') {
  const dir = await mkdtemp(path.join(tmpdir(), 'orion-audio-'))
  const archivo = path.join(dir, `nota.${extension}`)
  try {
    await writeFile(archivo, buffer)
    const texto = await correrWhisper(archivo)
    if (!texto) throw new Error('no se entendió nada en el audio')
    return texto
  } finally {
    await unlink(archivo).catch(() => {})
  }
}
