"""Verba: el motor de la voz. Carga Qwen3-TTS una vez y lee en voz alta los tramos que le van pasando.

    python -u voz_motor.py <modelo>        (el id en Hugging Face)

Habla JSON por líneas: lee pedidos por stdin y escribe eventos por stdout.

  pedido  {"op": "decir", "id", "texto", "idioma", "muestra"}
              "muestra": un audio con la voz a imitar (solo se usa su timbre: no hace falta su texto)
          {"op": "salir"}
  evento  {"ev": "cargando"}  {"ev": "listo", "gpu"}
          {"ev": "audio", "id", "pcm", "dur", "raro"}   PCM de 16 bits, 24 kHz, mono, en base64
          {"ev": "error", "id", "msg"}                  sin id: el motor no puede arrancar

El modelo a veces se pierde: sigue hablando sin parar, o se saltea medio texto.
Como cuánto dura algo leído se puede estimar por su largo, cada tramo se mide:
si no da, se hace de nuevo una vez, y si tampoco, sale marcado como «raro».
"""
import base64
import json
import os
import pathlib
import sys

LETRAS_POR_SEGUNDO = 14     # medido con textos en castellano
CUADROS_POR_SEGUNDO = 12.5  # los del modelo (12Hz)


def decir(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def ya_bajado(modelo):
    """Si está entero en el disco, se usa sin preguntarle nada a Hugging Face."""
    hub = os.environ.get("HF_HUB_CACHE") or os.path.join(
        os.environ.get("HF_HOME") or os.path.join(pathlib.Path.home(), ".cache", "huggingface"), "hub")
    base = pathlib.Path(hub) / ("models--" + modelo.replace("/", "--"))
    return any(base.glob("snapshots/*/*.safetensors")) and not any(base.glob("blobs/*.incomplete"))


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stdin.reconfigure(encoding="utf-8")
    modelo = sys.argv[1]
    decir({"ev": "cargando"})
    if ya_bajado(modelo):
        os.environ["HF_HUB_OFFLINE"] = "1"
    try:
        import numpy as np
        import torch
        from faster_qwen3_tts import FasterQwen3TTS
    except ImportError as err:
        decir({"ev": "error", "msg": f"A ese Python le falta «{err.name}»."})
        return
    if not torch.cuda.is_available():
        decir({"ev": "error", "msg": "La voz local necesita una placa NVIDIA y un torch con CUDA."})
        return
    try:
        m = FasterQwen3TTS.from_pretrained(modelo)
    except Exception as err:
        decir({"ev": "error", "msg": f"No se pudo cargar {modelo}: {type(err).__name__}: {err}"})
        return
    try:
        m.warmup(prefill_len=100)
    except Exception:   # sin calentar anda igual: el primer tramo tarda un poco más
        pass
    decir({"ev": "listo", "gpu": torch.cuda.get_device_name(0)})

    def leer(op):
        texto = op["texto"].strip()
        estimado = len(texto) / LETRAS_POR_SEGUNDO
        tope = estimado * 2.2 + 3
        mejor = None
        for _ in range(2):
            onda, sr = m.generate_voice_clone(
                text=texto, language=op.get("idioma") or "Spanish",
                ref_audio=op["muestra"], ref_text="", xvec_only=True,
                max_new_tokens=int(tope * CUADROS_POR_SEGUNDO),
            )
            onda = np.asarray(onda[0], dtype=np.float32).reshape(-1)
            if int(sr) != 24000:
                raise ValueError(f"el modelo devolvió audio a {sr} Hz")
            dur = len(onda) / 24000
            raro = dur > tope * 0.96 or dur < estimado * 0.45
            if mejor is None or not raro:
                mejor = (onda, dur, raro)
            if not raro:
                break
        onda, dur, raro = mejor
        pcm = (np.clip(onda, -1.0, 1.0) * 32767.0).astype("<i2").tobytes()
        decir({"ev": "audio", "id": op["id"], "pcm": base64.b64encode(pcm).decode("ascii"), "dur": dur, "raro": bool(raro)})

    for linea in sys.stdin:
        try:
            op = json.loads(linea)
        except ValueError:
            continue
        if op.get("op") == "salir":
            break
        if op.get("op") != "decir":
            continue
        try:
            leer(op)
        except Exception as err:   # el motor sigue vivo para el próximo tramo
            decir({"ev": "error", "id": op.get("id"), "msg": f"{type(err).__name__}: {err}"})


if __name__ == "__main__":
    main()
