"""Verba: el motor. Un proceso que carga Whisper una vez y transcribe lo que le piden.

Habla JSON por líneas: lee pedidos por stdin y escribe eventos por stdout.

  pedido  {"op": "transcribir", "id", "audio", "prompt", "modelo", "idioma", "dispositivo"}
          ("dispositivo": "cpu" deja la placa libre; cualquier otra cosa la usa si hay)
          {"op": "salir"}
  evento  {"ev": "arranco"}                        el proceso está vivo
          {"ev": "listo", "dispositivo", "gpu"}    torch y whisper importados
          {"ev": "audio", "id", "dur", "picos"}    el audio se leyó (picos 0..255)
          {"ev": "cargando", "id", "modelo", "dispositivo"}   el modelo entra a memoria
          {"ev": "progreso", "id", "p"}            0..1
          {"ev": "hecho", "id", "dur", "tardo", "modelo", "dispositivo", "segs"}
          {"ev": "error", "id", "msg"}

Cada segmento lleva s, e (segundos), t (texto) y las medidas con las que se
juzga la calidad: lp (avg_logprob), ns (no_speech_prob), cr (compression_ratio)
y vz: cuántos dB sube el audio de ese tramo sobre el piso de la grabación. Donde
habla alguien pasa de 15; en un silencio, o en un ruido parejo, queda en 1 o 2.
Es lo que delata lo que Whisper inventa: con los modelos turbo, ns da siempre 0.
"""
import inspect
import json
import sys
import time

PICOS = 2400


def pista(terminos):
    """Los términos como los lee Whisper. La lista pelada, repetida en cada
    ventana, le contagia su falta de puntos: escrita como una oración, no."""
    t = " ".join(str(terminos or "").replace("\n", ", ").split()).strip(" .,;")
    return f"Glosario: {t}." if t else None


def niveles(np, audio):
    """El volumen en dB de cada 25 ms, con un piso de -60."""
    n = len(audio) // 400
    if not n:
        return np.zeros(1)
    rms = np.sqrt((audio[: n * 400].reshape(n, 400).astype(np.float64) ** 2).mean(axis=1))
    return np.maximum(20 * np.log10(np.maximum(rms, 1e-9)), -60)


def decir(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def main():
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stdin.reconfigure(encoding="utf-8")
    decir({"ev": "arranco"})

    import numpy as np
    import torch
    import whisper
    import whisper.transcribe  # noqa: F401  (carga el módulo)

    # «import whisper.transcribe as wt» daría la FUNCIÓN: el paquete la exporta
    # con el mismo nombre que su módulo. El módulo se toma de sys.modules.
    wt = sys.modules["whisper.transcribe"]

    cuda = torch.cuda.is_available()
    actual = {"id": None}

    class Barra:
        """Reemplaza a tqdm adentro de whisper: el avance sale como evento."""

        def __init__(self, total=None, **_):
            self.total = total or 1
            self.n = 0
            self.ultimo = 0.0

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def update(self, n=1):
            self.n += n
            ahora = time.time()
            if ahora - self.ultimo > 0.25 or self.n >= self.total:
                self.ultimo = ahora
                decir({"ev": "progreso", "id": actual["id"], "p": min(1.0, self.n / self.total)})

    class _Tqdm:
        tqdm = Barra

    wt.tqdm = _Tqdm
    decir({"ev": "listo", "dispositivo": "cuda" if cuda else "cpu",
           "gpu": torch.cuda.get_device_name(0) if cuda else None})

    modelos = {}

    def transcribir(op):
        t0 = time.time()
        actual["id"] = op["id"]
        audio = whisper.load_audio(op["audio"])
        dur = len(audio) / 16000
        n = min(PICOS, max(1, len(audio) // 160))
        m = len(audio) // n
        if m:
            picos = np.abs(audio[: m * n]).reshape(n, m).max(axis=1)
            techo = float(np.percentile(picos, 99.5)) or 1.0
            picos = np.clip(picos / techo * 255, 0, 255).astype(int).tolist()
        else:
            picos = []
        decir({"ev": "audio", "id": op["id"], "dur": dur, "picos": picos})

        nombre = op.get("modelo") or "large-v3-turbo"
        # En CPU por pedido (Ajustes) o porque no hay placa. La media precisión
        # es solo de la placa: en CPU whisper la rechaza con un aviso.
        dispositivo = "cuda" if cuda and op.get("dispositivo") != "cpu" else "cpu"
        clave = (nombre, dispositivo)
        if clave not in modelos:
            decir({"ev": "cargando", "id": op["id"], "modelo": nombre, "dispositivo": dispositivo})
            modelos.clear()   # uno solo en memoria: la VRAM es de todos
            if cuda:
                torch.cuda.empty_cache()
            modelos[clave] = whisper.load_model(nombre, device=dispositivo)
        # Sin carry_initial_prompt, los términos solo valen para los primeros 30 s.
        prompt = pista(op.get("prompt"))
        extra = {}
        if prompt and "carry_initial_prompt" in inspect.signature(wt.transcribe).parameters:
            extra["carry_initial_prompt"] = True
        r = modelos[clave].transcribe(
            audio,
            language=op.get("idioma") or None,
            fp16=dispositivo == "cuda",
            condition_on_previous_text=False,
            initial_prompt=prompt,
            verbose=False,
            **extra,
        )
        db = niveles(np, audio)
        piso = float(np.percentile(db, 10))

        def sobre_el_piso(s):
            i = min(len(db) - 1, max(0, int(float(s["start"]) * 40)))
            tramo = db[i: max(i + 1, int(float(s["end"]) * 40) + 1)]
            return round(float(np.percentile(tramo, 90)) - piso, 1)

        segs = [{
            "s": round(float(s["start"]), 2), "e": round(float(s["end"]), 2), "t": s["text"].strip(),
            "lp": round(float(s["avg_logprob"]), 3), "ns": round(float(s["no_speech_prob"]), 3),
            "cr": round(float(s["compression_ratio"]), 2), "vz": sobre_el_piso(s),
        } for s in r["segments"] if s["text"].strip()]
        decir({"ev": "hecho", "id": op["id"], "dur": dur, "tardo": time.time() - t0,
               "modelo": nombre, "dispositivo": dispositivo, "idioma": r.get("language"), "segs": segs})

    for linea in sys.stdin:
        linea = linea.strip()
        if not linea:
            continue
        try:
            op = json.loads(linea)
        except ValueError:
            continue
        if op.get("op") == "salir":
            break
        if op.get("op") == "transcribir":
            try:
                transcribir(op)
            except Exception as err:  # el motor sigue vivo para el próximo audio
                decir({"ev": "error", "id": op.get("id"), "msg": f"{type(err).__name__}: {err}"})
            finally:
                actual["id"] = None


if __name__ == "__main__":
    main()
