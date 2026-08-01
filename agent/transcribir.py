#!/usr/bin/env python3
"""Transcribe un audio a texto con faster-whisper (local, sin API externa).

Uso:  transcribir.py <archivo de audio>
Sale por stdout el texto plano. Los logs van a stderr para no ensuciar la salida.
El modelo se elige con ORION_WHISPER_MODEL (default: small, buen equilibrio en CPU).
"""
import sys
import os

def main():
    if len(sys.argv) < 2:
        print("uso: transcribir.py <audio>", file=sys.stderr)
        return 2
    ruta = sys.argv[1]
    if not os.path.exists(ruta):
        print(f"no existe: {ruta}", file=sys.stderr)
        return 3

    from faster_whisper import WhisperModel

    modelo = os.environ.get("ORION_WHISPER_MODEL", "small")
    # int8 en CPU: mucho más rápido y la calidad alcanza de sobra para notas de voz
    m = WhisperModel(modelo, device="cpu", compute_type="int8",
                     download_root=os.environ.get("ORION_WHISPER_CACHE") or None)

    segmentos, info = m.transcribe(
        ruta,
        language=os.environ.get("ORION_WHISPER_LANG", "es"),
        vad_filter=True,              # descarta silencios: más rápido y evita alucinaciones
        beam_size=1,
    )
    print(f"[whisper] idioma={info.language} dur={info.duration:.1f}s", file=sys.stderr)
    texto = " ".join(s.text.strip() for s in segmentos).strip()
    print(texto)
    return 0

if __name__ == "__main__":
    sys.exit(main())
